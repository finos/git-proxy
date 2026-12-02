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
import {
  createUser,
  findUser,
  findUserByEmail,
  findUserByOIDC,
  getUsers,
  updateUser,
  deleteUser,
  findUserByScmIdentity,
  addUserScmIdentity,
  removeUserScmIdentity,
} from '../../../src/db/mongo/users';
import { User } from '../../../src/db/types';
import { connect } from '../../../src/db/mongo/helper';
import { ScmIdentityConflictError, UserNotFoundError } from '../../../src/errors/DatabaseErrors';

const shouldRunMongoTests = process.env.RUN_MONGO_TESTS === 'true';

describe.runIf(shouldRunMongoTests)('MongoDB Users Integration Tests', () => {
  const createTestUser = (overrides: Partial<User> = {}): User => {
    const timestamp = Date.now();
    return new User(
      overrides.username || `testuser-${timestamp}`,
      overrides.password || 'hashedpassword123',
      overrides.scmIdentities || { github: [`git-${timestamp}`] },
      overrides.email || `test-${timestamp}@example.com`,
      overrides.admin ?? false,
      overrides.oidcId || null,
    );
  };

  describe('createUser', () => {
    it('should create a user with lowercased username and email', async () => {
      const user = createTestUser({
        username: 'CreateUser',
        email: 'Create@Example.COM',
      });

      await createUser(user);

      const found = await findUser('createuser');
      expect(found).not.toBeNull();
      expect(found?.username).toBe('createuser');
      expect(found?.email).toBe('create@example.com');
    });
  });

  describe('findUser', () => {
    it('should find a user by username (case-insensitive)', async () => {
      const user = createTestUser({ username: 'findme' });
      await createUser(user);

      const result = await findUser('FINDME');

      expect(result).not.toBeNull();
      expect(result?.username).toBe('findme');
    });

    it('should return null for non-existent user', async () => {
      const result = await findUser('non-existent-user');

      expect(result).toBeNull();
    });
  });

  describe('findUserByEmail', () => {
    it('should find a user by email (case-insensitive)', async () => {
      const user = createTestUser({ email: 'findbyemail@test.com' });
      await createUser(user);

      const result = await findUserByEmail('FindByEmail@TEST.com');

      expect(result).not.toBeNull();
      expect(result?.email).toBe('findbyemail@test.com');
    });

    it('should return null for non-existent email', async () => {
      const result = await findUserByEmail('nonexistent@test.com');

      expect(result).toBeNull();
    });
  });

  describe('findUserByOIDC', () => {
    it('should find a user by OIDC ID', async () => {
      const oidcId = `oidc-${Date.now()}`;
      const user = createTestUser({ oidcId });
      await createUser(user);

      const result = await findUserByOIDC(oidcId);

      expect(result).not.toBeNull();
      expect(result?.oidcId).toBe(oidcId);
    });

    it('should return null for non-existent OIDC ID', async () => {
      const result = await findUserByOIDC('non-existent-oidc');

      expect(result).toBeNull();
    });
  });

  describe('getUsers', () => {
    it('should retrieve all users without passwords', async () => {
      await createUser(createTestUser({ username: 'getusers1' }));
      await createUser(createTestUser({ username: 'getusers2' }));

      const result = await getUsers();

      expect(result.length).toBeGreaterThanOrEqual(2);
      result.forEach((user) => {
        expect(user.password).toBeUndefined();
      });
    });

    it('should filter users by query (lowercased)', async () => {
      await createUser(createTestUser({ username: 'filteruser', email: 'filter@test.com' }));
      await createUser(createTestUser({ username: 'otheruser', email: 'other@test.com' }));

      const result = await getUsers({ username: 'FilterUser' });

      expect(result.length).toBe(1);
      expect(result[0].username).toBe('filteruser');
    });

    it('should filter by email (lowercased)', async () => {
      await createUser(createTestUser({ username: 'emailfilter', email: 'unique-email@test.com' }));

      const result = await getUsers({ email: 'Unique-Email@TEST.com' });

      expect(result.length).toBe(1);
      expect(result[0].email).toBe('unique-email@test.com');
    });
  });

  describe('updateUser', () => {
    it('should update user by username', async () => {
      const user = createTestUser({ username: 'updateme', admin: false });
      await createUser(user);

      await updateUser({ username: 'UpdateMe', admin: true });

      const updated = await findUser('updateme');
      expect(updated?.admin).toBe(true);
    });

    it('should update user by _id when provided', async () => {
      const user = createTestUser({ username: 'updatebyid' });
      await createUser(user);

      const created = await findUser('updatebyid');
      await updateUser({
        _id: (created as any)._id.toString(),
        scmIdentities: { github: ['new-github-handle'] },
      });

      const updated = await findUser('updatebyid');
      expect(updated?.scmIdentities?.github).toEqual(['new-github-handle']);
    });

    it('should lowercase username and email during update', async () => {
      const user = createTestUser({ username: 'lowercaseupdate' });
      await createUser(user);

      await updateUser({ username: 'LowerCaseUpdate', email: 'NEW@EMAIL.COM' });

      const updated = await findUser('lowercaseupdate');
      expect(updated?.email).toBe('new@email.com');
    });
  });

  describe('scm identities', () => {
    // Raw insert, so a legacy single-string document is stored as such.
    const insertRaw = async (username: string, scmIdentities: Record<string, unknown>) => {
      const collection = await connect('users');
      await collection.insertOne({
        username,
        email: `${username}@example.com`,
        password: 'x',
        admin: false,
        publicKeys: [],
        scmIdentities,
      });
    };
    const stored = async (username: string) =>
      (await (await connect('users')).findOne({ username }))?.scmIdentities;

    it('matches any login in the provider list', async () => {
      await createUser(
        createTestUser({ username: 'lister', scmIdentities: { github: ['personal', 'work'] } }),
      );

      expect((await findUserByScmIdentity('github', 'personal'))?.username).toBe('lister');
      expect((await findUserByScmIdentity('github', ' Work '))?.username).toBe('lister');
      expect(await findUserByScmIdentity('gitlab', 'work')).toBeNull();
    });

    it('reads and matches a legacy single-string value as a one-element list', async () => {
      await insertRaw('legacy', { github: 'octocat' });

      const found = await findUserByScmIdentity('github', 'OctoCat');
      expect(found?.username).toBe('legacy');
      expect(found?.scmIdentities).toEqual({ github: ['octocat'] });
      expect((await getUsers({ username: 'legacy' }))[0].scmIdentities).toEqual({
        github: ['octocat'],
      });
    });

    it('refuses to pick one user when a list and a legacy string share a login', async () => {
      await createUser(
        createTestUser({ username: 'first', scmIdentities: { github: ['other', 'shared'] } }),
      );
      await insertRaw('second', { github: 'shared' });

      await expect(findUserByScmIdentity('github', 'shared')).rejects.toThrow(
        'linked to more than one user',
      );
    });

    it('replaces the provider list in replace mode', async () => {
      await insertRaw('alice', { github: 'old', gitlab: 'kept' });

      await addUserScmIdentity('alice', 'github', 'new', true);

      expect(await stored('alice')).toEqual({ github: ['new'], gitlab: 'kept' });
      expect((await findUser('alice'))?.scmIdentities).toEqual({
        github: ['new'],
        gitlab: ['kept'],
      });
    });

    it('appends in link order without duplicates in append mode', async () => {
      await insertRaw('alice', { github: 'personal' });

      await addUserScmIdentity('alice', 'github', 'work', false);
      await addUserScmIdentity('alice', 'github', 'personal', false);
      await addUserScmIdentity('alice', 'gitlab', 'lab', false);

      expect((await findUser('alice'))?.scmIdentities).toEqual({
        github: ['personal', 'work'],
        gitlab: ['lab'],
      });
    });

    it('rejects a login held by another user in both modes and changes nothing', async () => {
      await createUser(
        createTestUser({ username: 'alice', scmIdentities: { github: ['octocat'] } }),
      );
      await createUser(createTestUser({ username: 'bob', scmIdentities: { github: ['bob'] } }));

      for (const replace of [true, false]) {
        await expect(addUserScmIdentity('bob', 'github', 'octocat', replace)).rejects.toThrow(
          ScmIdentityConflictError,
        );
      }
      expect((await findUser('bob'))?.scmIdentities).toEqual({ github: ['bob'] });
    });

    it('rejects an unknown user', async () => {
      await expect(addUserScmIdentity('ghost', 'github', 'x', false)).rejects.toThrow(
        UserNotFoundError,
      );
      await expect(removeUserScmIdentity('ghost', 'github', null)).rejects.toThrow(
        UserNotFoundError,
      );
    });

    it('removes one login, then the provider once its list is empty', async () => {
      await insertRaw('alice', { github: ['personal', 'work'], gitlab: 'lab' });

      expect(await removeUserScmIdentity('alice', 'github', 'personal')).toBe(true);
      expect((await findUser('alice'))?.scmIdentities).toEqual({
        github: ['work'],
        gitlab: ['lab'],
      });
      expect(await removeUserScmIdentity('alice', 'github', 'work')).toBe(true);
      expect(await stored('alice')).toEqual({ gitlab: 'lab' });
    });

    it('removes every login on the provider when login is null, false when nothing matched', async () => {
      await insertRaw('alice', { github: ['personal', 'work'], gitlab: ['lab'] });

      expect(await removeUserScmIdentity('alice', 'github', null)).toBe(true);
      expect((await findUser('alice'))?.scmIdentities).toEqual({ gitlab: ['lab'] });
      expect(await removeUserScmIdentity('alice', 'github', null)).toBe(false);
      expect(await removeUserScmIdentity('alice', 'gitlab', 'other')).toBe(false);
    });
  });

  describe('deleteUser', () => {
    it('should delete a user by username (case-insensitive)', async () => {
      const user = createTestUser({ username: 'deleteme' });
      await createUser(user);

      await deleteUser('DeleteMe');

      const result = await findUser('deleteme');
      expect(result).toBeNull();
    });
  });
});
