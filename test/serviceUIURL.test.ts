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

import { describe, it, afterEach, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { Request } from 'express';

import { getServiceUIURL } from '../src/service/urls';
import * as config from '../src/config';

const genSimpleServer = () => {
  const app = express();
  app.get('/', (req, res) => {
    res.type('html');
    res.send(getServiceUIURL(req));
  });
  return app;
};

describe('serviceUIURL', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('derives the URL from the request when domains.service is unset', async () => {
    const app = genSimpleServer();
    const res = await request(app).get('/').set('Host', 'ui.example.test');

    expect(res.status).toBe(200);
    expect(res.text).toBe('http://ui.example.test');
  });

  it('rewrites the configured server port to the UI port', async () => {
    const app = genSimpleServer();
    const res = await request(app).get('/').set('Host', 'localhost:8000');

    expect(res.status).toBe(200);
    expect(res.text).toBe('http://localhost:8080');
  });

  it('returns domains.service unchanged and ignores the request host', async () => {
    const serviceURL = 'https://review.example.test';
    const spy = vi.spyOn(config, 'getDomains').mockReturnValue({ service: serviceURL });

    const app = genSimpleServer();
    const res = await request(app).get('/').set('Host', 'localhost:8000');

    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(res.text).toBe(serviceURL);
  });

  it('normalises ssh protocol to https', () => {
    const req = {
      protocol: 'ssh',
      headers: { host: 'proxy.example.test' },
    } as unknown as Request;

    expect(getServiceUIURL(req)).toBe('https://proxy.example.test');
  });
});
