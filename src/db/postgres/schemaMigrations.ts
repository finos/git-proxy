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

import { Pool } from 'pg';

/**
 * A single, immutable schema change. Append new migrations with the next
 * `version`; never edit or reorder entries that have already shipped, since
 * deployed databases record which versions they have applied.
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Ordered, append-only list of schema migrations.
 *
 * Version 1 is the initial schema. Because every statement uses
 * `CREATE TABLE/INDEX IF NOT EXISTS`, databases that were already bootstrapped
 * by the pre-migration code adopt the runner transparently: the statements are
 * no-ops and version 1 is simply recorded as applied.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
  CREATE TABLE IF NOT EXISTS users (
    _id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username      TEXT NOT NULL UNIQUE,
    email         TEXT NOT NULL UNIQUE,
    password      TEXT,
    git_account   TEXT NOT NULL,
    admin         BOOLEAN NOT NULL DEFAULT FALSE,
    oidc_id       TEXT UNIQUE,
    display_name  TEXT,
    title         TEXT
  );

  CREATE TABLE IF NOT EXISTS repos (
    _id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project        TEXT NOT NULL DEFAULT '',
    name           TEXT NOT NULL,
    url            TEXT NOT NULL UNIQUE,
    users          JSONB NOT NULL DEFAULT '{"canPush":[],"canAuthorise":[]}'::jsonb,
    date_created   TEXT,
    last_modified  TEXT
  );
  ALTER TABLE repos ADD COLUMN IF NOT EXISTS date_created TEXT;
  ALTER TABLE repos ADD COLUMN IF NOT EXISTS last_modified TEXT;
  CREATE INDEX IF NOT EXISTS repos_name_idx ON repos (name);

  CREATE TABLE IF NOT EXISTS pushes (
    id          TEXT PRIMARY KEY,
    timestamp   BIGINT NOT NULL,
    type        TEXT,
    error       BOOLEAN NOT NULL DEFAULT FALSE,
    blocked     BOOLEAN NOT NULL DEFAULT FALSE,
    allow_push  BOOLEAN NOT NULL DEFAULT FALSE,
    authorised  BOOLEAN NOT NULL DEFAULT FALSE,
    canceled    BOOLEAN NOT NULL DEFAULT FALSE,
    rejected    BOOLEAN NOT NULL DEFAULT FALSE,
    data        JSONB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pushes_timestamp_idx ON pushes (timestamp DESC);
`,
  },
  {
    version: 2,
    name: 'user_public_keys_and_optional_email',
    sql: `
  ALTER TABLE users ADD COLUMN IF NOT EXISTS public_keys JSONB NOT NULL DEFAULT '[]'::jsonb;
  ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key;
  -- Email uniqueness is best-effort, like the mongo/fs backends: a real
  -- address can only be claimed once, but any number of users may have no
  -- email (the AD "mail" attribute is optional, for instance).
  CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique
    ON users (email) WHERE email IS NOT NULL AND email <> '';
`,
  },
  {
    version: 3,
    name: 'migration_bookkeeping',
    sql: `
  -- Bookkeeping for the cross-backend migration framework in src/db/migrations.
  -- That framework records logical migrations by string id through the Sink
  -- hooks; this table is its postgres storage, and is separate from the
  -- schema_migrations table that versions the DDL below.
  CREATE TABLE IF NOT EXISTS migrations (
    id TEXT PRIMARY KEY
  );
`,
  },
  {
    version: 4,
    name: 'repo_users_table',
    sql: `
  CREATE TABLE IF NOT EXISTS repo_users (
    repo_id  UUID NOT NULL REFERENCES repos(_id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    role     TEXT NOT NULL CHECK (role IN ('canPush', 'canAuthorise')),
    PRIMARY KEY (repo_id, username, role)
  );
  CREATE INDEX IF NOT EXISTS repo_users_repo_id_idx ON repo_users (repo_id);

  -- Backfill the normalised table from the existing JSONB permissions. The
  -- legacy repos.users column is dropped in a later migration once the adapter
  -- reads and writes repo_users instead.
  -- Usernames are lowercased to match the runtime writers (addUserToRole and
  -- friends lowercase on insert), so legacy mixed-case entries stay
  -- retrievable; ON CONFLICT collapses any case-only duplicates.
  INSERT INTO repo_users (repo_id, username, role)
  SELECT r._id, lower(elem.username), 'canPush'
    FROM repos r,
         jsonb_array_elements_text(coalesce(r.users->'canPush', '[]'::jsonb)) AS elem(username)
  ON CONFLICT DO NOTHING;

  INSERT INTO repo_users (repo_id, username, role)
  SELECT r._id, lower(elem.username), 'canAuthorise'
    FROM repos r,
         jsonb_array_elements_text(coalesce(r.users->'canAuthorise', '[]'::jsonb)) AS elem(username)
  ON CONFLICT DO NOTHING;
`,
  },
  {
    version: 5,
    name: 'drop_repos_users_jsonb',
    // The repo adapter now reads and writes permissions via repo_users, so the
    // legacy JSONB column (backfilled in migration 4) is no longer used.
    sql: `ALTER TABLE repos DROP COLUMN IF EXISTS users;`,
  },
  {
    version: 6,
    name: 'pushes_hot_path_indexes',
    sql: `
  -- Covering index for the repo activity rollup: the scan becomes index-only
  -- and never detoasts the large push JSONB documents.
  CREATE INDEX IF NOT EXISTS pushes_rollup_idx
    ON pushes ((data->>'url'), timestamp)
    INCLUDE (error, rejected, canceled, authorised, blocked, allow_push)
    WHERE type = 'push';

  -- Matches the default dashboard query for pushes pending review.
  CREATE INDEX IF NOT EXISTS pushes_pending_idx
    ON pushes (timestamp DESC)
    WHERE type = 'push' AND blocked AND NOT error AND NOT authorised AND NOT allow_push;

  -- User profile lookups filter on JSONB expressions; index both predicates.
  CREATE INDEX IF NOT EXISTS pushes_user_email_idx
    ON pushes ((data->>'userEmail'))
    WHERE type = 'push';
  CREATE INDEX IF NOT EXISTS pushes_reviewer_idx
    ON pushes ((lower(data->'attestation'->'reviewer'->>'username')))
    WHERE type = 'push';
`,
  },
  {
    version: 7,
    name: 'session_table',
    // The express-session table, previously created by connect-pg-simple's
    // createTableIfMissing outside the versioned migration list. Owning it
    // here keeps all DDL in one place, so a role without DDL rights can run
    // with autoMigrate off. The definition matches connect-pg-simple's
    // table.sql, and IF NOT EXISTS adopts databases where the store already
    // created it.
    sql: `
  CREATE TABLE IF NOT EXISTS "session" (
    "sid"    varchar NOT NULL COLLATE "default",
    "sess"   json NOT NULL,
    "expire" timestamp(6) NOT NULL,
    CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE
  );
  CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
`,
  },
  {
    version: 8,
    name: 'user_scm_identities_and_password_change',
    sql: `
  ALTER TABLE users ADD COLUMN IF NOT EXISTS scm_identities JSONB NOT NULL DEFAULT '{}'::jsonb;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
  -- Preserve legacy handles for the shared gitAccountToScmIdentities migration,
  -- which excludes ambiguous claims and supports rollback.
  ALTER TABLE users ALTER COLUMN git_account SET DEFAULT '';
  CREATE INDEX IF NOT EXISTS users_scm_identities_idx ON users USING GIN (scm_identities jsonb_path_ops);
`,
  },
  {
    version: 9,
    name: 'repository_activity_summaries',
    sql: `
  CREATE TABLE IF NOT EXISTS push_activity_changes (
    id TEXT PRIMARY KEY,
    revision UUID NOT NULL DEFAULT gen_random_uuid()
  );
  CREATE TABLE IF NOT EXISTS push_activity (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL,
    tab TEXT NOT NULL CHECK (tab IN ('pending', 'approved', 'rejected', 'canceled', 'error')),
    timestamp DOUBLE PRECISION
  );
  CREATE INDEX IF NOT EXISTS push_activity_key_idx
    ON push_activity (key) INCLUDE (tab, timestamp);
  CREATE TABLE IF NOT EXISTS repo_push_activity (
    key TEXT PRIMARY KEY,
    counts JSONB NOT NULL,
    latest_push DOUBLE PRECISION,
    latest_pending DOUBLE PRECISION
  );

  CREATE OR REPLACE FUNCTION mark_push_activity_changed() RETURNS trigger
  LANGUAGE plpgsql AS $$
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      INSERT INTO push_activity_changes (id) VALUES (OLD.id)
      ON CONFLICT (id) DO UPDATE SET revision = EXCLUDED.revision;
    END IF;
    IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id) THEN
      INSERT INTO push_activity_changes (id) VALUES (NEW.id)
      ON CONFLICT (id) DO UPDATE SET revision = EXCLUDED.revision;
    END IF;
    RETURN NULL;
  END;
  $$;
  CREATE TRIGGER pushes_activity_changed
    AFTER INSERT OR UPDATE OR DELETE ON pushes
    FOR EACH ROW EXECUTE FUNCTION mark_push_activity_changed();

  INSERT INTO push_activity_changes (id) SELECT id FROM pushes
  ON CONFLICT (id) DO UPDATE SET revision = EXCLUDED.revision;
`,
  },
  {
    version: 10,
    name: 'user_scm_identities_table',
    sql: `
  -- One row per linked SCM account, so a user can hold several logins on one
  -- provider and the primary key makes a login belong to one user only.
  CREATE TABLE IF NOT EXISTS user_scm_identities (
    user_id   UUID NOT NULL REFERENCES users(_id) ON DELETE CASCADE,
    provider  TEXT NOT NULL,
    login     TEXT NOT NULL,
    linked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, login)
  );
  CREATE INDEX IF NOT EXISTS user_scm_identities_user_id_idx ON user_scm_identities (user_id);

  -- Backfill from the JSONB column, which holds one handle string per
  -- provider. Handles are lowercased and trimmed to match the runtime writers.
  -- A handle held by more than one user identifies nobody, so it is not
  -- copied for any of them (the rule gitAccountToScmIdentities applies).
  -- The users.scm_identities column is kept, but no longer read or written.
  INSERT INTO user_scm_identities (user_id, provider, login)
  SELECT c.user_id, c.provider, c.login
    FROM (
      SELECT u._id AS user_id,
             e.key AS provider,
             lower(btrim(e.value #>> '{}')) AS login,
             count(*) OVER (PARTITION BY e.key, lower(btrim(e.value #>> '{}'))) AS holders
        FROM users u,
             jsonb_each(CASE WHEN jsonb_typeof(u.scm_identities) = 'object'
                             THEN u.scm_identities ELSE '{}'::jsonb END) AS e
       WHERE jsonb_typeof(e.value) = 'string'
    ) c
   WHERE c.holders = 1 AND c.login <> ''
  ON CONFLICT DO NOTHING;
`,
  },
];

const SCHEMA_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version     INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

// Fixed, arbitrary advisory-lock key. Serialises migration runs across
// concurrently starting processes so each migration is applied exactly once.
const MIGRATION_ADVISORY_LOCK_KEY = 4815162342;

/**
 * Apply any not-yet-applied migrations in version order, inside a single
 * transaction guarded by a transaction-scoped advisory lock.
 *
 * Safe to call on every process start: already-applied migrations are skipped,
 * and concurrent callers block on the lock rather than racing. The lock is
 * acquired before the `schema_migrations` table is touched so two processes
 * booting against a brand-new database cannot both seed version 1.
 *
 * NOTE: all pending migrations run in one transaction, so a future statement
 * that cannot run transactionally (e.g. `CREATE INDEX CONCURRENTLY`) will need
 * dedicated handling — not required for the current schema.
 */
export const runMigrations = async (pool: Pool): Promise<void> => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Transaction-scoped lock; auto-released on COMMIT/ROLLBACK.
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    await client.query(SCHEMA_MIGRATIONS_TABLE_SQL);

    const { rows } = await client.query<{ version: number }>(
      'SELECT version FROM schema_migrations',
    );
    const applied = new Set(rows.map((row) => row.version));

    const pending = [...MIGRATIONS]
      .sort((a, b) => a.version - b.version)
      .filter((migration) => !applied.has(migration.version));

    for (const migration of pending) {
      await client.query(migration.sql);
      await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [
        migration.version,
        migration.name,
      ]);
    }

    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // best-effort rollback; the original error is rethrown below
    }
    throw err;
  } finally {
    client.release();
  }
};

/**
 * Verify that every known migration has been applied, without issuing any DDL.
 * Used at startup when `autoMigrate` is disabled: the operator applies
 * migrations out-of-band (`npm run migrate:postgres:schema`, run with
 * DDL-capable credentials) and the runtime role only needs DML rights.
 * Throws a descriptive error naming the pending versions.
 */
export const assertMigrationsCurrent = async (pool: Pool): Promise<void> => {
  // to_regclass returns null when the table does not exist, so a brand-new
  // database is reported as "everything pending" rather than a query error.
  const tableCheck = await pool.query<{ table_oid: string | null }>(
    `SELECT to_regclass('schema_migrations') AS table_oid`,
  );

  const applied = new Set<number>();
  if (tableCheck.rows[0]?.table_oid) {
    const { rows } = await pool.query<{ version: number }>('SELECT version FROM schema_migrations');
    for (const row of rows) {
      applied.add(row.version);
    }
  }

  const pending = MIGRATIONS.filter((migration) => !applied.has(migration.version));
  if (pending.length > 0) {
    const versions = pending.map((m) => `${m.version} (${m.name})`).join(', ');
    throw new Error(
      `postgres schema is out of date and autoMigrate is disabled; pending migrations: ${versions}. ` +
        'Apply them with DDL-capable credentials via `npm run migrate:postgres:schema` ' +
        '(or temporarily enable autoMigrate), then restart.',
    );
  }
};
