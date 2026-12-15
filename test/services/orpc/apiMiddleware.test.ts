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
import express, { Express } from 'express';
import request from 'supertest';
import { createApiMiddleware } from '../../../src/service/orpc';
import { Proxy } from '../../../src/proxy';
import * as config from '../../../src/config';

describe('API middleware', () => {
  let app: Express;

  beforeEach(() => {
    vi.spyOn(config, 'getAPIAuthMethods').mockReturnValue([]);

    app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(createApiMiddleware(new Proxy()));
    app.use((req, res) => {
      res.set('x-fallthrough-method', req.method).status(404).send('fallthrough');
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('request bodies the Express parsers skip', () => {
    // Had oRPC read these bodies (it would read any size), the string, form
    // data or invalid JSON would fail the procedure's body schema with a 400
    // before the handler's 401. The body stays small because the server answers
    // without reading it, and a large upload would then fail with EPIPE.
    const unparsedBody = 'not an object';
    it.each([['text/plain'], ['multipart/form-data; boundary=xyz']])(
      'is not read by oRPC for %s',
      async (contentType) => {
        const res = await request(app)
          .post('/api/v1/push/123/reject')
          .set('Content-Type', contentType)
          .send(unparsedBody);

        expect(res.status).toBe(401);
      },
    );

    it('is not read by oRPC when there is no content type', async () => {
      // supertest sends a Buffer without a Content-Type header
      const res = await request(app)
        .post('/api/v1/push/123/reject')
        .send(Buffer.from(unparsedBody));

      expect(res.status).toBe(401);
    });
  });

  describe('HEAD requests', () => {
    it('are answered by the matching GET procedure without a body', async () => {
      const res = await request(app).head('/api/v1/healthcheck');

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.text).toBeUndefined();
    });

    it('fall through as HEAD when no procedure matches', async () => {
      const res = await request(app).head('/api/v1/does-not-exist');

      expect(res.status).toBe(404);
      expect(res.headers['x-fallthrough-method']).toBe('HEAD');
    });
  });
});
