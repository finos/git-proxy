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

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import * as preprocessor from '../src/proxy/processors/pre-processor/parseAction';
import * as db from '../src/db';
import * as config from '../src/config';
import * as configFile from '../src/config/file';
import { Request } from 'express';

let testRepo: db.Repo | null = null;

const TEST_REPO = {
  url: 'https://github.com/finos/git-proxy.git',
  name: 'git-proxy',
  project: 'finos',
};

describe('Pre-processor: parseAction', () => {
  beforeAll(async () => {
    // make sure the test repo exists as the presence of the repo makes a difference to handling of urls
    testRepo = await db.getRepoByUrl(TEST_REPO.url);
    if (!testRepo) {
      testRepo = await db.createRepo(TEST_REPO);
    }
  });

  afterAll(async () => {
    // If we created the testRepo, clean it up
    if (testRepo?._id) {
      await db.deleteRepo(testRepo._id);
    }
  });

  it('should be able to parse a pull request into an action', async () => {
    const req = {
      originalUrl: '/github.com/finos/git-proxy.git/git-upload-pack',
      method: 'GET',
      headers: { 'content-type': 'application/x-git-upload-pack-request' },
    } as Request;

    const action = await preprocessor.exec(req);
    expect(action.timestamp).toBeGreaterThan(0);
    expect(action.id).not.toBeFalsy();
    expect(action.type).toBe('pull');
    expect(action.url).toBe('https://github.com/finos/git-proxy.git');
  });

  it('should be able to parse a pull request with a legacy path into an action', async () => {
    const req = {
      originalUrl: '/finos/git-proxy.git/git-upload-pack',
      method: 'GET',
      headers: { 'content-type': 'application/x-git-upload-pack-request' },
    } as Request;

    const action = await preprocessor.exec(req);
    expect(action.timestamp).toBeGreaterThan(0);
    expect(action.id).not.toBeFalsy();
    expect(action.type).toBe('pull');
    expect(action.url).toBe('https://github.com/finos/git-proxy.git');
  });

  it('should be able to parse a push request into an action', async () => {
    const req = {
      originalUrl: '/github.com/finos/git-proxy.git/git-receive-pack',
      method: 'POST',
      headers: { 'content-type': 'application/x-git-receive-pack-request' },
    } as Request;

    const action = await preprocessor.exec(req);
    expect(action.timestamp).toBeGreaterThan(0);
    expect(action.id).not.toBeFalsy();
    expect(action.type).toBe('push');
    expect(action.url).toBe('https://github.com/finos/git-proxy.git');
  });

  it('should be able to parse a push request with a legacy path into an action', async () => {
    const req = {
      originalUrl: '/finos/git-proxy.git/git-receive-pack',
      method: 'POST',
      headers: { 'content-type': 'application/x-git-receive-pack-request' },
    } as Request;

    const action = await preprocessor.exec(req);
    expect(action.timestamp).toBeGreaterThan(0);
    expect(action.id).not.toBeFalsy();
    expect(action.type).toBe('push');
    expect(action.url).toBe('https://github.com/finos/git-proxy.git');
  });

  describe('custom default Git host', () => {
    let tempDir: string;
    let tempUserFile: string;
    let oldEnv: NodeJS.ProcessEnv;
    let originalConfigFile: string;

    beforeEach(() => {
      oldEnv = { ...process.env };
      tempDir = fs.mkdtempSync('gitproxy-parseaction-');
      tempUserFile = path.join(tempDir, 'test-settings.json');
      originalConfigFile = configFile.getConfigFile();
      configFile.setConfigFile(tempUserFile);
      delete process.env.GIT_PROXY_DEFAULT_HOST;
    });

    afterEach(() => {
      if (fs.existsSync(tempUserFile)) {
        fs.rmSync(tempUserFile);
      }
      if (fs.existsSync(tempDir)) {
        fs.rmdirSync(tempDir);
      }
      process.env = { ...oldEnv };
      configFile.setConfigFile(originalConfigFile);
      config.invalidateCache();
    });

    it('uses defaultGitHost from the config file for a legacy path that is not in the DB', async () => {
      fs.writeFileSync(tempUserFile, JSON.stringify({ defaultGitHost: 'gitlab.com' }));
      config.invalidateCache();

      const req = {
        originalUrl: '/unknown-org/unknown-repo.git/git-upload-pack',
        method: 'GET',
        headers: { 'content-type': 'application/x-git-upload-pack-request' },
      } as Request;

      const action = await preprocessor.exec(req);
      expect(action.url).toBe('https://gitlab.com/unknown-org/unknown-repo.git');
    });

    it('uses GIT_PROXY_DEFAULT_HOST for a legacy path that is not in the DB', async () => {
      fs.writeFileSync(tempUserFile, JSON.stringify({ defaultGitHost: 'gitlab.com' }));
      process.env.GIT_PROXY_DEFAULT_HOST = 'git.example.com';
      vi.resetModules();

      const fileModule = await import('../src/config/file');
      fileModule.setConfigFile(tempUserFile);
      const parseAction = await import('../src/proxy/processors/pre-processor/parseAction');

      const req = {
        originalUrl: '/unknown-org/unknown-repo.git/git-receive-pack',
        method: 'POST',
        headers: { 'content-type': 'application/x-git-receive-pack-request' },
      } as Request;

      const action = await parseAction.exec(req);
      expect(action.url).toBe('https://git.example.com/unknown-org/unknown-repo.git');
    });

    it('leaves a v2 path with an explicit known host unchanged when defaultGitHost differs', async () => {
      fs.writeFileSync(tempUserFile, JSON.stringify({ defaultGitHost: 'gitlab.com' }));
      config.invalidateCache();

      const req = {
        originalUrl: '/github.com/finos/git-proxy.git/git-upload-pack',
        method: 'GET',
        headers: { 'content-type': 'application/x-git-upload-pack-request' },
      } as Request;

      const action = await preprocessor.exec(req);
      expect(action.url).toBe('https://github.com/finos/git-proxy.git');
    });
  });
});
