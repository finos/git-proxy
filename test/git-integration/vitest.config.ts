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

/**
 * Real-git integration suite: no mocks, no Docker. Each file starts its own upstream (git
 * http-backend over HTTPS) and its own GitProxy process, so files can run in parallel; each proxy
 * is a full Node process, so keep the worker count modest.
 *
 *   npx vitest run --config test/git-integration/vitest.config.ts
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'git-integration',
    dir: __dirname,
    include: ['**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: Number(process.env.GIT_INTEGRATION_WORKERS ?? 2),
    testTimeout: 120_000,
    hookTimeout: 120_000,
    // Scenarios inside a file share one proxy and one upstream and are written to run in order.
    sequence: { concurrent: false },
  },
});
