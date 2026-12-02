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

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express, { Express, Request, Response } from 'express';
import authRoutes from '../../../src/service/routes/auth';
import * as db from '../../../src/db';
import * as config from '../../../src/config';
import bcryptjs from 'bcryptjs';
import { ScmIdentityConflictError } from '../../../src/errors/DatabaseErrors';
import {
  HttpTokenIdentityProvider,
  scmTokenCache,
} from '../../../src/proxy/processors/push-action/tokenIdentity';

vi.mock('../../../src/db', () => ({
  findUser: vi.fn(),
  updateUser: vi.fn(),
  addUserScmIdentity: vi.fn(),
  removeUserScmIdentity: vi.fn(),
  createUser: vi.fn(),
}));

const newApp = (username?: string, options?: { mustChangePassword?: boolean }): Express => {
  const app = express();
  app.use(express.json());

  if (username) {
    app.use((req, _res, next) => {
      req.user = { username, mustChangePassword: options?.mustChangePassword };
      next();
    });
  }

  app.use('/auth', authRoutes.router);
  return app;
};

describe('Auth API', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  describe('POST /scm-identity', () => {
    beforeEach(() => {
      vi.mocked(db.findUser).mockImplementation((username: string) => {
        if (username === 'alice') {
          return Promise.resolve({
            username: 'alice',
            displayName: 'Alice Munro',
            scmIdentities: { github: 'alice-github' },
            email: 'alice@example.com',
            admin: true,
            password: '',
            title: '',
          } as any);
        } else if (username === 'bob') {
          return Promise.resolve({
            username: 'bob',
            displayName: 'Bob Woodward',
            scmIdentities: { github: 'bob-github' },
            email: 'bob@example.com',
            admin: false,
            password: '',
            title: '',
          } as any);
        }
        return Promise.resolve(null);
      });
    });

    it('should return 401 if user is not logged in', async () => {
      const res = await request(newApp()).post('/auth/scm-identity').send({
        provider: 'github',
        login: 'user-handle',
      });

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ message: 'Not logged in' });
    });

    it('should return 400 if provider is missing', async () => {
      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        login: 'user-handle',
      });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'Missing provider. SCM identity not updated' });
    });

    it('should return 400 if provider is unknown', async () => {
      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        provider: 'unknownprovider',
        login: 'user-handle',
      });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: "Unknown SCM provider 'unknownprovider'. SCM identity not updated",
      });
    });

    it('should allow user to link their own SCM identity', async () => {
      const setUserScmIdentitySpy = vi.mocked(db.addUserScmIdentity).mockResolvedValue('x');

      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        provider: 'github',
        login: 'alice-new-handle',
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: 'SCM identity updated successfully' });
      expect(setUserScmIdentitySpy).toHaveBeenCalledOnce();
      expect(setUserScmIdentitySpy).toHaveBeenCalledWith('alice', 'github', 'alice-new-handle');
    });

    it('should prevent non-admin from linking different user', async () => {
      const setUserScmIdentitySpy = vi.mocked(db.addUserScmIdentity).mockResolvedValue('x');

      const res = await request(newApp('bob')).post('/auth/scm-identity').send({
        username: 'alice',
        provider: 'github',
        login: 'new-handle',
      });

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ message: 'Must be an admin to update a different account' });
      expect(setUserScmIdentitySpy).not.toHaveBeenCalled();
    });

    it('should allow admin to link different user', async () => {
      const setUserScmIdentitySpy = vi.mocked(db.addUserScmIdentity).mockResolvedValue('x');

      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        username: 'bob',
        provider: 'github',
        login: 'bob-new-handle',
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: 'SCM identity updated successfully' });
      expect(setUserScmIdentitySpy).toHaveBeenCalledOnce();
      expect(setUserScmIdentitySpy).toHaveBeenCalledWith('bob', 'github', 'bob-new-handle');
    });

    it('should allow unlinking every login on the provider by passing a null or blank login', async () => {
      const removeSpy = vi.mocked(db.removeUserScmIdentity).mockResolvedValue(true);

      for (const login of [null, '  ']) {
        const res = await request(newApp('alice')).post('/auth/scm-identity').send({
          provider: 'github',
          login,
        });

        expect(res.status).toBe(200);
      }
      expect(removeSpy).toHaveBeenCalledTimes(2);
      expect(removeSpy).toHaveBeenNthCalledWith(1, 'alice', 'github', null);
      expect(removeSpy).toHaveBeenNthCalledWith(2, 'alice', 'github', null);
      expect(db.addUserScmIdentity).not.toHaveBeenCalled();
    });

    it('should return 400 if login is not a string', async () => {
      const res = await request(newApp('alice'))
        .post('/auth/scm-identity')
        .send({
          provider: 'github',
          login: ['a', 'b'],
        });

      expect(res.status).toBe(400);
      expect(db.addUserScmIdentity).not.toHaveBeenCalled();
    });

    it('should return 409 when the login is linked to another user', async () => {
      vi.mocked(db.addUserScmIdentity).mockRejectedValue(
        new ScmIdentityConflictError('github', 'bob-github'),
      );

      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        provider: 'github',
        login: 'bob-github',
      });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        message: 'github account bob-github is already linked to another user',
      });
    });

    it('should return 404 if target user is not found', async () => {
      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        username: 'non-existent-user',
        provider: 'github',
        login: 'handle',
      });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'User not found' });
    });

    it('should return 500 on database error', async () => {
      vi.mocked(db.addUserScmIdentity).mockRejectedValue(new Error('Database error'));

      const res = await request(newApp('alice')).post('/auth/scm-identity').send({
        provider: 'github',
        login: 'handle',
      });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ message: 'Failed to update SCM identity: Database error' });
    });
  });

  describe('DELETE /scm-identity', () => {
    beforeEach(() => {
      vi.mocked(db.findUser).mockImplementation((username: string) =>
        Promise.resolve(
          username === 'alice' || username === 'bob'
            ? ({ username, admin: username === 'alice', scmIdentities: {} } as any)
            : null,
        ),
      );
    });

    it('should return 401 if user is not logged in', async () => {
      const res = await request(newApp())
        .delete('/auth/scm-identity')
        .send({ provider: 'github', login: 'x' });

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ message: 'Not logged in' });
    });

    it('should return 400 if provider or login is missing', async () => {
      const noProvider = await request(newApp('bob'))
        .delete('/auth/scm-identity')
        .send({ login: 'x' });
      expect(noProvider.status).toBe(400);

      const noLogin = await request(newApp('bob'))
        .delete('/auth/scm-identity')
        .send({ provider: 'github', login: ' ' });
      expect(noLogin.status).toBe(400);
      expect(db.removeUserScmIdentity).not.toHaveBeenCalled();
    });

    it('should remove one login of the caller', async () => {
      vi.mocked(db.removeUserScmIdentity).mockResolvedValue(true);

      const res = await request(newApp('bob'))
        .delete('/auth/scm-identity')
        .send({ provider: 'github', login: 'bob-work' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ message: 'SCM identity removed successfully' });
      expect(db.removeUserScmIdentity).toHaveBeenCalledWith('bob', 'github', 'bob-work');
    });

    it('should let an admin remove a login of another user', async () => {
      vi.mocked(db.removeUserScmIdentity).mockResolvedValue(true);

      const res = await request(newApp('alice'))
        .delete('/auth/scm-identity')
        .send({ username: 'bob', provider: 'github', login: 'bob-work' });

      expect(res.status).toBe(200);
      expect(db.removeUserScmIdentity).toHaveBeenCalledWith('bob', 'github', 'bob-work');
    });

    it('should return 403 when a non-admin targets another user', async () => {
      const res = await request(newApp('bob'))
        .delete('/auth/scm-identity')
        .send({ username: 'alice', provider: 'github', login: 'alice-github' });

      expect(res.status).toBe(403);
      expect(db.removeUserScmIdentity).not.toHaveBeenCalled();
    });

    it('should return 404 when the user does not hold the login', async () => {
      vi.mocked(db.removeUserScmIdentity).mockResolvedValue(false);

      const res = await request(newApp('bob'))
        .delete('/auth/scm-identity')
        .send({ provider: 'github', login: 'someone-else' });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'github account someone-else is not linked to bob' });
    });

    it('should return 404 when the target user does not exist', async () => {
      const res = await request(newApp('alice'))
        .delete('/auth/scm-identity')
        .send({ username: 'ghost', provider: 'github', login: 'x' });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'User not found' });
    });
  });

  describe('POST /scm-identity/verify', () => {
    const TOKEN = 'ghp_SuperSecretTokenValue1234567890';
    let fetchSpy: ReturnType<typeof vi.spyOn>;
    let logged: string[];

    beforeEach(() => {
      vi.mocked(db.findUser).mockImplementation((username: string) =>
        Promise.resolve(
          username === 'alice' || username === 'bob'
            ? ({ username, admin: username === 'alice', scmIdentities: {} } as any)
            : null,
        ),
      );
      fetchSpy = vi.spyOn(HttpTokenIdentityProvider.prototype, 'fetchScmIdentity');
      logged = [];
      for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '));
        });
      }
    });

    const expectTokenNeverLeaked = (res: request.Response) => {
      expect(JSON.stringify(res.body)).not.toContain(TOKEN);
      expect(res.text).not.toContain(TOKEN);
      for (const line of logged) expect(line).not.toContain(TOKEN);
      expect(scmTokenCache.lookup('github', { username: 'git-proxy', token: TOKEN })).toBeNull();
    };

    it('should return 401 if user is not logged in', async () => {
      const res = await request(newApp())
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: TOKEN });

      expect(res.status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('should return 400 for a missing provider or token', async () => {
      const noProvider = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ token: TOKEN });
      expect(noProvider.status).toBe(400);

      const noToken = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github' });
      expect(noToken.status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('should return 400 for an unknown provider', async () => {
      const res = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'nope', token: TOKEN });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: "Unknown SCM provider 'nope'. SCM identity not verified",
      });
      expectTokenNeverLeaked(res);
    });

    it('should link the account the token belongs to on the logged-in user', async () => {
      fetchSpy.mockResolvedValue({ provider: 'github', username: 'Bob-Work' });
      vi.mocked(db.addUserScmIdentity).mockResolvedValue('bob-work');

      const res = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: ` ${TOKEN} ` });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ provider: 'github', login: 'bob-work' });
      expect(fetchSpy).toHaveBeenCalledWith({ username: 'git-proxy', token: TOKEN });
      expect(db.addUserScmIdentity).toHaveBeenCalledWith('bob', 'github', 'Bob-Work');
      expectTokenNeverLeaked(res);
    });

    it('should refuse a token that cannot go into a header, without asking the provider', async () => {
      for (const token of [`${TOKEN}\nextra`, `${TOKEN} extra`, `${TOKEN}\u007f`]) {
        const res = await request(newApp('bob'))
          .post('/auth/scm-identity/verify')
          .send({ provider: 'github', token });

        expect(res.status).toBe(400);
        expectTokenNeverLeaked(res);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.addUserScmIdentity).not.toHaveBeenCalled();
    });

    it('should refuse a username, so an admin cannot mistake it for linking another user', async () => {
      const res = await request(newApp('alice'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: TOKEN, username: 'bob' });

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('always links to the logged-in user');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(db.addUserScmIdentity).not.toHaveBeenCalled();
      expectTokenNeverLeaked(res);
    });

    it('should return 422 when the provider rejects the token', async () => {
      fetchSpy.mockResolvedValue(null);

      const res = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: TOKEN });

      expect(res.status).toBe(422);
      expect(db.addUserScmIdentity).not.toHaveBeenCalled();
      expectTokenNeverLeaked(res);
    });

    it('should return 422 without echoing the error when the provider call throws', async () => {
      fetchSpy.mockRejectedValue(new Error(`request failed for token ${TOKEN}`));

      const res = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: TOKEN });

      expect(res.status).toBe(422);
      expectTokenNeverLeaked(res);
    });

    it('should not leak the token when the real provider gets a rejection from the host', async () => {
      fetchSpy.mockRestore();
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new globalThis.Response('{}', { status: 401 }));

      const res = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: TOKEN });

      expect(res.status).toBe(422);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/user');
      expectTokenNeverLeaked(res);
    });

    it('should return 409 when the account is linked to another user', async () => {
      fetchSpy.mockResolvedValue({ provider: 'github', username: 'alice-github' });
      vi.mocked(db.addUserScmIdentity).mockRejectedValue(
        new ScmIdentityConflictError('github', 'alice-github'),
      );

      const res = await request(newApp('bob'))
        .post('/auth/scm-identity/verify')
        .send({ provider: 'github', token: TOKEN });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        message: 'github account alice-github is already linked to another user',
      });
      expectTokenNeverLeaked(res);
    });
  });

  describe('POST /create-user', () => {
    const newAdminApp = () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.user = { username: 'alice', admin: true };
        next();
      });
      app.use('/auth', authRoutes.router);
      return app;
    };
    const body = (scmIdentities: unknown) => ({
      username: 'carol',
      password: 'password123',
      email: 'carol@example.com',
      scmIdentities,
    });

    it('should accept a string or a list per provider and pass lists on', async () => {
      vi.mocked(db.createUser).mockResolvedValue();

      const res = await request(newAdminApp())
        .post('/auth/create-user')
        .send(body({ github: ' Carol ', gitlab: ['carol-lab'] }));

      expect(res.status).toBe(201);
      expect(db.createUser).toHaveBeenCalledWith(
        'carol',
        'password123',
        'carol@example.com',
        false,
        '',
        false,
        { github: ['carol'], gitlab: ['carol-lab'] },
      );
    });

    it('should reject several logins on one provider while multiplePerProvider is off', async () => {
      vi.spyOn(config, 'getLinkedAccounts').mockReturnValue({ multiplePerProvider: false });

      const res = await request(newAdminApp())
        .post('/auth/create-user')
        .send(body({ github: ['carol', 'carol-work'] }));

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('Only one github account');
      expect(db.createUser).not.toHaveBeenCalled();
    });

    it('should accept several logins on one provider while multiplePerProvider is on', async () => {
      vi.spyOn(config, 'getLinkedAccounts').mockReturnValue({ multiplePerProvider: true });
      vi.mocked(db.createUser).mockResolvedValue();

      const res = await request(newAdminApp())
        .post('/auth/create-user')
        .send(body({ github: ['carol', 'Carol-Work', 'CAROL'] }));

      expect(res.status).toBe(201);
      expect(vi.mocked(db.createUser).mock.calls[0][6]).toEqual({
        github: ['carol', 'carol-work'],
      });
    });

    it('should answer 409 when a login is already linked to another user', async () => {
      vi.mocked(db.createUser).mockRejectedValue(new ScmIdentityConflictError('github', 'carol'));

      const res = await request(newAdminApp())
        .post('/auth/create-user')
        .send(body({ github: 'carol' }));

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('github account carol is already linked to another user');
    });

    it('should reject values that are not a string or a list of strings', async () => {
      for (const scmIdentities of [{ github: 42 }, { github: ['ok', 7] }, { nope: 'x' }, ['x']]) {
        const res = await request(newAdminApp())
          .post('/auth/create-user')
          .send(body(scmIdentities));
        expect(res.status).toBe(400);
      }
      expect(db.createUser).not.toHaveBeenCalled();
    });
  });

  describe('POST /change-password', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should return 401 if user is not logged in', async () => {
      const res = await request(newApp()).post('/auth/change-password').send({
        currentPassword: 'admin',
        newPassword: 'new-password-123',
      });

      expect(res.status).toBe(401);
    });

    it('should return 400 for invalid payload', async () => {
      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: 'admin',
        newPassword: 'short',
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 if user is not found', async () => {
      vi.spyOn(db, 'findUser').mockResolvedValue(null);

      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: 'admin-password',
        newPassword: 'new-password-123',
      });

      expect(res.status).toBe(404);
    });

    it('should return 401 when current password is incorrect', async () => {
      const bcrypt = await import('bcryptjs');
      const hashedPassword = await bcrypt.default.hash('correct-password', 10);
      vi.spyOn(db, 'findUser').mockResolvedValue({
        username: 'alice',
        password: hashedPassword,
        email: 'alice@example.com',
        displayName: 'Alice Munro',
        scmIdentities: {},
        admin: true,
        title: '',
      } as any);

      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: 'wrong-password',
        newPassword: 'new-password-123',
      });

      expect(res.status).toBe(401);
    });

    it('should reset mustChangePassword after successful password update', async () => {
      const bcrypt = await import('bcryptjs');
      const hashedPassword = await bcrypt.default.hash('admin', 10);
      const updateUserSpy = vi.spyOn(db, 'updateUser').mockResolvedValue();
      vi.spyOn(db, 'findUser').mockResolvedValue({
        username: 'alice',
        password: hashedPassword,
        email: 'alice@example.com',
        displayName: 'Alice Munro',
        scmIdentities: {},
        admin: true,
        title: '',
      } as any);

      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: 'admin',
        newPassword: 'new-password-123',
      });

      expect(res.status).toBe(200);
      expect(updateUserSpy).toHaveBeenCalledWith({
        username: 'alice',
        password: expect.any(String),
        mustChangePassword: false,
      });
    });

    it('should return 400 if current password is the same as the new password', async () => {
      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: 'secret-password',
        newPassword: 'secret-password',
      });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ message: 'newPassword must be different from currentPassword' });
    });

    it('should return 400 if current password is missing (i.e: OIDC login)', async () => {
      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: undefined,
        newPassword: 'new-password-123',
      });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message:
          'currentPassword and newPassword are required, and newPassword must be at least 8 characters',
      });
    });

    it('should return 500 if an error occurs', async () => {
      vi.spyOn(db, 'updateUser').mockRejectedValue(new Error('Error'));
      vi.spyOn(db, 'findUser').mockResolvedValue({
        username: 'alice',
        password: await bcryptjs.hash('secret-password', 10),
        email: 'alice@example.com',
        displayName: 'Alice Munro',
        scmIdentities: {},
        admin: true,
        title: '',
      } as any);
      const res = await request(newApp('alice')).post('/auth/change-password').send({
        currentPassword: 'secret-password',
        newPassword: 'new-password-123',
      });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ message: 'Failed to update password: Error' });
    });
  });

  describe('loginSuccessHandler', () => {
    it('should log in user and return public user data', async () => {
      const user = {
        username: 'bob',
        password: 'secret',
        email: 'bob@example.com',
        displayName: 'Bob',
        admin: false,
        scmIdentities: { github: 'bob-handle' },
        title: '',
      };

      const sendSpy = vi.fn();
      const res = {
        send: sendSpy,
      };

      await authRoutes.loginSuccessHandler()(
        { user } as unknown as Request,
        res as unknown as Response,
      );

      expect(sendSpy).toHaveBeenCalledOnce();
      expect(sendSpy).toHaveBeenCalledWith({
        message: 'success',
        user: {
          admin: false,
          displayName: 'Bob',
          email: 'bob@example.com',
          scmIdentities: { github: ['bob-handle'] },
          title: '',
          username: 'bob',
        },
      });
    });
  });

  describe('GET /profile', () => {
    it('should return 401 Unauthorized if user is not logged in', async () => {
      const res = await request(newApp()).get('/auth/profile');

      expect(res.status).toBe(401);
    });

    it('should return 200 OK and serialize public data representation of current authenticated user', async () => {
      vi.spyOn(db, 'findUser').mockResolvedValue({
        username: 'alice',
        password: 'secret-hashed-password',
        email: 'alice@example.com',
        displayName: 'Alice Walker',
        admin: false,
        scmIdentities: { github: 'alice-handle' },
        title: '',
      } as any);

      const res = await request(newApp('alice')).get('/auth/profile');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        username: 'alice',
        displayName: 'Alice Walker',
        email: 'alice@example.com',
        title: '',
        // legacy single-string values reach clients in the list shape
        scmIdentities: { github: ['alice-handle'] },
        admin: false,
      });
    });

    it('should return 404 Not Found if user is not found', async () => {
      vi.spyOn(db, 'findUser').mockResolvedValue(null);

      const res = await request(newApp('non-existent-user')).get('/auth/profile');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ message: 'User not found' });
    });
  });

  describe('GET /', () => {
    it('should return 200 OK and the auth endpoints', async () => {
      const res = await request(newApp()).get('/auth');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        login: {
          action: 'post',
          uri: '/api/auth/login',
        },
        profile: {
          action: 'get',
          uri: '/api/auth/profile',
        },
        logout: {
          action: 'post',
          uri: '/api/auth/logout',
        },
      });
    });
  });

  describe('GET /config', () => {
    it('should return 200 OK and the default auth config', async () => {
      const res = await request(newApp()).get('/auth/config');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        usernamePasswordMethod: 'local',
        otherMethods: [],
      });
    });

    it('should return null usernamePasswordMethod if no username/password auth method is enabled', async () => {
      // Mock the getAuthMethods function to return an empty array
      vi.spyOn(config, 'getAuthMethods').mockReturnValue([]);

      const res = await request(newApp()).get('/auth/config');
      expect(res.status).toBe(200);
      expect(res.body.usernamePasswordMethod).toBeNull();
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.resetModules();
    });
  });
});
