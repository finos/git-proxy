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

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Action } from '../../src/proxy/actions';
import { EMPTY_COMMIT_HASH } from '../../src/proxy/constants';
import { exec } from '../../src/proxy/processors/push-action/gitleaks';

const { gitleaksCalls } = vi.hoisted(() => ({
  gitleaksCalls: [] as { args: string[]; env?: NodeJS.ProcessEnv }[],
}));

vi.mock('../../src/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config')>()),
  getAPIs: () => ({ gitleaks: { enabled: true } }),
}));

// git is real; only the gitleaks binary, which CI does not have, is replaced
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      if (command !== 'gitleaks') return actual.spawn(command, args, options);
      gitleaksCalls.push({ args, env: options.env });
      return actual.spawn(process.execPath, ['--version'], options);
    },
  };
});

describe('gitleaks commit range', () => {
  let root: string;
  let dev: string;
  let remote: string;
  let clone: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

  const commit = (name: string) => {
    fs.writeFileSync(path.join(dev, name), name);
    git(dev, 'add', '.');
    git(dev, 'commit', '-q', '-m', name);
    return git(dev, 'rev-parse', 'HEAD');
  };

  const push = async (from: string, to: string, branch: string) => {
    const action = new Action('1', 'push', 'POST', 1, 'test/clone.git');
    action.proxyGitPath = root;
    action.repoName = 'clone';
    action.commitFrom = from;
    action.commitTo = to;
    action.branch = branch;
    return exec({} as Request, action);
  };

  /** Clone like pullRemote does, then receive the pushed commits like writePack does. */
  const receive = (ref: string) => {
    git(root, 'clone', '-q', '--depth=1', '--no-single-branch', pathToFileURL(remote).href, clone);
    git(dev, 'push', '-q', clone, `HEAD:${ref}`);
  };

  /** The commits git selects for the options that were handed to gitleaks. */
  const scannedCommits = () => {
    expect(gitleaksCalls).toHaveLength(1);
    const [{ args, env }] = gitleaksCalls;
    const logOpts = args.find((arg) => arg.startsWith('--log-opts='));
    const options = logOpts!.slice('--log-opts='.length).split(' ');
    return execFileSync('git', ['log', ...options, '-s', '--format=%s'], {
      cwd: clone,
      encoding: 'utf-8',
      env,
    })
      .split('\n')
      .filter(Boolean)
      .sort();
  };

  beforeEach(() => {
    gitleaksCalls.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitleaks-range-'));
    dev = path.join(root, 'dev');
    remote = path.join(root, 'remote.git');
    clone = path.join(root, 'clone');
    git(root, 'init', '-q', '-b', 'main', dev);
    git(dev, 'config', 'user.name', 'Test');
    git(dev, 'config', 'user.email', 'test@example.com');
    git(dev, 'config', 'commit.gpgsign', 'false');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    git(dev, 'remote', 'add', 'origin', remote);
    commit('main-1');
    commit('main-2');
    git(dev, 'push', '-q', 'origin', 'main');
    git(dev, 'checkout', '-q', '-b', 'feature');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('scans only the new commits when pushing to an existing non-default branch', async () => {
    commit('feature-1');
    const from = commit('feature-2');
    git(dev, 'push', '-q', 'origin', 'feature');
    commit('feature-3');
    const to = commit('feature-4');
    receive('refs/heads/feature');

    const result = await push(from, to, 'refs/heads/feature');

    expect(result.error).toBe(false);
    expect(scannedCommits()).toEqual(['feature-3', 'feature-4']);
  });

  // the tag push chain does not run gitleaks, so commits that came in with a tag are unscanned
  it('scans the commits that the remote has only under a tag', async () => {
    commit('feature-1');
    const from = commit('feature-2');
    git(dev, 'tag', 'v1');
    git(dev, 'push', '-q', 'origin', 'v1');
    const to = commit('feature-3');
    receive('refs/heads/feature');

    const result = await push(from, to, 'refs/heads/feature');

    expect(result.error).toBe(false);
    expect(scannedCommits()).toEqual(['feature-2', 'feature-3']);
  });

  it('scans the commits of a merged side branch', async () => {
    const from = commit('feature-1');
    git(dev, 'push', '-q', 'origin', 'feature');
    git(dev, 'checkout', '-q', '-b', 'side');
    commit('side-1');
    commit('side-2');
    git(dev, 'checkout', '-q', 'feature');
    git(dev, 'merge', '-q', '--no-ff', '-m', 'merge', 'side');
    const to = git(dev, 'rev-parse', 'HEAD');
    receive('refs/heads/feature');

    await push(from, to, 'refs/heads/feature');

    expect(scannedCommits()).toEqual(['merge', 'side-1', 'side-2']);
  });

  it('skips merged commits that are already on the remote', async () => {
    const from = commit('feature-1');
    git(dev, 'push', '-q', 'origin', 'feature');
    git(dev, 'checkout', '-q', 'main');
    commit('main-3');
    git(dev, 'push', '-q', 'origin', 'main');
    git(dev, 'checkout', '-q', 'feature');
    git(dev, 'merge', '-q', '--no-ff', '-m', 'merge', 'main');
    const to = git(dev, 'rev-parse', 'HEAD');
    receive('refs/heads/feature');

    await push(from, to, 'refs/heads/feature');

    expect(scannedCommits()).toEqual(['merge']);
  });

  it('scans every commit of a new branch when commitFrom is one of them', async () => {
    // parsePush takes commitFrom from the last commit in the pack, which is not always the oldest
    const from = commit('feature-1');
    commit('feature-2');
    const to = commit('feature-3');
    receive('refs/heads/feature');

    await push(from, to, 'refs/heads/feature');

    expect(scannedCommits()).toEqual(['feature-1', 'feature-2', 'feature-3']);
  });

  it('cannot be bypassed by pushing to a remote-tracking ref', async () => {
    const from = git(dev, 'rev-parse', 'HEAD');
    const to = commit('feature-1');
    receive('refs/remotes/origin/feature');

    await push(from, to, 'refs/remotes/origin/feature');

    expect(scannedCommits()).toEqual(['feature-1']);
  });

  it('cannot be bypassed by replacing a commit through refs/replace', async () => {
    const from = git(dev, 'rev-parse', 'HEAD');
    const hidden = commit('feature-1');
    const to = commit('feature-2');
    receive(`refs/replace/${hidden}`);

    await push(from, to, `refs/replace/${hidden}`);

    expect(scannedCommits()).toEqual(['feature-1', 'feature-2']);
  });

  it('scans the whole history when there is no previous commit', async () => {
    git(dev, 'checkout', '-q', '--orphan', 'fresh');
    commit('fresh-1');
    const to = commit('fresh-2');
    receive('refs/heads/fresh');

    await push(EMPTY_COMMIT_HASH, to, 'refs/heads/fresh');

    expect(scannedCommits()).toEqual(['fresh-1', 'fresh-2']);
  });

  it('blocks the push when the range cannot be resolved', async () => {
    const from = commit('feature-1');
    receive('refs/heads/feature');

    const result = await push(from, 'deadbeef'.repeat(5), 'refs/heads/feature');

    expect(result.error).toBe(true);
    expect(result.errorMessage).toContain('Could not determine which commits to scan');
    expect(gitleaksCalls).toHaveLength(0);
  });
});
