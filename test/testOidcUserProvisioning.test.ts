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

import { afterEach, describe, expect, it } from 'vitest';
import type { UserInfoResponse } from 'openid-client';

import * as db from '../src/db';
import { handleUserAuthentication } from '../src/service/passport/oidc';
import type { User } from '../src/db/types';

type AuthResult = { err: unknown; user?: Partial<User> | null };

const authenticate = (
  userInfo: Partial<UserInfoResponse> & { sub: string },
  isAdmin?: boolean,
): Promise<AuthResult> =>
  new Promise((resolve) => {
    handleUserAuthentication(
      { email_verified: true, ...userInfo } as UserInfoResponse,
      (err, user) => {
        resolve({ err, user });
      },
      isAdmin,
    );
  });

describe('OIDC user provisioning against the database', () => {
  const createdUsernames = new Set<string>();

  const track = (username: string) => {
    createdUsernames.add(username.toLowerCase());
    return username;
  };

  afterEach(async () => {
    for (const username of createdUsernames) {
      await db.deleteUser(username);
    }
    createdUsernames.clear();
  });

  it('persists oidcId on first sign-in so the same account is found next time', async () => {
    const email = 'oidc-first@example.com';
    track('oidc-first');

    const first = await authenticate({ sub: 'sub-first-login', email });
    expect(first.err).toBeNull();
    expect(first.user).toEqual(
      expect.objectContaining({
        username: 'oidc-first',
        email,
        oidcId: 'sub-first-login',
      }),
    );

    const stored = await db.findUser('oidc-first');
    expect(stored?.oidcId).toBe('sub-first-login');
    expect(stored?.password).toBeNull();

    const byOidc = await db.findUserByOIDC('sub-first-login');
    expect(byOidc?.username).toBe('oidc-first');

    const second = await authenticate({ sub: 'sub-first-login', email });
    expect(second.err).toBeNull();
    expect(second.user?.username).toBe('oidc-first');

    const users = await db.getUsers({ email });
    expect(users).toHaveLength(1);
  });

  it('creates a user from an emails array and stores the OIDC subject', async () => {
    track('oidc-array');

    const result = await authenticate({
      sub: 'sub-array',
      emails: [{ value: 'oidc-array@example.com' }],
    });

    expect(result.err).toBeNull();
    expect((await db.findUserByOIDC('sub-array'))?.username).toBe('oidc-array');
  });

  it('links a pre-existing local account on an exact e-mail match', async () => {
    track('legacy-jane');
    await db.createUser('legacy-jane', 'local-password', 'jane.doe@example.com', true);

    const before = await db.findUser('legacy-jane');
    expect(before?.oidcId).toBeFalsy();
    const passwordHash = before?.password;

    const result = await authenticate({
      sub: 'sub-legacy-jane',
      email: 'jane.doe@example.com',
    });

    expect(result.err).toBeNull();
    expect(result.user).toEqual(
      expect.objectContaining({
        username: 'legacy-jane',
        email: 'jane.doe@example.com',
        admin: true,
        oidcId: 'sub-legacy-jane',
      }),
    );

    const linked = await db.findUser('legacy-jane');
    expect(linked?.oidcId).toBe('sub-legacy-jane');
    expect(linked?.admin).toBe(true);
    expect(linked?.password).toBe(passwordHash);
    expect(await db.findUser('jane.doe')).toBeNull();
    expect((await db.findUserByOIDC('sub-legacy-jane'))?.username).toBe('legacy-jane');

    const second = await authenticate({
      sub: 'sub-legacy-jane',
      email: 'jane.doe@example.com',
    });
    expect(second.err).toBeNull();
    expect(second.user?.username).toBe('legacy-jane');
  });

  it('links when the IdP e-mail differs only by case', async () => {
    track('case-user');
    await db.createUser('case-user', 'local-password', 'Case.User@Example.COM', false);

    const result = await authenticate({
      sub: 'sub-case',
      email: 'CASE.USER@EXAMPLE.COM',
    });

    expect(result.err).toBeNull();
    expect(result.user?.username).toBe('case-user');
    expect((await db.findUser('case-user'))?.oidcId).toBe('sub-case');
  });

  it('links using an e-mail from the emails array', async () => {
    track('legacy-array');
    await db.createUser('legacy-array', 'local-password', 'legacy-array@example.com', false);

    const result = await authenticate({
      sub: 'sub-legacy-array',
      emails: [{ value: 'legacy-array@example.com' }],
    });

    expect(result.err).toBeNull();
    expect((await db.findUser('legacy-array'))?.oidcId).toBe('sub-legacy-array');
  });

  it('does not let a matching local-part take over an account with a different e-mail', async () => {
    track('oidc-admin');
    await db.createUser('oidc-admin', 'admin-password', 'oidc-admin@place.com', true);

    const before = await db.findUser('oidc-admin');
    const result = await authenticate({
      sub: 'sub-attacker',
      email: 'oidc-admin@evil.example',
    });

    expect(result.err).toBeInstanceOf(Error);
    expect((result.err as Error).message).toMatch(
      /Username oidc-admin is already taken by another account/,
    );
    expect(result.user).toBeUndefined();

    const after = await db.findUser('oidc-admin');
    expect(after?.email).toBe('oidc-admin@place.com');
    expect(after?.oidcId).toBeFalsy();
    expect(after?.password).toBe(before?.password);
    expect(after?.admin).toBe(true);
    expect(await db.findUserByEmail('oidc-admin@evil.example')).toBeNull();
    expect(await db.findUserByOIDC('sub-attacker')).toBeNull();
  });

  it('fails closed when the derived username is taken even if the stored username case differs', async () => {
    track('taken-name');
    await db.createUser('Taken-Name', 'local-password', 'owner@example.com', false);

    const result = await authenticate({
      sub: 'sub-taken',
      email: 'taken-name@other.example',
    });

    expect(result.err).toBeInstanceOf(Error);
    expect((result.err as Error).message).toMatch(/already taken by another account/);
    expect((await db.findUser('taken-name'))?.email).toBe('owner@example.com');
    expect((await db.findUser('taken-name'))?.oidcId).toBeFalsy();
    expect(await db.findUserByEmail('taken-name@other.example')).toBeNull();
  });

  it('links the e-mail owner even when another account already holds the derived username', async () => {
    track('jane');
    track('jane.doe');
    await db.createUser('jane', 'jane-password', 'jane.doe@example.com', false);
    await db.createUser('jane.doe', 'other-password', 'someone-else@example.com', false);

    const result = await authenticate({
      sub: 'sub-jane-owner',
      email: 'jane.doe@example.com',
    });

    expect(result.err).toBeNull();
    expect(result.user?.username).toBe('jane');
    expect((await db.findUser('jane'))?.oidcId).toBe('sub-jane-owner');
    expect((await db.findUser('jane.doe'))?.oidcId).toBeFalsy();
    expect((await db.findUser('jane.doe'))?.email).toBe('someone-else@example.com');
  });

  it('refuses to re-link an account that already has a different OIDC subject', async () => {
    track('relink-user');
    await db.createUser('relink-user', '', 'relink-user@example.com', false, 'old-subject');

    const result = await authenticate({
      sub: 'new-subject',
      email: 'relink-user@example.com',
    });

    expect(result.err).toBeInstanceOf(Error);
    expect((result.err as Error).message).toMatch(/already linked to another OIDC identity/);
    expect(result.user).toBeUndefined();
    expect((await db.findUser('relink-user'))?.oidcId).toBe('old-subject');
    expect(await db.findUserByOIDC('new-subject')).toBeNull();
  });

  it('does not link an existing account when the e-mail is unverified', async () => {
    track('unverified-admin');
    await db.createUser('unverified-admin', 'local-password', 'unverified@example.com', true);

    const result = await authenticate({
      sub: 'sub-unverified',
      email: 'unverified@example.com',
      email_verified: false,
    });

    expect(result.err).toBeInstanceOf(Error);
    expect((result.err as Error).message).toMatch(/not verified by the OIDC provider/);
    expect(result.user).toBeUndefined();
    expect((await db.findUser('unverified-admin'))?.oidcId).toBeFalsy();
    expect(await db.findUserByOIDC('sub-unverified')).toBeNull();
  });

  it('returns the already linked account when the OIDC subject is known', async () => {
    track('known-oidc');
    await db.createUser('known-oidc', '', 'known-oidc@example.com', false, 'known-subject');

    const result = await authenticate({
      sub: 'known-subject',
      email: 'changed-email@example.com',
    });

    expect(result.err).toBeNull();
    expect(result.user?.username).toBe('known-oidc');
    expect((await db.findUser('known-oidc'))?.email).toBe('known-oidc@example.com');
    expect(await db.findUserByEmail('changed-email@example.com')).toBeNull();
  });

  it('rejects a first sign-in that has no e-mail and creates no account', async () => {
    const result = await authenticate({ sub: 'sub-no-email' });

    expect(result.err).toBeInstanceOf(Error);
    expect((result.err as Error).message).toMatch(/No email/);
    expect(await db.findUserByOIDC('sub-no-email')).toBeNull();
  });

  it('creates a first-time OIDC user as admin when adminGroup matches', async () => {
    track('oidc-admin-new');

    const result = await authenticate(
      { sub: 'sub-admin-new', email: 'oidc-admin-new@example.com' },
      true,
    );

    expect(result.err).toBeNull();
    expect(result.user?.admin).toBe(true);
    expect((await db.findUser('oidc-admin-new'))?.admin).toBe(true);
  });

  it('syncs admin from adminGroup on a later sign-in', async () => {
    track('oidc-sync');
    await db.createUser('oidc-sync', '', 'oidc-sync@example.com', false, 'sub-sync');

    const promoted = await authenticate({ sub: 'sub-sync', email: 'oidc-sync@example.com' }, true);
    expect(promoted.err).toBeNull();
    expect(promoted.user?.admin).toBe(true);
    expect((await db.findUser('oidc-sync'))?.admin).toBe(true);

    const demoted = await authenticate({ sub: 'sub-sync', email: 'oidc-sync@example.com' }, false);
    expect(demoted.err).toBeNull();
    expect(demoted.user?.admin).toBe(false);
    expect((await db.findUser('oidc-sync'))?.admin).toBe(false);
  });
});
