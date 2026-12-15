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

/*
 * The API reference page runs Scalar, which is self-hosted rather than loaded
 * from a CDN, so the page works offline and the version is pinned in
 * package.json. `@scalar/api-reference` is a dev dependency: `vite build`
 * copies its single-file browser bundle into the UI build (see
 * vite.config.ts), and production serves it from there.
 *
 * This module is imported by vite.config.ts, so it must stay free of server
 * imports.
 */

import path from 'path';
import type { RequestHandler } from 'express';

/** URL the API reference page loads Scalar from. */
export const SCALAR_SCRIPT_URL = '/vendor/scalar-api-reference.js';

/**
 * Scalar settings that keep the page self-contained: no request proxying
 * through proxy.scalar.com, no telemetry, and no Scalar-hosted agent chat.
 */
export const scalarConfig = {
  proxyUrl: '',
  telemetry: false,
  agent: { disabled: true },
  showDeveloperTools: 'never',
};

/**
 * @param {string} packageEntry the resolved entry file of `@scalar/api-reference`
 * @return {string} the path of its single-file browser bundle
 */
export const scalarBundlePath = (packageEntry: string): string =>
  path.join(path.dirname(packageEntry), 'browser', 'standalone.js');

/**
 * Serves Scalar straight from the dev dependency, for a dev server running
 * before `npm run build-ui`. Mounted after the static UI build, so a built
 * copy wins; without the dependency (production) the request falls through.
 * @param {Request} _req the request
 * @param {Response} res the response
 * @param {NextFunction} next the next handler
 */
export const serveScalarFromPackage: RequestHandler = (_req, res, next) => {
  let bundle: string;
  try {
    bundle = scalarBundlePath(require.resolve('@scalar/api-reference'));
  } catch {
    next();
    return;
  }
  res.sendFile(bundle, (err) => {
    if (err) next(err);
  });
};
