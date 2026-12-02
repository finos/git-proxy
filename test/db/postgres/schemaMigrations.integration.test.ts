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

import { describe, it, expect } from 'vitest';
import { Pool } from 'pg';
import * as postgres from '../../../src/db/postgres';
import { runMigrations as applyLogicalMigrations } from '../../../src/db/migrations';
import { gitAccountToScmIdentities } from '../../../src/db/migrations/gitAccountToScmIdentities';
import { scmIdentitiesToLists } from '../../../src/db/migrations/scmIdentitiesToLists';

import { connect, query, resetConnection } from '../../../src/db/postgres/helper';
import {
  assertMigrationsCurrent,
  MIGRATIONS,
  runMigrations,
} from '../../../src/db/postgres/schemaMigrations';

const shouldRunPostgresTests = process.env.RUN_POSTGRES_TESTS === 'true';

// Mirrors the default in test/vitest.integration.postgres.config.ts. Used only by the
// backfill test below, which needs a raw pool to stage a pre-repo_users database.
const getConnectionString = () =>
  process.env.GIT_PROXY_POSTGRES_CONNECTION_STRING ||
  'postgresql://postgres:postgres@localhost:5432/git_proxy_test';

const migration = (version: number) => {
  const entry = MIGRATIONS.find((m) => m.version === version);
  if (!entry) throw new Error(`migration ${version} not found`);
  return entry;
};

// Every shipped version, in order — the expected schema_migrations content
// after a full run, without hardcoding the list length in each test.
const ALL_VERSIONS = MIGRATIONS.map((m) => m.version).sort((a, b) => a - b);

// Drop everything so the next `connect()` exercises the migration runner from a
// genuinely empty database. The initial `query` self-bootstraps the schema; the
// DROP then clears it, and `resetConnection` releases the once-per-process latch
// so the following `connect()` re-runs migrations.
const resetToEmptyDatabase = async () => {
  await query(
    'DROP TABLE IF EXISTS schema_migrations, repo_users, user_scm_identities, pushes, repos, users CASCADE',
  );
  await resetConnection();
};

describe.runIf(shouldRunPostgresTests)('PostgreSQL Schema Migration Integration Tests', () => {
  it('upgrades version 7 users and migrates only unambiguous legacy identities', async () => {
    const pool = new Pool({ connectionString: getConnectionString() });
    try {
      await pool.query(
        'DROP TABLE IF EXISTS schema_migrations, migrations, repo_users, user_scm_identities, pushes, repos, users CASCADE',
      );
      await pool.query(
        'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)',
      );
      for (const entry of MIGRATIONS.filter((m) => m.version <= 7)) {
        await pool.query(entry.sql);
        await pool.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
          entry.version,
          entry.name,
        ]);
      }
      for (const [username, handle] of [
        ['alice', ' Alice-Git '],
        ['bob', 'Shared'],
        ['carol', 'shared'],
        ['seed', 'none'],
      ]) {
        await pool.query('INSERT INTO users (username, git_account) VALUES ($1, $2)', [
          username,
          handle,
        ]);
      }

      await runMigrations(pool);
      await applyLogicalMigrations(postgres, [gitAccountToScmIdentities]);

      expect(await postgres.findUserByScmIdentity('github', 'alice-git')).toMatchObject({
        username: 'alice',
        scmIdentities: { github: ['alice-git'] },
        mustChangePassword: false,
      });
      expect(await postgres.findUserByScmIdentity('github', 'shared')).toBeNull();
      expect(await postgres.findUserByScmIdentity('github', 'none')).toBeNull();
      expect(await postgres.getAppliedMigrations()).toContain(gitAccountToScmIdentities.id);
      expect(await postgres.findUser('alice')).toHaveProperty('gitAccount', ' Alice-Git ');

      await gitAccountToScmIdentities.down(postgres);
      expect((await postgres.findUser('alice'))?.scmIdentities).toEqual({});
      await gitAccountToScmIdentities.up(postgres);
      expect((await postgres.findUser('alice'))?.scmIdentities).toEqual({ github: ['alice-git'] });
    } finally {
      await pool.end();
    }
  });

  it('upgrades version 9 users into user_scm_identities, skipping ambiguous handles', async () => {
    const pool = new Pool({ connectionString: getConnectionString() });
    try {
      await pool.query(
        `DROP TABLE IF EXISTS schema_migrations, migrations, push_activity_changes, push_activity,
           repo_push_activity, repo_users, user_scm_identities, pushes, repos, users CASCADE`,
      );
      await pool.query(
        'CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)',
      );
      for (const entry of MIGRATIONS.filter((m) => m.version <= 9)) {
        await pool.query(entry.sql);
        await pool.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
          entry.version,
          entry.name,
        ]);
      }
      for (const [username, identities] of [
        ['alice', { github: ' Alice-Git ', gitlab: 'alice-lab' }],
        ['bob', { github: 'Shared' }],
        ['carol', { github: 'shared', gitea: 'carol' }],
        ['dave', { github: ['not-a-string'], gitlab: '  ' }],
        ['erin', {}],
      ] as const) {
        await pool.query('INSERT INTO users (username, scm_identities) VALUES ($1, $2::jsonb)', [
          username,
          JSON.stringify(identities),
        ]);
      }

      await runMigrations(pool);

      const rows = await pool.query<{ username: string; provider: string; login: string }>(
        `SELECT u.username, s.provider, s.login
           FROM user_scm_identities s JOIN users u ON u._id = s.user_id
          ORDER BY u.username, s.provider`,
      );
      expect(rows.rows).toEqual([
        { username: 'alice', provider: 'github', login: 'alice-git' },
        { username: 'alice', provider: 'gitlab', login: 'alice-lab' },
        { username: 'carol', provider: 'gitea', login: 'carol' },
      ]);
      expect((await postgres.findUser('alice'))?.scmIdentities).toEqual({
        github: ['alice-git'],
        gitlab: ['alice-lab'],
      });
      expect(await postgres.findUserByScmIdentity('github', 'shared')).toBeNull();
      expect((await postgres.findUser('dave'))?.scmIdentities).toEqual({});

      // The legacy column is kept but no longer written.
      await postgres.addUserScmIdentity('erin', 'github', 'erin', false);
      const legacy = await pool.query<{ scm_identities: unknown }>(
        `SELECT scm_identities FROM users WHERE username = 'erin'`,
      );
      expect(legacy.rows[0].scm_identities).toEqual({});

      // The shared list migration leaves postgres rows as they are; its down
      // keeps the first login per provider.
      await postgres.addUserScmIdentity('alice', 'github', 'alice-work', false);
      const before = await pool.query(
        `SELECT provider, login, linked_at FROM user_scm_identities ORDER BY provider, login`,
      );
      await scmIdentitiesToLists.up(postgres);
      const after = await pool.query(
        `SELECT provider, login, linked_at FROM user_scm_identities ORDER BY provider, login`,
      );
      expect(after.rows).toEqual(before.rows);
      expect((await postgres.findUser('alice'))?.scmIdentities).toEqual({
        github: ['alice-git', 'alice-work'],
        gitlab: ['alice-lab'],
      });

      await scmIdentitiesToLists.down!(postgres);
      expect((await postgres.findUser('alice'))?.scmIdentities).toEqual({
        github: ['alice-git'],
        gitlab: ['alice-lab'],
      });
    } finally {
      await pool.end();
    }
  });

  it('creates schema_migrations and the app tables and records version 1', async () => {
    await resetToEmptyDatabase();

    // First pool acquisition triggers the migration runner.
    await connect();

    const versions = await query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version',
    );
    expect(versions.rows.map((row) => row.version)).toEqual(ALL_VERSIONS);

    const tables = await query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
        WHERE schemaname = 'public' AND tablename IN ('users', 'repos', 'pushes', 'repo_users')`,
    );
    expect(tables.rows.map((row) => row.tablename).sort()).toEqual([
      'pushes',
      'repo_users',
      'repos',
      'users',
    ]);
  });

  it('upgrades the users table to the version 2 shape on a fresh database', async () => {
    await resetToEmptyDatabase();
    await connect();

    const emailColumn = await query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'email'`,
    );
    expect(emailColumn.rows[0].is_nullable).toBe('YES');

    const publicKeysColumn = await query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'public_keys'`,
    );
    expect(publicKeysColumn.rows[0].data_type).toBe('jsonb');
  });

  it('creates the connect-pg-simple session table via the migration list', async () => {
    await resetToEmptyDatabase();
    await connect();

    const table = await query(
      `SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'session'`,
    );
    expect(table.rowCount).toBe(1);
  });

  it('assertMigrationsCurrent fails on an empty database and passes after migrating', async () => {
    const pool = new Pool({ connectionString: getConnectionString() });
    try {
      await resetToEmptyDatabase();
      await expect(assertMigrationsCurrent(pool)).rejects.toThrow(/pending migrations/);

      // connect() runs every migration; the verification then finds nothing pending.
      await connect();
      await expect(assertMigrationsCurrent(pool)).resolves.toBeUndefined();
    } finally {
      await pool.end();
    }
  });

  it('is idempotent — re-running migrations does not duplicate the version row', async () => {
    await connect();
    await resetConnection();
    await connect();

    const versions = await query<{ version: number }>('SELECT version FROM schema_migrations');
    expect(versions.rows.map((row) => row.version)).toEqual(ALL_VERSIONS);
  });

  it('backfills existing JSONB repo permissions into repo_users (single, multi, same user in both roles)', async () => {
    // A raw pool lets us stage the pre-repo_users state: apply v1+v2 by hand and
    // record them as applied so `repos` still carries the legacy `users` JSONB
    // column, then seed data, then let the runner apply only v3 (create +
    // backfill) and v4 (drop column). Going through `connect()` instead would run
    // every migration up front and drop the column before we could seed it.
    const pool = new Pool({ connectionString: getConnectionString() });
    try {
      await pool.query(
        'DROP TABLE IF EXISTS schema_migrations, repo_users, user_scm_identities, pushes, repos, users CASCADE',
      );
      await pool.query(`
        CREATE TABLE schema_migrations (
          version     INTEGER PRIMARY KEY,
          name        TEXT NOT NULL,
          applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      for (const version of [1, 2]) {
        const m = migration(version);
        await pool.query(m.sql);
        await pool.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
          m.version,
          m.name,
        ]);
      }

      // Seed legacy repos carrying populated JSONB permissions.
      const seed = async (name: string, users: { canPush: string[]; canAuthorise: string[] }) =>
        (
          await pool.query<{ _id: string }>(
            'INSERT INTO repos (name, url, users) VALUES ($1, $2, $3::jsonb) RETURNING _id',
            [name, `https://example.com/${name}.git`, JSON.stringify(users)],
          )
        ).rows[0]._id;

      const single = await seed('single', { canPush: ['alice'], canAuthorise: ['bob'] });
      const multi = await seed('multi', { canPush: ['amy', 'cara'], canAuthorise: ['dan'] });
      const both = await seed('both', { canPush: ['eve'], canAuthorise: ['eve'] });
      // Legacy entries can be mixed case; the runtime writers lowercase, so the
      // backfill must too or these users become unretrievable.
      const mixed = await seed('mixed', { canPush: ['Alice'], canAuthorise: ['ALICE', 'alice'] });
      const empty = await seed('empty', { canPush: [], canAuthorise: [] });

      // Apply the remaining migrations: v3 creates repo_users + backfills, v4
      // drops the legacy column. The runner skips the already-recorded v1/v2.
      await runMigrations(pool);

      const versions = await pool.query<{ version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(versions.rows.map((r) => r.version)).toEqual(ALL_VERSIONS);

      // The legacy JSONB column is gone, dropped by v4.
      const usersCol = await pool.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'repos' AND column_name = 'users'`,
      );
      expect(usersCol.rowCount).toBe(0);

      // Every JSONB entry was backfilled, one row per (repo, user, role).
      const permsOf = async (id: string) =>
        (
          await pool.query<{ username: string; role: string }>(
            'SELECT username, role FROM repo_users WHERE repo_id = $1 ORDER BY role, username',
            [id],
          )
        ).rows;

      expect(await permsOf(single)).toEqual([
        { username: 'bob', role: 'canAuthorise' },
        { username: 'alice', role: 'canPush' },
      ]);
      expect(await permsOf(multi)).toEqual([
        { username: 'dan', role: 'canAuthorise' },
        { username: 'amy', role: 'canPush' },
        { username: 'cara', role: 'canPush' },
      ]);
      // A user listed in both roles becomes two PK-distinct rows.
      expect(await permsOf(both)).toEqual([
        { username: 'eve', role: 'canAuthorise' },
        { username: 'eve', role: 'canPush' },
      ]);

      // Mixed-case entries are lowercased and case-only duplicates collapse.
      expect(await permsOf(mixed)).toEqual([
        { username: 'alice', role: 'canAuthorise' },
        { username: 'alice', role: 'canPush' },
      ]);
      // A repo with no permissions backfills nothing.
      expect(await permsOf(empty)).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});
