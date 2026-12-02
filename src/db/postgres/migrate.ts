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

import { Action } from '../../proxy/actions';
import { Repo, ScmIdentities, User } from '../types';
import { normaliseScmIdentities } from '../helper';

/**
 * A read-only view over a backend (mongo or fs) that data is migrated *from*.
 * Implementations own their own connection and must be closed by the caller.
 */
export const DEFAULT_PUSH_BATCH_SIZE = 500;

export interface MigrationSource {
  getUsers(): Promise<User[]>;
  getRepos(): Promise<Repo[]>;
  /**
   * Stream pushes in batches of at most `batchSize`. Production datasets can
   * hold tens of thousands of large push documents, so sources must not
   * require the whole table in memory at once.
   */
  getPushBatches(batchSize: number): AsyncIterable<Action[]>;
  close(): Promise<void>;
}

/**
 * The subset of the Postgres adapter used to write migrated records. The
 * adapter module satisfies this shape directly, so the CLI can pass it as-is.
 */
export interface MigrationDestination {
  findUser(username: string): Promise<User | null>;
  findUserByEmail(email: string): Promise<User | null>;
  findUserByScmIdentity(provider: string, login: string): Promise<User | null>;
  createUser(user: User): Promise<void>;
  getRepoByUrl(url: string): Promise<Repo | null>;
  createRepo(repo: Repo): Promise<Repo>;
  writeAudit(action: Action): Promise<void>;
}

export interface MigrationSummary {
  users: { imported: number; skipped: number };
  repos: { imported: number; skipped: number };
  pushes: { imported: number };
}

export interface MigrateOptions {
  /** Receives human-readable progress lines. Defaults to a no-op. */
  log?: (message: string) => void;
  /** Maximum pushes fetched and written per batch. Defaults to 500. */
  pushBatchSize?: number;
}

/**
 * Copy users, repos and pushes from `source` into the Postgres `destination`.
 *
 * Idempotent and re-runnable: users and repos that already exist (matched by
 * username/email and URL respectively) are skipped, and pushes are upserted by
 * their stable string id. Record `_id`s are intentionally NOT carried over —
 * Postgres assigns fresh UUIDs; push ids (TEXT) are preserved by the upsert.
 */
export const migrate = async (
  source: MigrationSource,
  destination: MigrationDestination,
  options: MigrateOptions = {},
): Promise<MigrationSummary> => {
  const log = options.log ?? (() => undefined);
  const summary: MigrationSummary = {
    users: { imported: 0, skipped: 0 },
    repos: { imported: 0, skipped: 0 },
    pushes: { imported: 0 },
  };

  const users = await source.getUsers();
  log(`Migrating ${users.length} user(s)...`);
  // Postgres lets an SCM login belong to one user only. Legacy stores did not
  // enforce that, and an ambiguous login identifies nobody, so a login held
  // by more than one source user is copied for none of them.
  const holders = new Map<string, number>();
  const pairKey = (provider: string, login: string) => `${provider}\u0000${login}`;
  for (const user of users) {
    for (const [provider, logins] of Object.entries(normaliseScmIdentities(user.scmIdentities))) {
      for (const login of logins) {
        holders.set(pairKey(provider, login), (holders.get(pairKey(provider, login)) ?? 0) + 1);
      }
    }
  }
  for (const user of users) {
    const existing =
      (await destination.findUser(user.username)) ||
      (user.email ? await destination.findUserByEmail(user.email) : null);
    if (existing) {
      summary.users.skipped++;
      continue;
    }
    // Legacy documents can lack optional fields the writers dereference:
    // users synced from AD may have no email (the mail attribute is
    // optional) or SCM identities. Preserve legacy gitAccount in the spread
    // so the shared logical migration can resolve unambiguous GitHub handles.
    const scmIdentities: ScmIdentities = {};
    for (const [provider, logins] of Object.entries(normaliseScmIdentities(user.scmIdentities))) {
      const kept: string[] = [];
      for (const login of logins) {
        if ((holders.get(pairKey(provider, login)) ?? 0) > 1) {
          log(`  ${provider} account ${login} is held by more than one user; not linked`);
        } else if (await destination.findUserByScmIdentity(provider, login)) {
          log(`  ${provider} account ${login} is already linked to another user; not linked`);
        } else {
          kept.push(login);
        }
      }
      if (kept.length > 0) scmIdentities[provider] = kept;
    }
    await destination.createUser({
      ...user,
      email: user.email ?? '',
      scmIdentities,
    });
    summary.users.imported++;
  }

  const repos = await source.getRepos();
  log(`Migrating ${repos.length} repo(s)...`);
  for (const repo of repos) {
    if (await destination.getRepoByUrl(repo.url)) {
      summary.repos.skipped++;
      continue;
    }
    await destination.createRepo(repo);
    summary.repos.imported++;
  }

  const batchSize = options.pushBatchSize ?? DEFAULT_PUSH_BATCH_SIZE;
  log('Migrating pushes...');
  for await (const batch of source.getPushBatches(batchSize)) {
    for (const push of batch) {
      await destination.writeAudit(push);
      summary.pushes.imported++;
    }
    log(`  ${summary.pushes.imported} push(es) migrated`);
  }

  return summary;
};
