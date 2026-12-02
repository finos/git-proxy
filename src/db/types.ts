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

import { Action } from '../proxy/actions/Action';
import MongoDBStore from 'connect-mongo';
import { Store } from 'express-session';
import { CompletedAttestation, Rejection } from '../proxy/processors/types';

export type PushQuery = {
  error: boolean;
  blocked: boolean;
  allowPush: boolean;
  authorised: boolean;
  type: string;
  [key: string]: QueryValue;
  canceled: boolean;
  rejected: boolean;
};

export type RepoQuery = {
  name: string;
  url: string;
  project: string;
  [key: string]: QueryValue;
};

export type UserQuery = {
  username: string;
  email: string;
  [key: string]: QueryValue;
};

export type QueryValue = string | boolean | number | undefined;

export type UserRole = 'canPush' | 'canAuthorise';

/** Per-status push counts for a registered repository (matches Activity tabs except `all`). */
export type RepoActivityTabCounts = {
  pending: number;
  approved: number;
  canceled: number;
  rejected: number;
  error: number;
};

export const emptyRepoActivityTabCounts = (): RepoActivityTabCounts => ({
  pending: 0,
  approved: 0,
  canceled: 0,
  rejected: 0,
  error: 0,
});

/** Tab counts and push timestamps keyed by canonical remote URL. */
export type RepoPushRollupsByCanonicalUrl = {
  tabCounts: Map<string, RepoActivityTabCounts>;
  /** Largest `Action.timestamp` (ms) for pushes whose primary Activity tab is `pending`, per URL key. */
  latestPendingReviewAtMs: Map<string, number>;
  /** Largest `Action.timestamp` (ms) over all `type: push` rows per URL key. */
  latestPushAtMs: Map<string, number>;
};

export type PublicKeyRecord = {
  key: string;
  name: string;
  addedAt: string;
  fingerprint: string;
};

export class Repo {
  project: string;
  name: string;
  url: string;
  users: { canPush: string[]; canAuthorise: string[] };
  /**
   * ISO-8601; set on create, never overwritten thereafter.
   * Existing repos missing this field are intentionally left unset here —
   * backfill belongs in a follow-up versioned migration (Mongo: prefer
   * `$toDate: "$_id"` over an epoch default). Do not reintroduce startup
   * one-off backfills.
   */
  dateCreated?: string;
  /**
   * ISO-8601; set on create and bumped on repo metadata mutations.
   * Same migration note as {@link Repo.dateCreated}.
   */
  lastModified?: string;
  _id?: string;
  activity?: RepoActivityTabCounts;
  /** Present when the repo has at least one push currently in the Activity Pending bucket. */
  latestPendingReviewAtMs?: number;
  /** Present when the repo has at least one recorded push in GitProxy. */
  latestPushAtMs?: number;

  constructor(
    project: string,
    name: string,
    url: string,
    users?: Record<UserRole, string[]>,
    _id?: string,
    dateCreated?: string,
    lastModified?: string,
  ) {
    this.project = project;
    this.name = name;
    this.url = url;
    this.users = users ?? { canPush: [], canAuthorise: [] };
    this._id = _id;
    this.dateCreated = dateCreated;
    this.lastModified = lastModified;
  }
}

/**
 * Accounts a user holds on configured SCM providers, keyed by provider name
 * (see `scmProviders` in the configuration). Each value lists the account
 * handles linked on that provider, normalised with `normaliseScmLogin`
 * (trimmed, lower-cased), in link order and without duplicates. A provider
 * with no linked handle has no key. A list holds more than one handle only
 * when `linkedAccounts.multiplePerProvider` was enabled when they were linked.
 * A handle belongs to at most one user.
 *
 * A push is attributed to a user when the credential it carries resolves, via
 * the provider's API, to one of these handles.
 *
 * Databases written before lists were introduced store a single string per
 * provider; the sinks normalise those to one-element lists on read
 * (`normaliseScmIdentities`) until the `scmIdentitiesToLists` migration has
 * rewritten them.
 */
export type ScmIdentities = Record<string, string[]>;

export class User {
  username: string;
  password: string | null; // null if oidcId is set
  scmIdentities: ScmIdentities;
  email: string;
  admin: boolean;
  oidcId?: string | null;
  publicKeys?: PublicKeyRecord[];
  displayName?: string | null;
  title?: string | null;
  mustChangePassword?: boolean;
  _id?: string;

  constructor(
    username: string,
    password: string,
    scmIdentities: ScmIdentities,
    email: string,
    admin: boolean,
    oidcId: string | null = null,
    publicKeys: PublicKeyRecord[] = [],
    _id?: string,
  ) {
    this.username = username;
    this.password = password;
    this.scmIdentities = scmIdentities;
    this.email = email;
    this.admin = admin;
    this.oidcId = oidcId ?? null;
    this.publicKeys = publicKeys;
    this._id = _id;
  }
}

export interface PublicUser {
  username: string;
  displayName: string;
  email: string;
  title: string;
  scmIdentities: ScmIdentities;
  admin: boolean;
  activity?: RepoActivityTabCounts;
  mustChangePassword?: boolean;
}

export interface Sink {
  getSessionStore: () => MongoDBStore | Store | undefined;
  ensureSessionStoreReady?: () => Promise<void>;
  getRepoPushRollupsByCanonicalUrl: () => Promise<RepoPushRollupsByCanonicalUrl>;
  rebuildRepoPushRollups: () => Promise<RepoPushRollupsByCanonicalUrl>;
  getPushes: (query: Partial<PushQuery>) => Promise<Action[]>;
  getPushesForUserProfile: (emailVariants: string[], profileUsername: string) => Promise<Action[]>;
  writeAudit: (action: Action) => Promise<void>;
  getPush: (id: string) => Promise<Action | null>;
  deletePush: (id: string) => Promise<void>;
  authorise: (id: string, attestation?: CompletedAttestation) => Promise<{ message: string }>;
  cancel: (id: string) => Promise<{ message: string }>;
  reject: (id: string, rejection: Rejection) => Promise<{ message: string }>;
  getRepos: (query?: Partial<RepoQuery>) => Promise<Repo[]>;
  getRepo: (name: string) => Promise<Repo | null>;
  getRepoByUrl: (url: string) => Promise<Repo | null>;
  getRepoById: (_id: string) => Promise<Repo | null>;
  createRepo: (repo: Repo) => Promise<Repo>;
  updateRepo: (repo: Partial<Repo>) => Promise<void>;
  addUserCanPush: (_id: string, user: string) => Promise<void>;
  addUserCanAuthorise: (_id: string, user: string) => Promise<void>;
  removeUserCanPush: (_id: string, user: string) => Promise<void>;
  removeUserCanAuthorise: (_id: string, user: string) => Promise<void>;
  deleteRepo: (_id: string) => Promise<void>;
  findUser: (username: string) => Promise<User | null>;
  findUserByEmail: (email: string) => Promise<User | null>;
  /**
   * The user that holds `login` on `provider`, matched against every handle in
   * the provider's list. The login is normalised before the lookup. Resolves
   * null for an unknown handle or an unusable provider name, and rejects when
   * more than one user holds the handle (an ambiguous handle identifies nobody).
   */
  findUserByScmIdentity: (provider: string, login: string) => Promise<User | null>;
  /**
   * Link `login` (already normalised) on `provider` to the user. With
   * `replace` the provider's list becomes `[login]`; without it the login is
   * appended unless the user already holds it. Rejects with
   * `ScmIdentityConflictError` when another user holds the login (the user's
   * links are left unchanged), and with `UserNotFoundError` for an unknown user.
   */
  addUserScmIdentity: (
    username: string,
    provider: string,
    login: string,
    replace: boolean,
  ) => Promise<void>;
  /**
   * Unlink `login` (already normalised) on `provider` from the user, or every
   * login on that provider when `login` is null. A provider left without
   * logins loses its key. Resolves true when something was removed, false
   * when the user held nothing matching. Rejects with `UserNotFoundError` for
   * an unknown user.
   */
  removeUserScmIdentity: (
    username: string,
    provider: string,
    login: string | null,
  ) => Promise<boolean>;
  findUserByOIDC: (oidcId: string) => Promise<User | null>;
  findUserBySSHKey: (sshKey: string) => Promise<User | null>;
  getUsers: (query?: Partial<UserQuery>) => Promise<User[]>;
  createUser: (user: User) => Promise<void>;
  deleteUser: (username: string) => Promise<void>;
  updateUser: (user: Partial<User>) => Promise<void>;
  addPublicKey: (username: string, publicKey: PublicKeyRecord) => Promise<void>;
  removePublicKey: (username: string, fingerprint: string) => Promise<void>;
  getPublicKeys: (username: string) => Promise<PublicKeyRecord[]>;
  getAppliedMigrations: () => Promise<string[]>;
  recordMigration: (id: string) => Promise<void>;
  unrecordMigration: (id: string) => Promise<void>;
  deriveCreatedAt: (id: string) => string | undefined;
}
