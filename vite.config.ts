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

import fs from 'fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { SCALAR_SCRIPT_URL, scalarBundlePath } from './src/service/orpc/scalar';

/** Copies Scalar's browser bundle into the build for the API reference page. */
const vendorScalar = (): Plugin => ({
  name: 'git-proxy:vendor-scalar',
  apply: 'build',
  async generateBundle() {
    const entry = await this.resolve('@scalar/api-reference');
    if (!entry) {
      return this.error(
        '@scalar/api-reference is not installed; it is needed for the API reference',
      );
    }
    this.emitFile({
      type: 'asset',
      fileName: SCALAR_SCRIPT_URL.slice(1),
      source: await fs.promises.readFile(scalarBundlePath(entry.id)),
    });
  },
});

export default ({ mode }: { mode: string }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiPort = env.GIT_PROXY_UI_PORT || '8080';
  const apiTarget = `http://127.0.0.1:${apiPort}`;
  return defineConfig({
    build: {
      outDir: 'dist/build',
    },
    server: {
      port: 3000,
      watch: {
        ignored: ['**/.data/**', '**/.remote/**', '**/.tmp/**'],
      },
    },
    plugins: [tailwindcss(), react(), vendorScalar()],
    publicDir: 'src/ui/public',
    define: {
      'process.env': JSON.stringify(env),
    },
  });
};
