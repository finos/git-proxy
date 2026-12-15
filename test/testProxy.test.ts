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

import { describe, it, expect, beforeEach, afterEach, vi, afterAll } from 'vitest';

vi.mock('http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('http')>();
  // src/proxy/index.ts uses the default import, so mock it there too.
  const createServer = vi.fn();
  return {
    ...actual,
    default: { ...actual, createServer },
    createServer,
  };
});

vi.mock('https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('https')>();
  // src/proxy/index.ts uses the default import, so mock it there too.
  const createServer = vi.fn();
  return {
    ...actual,
    default: { ...actual, createServer },
    createServer,
  };
});

vi.mock('../src/proxy/routes', () => ({
  getRouter: vi.fn(),
}));

vi.mock('../src/config', () => ({
  getTLSEnabled: vi.fn(),
  getTLSKeyPemPath: vi.fn(),
  getTLSCertPemPath: vi.fn(),
  getPlugins: vi.fn(),
  getEventHandlers: vi.fn(() => []),
  getAuthorisedList: vi.fn(),
  getSSHConfig: vi.fn(() => ({ enabled: false })),
  getMaxPackSizeBytes: vi.fn(() => 500 * 1024 * 1024),
  getServerPort: vi.fn(() => 8000),
  getHttpsServerPort: vi.fn(() => 8443),
  isCacheEnabled: vi.fn(() => false),
}));

vi.mock('../src/proxy/processors/push-action/cache-manager', () => ({
  cacheManager: { prepare: vi.fn() },
}));

vi.mock('../src/db', () => ({
  getRepos: vi.fn(),
  createRepo: vi.fn(),
  addUserCanPush: vi.fn(),
  addUserCanAuthorise: vi.fn(),
  runMigrations: vi.fn(),
}));

vi.mock('../src/plugin', () => ({
  PluginLoader: vi.fn(),
}));

vi.mock('../src/proxy/chain', () => ({
  default: {},
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(),
  };
});

// Import mocked modules
import * as http from 'http';
import * as https from 'https';
import * as routes from '../src/proxy/routes';
import * as config from '../src/config';
import * as db from '../src/db';
import * as plugin from '../src/plugin';
import * as fs from 'fs';
import { cacheManager } from '../src/proxy/processors/push-action/cache-manager';

// Import the class under test
import { Proxy } from '../src/proxy/index';

interface MockServer {
  listen: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
}

interface MockRouter {
  use: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  stack: any[];
}

describe('Proxy', () => {
  let proxy: Proxy;
  let mockHttpServer: MockServer;
  let mockHttpsServer: MockServer;
  let mockRouter: MockRouter;
  let mockPluginLoader: { load: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    // Reset all mocks
    vi.clearAllMocks();

    proxy = new Proxy();

    // Setup mock servers
    mockHttpServer = {
      listen: vi.fn().mockImplementation((port: number, callback?: () => void) => {
        if (callback) setImmediate(callback);
        return mockHttpServer;
      }),
      close: vi.fn().mockImplementation((callback?: () => void) => {
        if (callback) setImmediate(callback);
        return mockHttpServer;
      }),
      on: vi.fn().mockReturnThis(),
    };

    mockHttpsServer = {
      listen: vi.fn().mockImplementation((port: number, callback?: () => void) => {
        if (callback) setImmediate(callback);
        return mockHttpsServer;
      }),
      close: vi.fn().mockImplementation((callback?: () => void) => {
        if (callback) setImmediate(callback);
        return mockHttpsServer;
      }),
      on: vi.fn().mockReturnThis(),
    };

    // Setup mock router - create a function that Express can use
    const routerFunction = vi.fn();
    mockRouter = Object.assign(routerFunction, {
      use: vi.fn(),
      get: vi.fn(),
      post: vi.fn(),
      stack: [],
    });

    // Setup mock plugin loader
    mockPluginLoader = {
      load: vi.fn().mockResolvedValue(undefined),
    };

    // Configure mocks
    vi.mocked(http.createServer).mockReturnValue(mockHttpServer as any);
    vi.mocked(https.createServer).mockReturnValue(mockHttpsServer as any);
    vi.mocked(routes.getRouter).mockResolvedValue(mockRouter as any);
    vi.mocked(config.getTLSEnabled).mockReturnValue(false);
    vi.mocked(config.getTLSKeyPemPath).mockReturnValue(undefined);
    vi.mocked(config.getTLSCertPemPath).mockReturnValue(undefined);
    vi.mocked(config.getPlugins).mockReturnValue(['mock-plugin']);
    vi.mocked(config.getAuthorisedList).mockReturnValue([
      { project: 'test-proj', name: 'test-repo', url: 'test-url' },
    ]);
    vi.mocked(db.getRepos).mockResolvedValue([]);
    vi.mocked(db.createRepo).mockResolvedValue({
      _id: 'mock-repo-id',
      project: 'test-proj',
      name: 'test-repo',
      url: 'test-url',
      users: { canPush: [], canAuthorise: [] },
    });
    vi.mocked(db.addUserCanPush).mockResolvedValue(undefined);
    vi.mocked(db.addUserCanAuthorise).mockResolvedValue(undefined);
    vi.mocked(db.runMigrations).mockResolvedValue(undefined);
    vi.mocked(plugin.PluginLoader).mockImplementation(function () {
      return mockPluginLoader as any;
    });
    vi.mocked(fs.readFileSync).mockReturnValue(Buffer.from('mock-cert'));
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await proxy.stop();
  });

  afterAll(() => {
    vi.resetModules();
  });

  describe('start()', () => {
    it('should start the HTTP server', async () => {
      await proxy.start();
      const app = proxy.getExpressApp();
      expect(app).toBeTruthy();
      expect(mockHttpServer.listen).toHaveBeenCalledWith(8000, expect.any(Function));
    });

    it('should prepare the repository cache when it is enabled', async () => {
      vi.mocked(config.isCacheEnabled).mockReturnValueOnce(true);

      await proxy.start();

      expect(cacheManager.prepare).toHaveBeenCalledOnce();
    });

    it('should leave the repository cache alone when it is disabled', async () => {
      await proxy.start();

      expect(cacheManager.prepare).not.toHaveBeenCalled();
    });

    it('should set up express app after starting', async () => {
      const proxy = new Proxy();
      expect(proxy.getExpressApp()).toBeNull();

      await proxy.start();

      expect(proxy.getExpressApp()).not.toBeNull();
      expect(proxy.getExpressApp()).toBeTypeOf('function');

      await proxy.stop();
    });
  });

  describe('getExpressApp()', () => {
    it('should return null before start() is called', () => {
      const proxy = new Proxy();

      expect(proxy.getExpressApp()).toBeNull();
    });

    it('should return express app after start() is called', async () => {
      const proxy = new Proxy();

      await proxy.start();

      const app = proxy.getExpressApp();
      expect(app).not.toBeNull();
      expect(app).toBeTypeOf('function');
      expect(app?.use).toBeTypeOf('function');

      await proxy.stop();
    });
  });

  describe('stop()', () => {
    it('should stop without errors', async () => {
      await proxy.start();
      await expect(proxy.stop()).resolves.toBeUndefined();
    });

    it('should resolve successfully when no servers are running', async () => {
      const proxy = new Proxy();

      await proxy.stop();

      expect(mockHttpServer.close).not.toHaveBeenCalled();
      expect(mockHttpsServer.close).not.toHaveBeenCalled();
    });
  });
});
