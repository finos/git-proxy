#!/usr/bin/env tsx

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
 * Regenerate website/docs/development/plugin-catalog.mdx. Run with `npm run docs:plugin-catalog`.
 */

import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';

import { catalogPath, collectCatalog, renderCatalog, repoRoot } from './plugin-catalog';

const main = async () => {
  const catalog = renderCatalog(await collectCatalog());
  writeFileSync(catalogPath, catalog);
  console.log(`Wrote ${relative(repoRoot, catalogPath)}`);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
