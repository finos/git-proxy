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

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { SAMPLE_REPO } from '../../src/proxy/constants';

vi.mock('../../src/db/mongo', () => ({
  rebuildRepoPushRollups: vi.fn(),
  getRepoByUrl: vi.fn(),
  getRepos: vi.fn().mockResolvedValue([]),
  getPushes: vi.fn().mockResolvedValue([]),
  getUsers: vi.fn().mockResolvedValue([]),
  updateRepo: vi.fn(),
  updateUser: vi.fn(),
  deriveCreatedAt: vi.fn(),
  getAppliedMigrations: vi.fn().mockResolvedValue([]),
  recordMigration: vi.fn(),
  unrecordMigration: vi.fn(),
}));

vi.mock('../../src/db/file', () => ({
  rebuildRepoPushRollups: vi.fn(),
  getRepoByUrl: vi.fn(),
  getRepos: vi.fn().mockResolvedValue([]),
  getPushes: vi.fn().mockResolvedValue([]),
  getUsers: vi.fn().mockResolvedValue([]),
  updateRepo: vi.fn(),
  updateUser: vi.fn(),
  deriveCreatedAt: vi.fn(),
  getAppliedMigrations: vi.fn().mockResolvedValue([]),
  recordMigration: vi.fn(),
  unrecordMigration: vi.fn(),
}));

vi.mock('../../src/config', () => ({
  getDatabase: vi.fn(() => ({ type: 'mongo' })),
}));

import * as db from '../../src/db';
import * as mongo from '../../src/db/mongo';

describe('db', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('runMigrations', () => {
    it('runs the registry against the configured backend sink', async () => {
      await db.runMigrations();
      expect(mongo.getAppliedMigrations).toHaveBeenCalled();
      expect(mongo.rebuildRepoPushRollups).toHaveBeenCalled();
    });
  });

  it('rebuilds activity through the configured sink', async () => {
    const rollups = {
      tabCounts: new Map(),
      latestPushAtMs: new Map(),
      latestPendingReviewAtMs: new Map(),
    };
    vi.mocked(mongo.rebuildRepoPushRollups).mockResolvedValueOnce(rollups);
    expect(await db.rebuildRepoPushRollups()).toBe(rollups);
  });

  describe('isUserPushAllowed', () => {
    it('returns true if user is in canPush', async () => {
      vi.mocked(mongo.getRepoByUrl).mockResolvedValue({
        ...SAMPLE_REPO,
        users: {
          canPush: ['alice'],
          canAuthorise: [],
        },
      });

      const result = await db.isUserPushAllowed('myrepo', 'alice');
      expect(result).toBe(true);
    });

    it('returns true if user is in canAuthorise', async () => {
      vi.mocked(mongo.getRepoByUrl).mockResolvedValue({
        ...SAMPLE_REPO,
        users: {
          canPush: [],
          canAuthorise: ['bob'],
        },
      });

      const result = await db.isUserPushAllowed('myrepo', 'bob');
      expect(result).toBe(true);
    });

    it('returns true for any user if canPush contains the wildcard', async () => {
      vi.mocked(mongo.getRepoByUrl).mockResolvedValue({
        ...SAMPLE_REPO,
        users: {
          canPush: ['*'],
          canAuthorise: [],
        },
      });

      const result = await db.isUserPushAllowed('myrepo', 'charlie');
      expect(result).toBe(true);
    });

    it('ignores the wildcard in canAuthorise', async () => {
      vi.mocked(mongo.getRepoByUrl).mockResolvedValue({
        ...SAMPLE_REPO,
        users: {
          canPush: [],
          canAuthorise: ['*'],
        },
      });

      const result = await db.isUserPushAllowed('myrepo', 'charlie');
      expect(result).toBe(false);
    });

    it('returns false if user is in neither', async () => {
      vi.mocked(mongo.getRepoByUrl).mockResolvedValue({
        ...SAMPLE_REPO,
        users: {
          canPush: [],
          canAuthorise: [],
        },
      });

      const result = await db.isUserPushAllowed('myrepo', 'charlie');
      expect(result).toBe(false);
    });

    it('returns false if repo is not registered', async () => {
      vi.mocked(mongo.getRepoByUrl).mockResolvedValue(null);

      const result = await db.isUserPushAllowed('myrepo', 'charlie');
      expect(result).toBe(false);
    });
  });
});
