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

import { describe, it, expect, beforeEach } from 'vitest';
import * as dbUsers from '../../../src/db/file/users';
import { User, PublicKeyRecord } from '../../../src/db/types';
import { ScmIdentityConflictError, UserNotFoundError } from '../../../src/errors/DatabaseErrors';

const scmUser = (username: string, scmIdentities: Record<string, unknown>): User => ({
  username,
  password: 'password',
  scmIdentities: scmIdentities as User['scmIdentities'],
  email: `${username}@example.com`,
  publicKeys: [],
  admin: false,
});

const clearUsers = async () => {
  for (const user of await dbUsers.getUsers()) {
    await dbUsers.deleteUser(user.username);
  }
};

describe('db/file/users findUserByScmIdentity', () => {
  beforeEach(clearUsers);

  it('should find user by scm identity', async () => {
    await dbUsers.createUser(scmUser('testuser', { github: ['octocat'] }));

    const found = await dbUsers.findUserByScmIdentity('github', 'octocat');
    expect(found).toBeDefined();
    expect(found?.username).toBe('testuser');
    expect(found?.scmIdentities.github).toEqual(['octocat']);
  });

  it('should match any login in the provider list', async () => {
    await dbUsers.createUser(scmUser('testuser', { github: ['personal', 'work'] }));

    expect((await dbUsers.findUserByScmIdentity('github', 'personal'))?.username).toBe('testuser');
    expect((await dbUsers.findUserByScmIdentity('github', 'work'))?.username).toBe('testuser');
  });

  it('should read and match a legacy single-string value as a one-element list', async () => {
    await dbUsers.createUser(scmUser('legacy', { github: 'octocat' }));

    const found = await dbUsers.findUserByScmIdentity('github', 'octocat');
    expect(found?.scmIdentities).toEqual({ github: ['octocat'] });
    expect((await dbUsers.findUser('legacy'))?.scmIdentities).toEqual({ github: ['octocat'] });
    expect((await dbUsers.getUsers({ username: 'legacy' }))[0].scmIdentities).toEqual({
      github: ['octocat'],
    });
  });

  it('should be case-insensitive', async () => {
    await dbUsers.createUser(scmUser('testuser', { github: ['octocat'] }));

    const found = await dbUsers.findUserByScmIdentity('github', 'Octocat');
    expect(found?.username).toBe('testuser');
  });

  it('should trim the login before looking it up', async () => {
    await dbUsers.createUser(scmUser('testuser', { github: ['octocat'] }));

    const found = await dbUsers.findUserByScmIdentity('github', '  Octocat ');
    expect(found?.username).toBe('testuser');
  });

  it('should refuse to pick one user when two share the same scm identity', async () => {
    await dbUsers.createUser(scmUser('first', { github: ['other', 'shared'] }));
    await dbUsers.createUser(scmUser('second', { github: 'shared' }));

    await expect(dbUsers.findUserByScmIdentity('github', 'shared')).rejects.toThrow(
      'linked to more than one user',
    );
  });

  it('should return null when no user has the scm identity', async () => {
    const found = await dbUsers.findUserByScmIdentity('github', 'nonexistent');
    expect(found).toBeNull();
  });

  it('should return null with wrong provider', async () => {
    await dbUsers.createUser(scmUser('testuser', { github: ['octocat'] }));

    const found = await dbUsers.findUserByScmIdentity('gitlab', 'octocat');
    expect(found).toBeNull();
  });

  it('should return null with invalid provider name', async () => {
    const found = await dbUsers.findUserByScmIdentity('$bad', 'octocat');
    expect(found).toBeNull();
  });
});

describe('db/file/users addUserScmIdentity and removeUserScmIdentity', () => {
  beforeEach(clearUsers);

  it('replaces the provider list in replace mode', async () => {
    await dbUsers.createUser(scmUser('alice', { github: ['old', 'older'], gitlab: ['kept'] }));

    await dbUsers.addUserScmIdentity('alice', 'github', 'new', true);

    expect((await dbUsers.findUser('alice'))?.scmIdentities).toEqual({
      github: ['new'],
      gitlab: ['kept'],
    });
  });

  it('appends in link order without duplicates in append mode', async () => {
    await dbUsers.createUser(scmUser('alice', { github: 'personal' }));

    await dbUsers.addUserScmIdentity('alice', 'github', 'work', false);
    await dbUsers.addUserScmIdentity('alice', 'github', 'personal', false);
    await dbUsers.addUserScmIdentity('alice', 'gitlab', 'lab', false);

    expect((await dbUsers.findUser('alice'))?.scmIdentities).toEqual({
      github: ['personal', 'work'],
      gitlab: ['lab'],
    });
  });

  it('creates the identities of a user that had none', async () => {
    await dbUsers.createUser(scmUser('alice', {}));
    await dbUsers.addUserScmIdentity('alice', 'github', 'octocat', false);
    expect((await dbUsers.findUserByScmIdentity('github', 'octocat'))?.username).toBe('alice');
  });

  it('rejects a login held by another user in both modes and changes nothing', async () => {
    await dbUsers.createUser(scmUser('alice', { github: ['octocat'] }));
    await dbUsers.createUser(scmUser('bob', { github: ['bob'] }));

    for (const replace of [true, false]) {
      await expect(dbUsers.addUserScmIdentity('bob', 'github', 'octocat', replace)).rejects.toThrow(
        ScmIdentityConflictError,
      );
    }
    expect((await dbUsers.findUser('bob'))?.scmIdentities).toEqual({ github: ['bob'] });
  });

  it('rejects an unknown user and an unusable provider name', async () => {
    await expect(dbUsers.addUserScmIdentity('ghost', 'github', 'x', false)).rejects.toThrow(
      UserNotFoundError,
    );
    await dbUsers.createUser(scmUser('alice', {}));
    await expect(dbUsers.addUserScmIdentity('alice', '$bad', 'x', false)).rejects.toThrow(
      'Invalid SCM provider name',
    );
  });

  it('removes one login and drops the provider once its list is empty', async () => {
    await dbUsers.createUser(scmUser('alice', { github: ['personal', 'work'], gitlab: 'lab' }));

    expect(await dbUsers.removeUserScmIdentity('alice', 'github', 'personal')).toBe(true);
    expect((await dbUsers.findUser('alice'))?.scmIdentities).toEqual({
      github: ['work'],
      gitlab: ['lab'],
    });
    expect(await dbUsers.removeUserScmIdentity('alice', 'github', 'work')).toBe(true);
    expect((await dbUsers.findUser('alice'))?.scmIdentities).toEqual({ gitlab: ['lab'] });
  });

  it('removes every login on the provider when login is null', async () => {
    await dbUsers.createUser(scmUser('alice', { github: ['personal', 'work'], gitlab: ['lab'] }));

    expect(await dbUsers.removeUserScmIdentity('alice', 'github', null)).toBe(true);
    expect((await dbUsers.findUser('alice'))?.scmIdentities).toEqual({ gitlab: ['lab'] });
  });

  it('reports false when the user holds nothing matching', async () => {
    await dbUsers.createUser(scmUser('alice', { github: ['personal'] }));

    expect(await dbUsers.removeUserScmIdentity('alice', 'github', 'other')).toBe(false);
    expect(await dbUsers.removeUserScmIdentity('alice', 'gitlab', null)).toBe(false);
    expect((await dbUsers.findUser('alice'))?.scmIdentities).toEqual({ github: ['personal'] });
  });

  it('rejects removal for an unknown user', async () => {
    await expect(dbUsers.removeUserScmIdentity('ghost', 'github', null)).rejects.toThrow(
      UserNotFoundError,
    );
  });
});

describe('db/file/users SSH Key Functions', () => {
  beforeEach(async () => {
    // Clear the database before each test
    const allUsers = await dbUsers.getUsers();
    for (const user of allUsers) {
      await dbUsers.deleteUser(user.username);
    }
  });

  describe('addPublicKey', () => {
    it('should add SSH key to user', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const publicKey: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key',
        addedAt: new Date().toISOString(),
      };

      await dbUsers.addPublicKey('testuser', publicKey);

      const updatedUser = await dbUsers.findUser('testuser');
      expect(updatedUser).toBeDefined();
      expect(updatedUser?.publicKeys).toHaveLength(1);
      expect(updatedUser?.publicKeys?.[0].fingerprint).toBe('SHA256:testfingerprint123');
    });

    it('should throw error when user not found', async () => {
      const publicKey: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key',
        addedAt: new Date().toISOString(),
      };

      await expect(dbUsers.addPublicKey('nonexistentuser', publicKey)).rejects.toThrow(
        'User not found',
      );
    });

    it('should throw error when key already exists for same user', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const publicKey: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key',
        addedAt: new Date().toISOString(),
      };

      await dbUsers.addPublicKey('testuser', publicKey);

      // Try to add the same key again
      await expect(dbUsers.addPublicKey('testuser', publicKey)).rejects.toThrow(
        'SSH key already exists',
      );
    });

    it('should throw error when key exists for different user', async () => {
      const user1: User = {
        username: 'user1',
        password: 'password',
        email: 'user1@example.com',
        publicKeys: [],
        scmIdentities: {},
        admin: false,
      };

      const user2: User = {
        username: 'user2',
        password: 'password',
        email: 'user2@example.com',
        publicKeys: [],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(user1);
      await dbUsers.createUser(user2);

      const publicKey: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key',
        addedAt: new Date().toISOString(),
      };

      await dbUsers.addPublicKey('user1', publicKey);

      // Try to add the same key to user2
      await expect(dbUsers.addPublicKey('user2', publicKey)).rejects.toThrow();
    });

    it('should reject adding key when fingerprint already exists', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const publicKey1: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest1',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key 1',
        addedAt: new Date().toISOString(),
      };

      // Same key content (same fingerprint means same key in reality)
      const publicKey2: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest1',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key 2 (different name)',
        addedAt: new Date().toISOString(),
      };

      await dbUsers.addPublicKey('testuser', publicKey1);

      // Should reject because fingerprint already exists
      await expect(dbUsers.addPublicKey('testuser', publicKey2)).rejects.toThrow(
        'SSH key already exists',
      );
    });

    it('should initialize publicKeys array if not present', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        // No publicKeys field
      } as any;

      await dbUsers.createUser(testUser);

      const publicKey: PublicKeyRecord = {
        key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
        fingerprint: 'SHA256:testfingerprint123',
        name: 'Test Key',
        addedAt: new Date().toISOString(),
      };

      await dbUsers.addPublicKey('testuser', publicKey);

      const updatedUser = await dbUsers.findUser('testuser');
      expect(updatedUser?.publicKeys).toBeDefined();
      expect(updatedUser?.publicKeys).toHaveLength(1);
    });
  });

  describe('removePublicKey', () => {
    it('should remove SSH key from user', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
            fingerprint: 'SHA256:testfingerprint123',
            name: 'Test Key',
            addedAt: new Date().toISOString(),
          },
        ],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      await dbUsers.removePublicKey('testuser', 'SHA256:testfingerprint123');

      const updatedUser = await dbUsers.findUser('testuser');
      expect(updatedUser?.publicKeys).toHaveLength(0);
    });

    it('should throw error when user not found', async () => {
      await expect(
        dbUsers.removePublicKey('nonexistentuser', 'SHA256:testfingerprint123'),
      ).rejects.toThrow('User not found');
    });

    it('should handle removing key when publicKeys array is undefined', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        // No publicKeys field
      } as any;

      await dbUsers.createUser(testUser);

      // Should not throw, just resolve
      await dbUsers.removePublicKey('testuser', 'SHA256:nonexistent');

      const user = await dbUsers.findUser('testuser');
      expect(user?.publicKeys).toEqual([]);
    });

    it('should only remove the specified key', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest1',
            fingerprint: 'SHA256:fingerprint1',
            name: 'Key 1',
            addedAt: new Date().toISOString(),
          },
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest2',
            fingerprint: 'SHA256:fingerprint2',
            name: 'Key 2',
            addedAt: new Date().toISOString(),
          },
        ],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      await dbUsers.removePublicKey('testuser', 'SHA256:fingerprint1');

      const updatedUser = await dbUsers.findUser('testuser');
      expect(updatedUser?.publicKeys).toHaveLength(1);
      expect(updatedUser?.publicKeys?.[0].fingerprint).toBe('SHA256:fingerprint2');
    });

    it('should handle removing non-existent key gracefully', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
            fingerprint: 'SHA256:testfingerprint123',
            name: 'Test Key',
            addedAt: new Date().toISOString(),
          },
        ],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      await dbUsers.removePublicKey('testuser', 'SHA256:nonexistent');

      const updatedUser = await dbUsers.findUser('testuser');
      expect(updatedUser?.publicKeys).toHaveLength(1);
    });
  });

  describe('findUserBySSHKey', () => {
    it('should find user by SSH key', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest',
            fingerprint: 'SHA256:testfingerprint123',
            name: 'Test Key',
            addedAt: new Date().toISOString(),
          },
        ],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const foundUser = await dbUsers.findUserBySSHKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest');

      expect(foundUser).toBeDefined();
      expect(foundUser?.username).toBe('testuser');
    });

    it('should return null when SSH key not found', async () => {
      const foundUser = await dbUsers.findUserBySSHKey(
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINonExistent',
      );

      expect(foundUser).toBeNull();
    });

    it('should find user with multiple keys by specific key', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest1',
            fingerprint: 'SHA256:fingerprint1',
            name: 'Key 1',
            addedAt: new Date().toISOString(),
          },
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest2',
            fingerprint: 'SHA256:fingerprint2',
            name: 'Key 2',
            addedAt: new Date().toISOString(),
          },
        ],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const foundUser = await dbUsers.findUserBySSHKey(
        'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest2',
      );

      expect(foundUser).toBeDefined();
      expect(foundUser?.username).toBe('testuser');
    });
  });

  describe('getPublicKeys', () => {
    it('should return all public keys for user', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest1',
            fingerprint: 'SHA256:fingerprint1',
            name: 'Key 1',
            addedAt: '2024-01-01T00:00:00Z',
          },
          {
            key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest2',
            fingerprint: 'SHA256:fingerprint2',
            name: 'Key 2',
            addedAt: '2024-01-02T00:00:00Z',
          },
        ],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const keys = await dbUsers.getPublicKeys('testuser');

      expect(keys).toHaveLength(2);
      expect(keys[0].fingerprint).toBe('SHA256:fingerprint1');
      expect(keys[1].fingerprint).toBe('SHA256:fingerprint2');
    });

    it('should return empty array when user has no keys', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        publicKeys: [],
        scmIdentities: {},
        admin: false,
      };

      await dbUsers.createUser(testUser);

      const keys = await dbUsers.getPublicKeys('testuser');

      expect(keys).toEqual([]);
    });

    it('should throw error when user not found', async () => {
      await expect(dbUsers.getPublicKeys('nonexistentuser')).rejects.toThrow('User not found');
    });

    it('should return empty array when publicKeys field is undefined', async () => {
      const testUser: User = {
        username: 'testuser',
        password: 'password',
        email: 'test@example.com',
        // No publicKeys field
      } as any;

      await dbUsers.createUser(testUser);

      const keys = await dbUsers.getPublicKeys('testuser');

      expect(keys).toEqual([]);
    });
  });
});
