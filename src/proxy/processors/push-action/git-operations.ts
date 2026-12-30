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

import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Git operations using native git commands
 */

let isolatedHome: string | undefined;

/**
 * An empty folder used as HOME, so neither git nor curl read the proxy host's
 * ~/.gitconfig, ~/.config/git/config or ~/.netrc
 */
function emptyHome(): string {
  isolatedHome ??= fs.mkdtempSync(path.join(os.tmpdir(), 'git-proxy-home-'));
  return isolatedHome;
}

/**
 * Build spawn environment, mapping NODE_TLS_REJECT_UNAUTHORIZED=0 to GIT_SSL_NO_VERIFY=1
 * so native git commands respect the same TLS settings as the Node.js process.
 *
 * Git is isolated from the proxy host's git configuration, as isomorphic-git is on
 * the uncached path: an extraHeader or insteadOf set there must never apply to a
 * client's clone. Proxy and CA settings still work through HTTPS_PROXY and GIT_SSL_CAINFO.
 */
function buildEnv(extraEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: emptyHome(),
    USERPROFILE: emptyHome(),
  };
  delete env.XDG_CONFIG_HOME;
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    env.GIT_SSL_NO_VERIFY = '1';
  }
  // Callers on the SSH path pass GIT_SSH_COMMAND here so that native git
  // authenticates through the client's forwarded agent.
  return { ...env, ...extraEnv };
}

/**
 * Build the environment that hands the client's Basic credentials to git.
 *
 * The credentials travel as an Authorization header set through GIT_CONFIG_*
 * variables, never in the URL: arguments are visible to every local user via
 * `ps`, and a URL with credentials would also be written to the repo config.
 * The header is scoped to the remote's origin, and credential helpers are
 * disabled so that a rejected token can never fall back to credentials stored
 * on the proxy host. The header is sent even when a field is empty (e.g. a token
 * as username with no password): without it curl would fall back to ~/.netrc.
 *
 * @param url The remote URL
 * @param username Client username
 * @param password Client password or token
 * @return Environment variables for git
 */
export function buildAuthEnv(url: string, username?: string, password?: string): NodeJS.ProcessEnv {
  const entries: Array<[string, string]> = [['credential.helper', '']];

  const origin = httpOrigin(url);
  if (origin && (username !== undefined || password !== undefined)) {
    const token = Buffer.from(`${username ?? ''}:${password ?? ''}`).toString('base64');
    entries.push([`http.${origin}/.extraHeader`, `Authorization: Basic ${token}`]);
  }

  const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/**
 * Origin of an HTTP(S) remote, or null for SSH URLs and local paths.
 */
function httpOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

export const GIT_TIMEOUT_MS = 60 * 60 * 1000;
export const KILL_GRACE_MS = 5000;

/** Commands still running, killed if GitProxy exits first */
const running = new Set<ChildProcess>();
process.on('exit', () => {
  running.forEach((proc) => killTree(proc, 'SIGKILL'));
  if (isolatedHome) {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
});

function killTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }).on(
        'error',
        () => proc.kill(),
      );
    } else {
      process.kill(-proc.pid!, signal);
    }
  } catch {
    // Already gone
  }
}

interface RunProcessOptions {
  cwd?: string;
  /** Environment of the child process, GitProxy's own when unset */
  env?: NodeJS.ProcessEnv;
  input?: Buffer | string;
  /** Kill the process and its children once this many milliseconds have passed */
  timeoutMs?: number;
}

/**
 * Run a command in its own process group without blocking the event loop.
 * On timeout the whole group is killed, so a child still holding the output can't keep it open.
 *
 * @param file The command to run
 * @param args Arguments passed to the command
 * @param options Working folder, environment, stdin and timeout
 * @return Exit code (null if a signal stopped it), stdout, stderr and whether it timed out
 */
export function runProcess(
  file: string,
  args: string[],
  { cwd, env, input, timeoutMs = GIT_TIMEOUT_MS }: RunProcessOptions = {},
): Promise<{ status: number | null; stdout: Buffer; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(file, args, {
      cwd,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env,
      detached: process.platform !== 'win32',
    });
    running.add(proc);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(proc, 'SIGTERM');
      forceKill = setTimeout(() => killTree(proc, 'SIGKILL'), KILL_GRACE_MS);
    }, timeoutMs);

    const done = () => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      running.delete(proc);
    };

    proc.stdout!.on('data', (chunk: Buffer) => {
      stdout.push(chunk);
    });
    proc.stderr!.on('data', (chunk: Buffer) => {
      stderr.push(chunk);
    });
    if (input !== undefined) {
      proc.stdin!.on('error', () => {});
      proc.stdin!.end(input);
    }
    proc.on('error', (error) => {
      done();
      reject(error);
    });
    proc.on('close', (status) => {
      done();
      resolve({
        status,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString(),
        timedOut,
      });
    });
  });
}

interface RunGitOptions {
  cwd?: string;
  /** Extra environment variables for the child process */
  env?: NodeJS.ProcessEnv;
  input?: Buffer | string;
  /** Kill git and reject once this many milliseconds have passed */
  timeoutMs?: number;
}

/**
 * Run a git command without blocking the event loop.
 *
 * @param args Arguments passed to git
 * @param options Working folder, environment, stdin and timeout
 * @return Exit code, stdout and stderr
 */
export async function runGit(
  args: string[],
  { cwd, env, input, timeoutMs = GIT_TIMEOUT_MS }: RunGitOptions = {},
): Promise<{ status: number; stdout: Buffer; stderr: string }> {
  const result = await runProcess('git', args, { cwd, env: buildEnv(env), input, timeoutMs });
  if (result.timedOut) {
    throw new Error(`git ${args.find((a) => !a.startsWith('-'))} timed out after ${timeoutMs}ms`);
  }
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

interface RemoteOptions {
  dir: string;
  url: string;
  username?: string;
  password?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

interface CloneOptions extends RemoteOptions {
  bare?: boolean;
}

interface FetchOptions extends RemoteOptions {
  prune?: boolean;
}

/**
 * Clone a repository using native git
 */
export async function clone(options: CloneOptions): Promise<void> {
  const { dir, url, username, password, bare = false, env, timeoutMs } = options;

  const args: string[] = ['clone'];

  if (bare) {
    args.push('--bare');
  }

  // '--' ends option parsing, so a url or dir starting with '-' (e.g. --upload-pack=...)
  // can never be interpreted as an option
  args.push('--', url, dir);

  const result = await runGit(args, {
    env: { ...buildAuthEnv(url, username, password), ...env },
    timeoutMs,
  });
  if (result.status !== 0) {
    throw new Error(`Git clone failed: ${result.stderr || 'Unknown error'}`);
  }
}

/**
 * Fetch updates in a repository using native git
 */
export async function fetch(options: FetchOptions): Promise<void> {
  const { dir, url, username, password, prune = false, env, timeoutMs } = options;

  // --git-dir never falls back to an enclosing repository
  const args: string[] = [`--git-dir=${dir}`, 'fetch'];

  if (prune) {
    args.push('--prune');
  }

  // Mirror every branch and tag; --prune drops the ones deleted upstream
  args.push('--', url, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*');

  const result = await runGit(args, {
    env: { ...buildAuthEnv(url, username, password), ...env },
    timeoutMs,
  });
  if (result.status !== 0) {
    throw new Error(`Git fetch failed: ${result.stderr || 'Unknown error'}`);
  }
}

/**
 * Clone from local repository (for working copy from bare cache)
 */
export async function cloneLocal(options: {
  sourceDir: string;
  targetDir: string;
  timeoutMs?: number;
}): Promise<void> {
  const { sourceDir, targetDir, timeoutMs } = options;

  const result = await runGit(['clone', '--', sourceDir, targetDir], { timeoutMs });
  if (result.status !== 0) {
    throw new Error(`Git local clone failed: ${result.stderr || 'Unknown error'}`);
  }
}

/**
 * Write a commit-graph of the repository, which speeds up walks over its history,
 * also in the working copies cloned from it
 */
export async function writeCommitGraph(dir: string, timeoutMs?: number): Promise<void> {
  const result = await runGit(
    [`--git-dir=${dir}`, 'commit-graph', 'write', '--reachable', '--split'],
    { timeoutMs },
  );
  if (result.status !== 0) {
    throw new Error(`Git commit-graph write failed: ${result.stderr || 'Unknown error'}`);
  }
}

/**
 * Whether git can still read the repository's refs.
 */
export async function isReadableRepo(dir: string): Promise<boolean> {
  const result = await runGit([`--git-dir=${dir}`, 'for-each-ref', '--count=1']);
  return result.status === 0;
}

/**
 * Fail unless git is at least 2.31 (GIT_CONFIG_COUNT, `git log --diff-merges`).
 *
 * @param feature what needs git 2.31, used in the error message
 */
export async function checkGitVersion(feature: string): Promise<void> {
  const output = await new Promise<string>((resolve, reject) => {
    const proc = spawn('git', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.on('error', reject);
    proc.on('close', () => resolve(stdout.trim()));
  }).catch((error: Error) => `none (${error.message})`);

  const [, major = 0, minor = 0] = (output.match(/(\d+)\.(\d+)/) ?? []).map(Number);
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new Error(`${feature} needs git 2.31 or later, found: ${output}`);
  }
}

/**
 * Run git in `cwd` and return the non-empty lines it prints; throws if git fails
 */
export async function gitLines(
  cwd: string,
  args: string[],
  input?: Buffer | string,
): Promise<string[]> {
  // A pushed refs/replace/* ref must not change what git reports
  const result = await runGit(args, { cwd, input, env: { GIT_NO_REPLACE_OBJECTS: '1' } });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.toString().split('\n').filter(Boolean);
}

/**
 * The commits stored in a pack of the repository, read from its .idx file
 */
export async function commitsInPack(repoPath: string, idxFile: string): Promise<string[]> {
  const idx = await fs.promises.readFile(path.join(repoPath, '.git', 'objects', 'pack', idxFile));
  const ids = (await gitLines(repoPath, ['show-index'], idx)).map((line) => line.split(' ')[1]);
  if (ids.length === 0) return [];
  const objects = await gitLines(
    repoPath,
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    `${ids.join('\n')}\n`,
  );
  return objects.filter((line) => line.startsWith('commit ')).map((line) => line.split(' ')[1]);
}

/**
 * rev-list option for the refs already on the remote. writePack has moved the pushed ref in the clone,
 * so a branch push uses the remote-tracking refs and a tag push the local branches.
 */
export function knownRefs(ref?: string): string {
  return ref?.startsWith('refs/heads/') ? '--remotes=origin' : '--branches';
}
