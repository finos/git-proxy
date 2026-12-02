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

import { User } from '../types';
import type { PublicKeyRecord, ScmIdentities, UserQuery } from '../types';
import { normaliseScmIdentities, normaliseScmLogin, scmIdentityField } from '../helper';
import {
  DuplicateSSHKeyError,
  ScmIdentityConflictError,
  UserNotFoundError,
} from '../../errors/DatabaseErrors';
import { query, withTransaction } from './helper';
import type { PoolClient } from 'pg';

interface UserRow {
  _id: string;
  username: string;
  email: string | null;
  password: string | null;
  git_account: string;
  scm_identities: ScmIdentities;
  must_change_password: boolean;
  admin: boolean;
  oidc_id: string | null;
  public_keys: PublicKeyRecord[] | null;
  display_name: string | null;
  title: string | null;
}

const rowToUser = (row: UserRow): User => {
  const user = new User(
    row.username,
    row.password ?? '',
    normaliseScmIdentities(row.scm_identities),
    row.email ?? '',
    row.admin,
    row.oidc_id,
    row.public_keys ?? [],
    row._id,
  );
  user.password = row.password;
  user.displayName = row.display_name;
  user.title = row.title;
  user.mustChangePassword = row.must_change_password;
  // Keep the legacy value available to the shared SCM migration and its rollback.
  Object.assign(user, { gitAccount: row.git_account });
  return user;
};

/**
 * A user's SCM identities, built from the `user_scm_identities` table as a
 * `{ provider: [login, ...] }` object with each list in link order. The legacy
 * `users.scm_identities` column is no longer read or written (schema version 10).
 */
const SCM_IDENTITIES_COLUMN = `(
  SELECT coalesce(jsonb_object_agg(g.provider, g.logins), '{}'::jsonb)
    FROM (
      SELECT s.provider, jsonb_agg(s.login ORDER BY s.linked_at, s.login) AS logins
        FROM user_scm_identities s
       WHERE s.user_id = users._id
       GROUP BY s.provider
    ) g
) AS scm_identities`;

const SELECT_COLUMNS = `_id, username, email, password, git_account, ${SCM_IDENTITIES_COLUMN}, must_change_password, admin, oidc_id, public_keys, display_name, title`;

const UNIQUE_VIOLATION = '23505';

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === UNIQUE_VIOLATION;

/**
 * Make the user's links exactly `identities`: rows not in it are deleted, and
 * missing ones are inserted after the kept ones in list order, so a rewrite of
 * the same links changes nothing. A login another user holds violates the
 * primary key and surfaces as `ScmIdentityConflictError`.
 */
const replaceScmIdentities = async (
  client: PoolClient,
  userId: string,
  identities: unknown,
): Promise<void> => {
  const pairs = Object.entries(normaliseScmIdentities(identities)).flatMap(([provider, logins]) =>
    logins.map((login) => [provider, login] as const),
  );
  const providers = pairs.map(([provider]) => provider);
  const logins = pairs.map(([, login]) => login);
  await client.query(
    `DELETE FROM user_scm_identities s
      WHERE s.user_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM unnest($2::text[], $3::text[]) AS t(provider, login)
           WHERE t.provider = s.provider AND t.login = s.login
        )`,
    [userId, providers, logins],
  );
  try {
    // Rows inserted by one statement share now(), so the list position is
    // added in microseconds to keep the link order readable from linked_at.
    await client.query(
      `INSERT INTO user_scm_identities (user_id, provider, login, linked_at)
       SELECT $1, t.provider, t.login, clock_timestamp() + t.ord * interval '1 microsecond'
         FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS t(provider, login, ord)
        WHERE NOT EXISTS (
          SELECT 1 FROM user_scm_identities s
           WHERE s.user_id = $1 AND s.provider = t.provider AND s.login = t.login
        )`,
      [userId, providers, logins],
    );
  } catch (err) {
    if (isUniqueViolation(err)) {
      const detail = String((err as { detail?: string }).detail ?? '');
      // Only the key values: the words around them follow the server's lc_messages.
      const match = /=\(([^,]+), ([^)]+)\)/.exec(detail);
      throw match
        ? new ScmIdentityConflictError(match[1], match[2])
        : new Error('An SCM account in this update is already linked to another user');
    }
    throw err;
  }
};

export const findUser = async (username: string): Promise<User | null> => {
  const result = await query<UserRow>(`SELECT ${SELECT_COLUMNS} FROM users WHERE username = $1`, [
    username.toLowerCase(),
  ]);
  return result.rowCount === 0 ? null : rowToUser(result.rows[0]);
};

export const findUserByEmail = async (email: string): Promise<User | null> => {
  const result = await query<UserRow>(`SELECT ${SELECT_COLUMNS} FROM users WHERE email = $1`, [
    email.toLowerCase(),
  ]);
  return result.rowCount === 0 ? null : rowToUser(result.rows[0]);
};

export const findUserByScmIdentity = async (
  provider: string,
  login: string,
): Promise<User | null> => {
  if (!scmIdentityField(provider)) return null;
  // (provider, login) is the primary key of user_scm_identities, so a handle
  // can never resolve to more than one user here.
  const result = await query<UserRow>(
    `SELECT ${SELECT_COLUMNS} FROM users
      WHERE _id = (SELECT user_id FROM user_scm_identities WHERE provider = $1 AND login = $2)`,
    [provider, normaliseScmLogin(login)],
  );
  return result.rowCount === 0 ? null : rowToUser(result.rows[0]);
};

export const findUserByOIDC = async (oidcId: string): Promise<User | null> => {
  const result = await query<UserRow>(`SELECT ${SELECT_COLUMNS} FROM users WHERE oidc_id = $1`, [
    oidcId,
  ]);
  return result.rowCount === 0 ? null : rowToUser(result.rows[0]);
};

export const getUsers = async (q: Partial<UserQuery> = {}): Promise<User[]> => {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (q.username) {
    values.push(q.username.toLowerCase());
    clauses.push(`username = $${values.length}`);
  }
  if (q.email) {
    values.push(q.email.toLowerCase());
    clauses.push(`email = $${values.length}`);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  // Match mongo's `.project({ password: 0 })` — omit password from list results.
  const result = await query<UserRow>(
    `SELECT _id, username, email, NULL::text AS password, git_account, ${SCM_IDENTITIES_COLUMN}, must_change_password, admin, oidc_id, public_keys, display_name, title
       FROM users ${where}`,
    values,
  );
  return result.rows.map(rowToUser);
};

export const createUser = async (user: User): Promise<void> => {
  await withTransaction(async (client) => {
    const inserted = await client.query<{ _id: string }>(
      `INSERT INTO users (username, email, password, git_account, admin, oidc_id, public_keys, display_name, title, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
       RETURNING _id`,
      [
        user.username.toLowerCase(),
        user.email.toLowerCase(),
        user.password ?? null,
        'gitAccount' in user && typeof user.gitAccount === 'string' ? user.gitAccount : '',
        user.admin,
        user.oidcId ?? null,
        JSON.stringify(user.publicKeys ?? []),
        user.displayName ?? null,
        user.title ?? null,
        user.mustChangePassword ?? false,
      ],
    );
    await replaceScmIdentities(client, inserted.rows[0]._id, user.scmIdentities);
  });
};

export const deleteUser = async (username: string): Promise<void> => {
  await query(`DELETE FROM users WHERE username = $1`, [username.toLowerCase()]);
};

/**
 * Update an existing user, or insert a new one if no matching row exists.
 *
 * Mirrors the mongo adapter's upsert semantics: partial updates are merged
 * onto an existing row (only supplied fields are written), and a missing row
 * is created. Identity is by `_id` when provided, otherwise by `username`.
 */
export const updateUser = async (user: Partial<User>): Promise<void> => {
  const username = user.username?.toLowerCase();
  const email = user.email?.toLowerCase();

  // Track the supplied columns so both branches only ever write the fields
  // the caller patched.
  const columns: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown) => {
    columns.push(column);
    values.push(value);
  };

  if (username !== undefined) set('username', username);
  if (email !== undefined) set('email', email);
  if (user.password !== undefined) set('password', user.password);
  if (user.mustChangePassword !== undefined) set('must_change_password', user.mustChangePassword);
  if (user.admin !== undefined) set('admin', user.admin);
  if (user.oidcId !== undefined) set('oidc_id', user.oidcId);
  if (user.publicKeys !== undefined) set('public_keys', JSON.stringify(user.publicKeys));
  if (user.displayName !== undefined) set('display_name', user.displayName);
  if (user.title !== undefined) set('title', user.title);

  // SCM identities live in their own table, so they do not count as a column.
  const writesIdentities = user.scmIdentities !== undefined;

  // An empty SET list would be a SQL syntax error, so fail loudly rather than
  // let callers (or future handlers copying this builder) hit that.
  if (columns.length === 0 && !writesIdentities) {
    throw new Error('updateUser requires at least one field to update');
  }

  if (!user._id && !username) {
    throw new Error('updateUser requires either _id or username');
  }

  await withTransaction(async (client) => {
    let userId: string | undefined;
    if (columns.length === 0) {
      // Only the identities change, by _id (a username would be a column): find the row.
      const found = await client.query<{ _id: string }>(`SELECT _id FROM users WHERE _id = $1`, [
        user._id,
      ]);
      userId = found.rows[0]?._id;
      if (!userId) throw new UserNotFoundError(user._id ?? '');
    } else if (user._id) {
      const sets = columns.map((column, i) => `${column} = $${i + 1}`);
      values.push(user._id);
      const updated = await client.query<{ _id: string }>(
        `UPDATE users SET ${sets.join(', ')} WHERE _id = $${values.length} RETURNING _id`,
        values,
      );
      userId = updated.rows[0]?._id;
    } else {
      // Upsert by username when no _id is supplied, matching mongo's behaviour.
      // A single atomic statement (rather than UPDATE-then-INSERT) so a
      // concurrent insert of the same username can't drop the update; on
      // conflict only the supplied fields are merged onto the existing row.
      const assignments = columns.map((column) => `${column} = EXCLUDED.${column}`);
      const upserted = await client.query<{ _id: string }>(
        `INSERT INTO users (username, email, password, admin, oidc_id, public_keys, display_name, title, must_change_password)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
         ON CONFLICT (username) DO UPDATE SET ${assignments.join(', ')}
         RETURNING _id`,
        [
          username,
          email ?? null,
          user.password ?? null,
          user.admin ?? false,
          user.oidcId ?? null,
          JSON.stringify(user.publicKeys ?? []),
          user.displayName ?? null,
          user.title ?? null,
          user.mustChangePassword ?? false,
        ],
      );
      userId = upserted.rows[0]?._id;
    }
    if (writesIdentities && userId) {
      await replaceScmIdentities(client, userId, user.scmIdentities);
    }
  });
};

export const addUserScmIdentity = async (
  username: string,
  provider: string,
  login: string,
  replace: boolean,
): Promise<void> => {
  if (!scmIdentityField(provider)) throw new Error(`Invalid SCM provider name '${provider}'`);
  await withTransaction(async (client) => {
    // Lock the user row so concurrent link changes for one user serialise.
    const found = await client.query<{ _id: string }>(
      `SELECT _id FROM users WHERE username = $1 FOR UPDATE`,
      [username.toLowerCase()],
    );
    const userId = found.rows[0]?._id;
    if (!userId) throw new UserNotFoundError(username);

    const owner = await client.query<{ user_id: string }>(
      `SELECT user_id FROM user_scm_identities WHERE provider = $1 AND login = $2`,
      [provider, login],
    );
    const ownerId = owner.rows[0]?.user_id;
    if (ownerId && ownerId !== userId) throw new ScmIdentityConflictError(provider, login);

    if (replace) {
      await client.query(
        `DELETE FROM user_scm_identities WHERE user_id = $1 AND provider = $2 AND login <> $3`,
        [userId, provider, login],
      );
    }
    if (ownerId) return;
    try {
      await client.query(
        `INSERT INTO user_scm_identities (user_id, provider, login, linked_at)
         VALUES ($1, $2, $3, clock_timestamp())`,
        [userId, provider, login],
      );
    } catch (err) {
      // Another transaction linked the login between the check and the insert.
      if (isUniqueViolation(err)) throw new ScmIdentityConflictError(provider, login);
      throw err;
    }
  });
};

export const removeUserScmIdentity = async (
  username: string,
  provider: string,
  login: string | null,
): Promise<boolean> => {
  const found = await query<{ _id: string }>(`SELECT _id FROM users WHERE username = $1`, [
    username.toLowerCase(),
  ]);
  const userId = found.rows[0]?._id;
  if (!userId) throw new UserNotFoundError(username);
  const result = await query(
    `DELETE FROM user_scm_identities
      WHERE user_id = $1 AND provider = $2 AND ($3::text IS NULL OR login = $3)`,
    [userId, provider, login],
  );
  return (result.rowCount ?? 0) > 0;
};

export const findUserBySSHKey = async (sshKey: string): Promise<User | null> => {
  // JSONB containment: matches any element of public_keys with this exact key,
  // equivalent to mongo's `{ 'publicKeys.key': sshKey }`.
  const result = await query<UserRow>(
    `SELECT ${SELECT_COLUMNS} FROM users WHERE public_keys @> $1::jsonb`,
    [JSON.stringify([{ key: sshKey }])],
  );
  return result.rowCount === 0 ? null : rowToUser(result.rows[0]);
};

export const addPublicKey = async (username: string, publicKey: PublicKeyRecord): Promise<void> => {
  await withTransaction(async (client) => {
    // Key uniqueness spans elements of a JSONB array, which no unique
    // constraint can enforce, so concurrent adds of the same key are
    // serialised on a transaction-scoped advisory lock derived from the key
    // text: the loser waits here and then sees the winner's row in the
    // duplicate check below.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [publicKey.key]);

    const existing = await client.query<UserRow>(
      `SELECT ${SELECT_COLUMNS} FROM users WHERE public_keys @> $1::jsonb`,
      [JSON.stringify([{ key: publicKey.key }])],
    );
    const existingUser = existing.rowCount === 0 ? null : rowToUser(existing.rows[0]);
    if (existingUser && existingUser.username.toLowerCase() !== username.toLowerCase()) {
      throw new DuplicateSSHKeyError(existingUser.username);
    }

    // Lock the target row so a concurrent add of a different key for the same
    // user cannot interleave with the duplicate-fingerprint check.
    const found = await client.query<UserRow>(
      `SELECT ${SELECT_COLUMNS} FROM users WHERE username = $1 FOR UPDATE`,
      [username.toLowerCase()],
    );
    if (found.rowCount === 0) {
      throw new Error('User not found');
    }
    const user = rowToUser(found.rows[0]);

    const keyExists = user.publicKeys?.some(
      (k) => k.key === publicKey.key || (k.fingerprint && k.fingerprint === publicKey.fingerprint),
    );
    if (keyExists) {
      throw new Error('SSH key already exists');
    }

    await client.query(
      `UPDATE users SET public_keys = public_keys || $2::jsonb WHERE username = $1`,
      [username.toLowerCase(), JSON.stringify([publicKey])],
    );
  });
};

export const removePublicKey = async (username: string, fingerprint: string): Promise<void> => {
  // Filter the matching key out of the JSONB array; like mongo's `$pull`, this
  // is a no-op when the user or fingerprint does not exist.
  await query(
    `UPDATE users
        SET public_keys = coalesce(
          (
            SELECT jsonb_agg(k)
              FROM jsonb_array_elements(public_keys) AS k
             WHERE (k->>'fingerprint') IS DISTINCT FROM $2
          ),
          '[]'::jsonb
        )
      WHERE username = $1`,
    [username.toLowerCase(), fingerprint],
  );
};

export const getPublicKeys = async (username: string): Promise<PublicKeyRecord[]> => {
  const user = await findUser(username);
  if (!user) {
    throw new Error('User not found');
  }
  return user.publicKeys || [];
};
