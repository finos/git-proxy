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

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig({
  root: repoRoot,
  resolve: {
    // allow plugins to import from source
    alias: [{ find: /^@finos\/git-proxy\/(.*)$/, replacement: path.join(repoRoot, 'src/$1') }],
  },
  test: {
    pool: 'forks',
    fileParallelism: false,
    exclude: [...configDefaults.exclude, '**/e2e/**', '**/git-integration/**'],
    coverage: {
      provider: 'v8',
      reportsDirectory: path.join(repoRoot, 'coverage'),
      reporter: ['text', 'lcov'],
      include: ['src/**/*.ts'],
      exclude: [
        'dist',
        'packages',
        'plugins',
        'scripts',
        'src/**/types.ts',
        'src/config/generated',
        'src/constants',
        'src/contents',
        'src/types',
        'src/ui',
        'website',
      ],
      thresholds: {
        lines: 80,
      },
    },
  },
});
