/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { AuthorisedRepo } from '../config/generated/config';
import {
  ANY_USER,
  PushQuery,
  PublicKeyRecord,
  Repo,
  RepoActivityTabCounts,
  RepoQuery,
  Sink,
  User,
  UserQuery,
  emptyRepoActivityTabCounts,
  ScmIdentities,
} from './types';
import * as bcrypt from 'bcryptjs';
import * as config from '../config';
import * as mongo from './mongo';
import * as neDb from './file';
import * as postgres from './postgres';
import { Action } from '../proxy/actions/Action';
import MongoDBStore from 'connect-mongo';
import { Store } from 'express-session';
import { CompletedAttestation, Rejection } from '../proxy/processors/types';
import { processGitUrl } from '../proxy/routes/helper';
import { initializeFolders } from './file/helper';
import { runMigrations as applyMigrations } from './migrations';
import { migrations } from './migrations/registry';
import { attachRepoActivityTabCounts } from './repoActivityMerge';
import { collectUserProfileEmailVariants } from './userProfilePushQuery';
import { activityPrimaryStatusFromFlags } from '../activity/activityPrimaryStatus';
import { normaliseScmLogin } from './helper';

let _sink: Sink | null = null;

/** The start function is before any attempt to use the DB adaptor and causes the configuration
 * to be read. This allows the read of the config to be deferred, otherwise it will occur on
 * import.
 */
const start = () => {
  if (!_sink) {
    if (config.getDatabase().type === 'mongo') {
      console.log('Loading MongoDB database adaptor');
      _sink = mongo;
    } else if (config.getDatabase().type === 'fs') {
      console.log('Loading neDB database adaptor');
      initializeFolders();
      _sink = neDb;
    } else if (config.getDatabase().type === 'postgres') {
      console.log('Loading PostgreSQL database adaptor');
      _sink = postgres;
    } else {
      console.error(`Unsupported database type: ${config.getDatabase().type}`);
      process.exit(1);
    }
  }
  return _sink;
};

const isBlank = (str: string) => {
  return !str || /^\s*$/.test(str);
};

const normaliseScmIdentities = (identities: ScmIdentities): ScmIdentities =>
  Object.fromEntries(
    Object.entries(identities)
      .filter(([provider, login]) => !isBlank(provider) && !isBlank(login))
      .map(([provider, login]) => [provider.trim(), normaliseScmLogin(login)]),
  );

export const createUser = async (
  username: string,
  password: string,
  email: string,
  admin: boolean = false,
  oidcId: string = '',
  mustChangePassword: boolean = false,
  scmIdentities: ScmIdentities = {},
) => {
  console.log(
    `creating user
        user=${username},
        email=${email},
        admin=${admin}
        oidcId=${oidcId}
        scmIdentities=${JSON.stringify(scmIdentities)}`,
  );

  const data = {
    username: username,
    password: oidcId ? null : await bcrypt.hash(password, 10),
    scmIdentities: normaliseScmIdentities(scmIdentities),
    email: email,
    admin: admin,
    mustChangePassword,
    ...(oidcId ? { oidcId } : {}),
  };

  if (isBlank(username)) {
    const errorMessage = `username cannot be empty`;
    throw new Error(errorMessage);
  }

  if (username.trim() === ANY_USER) {
    throw new Error(`username ${ANY_USER} is reserved`);
  }

  if (isBlank(email)) {
    const errorMessage = `email cannot be empty`;
    throw new Error(errorMessage);
  }
  const sink = start();
  const existingUser = await sink.findUser(username);
  if (existingUser) {
    const errorMessage = `user ${username} already exists`;
    throw new Error(errorMessage);
  }

  const existingUserWithEmail = await sink.findUserByEmail(email);
  if (existingUserWithEmail) {
    const errorMessage = `A user with email ${email} already exists`;
    throw new Error(errorMessage);
  }

  for (const [provider, login] of Object.entries(data.scmIdentities)) {
    if (await sink.findUserByScmIdentity(provider, login)) {
      throw new Error(`${provider} account ${login} is already linked to another user`);
    }
  }

  await sink.createUser(data);
};

export const createRepo = async (repo: AuthorisedRepo) => {
  const now = new Date().toISOString();
  const toCreate = {
    ...repo,
    users: {
      canPush: [],
      canAuthorise: [],
    },
    dateCreated: now,
    lastModified: now,
  };
  toCreate.name = repo.name.toLowerCase();

  console.log(`creating new repo ${JSON.stringify(toCreate)}`);

  // n.b. project name may be blank but not null for non-github and non-gitlab repos
  if (!toCreate.project) {
    toCreate.project = '';
  }
  if (isBlank(toCreate.name)) {
    throw new Error('Repository name cannot be empty');
  }
  if (isBlank(toCreate.url)) {
    throw new Error('URL cannot be empty');
  }

  return start().createRepo(toCreate) as Promise<Required<Repo>>;
};

/**
 * Whether a user may push to a repository. `ANY_USER` in `canPush` allows everyone,
 * so callers must have resolved `user` to an existing git-proxy user first.
 */
export const isUserPushAllowed = async (url: string, user: string) => {
  user = user.toLowerCase();
  const repo = await getRepoByUrl(url);
  if (!repo) {
    return false;
  }

  return (
    repo.users?.canPush.includes(ANY_USER) ||
    repo.users?.canPush.includes(user) ||
    repo.users?.canAuthorise.includes(user)
  );
};

export const canUserApproveRejectPush = async (id: string, user: string) => {
  user = user.toLowerCase();
  const action = await getPush(id);
  if (!action) {
    return false;
  }

  const theRepo = await start().getRepoByUrl(action.url);

  if (theRepo?.users?.canAuthorise?.includes(user)) {
    console.log(`user ${user} can approve/reject for repo ${action.url}`);
    return true;
  } else {
    console.log(`user ${user} cannot approve/reject for repo ${action.url}`);
    return false;
  }
};

/**
 * Whether a user may cancel a push request. Admins may cancel any push. Any other
 * user may only cancel a push they made themselves, and only while they are still
 * allowed to push to the repository. A record without a verified pusher identity
 * can only be cancelled by an admin, since its recorded user may come from the
 * pushed objects rather than from the push credential.
 */
export const canUserCancelPush = async (id: string, user: string): Promise<boolean> => {
  const action = await getPush(id);
  if (!action) {
    return false;
  }

  if ((await findUser(user))?.admin) {
    return true;
  }

  const isPusher =
    !!action.pusherVerified && !!action.user && action.user.toLowerCase() === user.toLowerCase();
  return isPusher && (await isUserPushAllowed(action.url, user));
};

export const runMigrations = (): Promise<void> => applyMigrations(start(), migrations);
export const rebuildRepoPushRollups = () => start().rebuildRepoPushRollups();
export const getSessionStore = (): MongoDBStore | Store | undefined => start().getSessionStore();
export const ensureSessionStoreReady = (): Promise<void> =>
  start().ensureSessionStoreReady?.() ?? Promise.resolve();
export const getPushes = (query: Partial<PushQuery>): Promise<Action[]> => start().getPushes(query);
export const getPushesForUserProfile = async (user: User): Promise<Action[]> => {
  const emailVariants = collectUserProfileEmailVariants(user);
  return start().getPushesForUserProfile(emailVariants, user.username);
};
export const writeAudit = (action: Action): Promise<void> => start().writeAudit(action);
export const getPush = (id: string): Promise<Action | null> => start().getPush(id);
export const deletePush = (id: string): Promise<void> => start().deletePush(id);
export const authorise = (
  id: string,
  attestation?: CompletedAttestation,
): Promise<{ message: string }> => start().authorise(id, attestation);
export const cancel = (id: string): Promise<{ message: string }> => start().cancel(id);
export const reject = (id: string, rejection: Rejection): Promise<{ message: string }> =>
  start().reject(id, rejection);
export const getRepos = async (query?: Partial<RepoQuery>): Promise<Repo[]> => {
  const sink = start();
  const [repos, rollups] = await Promise.all([
    sink.getRepos(query),
    sink.getRepoPushRollupsByCanonicalUrl(),
  ]);
  return attachRepoActivityTabCounts(
    repos,
    rollups.tabCounts,
    rollups.latestPendingReviewAtMs,
    rollups.latestPushAtMs,
  );
};
export const getRepo = (name: string): Promise<Repo | null> => start().getRepo(name);
export const getRepoByUrl = (url: string): Promise<Repo | null> => start().getRepoByUrl(url);
export const getRepoById = (_id: string): Promise<Repo | null> => start().getRepoById(_id);
export const addUserCanPush = (_id: string, user: string): Promise<void> =>
  start().addUserCanPush(_id, user);
export const addUserCanAuthorise = (_id: string, user: string): Promise<void> =>
  start().addUserCanAuthorise(_id, user);
export const removeUserCanPush = (_id: string, user: string): Promise<void> =>
  start().removeUserCanPush(_id, user);
export const removeUserCanAuthorise = (_id: string, user: string): Promise<void> =>
  start().removeUserCanAuthorise(_id, user);
export const deleteRepo = (_id: string): Promise<void> => start().deleteRepo(_id);
export const findUser = (username: string): Promise<User | null> => start().findUser(username);
export const findUserByEmail = (email: string): Promise<User | null> =>
  start().findUserByEmail(email);
export const findUserByScmIdentity = (provider: string, login: string): Promise<User | null> =>
  start().findUserByScmIdentity(provider, login);

/**
 * Link or unlink an SCM account on a user. Handles are compared
 * case-insensitively by the providers, so they are stored lower-cased.
 * @param {string} username the git-proxy user
 * @param {string} provider configured provider name
 * @param {string | null} login account handle on that provider, or null to unlink
 */
export const setUserScmIdentity = async (
  username: string,
  provider: string,
  login: string | null,
): Promise<void> => {
  const user = await findUser(username);
  if (!user) throw new Error(`user ${username} not found`);
  const scmIdentities = { ...(user.scmIdentities ?? {}) };
  if (login && !isBlank(login)) {
    const handle = normaliseScmLogin(login);
    const existing = await findUserByScmIdentity(provider, handle);
    if (existing && existing.username !== user.username) {
      throw new Error(`${provider} account ${handle} is already linked to another user`);
    }
    scmIdentities[provider] = handle;
  } else {
    delete scmIdentities[provider];
  }
  await updateUser({ username: user.username, scmIdentities });
};
export const findUserByOIDC = (oidcId: string): Promise<User | null> =>
  start().findUserByOIDC(oidcId);
export const findUserBySSHKey = (sshKey: string): Promise<User | null> =>
  start().findUserBySSHKey(sshKey);
export const getUsers = (query?: Partial<UserQuery>): Promise<User[]> => start().getUsers(query);
export const deleteUser = (username: string): Promise<void> => start().deleteUser(username);

export const updateUser = (user: Partial<User>): Promise<void> => start().updateUser(user);
export const addPublicKey = (username: string, publicKey: PublicKeyRecord): Promise<void> =>
  start().addPublicKey(username, publicKey);
export const removePublicKey = (username: string, fingerprint: string): Promise<void> =>
  start().removePublicKey(username, fingerprint);
export const getPublicKeys = (username: string): Promise<PublicKeyRecord[]> =>
  start().getPublicKeys(username);

/**
 * Collect the Set of all host (host and port if specified) that we
 * will be proxying requests for, to be used to initialize the proxy.
 *
 * @return {string[]} an array of origins
 */
export const getAllProxiedHosts = async (): Promise<string[]> => {
  const repos = await getRepos();
  const origins = new Set<string>();
  repos.forEach((repo) => {
    const parsedUrl = processGitUrl(repo.url);
    if (parsedUrl) {
      origins.add(parsedUrl.host);
    } // failures are logged by parsing util fn
  });
  return Array.from(origins);
};

function bumpUserActivityCount(
  counts: Map<string, RepoActivityTabCounts>,
  username: string,
  tab: keyof RepoActivityTabCounts,
): void {
  let row = counts.get(username);
  if (!row) {
    row = emptyRepoActivityTabCounts();
    counts.set(username, row);
  }
  row[tab] += 1;
}

export const getUserActivityTabCountsByUsername = async (): Promise<
  Map<string, RepoActivityTabCounts>
> => {
  const sink = start();
  const [users, pushes] = await Promise.all([sink.getUsers(), sink.getPushes({ type: 'push' })]);

  // Build email (lowercase) → username lookup, including externalEmail
  const emailToUsername = new Map<string, string>();
  for (const user of users) {
    for (const email of collectUserProfileEmailVariants(user)) {
      emailToUsername.set(email.toLowerCase(), user.username.toLowerCase());
    }
  }

  const counts = new Map<string, RepoActivityTabCounts>();

  for (const push of pushes) {
    const tab = activityPrimaryStatusFromFlags(push);
    const attributedUsernames = new Set<string>();

    // Author via userEmail
    const authorEmail = typeof push.userEmail === 'string' ? push.userEmail.toLowerCase() : '';
    const authorUsername = authorEmail ? emailToUsername.get(authorEmail) : undefined;
    if (authorUsername) {
      attributedUsernames.add(authorUsername);
    }

    // Reviewer via attestation.reviewer.username
    const reviewerUsername =
      typeof push.attestation?.reviewer?.username === 'string'
        ? push.attestation.reviewer.username.toLowerCase()
        : '';
    if (reviewerUsername) {
      attributedUsernames.add(reviewerUsername);
    }

    for (const username of attributedUsernames) {
      bumpUserActivityCount(counts, username, tab);
    }
  }

  return counts;
};

export type {
  PushQuery,
  PublicKeyRecord,
  Repo,
  RepoActivityTabCounts,
  RepoPushRollupsByCanonicalUrl,
  Sink,
  User,
} from './types';
