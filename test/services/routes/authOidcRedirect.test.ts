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
import request from 'supertest';
import express, { Express, NextFunction, Request, Response } from 'express';

import authRoutes from '../../../src/service/routes/auth';
import { getPassport } from '../../../src/service/passport';
import * as config from '../../../src/config';

type PassportVerifyCallback = (err: unknown, user?: unknown, info?: unknown) => void;

const fakeUser = {
  username: 'oidc-user',
  email: 'oidc-user@example.test',
  displayName: 'OIDC User',
  admin: false,
  title: '',
  scmIdentities: {},
};

describe('OIDC callback redirect', () => {
  let authenticateResult: { err: unknown; user: unknown; info: unknown };
  let logInError: unknown;

  const newApp = (): Express => {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as any).logIn = (_user: unknown, callback: (err?: unknown) => void) => {
        callback(logInError ?? null);
      };
      next();
    });
    app.use('/auth', authRoutes.router);
    return app;
  };

  const getCallback = (host: string) =>
    request(newApp()).get('/auth/openidconnect/callback').set('Host', host).redirects(0);

  beforeEach(() => {
    authenticateResult = { err: null, user: fakeUser, info: undefined };
    logInError = null;

    vi.spyOn(getPassport(), 'authenticate').mockImplementation(((
      _strategy: unknown,
      optionsOrCallback?: unknown,
      maybeCallback?: unknown,
    ) => {
      const customCallback =
        typeof optionsOrCallback === 'function'
          ? optionsOrCallback
          : typeof maybeCallback === 'function'
            ? maybeCallback
            : undefined;

      if (typeof customCallback === 'function') {
        return (_req: Request, _res: Response, _next: NextFunction) => {
          (customCallback as PassportVerifyCallback)(
            authenticateResult.err,
            authenticateResult.user,
            authenticateResult.info,
          );
        };
      }

      return (_req: Request, _res: Response, next: NextFunction) => next();
    }) as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redirects a successful login to the request-derived service UI URL', async () => {
    const res = await getCallback('ui.example.test');

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://ui.example.test/dashboard/profile');
  });

  it('rewrites Host localhost:8000 to the UI port in the redirect', async () => {
    const res = await getCallback('localhost:8000');

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://localhost:8080/dashboard/profile');
  });

  it('uses domains.service for the redirect even when Host differs', async () => {
    vi.spyOn(config, 'getDomains').mockReturnValue({ service: 'https://review.example.test' });

    const res = await getCallback('ui.example.test');

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://review.example.test/dashboard/profile');
  });

  it('does not redirect using the old getUIHost():getUIPort() concatenation', async () => {
    vi.spyOn(config, 'getUIHost').mockReturnValue('http://old-ui-host');
    vi.spyOn(config, 'getUIPort').mockReturnValue(9999);

    const res = await getCallback('ui.example.test');

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('http://ui.example.test/dashboard/profile');
    expect(res.headers.location).not.toContain('old-ui-host');
    expect(res.headers.location).not.toContain(':9999');
  });

  it('returns 500 and does not redirect when passport reports an auth error', async () => {
    authenticateResult = { err: new Error('oidc failed'), user: undefined, info: undefined };

    const res = await getCallback('ui.example.test');

    expect(res.status).toBe(500);
    expect(res.headers.location).toBeUndefined();
  });

  it('returns 401 and does not redirect when passport returns no user', async () => {
    authenticateResult = { err: null, user: false, info: { message: 'no user' } };

    const res = await getCallback('ui.example.test');

    expect(res.status).toBe(401);
    expect(res.headers.location).toBeUndefined();
  });

  it('returns 500 and does not redirect when req.logIn fails', async () => {
    logInError = new Error('session write failed');

    const res = await getCallback('ui.example.test');

    expect(res.status).toBe(500);
    expect(res.headers.location).toBeUndefined();
  });
});
