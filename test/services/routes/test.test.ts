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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express, { Express, RequestHandler } from 'express';
import request from 'supertest';
import { createApiMiddleware } from '../../../src/service/orpc';
import { Proxy } from '../../../src/proxy';
import * as config from '../../../src/config';
import * as db from '../../../src/db';
import { AuthenticationElementType } from '../../../src/config/generated/config';

const newApp = (
  user?: { username: string; admin: boolean },
  apiMiddleware: RequestHandler = createApiMiddleware(new Proxy()),
): Express => {
  const app = express();
  app.use(express.json());

  if (user) {
    app.use((req, _res, next) => {
      req.user = user;
      next();
    });
  }

  app.use(apiMiddleware);
  return app;
};

describe('Test cleanup API', () => {
  beforeEach(() => {
    vi.spyOn(config, 'getAPIAuthMethods').mockReturnValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('requires an admin user before deleting push data', async () => {
    const deletePush = vi.spyOn(db, 'deletePush').mockResolvedValue();

    const res = await request(newApp({ username: 'alice', admin: false })).delete(
      '/api/v1/test/push/push-1',
    );

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: 'Admin access required' });
    expect(deletePush).not.toHaveBeenCalled();
  });

  it('deletes push data for admin users', async () => {
    const deletePush = vi.spyOn(db, 'deletePush').mockResolvedValue();

    const res = await request(newApp({ username: 'admin', admin: true })).delete(
      '/api/v1/test/push/push-1',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'Push push-1 deleted' });
    expect(deletePush).toHaveBeenCalledWith('push-1');
  });

  it('deletes user data for admin users', async () => {
    const deleteUser = vi.spyOn(db, 'deleteUser').mockResolvedValue();

    const res = await request(newApp({ username: 'admin', admin: true })).delete(
      '/api/v1/test/user/alice',
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ message: 'User alice deleted' });
    expect(deleteUser).toHaveBeenCalledWith('alice');
  });

  it('returns cleanup failures without leaking implementation errors', async () => {
    vi.spyOn(db, 'deleteUser').mockRejectedValue(new Error());

    const res = await request(newApp({ username: 'admin', admin: true })).delete(
      '/api/v1/test/user/alice',
    );

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ message: 'Failed to delete user' });
  });

  it('requires a JWT when JWT API authentication is enabled', async () => {
    vi.mocked(config.getAPIAuthMethods).mockReturnValue([
      { type: 'jwt' as AuthenticationElementType, enabled: true, jwtConfig: {} as any },
    ]);
    const deletePush = vi.spyOn(db, 'deletePush').mockResolvedValue();

    const res = await request(newApp()).delete('/api/v1/test/push/push-1');

    expect(res.status).toBe(401);
    expect(res.text).toBe('No token provided\n');
    expect(deletePush).not.toHaveBeenCalled();
  });

  it('is not mounted outside the test environment', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    const orpc = await import('../../../src/service/orpc');
    const { Proxy: FreshProxy } = await import('../../../src/proxy');
    const deletePush = vi.spyOn(db, 'deletePush').mockResolvedValue();

    const app = newApp(
      { username: 'admin', admin: true },
      orpc.createApiMiddleware(new FreshProxy()),
    );
    app.use((_req, res) => {
      res.status(404).send('fallthrough');
    });
    const res = await request(app).delete('/api/v1/test/push/push-1');

    expect(res.status).toBe(404);
    expect(res.text).toBe('fallthrough');
    expect(deletePush).not.toHaveBeenCalled();
  });
});
