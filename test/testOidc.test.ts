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

import { PassportStatic } from 'passport';
import { describe, it, beforeEach, afterEach, expect, vi, type Mock } from 'vitest';
import type { UserInfoResponse } from 'openid-client';

import { safelyExtractEmail, getUsername, checkAdminStatus } from '../src/service/passport/oidc';

describe('OIDC auth method', () => {
  let dbStub: any;
  let passportStub: any;
  let configure: (passport: PassportStatic) => Promise<PassportStatic>;
  let handleUserAuthentication: (
    userInfo: UserInfoResponse,
    done: (err: unknown, user?: unknown) => void,
    isAdmin?: boolean,
  ) => Promise<void>;
  let discoveryStub: Mock;
  let fetchUserInfoStub: Mock;
  let configJson: string;
  let verify: (tokenSet: unknown, done: (err: unknown, user?: unknown) => void) => Promise<void>;

  const newConfig = JSON.stringify({
    authentication: [
      {
        type: 'openidconnect',
        enabled: true,
        oidcConfig: {
          issuer: 'https://fake-issuer.com',
          clientID: 'test-client-id',
          clientSecret: 'test-client-secret',
          callbackURL: 'https://example.com/callback',
          scope: 'openid profile email',
        },
      },
    ],
  });

  beforeEach(async () => {
    configJson = newConfig;
    dbStub = {
      findUserByOIDC: vi.fn().mockResolvedValue(null),
      findUserByEmail: vi.fn().mockResolvedValue(null),
      findUser: vi.fn().mockResolvedValue(null),
      createUser: vi.fn().mockResolvedValue(undefined),
      updateUser: vi.fn().mockResolvedValue(undefined),
    };

    passportStub = {
      use: vi.fn(),
      serializeUser: vi.fn(),
      deserializeUser: vi.fn(),
    };

    discoveryStub = vi.fn().mockResolvedValue({ some: 'config' });
    fetchUserInfoStub = vi.fn();

    const strategyCtorStub = function (_options: unknown, verifyFn: typeof verify) {
      verify = verifyFn;
      return {
        name: 'openidconnect',
        currentUrl: vi.fn().mockReturnValue({}),
      };
    };

    // First mock the dependencies
    vi.resetModules();
    vi.doMock('../src/config', async () => {
      const actual = await vi.importActual<typeof import('../src/config')>('../src/config');
      return {
        ...actual,
        initUserConfig: vi.fn(),
        // Resolve the client secret with the same precedence as the real resolver but
        // reading process.env live, so the env-override test is not affected by when
        // serverConfig captured the environment at module load.
        getOIDCClientSecret: (oidcConfig: { clientSecret?: string }) =>
          process.env.GIT_PROXY_OIDC_CLIENT_SECRET || oidcConfig.clientSecret,
      };
    });
    vi.doMock('fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('fs')>();
      return {
        ...actual,
        existsSync: vi.fn().mockReturnValue(true),
        readFileSync: vi.fn(() => configJson),
      };
    });
    vi.doMock('../src/db', () => dbStub);
    vi.doMock('../../config', async () => {
      const actual = await vi.importActual('../src/config');
      return actual;
    });
    vi.doMock('openid-client', () => ({
      discovery: discoveryStub,
      fetchUserInfo: fetchUserInfoStub,
    }));
    vi.doMock('openid-client/passport', () => ({
      Strategy: strategyCtorStub,
    }));

    // then import fresh OIDC module with mocks applied
    const oidcModule = await import('../src/service/passport/oidc');
    configure = oidcModule.configure;
    handleUserAuthentication = oidcModule.handleUserAuthentication;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should configure passport with OIDC strategy', async () => {
    await configure(passportStub);

    expect(discoveryStub).toHaveBeenCalledOnce();
    expect(passportStub.use).toHaveBeenCalledOnce();
    expect(passportStub.serializeUser).toHaveBeenCalledOnce();
    expect(passportStub.deserializeUser).toHaveBeenCalledOnce();
  });

  it('should use the config file client secret when GIT_PROXY_OIDC_CLIENT_SECRET is not set', async () => {
    delete process.env.GIT_PROXY_OIDC_CLIENT_SECRET;
    vi.resetModules();
    const oidcModule = await import('../src/service/passport/oidc');
    await oidcModule.configure(passportStub);

    // discovery is called as discovery(server, clientID, clientSecret)
    expect(discoveryStub).toHaveBeenCalledOnce();
    expect(discoveryStub.mock.calls[0][2]).toBe('test-client-secret');
  });

  it('should prefer GIT_PROXY_OIDC_CLIENT_SECRET over the config file client secret', async () => {
    process.env.GIT_PROXY_OIDC_CLIENT_SECRET = 'secret-from-env';
    try {
      vi.resetModules();
      const oidcModule = await import('../src/service/passport/oidc');
      await oidcModule.configure(passportStub);

      expect(discoveryStub).toHaveBeenCalledOnce();
      expect(discoveryStub.mock.calls[0][2]).toBe('secret-from-env');
    } finally {
      delete process.env.GIT_PROXY_OIDC_CLIENT_SECRET;
    }
  });

  it('should authenticate an existing user', async () => {
    dbStub.findUserByOIDC.mockResolvedValue({
      username: 'test-user',
      email: 'user123@test.com',
      oidcId: 'user123',
    });

    const done = vi.fn();
    await handleUserAuthentication({ sub: 'user123', email: 'user123@test.com' }, done);

    expect(dbStub.findUserByOIDC).toHaveBeenCalledWith('user123');
    expect(dbStub.findUserByEmail).not.toHaveBeenCalled();
    expect(dbStub.createUser).not.toHaveBeenCalled();
    expect(dbStub.updateUser).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ username: 'test-user' }));
  });

  it('should handle discovery errors', async () => {
    discoveryStub.mockRejectedValue(new Error('discovery failed'));

    await expect(configure(passportStub)).rejects.toThrow(/discovery failed/);
  });

  it('should fail if no email in new user profile', async () => {
    const done = vi.fn();
    await handleUserAuthentication({ sub: 'sub-no-email' }, done);

    const [err, user] = done.mock.calls[0];
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/No email/);
    expect(user).toBeUndefined();
    expect(dbStub.findUserByEmail).not.toHaveBeenCalled();
    expect(dbStub.createUser).not.toHaveBeenCalled();
  });

  describe('handleUserAuthentication provisioning', () => {
    it('creates a new user with the OIDC subject when no account matches', async () => {
      const done = vi.fn();
      await handleUserAuthentication(
        { sub: 'sub-new', email: 'newbie@example.com', email_verified: true } as UserInfoResponse,
        done,
      );

      expect(dbStub.findUserByEmail).toHaveBeenCalledWith('newbie@example.com');
      expect(dbStub.findUser).toHaveBeenCalledWith('newbie');
      expect(dbStub.createUser).toHaveBeenCalledWith(
        'newbie',
        '',
        'newbie@example.com',
        false,
        'sub-new',
      );
      expect(dbStub.updateUser).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({
          username: 'newbie',
          email: 'newbie@example.com',
          oidcId: 'sub-new',
        }),
      );
    });

    it('creates a new user from an emails array when email is absent', async () => {
      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-emails',
          emails: [{ value: 'from-array@example.com' }],
          email_verified: true,
        } as UserInfoResponse,
        done,
      );

      expect(dbStub.createUser).toHaveBeenCalledWith(
        'from-array',
        '',
        'from-array@example.com',
        false,
        'sub-emails',
      );
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'from-array', oidcId: 'sub-emails' }),
      );
    });

    it('links an existing account only when the e-mail matches exactly', async () => {
      const existingUser = {
        username: 'jane',
        email: 'jane.doe@example.com',
        admin: true,
        oidcId: null,
      };
      dbStub.findUserByEmail.mockResolvedValue(existingUser);

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-jane',
          email: 'jane.doe@example.com',
          email_verified: true,
        } as UserInfoResponse,
        done,
      );

      expect(dbStub.findUserByEmail).toHaveBeenCalledWith('jane.doe@example.com');
      expect(dbStub.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'jane',
          email: 'jane.doe@example.com',
          admin: true,
          oidcId: 'sub-jane',
        }),
      );
      expect(dbStub.findUser).not.toHaveBeenCalled();
      expect(dbStub.createUser).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'jane', oidcId: 'sub-jane', admin: true }),
      );
    });

    it('links using an e-mail from the emails array', async () => {
      dbStub.findUserByEmail.mockResolvedValue({
        username: 'legacy',
        email: 'legacy@example.com',
      });

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-legacy',
          emails: [{ value: 'legacy@example.com' }],
          email_verified: true,
        } as UserInfoResponse,
        done,
      );

      expect(dbStub.findUserByEmail).toHaveBeenCalledWith('legacy@example.com');
      expect(dbStub.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'legacy', oidcId: 'sub-legacy' }),
      );
      expect(dbStub.createUser).not.toHaveBeenCalled();
    });

    it('refuses to re-link an account that already has a different OIDC subject', async () => {
      dbStub.findUserByEmail.mockResolvedValue({
        username: 'relink-me',
        email: 'relink@example.com',
        oidcId: 'old-subject',
      });

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'new-subject',
          email: 'relink@example.com',
          email_verified: true,
        } as UserInfoResponse,
        done,
      );

      const [err, user] = done.mock.calls[0];
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/already linked to another OIDC identity/);
      expect(user).toBeUndefined();
      expect(dbStub.updateUser).not.toHaveBeenCalled();
      expect(dbStub.createUser).not.toHaveBeenCalled();
    });

    it.each([
      ['false', { email_verified: false }],
      ['missing', {}],
    ])('rejects a first sign-in when email_verified is %s', async (_label, claims) => {
      const done = vi.fn();
      await handleUserAuthentication(
        { sub: 'sub-unverified', email: 'jane@example.com', ...claims } as UserInfoResponse,
        done,
      );

      const [err, user] = done.mock.calls[0];
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/not verified by the OIDC provider/);
      expect(user).toBeUndefined();
      expect(dbStub.findUserByEmail).not.toHaveBeenCalled();
      expect(dbStub.updateUser).not.toHaveBeenCalled();
      expect(dbStub.createUser).not.toHaveBeenCalled();
    });

    it('does not link by username when the e-mail belongs to nobody and the local-part is taken', async () => {
      dbStub.findUserByEmail.mockResolvedValue(null);
      dbStub.findUser.mockResolvedValue({
        username: 'admin',
        email: 'admin@place.com',
        admin: true,
      });

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-attacker',
          email: 'admin@evil.example',
          email_verified: true,
        } as UserInfoResponse,
        done,
      );

      expect(dbStub.findUserByEmail).toHaveBeenCalledWith('admin@evil.example');
      expect(dbStub.findUser).toHaveBeenCalledWith('admin');
      expect(dbStub.updateUser).not.toHaveBeenCalled();
      expect(dbStub.createUser).not.toHaveBeenCalled();

      const [err, user] = done.mock.calls[0];
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/Username admin is already taken by another account/);
      expect(user).toBeUndefined();
    });

    it('prefers an e-mail match over a username collision with a different account', async () => {
      dbStub.findUserByEmail.mockResolvedValue({
        username: 'jane',
        email: 'jane.doe@example.com',
      });
      dbStub.findUser.mockResolvedValue({
        username: 'jane.doe',
        email: 'someone-else@example.com',
      });

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-jane-doe',
          email: 'jane.doe@example.com',
          email_verified: true,
        } as UserInfoResponse,
        done,
      );

      expect(dbStub.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'jane', oidcId: 'sub-jane-doe' }),
      );
      expect(dbStub.findUser).not.toHaveBeenCalled();
      expect(dbStub.createUser).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ username: 'jane' }));
    });

    it('returns the OIDC-linked account even if the profile e-mail now matches someone else', async () => {
      dbStub.findUserByOIDC.mockResolvedValue({
        username: 'original',
        email: 'original@example.com',
        oidcId: 'stable-sub',
      });
      dbStub.findUserByEmail.mockResolvedValue({
        username: 'other',
        email: 'other@example.com',
      });

      const done = vi.fn();
      await handleUserAuthentication(
        { sub: 'stable-sub', email: 'other@example.com', email_verified: true } as UserInfoResponse,
        done,
      );

      expect(done).toHaveBeenCalledWith(null, expect.objectContaining({ username: 'original' }));
      expect(dbStub.findUserByEmail).not.toHaveBeenCalled();
      expect(dbStub.updateUser).not.toHaveBeenCalled();
    });

    it('surfaces database errors from createUser', async () => {
      dbStub.createUser.mockRejectedValue(new Error('insert failed'));

      const done = vi.fn();
      await handleUserAuthentication(
        { sub: 'sub-fail', email: 'fail@example.com', email_verified: true } as UserInfoResponse,
        done,
      );

      const [err, user] = done.mock.calls[0];
      expect(err).toMatch(/insert failed/);
      expect(user).toBeUndefined();
    });

    it('creates a new user as admin when the groups claim matches adminGroup', async () => {
      const done = vi.fn();
      await handleUserAuthentication(
        { sub: 'sub-admin', email: 'boss@example.com', email_verified: true } as UserInfoResponse,
        done,
        true,
      );

      expect(dbStub.createUser).toHaveBeenCalledWith(
        'boss',
        '',
        'boss@example.com',
        true,
        'sub-admin',
      );
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'boss', admin: true, oidcId: 'sub-admin' }),
      );
    });

    it('promotes a linked account when the groups claim matches adminGroup', async () => {
      dbStub.findUserByEmail.mockResolvedValue({
        username: 'jane',
        email: 'jane.doe@example.com',
        admin: false,
        oidcId: null,
      });

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-jane',
          email: 'jane.doe@example.com',
          email_verified: true,
        } as UserInfoResponse,
        done,
        true,
      );

      expect(dbStub.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'jane', oidcId: 'sub-jane', admin: true }),
      );
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'jane', admin: true }),
      );
    });

    it('revokes admin on a linked account when the user is no longer in adminGroup', async () => {
      dbStub.findUserByEmail.mockResolvedValue({
        username: 'jane',
        email: 'jane.doe@example.com',
        admin: true,
        oidcId: null,
      });

      const done = vi.fn();
      await handleUserAuthentication(
        {
          sub: 'sub-jane',
          email: 'jane.doe@example.com',
          email_verified: true,
        } as UserInfoResponse,
        done,
        false,
      );

      expect(dbStub.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'jane', oidcId: 'sub-jane', admin: false }),
      );
    });

    it('updates admin on a returning OIDC user when group membership changes', async () => {
      dbStub.findUserByOIDC.mockResolvedValue({
        username: 'test-user',
        email: 'user123@test.com',
        oidcId: 'user123',
        admin: false,
      });

      const done = vi.fn();
      await handleUserAuthentication(
        { sub: 'user123', email: 'user123@test.com' } as UserInfoResponse,
        done,
        true,
      );

      expect(dbStub.updateUser).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'test-user', admin: true }),
      );
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'test-user', admin: true }),
      );
    });
  });

  describe('admin group resolution in the verify callback', () => {
    const sub = 'sub-jane';
    const email = 'jane@example.com';
    type GroupsBySource = { access?: string[]; id?: string[]; userInfo?: string[] };

    const encodeJwt = (payload: Record<string, unknown>) => {
      const encode = (part: unknown) => Buffer.from(JSON.stringify(part)).toString('base64url');
      return `${encode({ alg: 'RS256' })}.${encode(payload)}.signature`;
    };

    // Runs the callback given to Strategy, with each source carrying the given groups claim.
    const signIn = async (groups: GroupsBySource) => {
      const claim = (value?: string[]) => (value ? { groups: value } : {});
      const accessToken = encodeJwt({ sub, ...claim(groups.access) });
      fetchUserInfoStub.mockResolvedValue({
        sub,
        email,
        email_verified: true,
        ...claim(groups.userInfo),
      });

      const done = vi.fn();
      await verify(
        { access_token: accessToken, claims: () => ({ sub, ...claim(groups.id) }) },
        done,
      );
      // The callback does not await the database work, so wait for it to report back.
      await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());

      expect(fetchUserInfoStub).toHaveBeenCalledWith({ some: 'config' }, accessToken, sub);
      return done;
    };

    beforeEach(async () => {
      const config = JSON.parse(newConfig);
      config.authentication[0].adminGroup = 'admins';
      configJson = JSON.stringify(config);
      // The config was already read and cached when the modules were imported.
      const { invalidateCache } = await import('../src/config');
      invalidateCache();
      await configure(passportStub);
    });

    it.each<[string, GroupsBySource, boolean]>([
      [
        'ignores access token admins when UserInfo has a non-admin group',
        { access: ['admins'], userInfo: ['users'] },
        false,
      ],
      [
        'ignores access token admins when no other source has groups',
        { access: ['admins'] },
        false,
      ],
      [
        'uses UserInfo admins over a non-admin access token when the ID token has no groups',
        { access: ['users'], userInfo: ['admins'] },
        true,
      ],
      [
        'uses a non-admin ID token over UserInfo and access token admins',
        { access: ['admins'], id: ['users'], userInfo: ['admins'] },
        false,
      ],
      [
        'uses ID token admins over a non-admin UserInfo and access token',
        { access: ['users'], id: ['admins'], userInfo: ['users'] },
        true,
      ],
    ])('%s', async (_name, groups, admin) => {
      const done = await signIn(groups);

      expect(dbStub.createUser).toHaveBeenCalledExactlyOnceWith('jane', '', email, admin, sub);
      expect(dbStub.updateUser).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'jane', oidcId: sub, admin }),
      );
    });

    it('revokes a stored admin when only the access token still says admins', async () => {
      dbStub.findUserByOIDC.mockResolvedValue({
        username: 'jane',
        email,
        oidcId: sub,
        admin: true,
      });

      const done = await signIn({ access: ['admins'], userInfo: ['users'] });

      expect(dbStub.updateUser).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ username: 'jane', oidcId: sub, admin: false }),
      );
      expect(dbStub.createUser).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ username: 'jane', admin: false }),
      );
    });
  });

  describe('safelyExtractEmail', () => {
    it('should extract email from profile', () => {
      const profile = { sub: 'sub-test', email: 'test@test.com' };
      const email = safelyExtractEmail(profile);
      expect(email).toBe('test@test.com');
    });

    it('should extract email from profile with emails array', () => {
      const profile = { sub: 'sub-test', emails: [{ value: 'test@test.com' }] };
      const email = safelyExtractEmail(profile);
      expect(email).toBe('test@test.com');
    });

    it('should return null if no email in profile', () => {
      const profile = { sub: 'sub-test', name: 'test' };
      const email = safelyExtractEmail(profile);
      expect(email).toBeNull();
    });
  });

  describe('getUsername', () => {
    it('should generate username from email', () => {
      const email = 'test@test.com';
      const username = getUsername(email);
      expect(username).toBe('test');
    });

    it('should return empty string if no email', () => {
      const email = '';
      const username = getUsername(email);
      expect(username).toBe('');
    });
  });

  describe('checkAdminStatus', () => {
    it('returns false when adminGroup is not configured', () => {
      expect(checkAdminStatus({ groups: ['admins'] }, '')).toBe(false);
    });

    it('matches a groups claim that is a list', () => {
      expect(checkAdminStatus({ groups: ['users', 'admins'] }, 'admins')).toBe(true);
      expect(checkAdminStatus({ groups: ['users'] }, 'admins')).toBe(false);
    });

    it('matches a groups claim that is a string', () => {
      expect(checkAdminStatus({ groups: 'admins' }, 'admins')).toBe(true);
      expect(checkAdminStatus({ groups: 'users' }, 'admins')).toBe(false);
    });

    it('returns false when the groups claim is missing', () => {
      expect(checkAdminStatus({}, 'admins')).toBe(false);
    });
  });
});
