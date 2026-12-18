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
 * Builds the plugin catalog page of the docs website from the plugin objects
 * exported by the plugin packages under `plugins/`.
 *
 * Plugin sources import `@finos/git-proxy/*`, which must resolve to `src/*`:
 * the vitest config aliases it, and `generate-plugin-catalog.ts` is run by tsx
 * with `tsconfig.plugin-catalog.json`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ActionPlugin, PluginLoader, PushActionPlugin, isCompatiblePlugin } from '../src/plugin';

export const repoRoot = join(__dirname, '..');
export const catalogPath = join(repoRoot, 'website/docs/development/plugin-catalog.mdx');
export const generateCommand = 'npm run docs:plugin-catalog';

const repoTreeUrl = 'https://github.com/finos/git-proxy/tree/main';

/** Plugin packages listed in the catalog, as directories relative to the repository root. */
export const catalogPackages = ['plugins/git-proxy-plugin-samples'];

/** A public entry point of a plugin package, with every `exports` specifier that resolves to it. */
export interface PluginEntryPoint {
  specifier: string;
  aliases: string[];
  sourcePath: string;
  folderUrl: string;
}

export interface CatalogEntry {
  entryPoint: PluginEntryPoint;
  plugins: ActionPlugin[];
}

/**
 * Map an `exports` target to its source file, so plugins are loaded without building the package.
 * @param {string} packageDir absolute path of the package
 * @param {string} target the `exports` target, e.g. `./dist/foo/index.js`
 * @return {string} absolute path of the source file
 */
function sourceForTarget(packageDir: string, target: string): string {
  const distSource = /^\.\/dist\/(.+)\.js$/.exec(target);
  const source = distSource ? join(packageDir, `${distSource[1]}.ts`) : join(packageDir, target);
  if (!existsSync(source)) {
    throw new Error(`No source file found for export target ${target} (looked for ${source})`);
  }
  return source;
}

/**
 * Order the subpaths that point to the same file: named subpaths before `.`,
 * extensionless before ones with a file extension, then by package.json order.
 * @param {string} a subpath
 * @param {string} b subpath
 * @return {number} sort order
 */
function compareSubpaths(a: string, b: string): number {
  const rank = (subpath: string) => (subpath === '.' ? 2 : posix.extname(subpath) ? 1 : 0);
  return rank(a) - rank(b);
}

/**
 * List the public entry points of a plugin package from its package.json `exports`.
 * @param {string} packageRelDir package directory relative to the repository root
 * @return {PluginEntryPoint[]} entry points, in package.json order
 */
export function listEntryPoints(packageRelDir: string): PluginEntryPoint[] {
  const packageDir = join(repoRoot, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  const exportsMap: Record<string, string> =
    typeof pkg.exports === 'string' ? { '.': pkg.exports } : (pkg.exports ?? { '.': pkg.main });

  const subpathsBySource = new Map<string, string[]>();
  for (const [subpath, target] of Object.entries(exportsMap)) {
    const source = sourceForTarget(packageDir, target);
    subpathsBySource.set(source, [...(subpathsBySource.get(source) ?? []), subpath]);
  }

  const toSpecifier = (subpath: string) => posix.join(pkg.name, subpath);
  return [...subpathsBySource].map(([sourcePath, subpaths]) => {
    const [primary, ...aliases] = [...subpaths].sort(compareSubpaths);
    const folder = relative(repoRoot, dirname(sourcePath)).split(sep).join('/');
    return {
      specifier: toSpecifier(primary),
      aliases: aliases.map(toSpecifier),
      sourcePath,
      folderUrl: `${repoTreeUrl}/${folder}`,
    };
  });
}

/**
 * Load an entry point and pick out its plugins the way PluginLoader does.
 * @param {PluginEntryPoint} entryPoint the entry point to load
 * @return {Promise<ActionPlugin[]>} plugins exported by the entry point
 */
async function loadEntryPointPlugins(entryPoint: PluginEntryPoint): Promise<ActionPlugin[]> {
  const mod = await import(pathToFileURL(entryPoint.sourcePath).href);
  // load-plugin hands PluginLoader the `default` export (module.exports for CommonJS)
  const loader = new PluginLoader([entryPoint.specifier]);
  const { pushAction, pullAction } = await loader['_getPluginObjects'](mod.default);
  return [...pushAction, ...pullAction];
}

/**
 * Collect the plugins of every catalog package.
 * @param {string[]} packages package directories relative to the repository root
 * @return {Promise<CatalogEntry[]>} one entry per package entry point
 */
export async function collectCatalog(
  packages: string[] = catalogPackages,
): Promise<CatalogEntry[]> {
  const entries: CatalogEntry[] = [];
  for (const packageRelDir of packages) {
    for (const entryPoint of listEntryPoints(packageRelDir)) {
      const plugins = await loadEntryPointPlugins(entryPoint);
      if (plugins.length === 0) {
        throw new Error(`Entry point ${entryPoint.specifier} does not export any plugin`);
      }
      entries.push({ entryPoint, plugins });
    }
  }
  return entries;
}

const pluginName = (plugin: ActionPlugin): string => plugin.displayName ?? plugin.constructor.name;

const isPush = (plugin: ActionPlugin): boolean =>
  isCompatiblePlugin(plugin, 'isGitProxyPushActionPlugin');

const anchor = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

const code = (text: string): string => `\`${text}\``;

/**
 * Escape the characters MDX would parse as JSX in a paragraph. Markdown formatting is kept.
 * @param {string} text plain text or markdown
 * @return {string} MDX-safe text on a single line
 */
export function escapeMdx(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[{}]/g, (char) => `\\${char}`)
    .replace(/</g, '&lt;');
}

/**
 * Render a markdown table with padded columns, as prettier formats it.
 * @param {string[]} header column headers
 * @param {string[][]} rows table cells
 * @return {string} markdown table
 */
function renderTable(header: string[], rows: string[][]): string {
  const widths = header.map((_, i) => Math.max(3, ...[header, ...rows].map((r) => r[i].length)));
  const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  return [line(header), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

/**
 * Render a single plugin section.
 * @param {ActionPlugin} plugin the plugin
 * @param {CatalogEntry} entry the entry point it was loaded from
 * @return {string} markdown section
 */
function renderPlugin(plugin: ActionPlugin, entry: CatalogEntry): string {
  const { entryPoint } = entry;
  const chains = (plugin as PushActionPlugin).chains;
  const siblings = entry.plugins.filter((p) => p !== plugin).map(pluginName);

  const details = [
    `- **Type:** ${isPush(plugin) ? 'Push' : 'Pull'}`,
    `- **Phase:** ${code(plugin.phase)}`,
    ...(isPush(plugin)
      ? [`- **Chains:** ${chains?.length ? chains.map(code).join(', ') : 'all'}`]
      : []),
    `- **Collectible:** ${plugin.isCollectible ? 'yes' : 'no'}`,
    `- **Specifier:** ${code(entryPoint.specifier)}` +
      (entryPoint.aliases.length ? ` (alias: ${entryPoint.aliases.map(code).join(', ')})` : ''),
    ...(siblings.length ? [`- **Also loads:** ${siblings.join(', ')}`] : []),
    `- **Source:** [README and code](${entryPoint.folderUrl})`,
  ];

  return [
    `### ${pluginName(plugin)}`,
    escapeMdx(plugin.description ?? ''),
    details.join('\n'),
  ].join('\n\n');
}

/**
 * Render the catalog page.
 * @param {CatalogEntry[]} entries catalog entries from {@link collectCatalog}
 * @return {string} the MDX page
 */
export function renderCatalog(entries: CatalogEntry[]): string {
  for (const { entryPoint, plugins } of entries) {
    for (const plugin of plugins) {
      if (!plugin.description?.trim()) {
        throw new Error(
          `Plugin ${pluginName(plugin)} (${entryPoint.specifier}) has no description. ` +
            'Set the `description` plugin option so it can be listed in the plugin catalog.',
        );
      }
    }
  }

  const rows = entries.flatMap((entry) =>
    entry.plugins.map((plugin) => {
      const name = pluginName(plugin);
      return [
        `[${name}](#${anchor(name)})`,
        isPush(plugin) ? 'Push' : 'Pull',
        code(plugin.phase),
        code(entry.entryPoint.specifier),
      ];
    }),
  );

  const sections = entries.flatMap((entry) =>
    entry.plugins.map((plugin) => renderPlugin(plugin, entry)),
  );

  return [
    [
      '---',
      'title: Plugin catalog',
      'description: Plugins maintained in the GitProxy repository, what they do and how to enable them.',
      '---',
    ].join('\n'),
    `{/* DO NOT EDIT, generated by \`${generateCommand}\` from the plugin objects' options. */}`,
    'This catalog lists the plugins maintained in the GitProxy repository, as published in ' +
      '[`@finos/git-proxy-plugin-samples`](https://www.npmjs.com/package/@finos/git-proxy-plugin-samples). ' +
      'It is generated from the plugin objects themselves, so the name, phase, chains and description ' +
      'below always match the plugin code. See [Plugins](./plugins.mdx) for how plugins work and how to write your own.',
    'To enable a plugin, install its package next to GitProxy and add its specifier to the `plugins` ' +
      'array in `proxy.config.json`. A specifier loads every plugin exported by that entry point.',
    '```json\n{\n  "plugins": ["@finos/git-proxy-plugin-samples/customSecretScanner"]\n}\n```',
    '## Summary',
    renderTable(['Plugin', 'Type', 'Phase', 'Specifier'], rows),
    '## Plugins',
    ...sections,
  ]
    .join('\n\n')
    .concat('\n');
}
