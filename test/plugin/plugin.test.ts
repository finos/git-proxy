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

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { rmSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import {
  isCompatiblePlugin,
  PushActionPlugin,
  PullActionPlugin,
  PluginLoader,
  PushPhase,
  PullPhase,
} from '../../src/plugin';

// On Windows, ESM requires file:// URLs instead of absolute paths
const toPluginPath = (filePath: string): string => {
  return process.platform === 'win32' ? pathToFileURL(filePath).href : filePath;
};

const testPackagePath = join(__dirname, '../fixtures', 'test-package');

describe('loading plugins from packages', () => {
  beforeAll(() => {
    // Use shell: true for cross-platform compatibility (npm.cmd on Windows)
    spawnSync('npm', ['install'], { cwd: testPackagePath, timeout: 30000, shell: true });
  });

  describe('CommonJS syntax', { timeout: 10000 }, () => {
    it('should load plugins that are the default export (module.exports = pluginObj)', async () => {
      const loader = new PluginLoader([toPluginPath(join(testPackagePath, 'default-export.js'))]);
      await loader.load();
      expect(loader.pushPlugins.length).toBe(1);
      expect(loader.pushPlugins.every((p) => isCompatiblePlugin(p))).toBe(true);
      expect(
        loader.pushPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPushActionPlugin')),
      ).toBe(true);
    });

    it(
      'should load multiple plugins from a module that match the plugin class (module.exports = { pluginFoo, pluginBar })',
      { timeout: 10000 },
      async () => {
        const loader = new PluginLoader([
          toPluginPath(join(testPackagePath, 'multiple-export.js')),
        ]);
        await loader.load();
        expect(loader.pushPlugins.length).toBe(1);
        expect(loader.pullPlugins.length).toBe(1);
        expect(loader.pushPlugins.every((p) => isCompatiblePlugin(p))).toBe(true);
        expect(
          loader.pushPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPushActionPlugin')),
        ).toBe(true);
        expect(
          loader.pullPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPullActionPlugin')),
        ).toBe(true);
      },
    );

    it(
      'should load plugins that are subclassed from plugin classes',
      { timeout: 10000 },
      async () => {
        const loader = new PluginLoader([toPluginPath(join(testPackagePath, 'subclass.js'))]);
        await loader.load();
        expect(loader.pushPlugins.length).toBe(1);
        expect(loader.pushPlugins.every((p) => isCompatiblePlugin(p))).toBe(true);
        expect(
          loader.pushPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPushActionPlugin')),
        ).toBe(true);
      },
    );
  });

  describe('ESM syntax', () => {
    it(
      'should load plugins that are the default export (exports default pluginObj)',
      { timeout: 10000 },
      async () => {
        const loader = new PluginLoader([toPluginPath(join(testPackagePath, 'esm-export.js'))]);
        await loader.load();
        expect(loader.pushPlugins.length).toBe(1);
        expect(loader.pushPlugins.every((p) => isCompatiblePlugin(p))).toBe(true);
        expect(
          loader.pushPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPushActionPlugin')),
        ).toBe(true);
      },
    );
    it('should load multiple plugins from a module that match the plugin class (exports default { pluginFoo, pluginBar })', async () => {
      const loader = new PluginLoader([
        toPluginPath(join(testPackagePath, 'esm-multiple-export.js')),
      ]);
      await loader.load();
      expect(loader.pushPlugins.length).toBe(1);
      expect(loader.pullPlugins.length).toBe(1);
      expect(loader.pushPlugins.every((p) => isCompatiblePlugin(p))).toBe(true);
      expect(
        loader.pushPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPushActionPlugin')),
      ).toBe(true);
      expect(
        loader.pullPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPullActionPlugin')),
      ).toBe(true);
    });
    it('should load plugins that are subclassed from plugin classes (exports default class DummyPlugin extends PushActionPlugin {})', async () => {
      const loader = new PluginLoader([toPluginPath(join(testPackagePath, 'esm-subclass.js'))]);
      await loader.load();
      expect(loader.pushPlugins.length).toBe(1);
      expect(loader.pushPlugins.every((p) => isCompatiblePlugin(p))).toBe(true);
      expect(
        loader.pushPlugins.every((p) => isCompatiblePlugin(p, 'isGitProxyPushActionPlugin')),
      ).toBe(true);
    });
  });

  it('should not load plugins that are not valid modules', { timeout: 10000 }, async () => {
    const loader = new PluginLoader([toPluginPath(join(__dirname, './dummy.js'))]);
    await loader.load();
    expect(loader.pushPlugins.length).toBe(0);
    expect(loader.pullPlugins.length).toBe(0);
  });

  it(
    'should not load plugins that are not extended from plugin objects',
    { timeout: 10000 },
    async () => {
      const loader = new PluginLoader([toPluginPath(join(__dirname, './fixtures/baz.js'))]);
      await loader.load();
      expect(loader.pushPlugins.length).toBe(0);
      expect(loader.pullPlugins.length).toBe(0);
    },
  );

  afterAll(() => {
    // Use force: true to avoid error if node_modules doesn't exist
    rmSync(join(testPackagePath, 'node_modules'), { recursive: true, force: true });
  });
});

describe('plugin functions', () => {
  it('should return true for isCompatiblePlugin', () => {
    const plugin = new PushActionPlugin(async () => ({ id: '123' }) as any);
    expect(isCompatiblePlugin(plugin)).toBe(true);
    expect(isCompatiblePlugin(plugin, 'isGitProxyPushActionPlugin')).toBe(true);
  });

  it('should return false for isCompatiblePlugin', () => {
    const plugin = {};
    expect(isCompatiblePlugin(plugin)).toBe(false);
  });

  it('should return true for isCompatiblePlugin with a custom type', () => {
    class CustomPlugin extends PushActionPlugin {
      isCustomPlugin = true;
    }
    const plugin = new CustomPlugin(async () => ({ id: '123' }) as any);
    expect(isCompatiblePlugin(plugin)).toBe(true);
    expect(isCompatiblePlugin(plugin, 'isGitProxyPushActionPlugin')).toBe(true);
  });
});

describe('plugin description option', () => {
  const exec = async () => ({ id: '123' }) as any;

  it('should set description on a push plugin when provided', () => {
    const plugin = new PushActionPlugin(exec, { description: 'Checks push contents' });
    expect(plugin.description).toBe('Checks push contents');
  });

  it('should leave description undefined on a push plugin when omitted', () => {
    expect(new PushActionPlugin(exec).description).toBeUndefined();
    expect(new PushActionPlugin(exec, { displayName: 'Foo' }).description).toBeUndefined();
  });

  it('should set description on a pull plugin when provided', () => {
    const plugin = new PullActionPlugin(exec, { description: 'Checks pull requests' });
    expect(plugin.description).toBe('Checks pull requests');
  });

  it('should leave description undefined on a pull plugin when omitted', () => {
    expect(new PullActionPlugin(exec).description).toBeUndefined();
    expect(new PullActionPlugin(exec, { displayName: 'Bar' }).description).toBeUndefined();
  });

  it('should not affect phase or other options', () => {
    const push = new PushActionPlugin(exec, { description: 'desc' });
    expect(push.phase).toBe(PushPhase.AFTER_PERMISSIONS);
    expect(push.isCollectible).toBe(false);
    const pull = new PullActionPlugin(exec, { description: 'desc' });
    expect(pull.phase).toBe(PullPhase.AFTER_AUTHORISATION);
    expect(pull.isCollectible).toBe(false);
  });
});
