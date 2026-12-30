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
 * Real git client helpers. Everything here is asynchronous on purpose: the upstream server lives in
 * the test process, so a synchronous `git push` would block the event loop that has to answer the
 * proxy's clone of the upstream, and the test would deadlock.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The caller's environment minus anything that would make results depend on the machine: global
 * and system git config (push.negotiate, signing, credential helpers), and outbound HTTP proxies.
 */
export function hermeticEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(k) || /^GIT_/.test(k)) delete env[k];
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'echo',
    LC_ALL: 'C',
  };
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout + stderr, which is where git prints remote messages. */
  out: string;
  stdoutBuffer: Buffer;
}

export function runGit(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string | Buffer; timeoutMs?: number } = {},
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: { ...hermeticEnv(), ...opts.env },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 120_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdoutBuffer = Buffer.concat(out);
      const stdout = stdoutBuffer.toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      resolve({ code: code ?? -1, stdout, stderr, out: stdout + stderr, stdoutBuffer });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** A working clone. Commands run with the identity and credentials given at construction. */
export class Workspace {
  constructor(
    readonly dir: string,
    readonly env: NodeJS.ProcessEnv,
  ) {}

  static async clone(
    url: string,
    opts: { env?: NodeJS.ProcessEnv; name?: string; email?: string; args?: string[] } = {},
  ): Promise<{ ws: Workspace; result: GitResult }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ws-'));
    const env = { ...opts.env };
    const result = await runGit(['clone', ...(opts.args ?? []), url, dir], { env });
    const ws = new Workspace(dir, env);
    if (result.code === 0) {
      await ws.git('config', 'user.name', opts.name ?? 'Test Pusher');
      await ws.git('config', 'user.email', opts.email ?? 'pusher@example.com');
      await ws.git('config', 'commit.gpgsign', 'false');
      await ws.git('config', 'tag.gpgsign', 'false');
    }
    return { ws, result };
  }

  /** Run git, return the result without throwing. */
  run(...args: string[]): Promise<GitResult> {
    return runGit(args, { cwd: this.dir, env: this.env });
  }

  runWithInput(input: string | Buffer, ...args: string[]): Promise<GitResult> {
    return runGit(args, { cwd: this.dir, env: this.env, input });
  }

  /** Run git and throw on non-zero exit. Returns trimmed stdout. */
  async git(...args: string[]): Promise<string> {
    const r = await this.run(...args);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}):\n${r.out}`);
    return r.stdout.trim();
  }

  head(): Promise<string> {
    return this.git('rev-parse', 'HEAD');
  }

  write(file: string, content: string | Buffer): void {
    const p = path.join(this.dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }

  /** Write a file, stage it and commit. Extra args go to `git commit` (e.g. --author). */
  async commitFile(
    file: string,
    content: string | Buffer,
    message: string,
    ...commitArgs: string[]
  ): Promise<string> {
    this.write(file, content);
    await this.git('add', '--', file);
    await this.git('commit', '-q', '-m', message, ...commitArgs);
    return this.head();
  }

  /** Commit with an exact raw message (no trailing newline added), via commit-tree. */
  async commitRawMessage(
    message: string,
    opts: { author?: string; email?: string } = {},
  ): Promise<string> {
    await this.git('add', '-A');
    const tree = await this.git('write-tree');
    const parent = await this.head();
    const env = {
      ...this.env,
      GIT_AUTHOR_NAME: opts.author ?? 'Test Pusher',
      GIT_AUTHOR_EMAIL: opts.email ?? 'pusher@example.com',
      GIT_COMMITTER_NAME: opts.author ?? 'Test Pusher',
      GIT_COMMITTER_EMAIL: opts.email ?? 'pusher@example.com',
    };
    const r = await runGit(['commit-tree', tree, '-p', parent], {
      cwd: this.dir,
      env,
      input: message,
    });
    if (r.code !== 0) throw new Error(r.out);
    const sha = r.stdout.trim();
    await this.git('reset', '-q', '--hard', sha);
    return sha;
  }

  push(...args: string[]): Promise<GitResult> {
    return this.run('push', ...args);
  }

  /**
   * Appends `count` linear commits on top of `fromSha` with fast-import (20k commits ~1.5 s).
   * Returns the new tip; the working tree is moved there.
   */
  async fastImportCommits(
    fromSha: string,
    count: number,
    opts: { files?: number; email?: string } = {},
  ): Promise<string> {
    const ref = `refs/heads/fi-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const files = opts.files ?? 50;
    const email = opts.email ?? 'pusher@example.com';
    const parts: string[] = [];
    for (let i = 1; i <= count; i++) {
      const msg = `generated ${i}\n`;
      const data = `line ${i}\n`;
      parts.push(
        `commit ${ref}\nmark :${i}\n`,
        `author Test Pusher <${email}> ${1_700_000_000 + i} +0000\n`,
        `committer Test Pusher <${email}> ${1_700_000_000 + i} +0000\n`,
        `data ${Buffer.byteLength(msg)}\n${msg}`,
        i === 1 ? `from ${fromSha}\n` : `from :${i - 1}\n`,
        `M 644 inline gen/f${i % files}.txt\ndata ${Buffer.byteLength(data)}\n${data}\n`,
      );
    }
    const r = await this.runWithInput(parts.join(''), 'fast-import', '--quiet');
    if (r.code !== 0) throw new Error(r.out);
    const tip = await this.git('rev-parse', ref);
    await this.git('reset', '-q', '--hard', tip);
    return tip;
  }

  /** A commit that no ref points at, with its own tree. */
  async danglingCommit(content: string, message = 'not in the reviewed range'): Promise<string> {
    const blob = (await this.runWithInput(content, 'hash-object', '-w', '--stdin')).stdout.trim();
    const tree = (
      await this.runWithInput(`100644 blob ${blob}\tpayload.txt\n`, 'mktree')
    ).stdout.trim();
    return (await this.runWithInput(message, 'commit-tree', tree)).stdout.trim();
  }

  /** Builds a pack from rev-list arg groups, in the given order (objects of later groups come later). */
  async packObjects(groups: string[][], extra: string[] = []): Promise<Buffer> {
    const lists: string[] = [];
    for (const g of groups) lists.push((await this.git('rev-list', '--objects', ...g)) + '\n');
    const r = await this.runWithInput(lists.join(''), 'pack-objects', '--stdout', '-q', ...extra);
    if (r.code !== 0) throw new Error(r.out);
    return r.stdoutBuffer;
  }
}

/** pkt-line encode one line. */
export function pktLine(s: string | Buffer): Buffer {
  const body = Buffer.isBuffer(s) ? s : Buffer.from(s);
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), body]);
}

export interface RefUpdate {
  oldSha: string;
  newSha: string;
  ref: string;
}

/** Body of a receive-pack request: ref updates, flush, then the pack (if any). */
export function receivePackBody(
  updates: RefUpdate[],
  pack?: Buffer,
  caps = 'report-status side-band-64k agent=git/2.43.0',
): Buffer {
  const lines = updates.map((u, i) =>
    pktLine(`${u.oldSha} ${u.newSha} ${u.ref}${i === 0 ? `\0${caps}` : ''}\n`),
  );
  return Buffer.concat([...lines, Buffer.from('0000'), ...(pack ? [pack] : [])]);
}

/** Decode a side-band-64k response into the text the git client would print. */
export function decodeSideband(buf: Buffer): string {
  let i = 0;
  let text = '';
  while (i + 4 <= buf.length) {
    const len = parseInt(buf.subarray(i, i + 4).toString('latin1'), 16);
    if (Number.isNaN(len)) {
      text += buf.subarray(i).toString('utf8');
      break;
    }
    if (len === 0) {
      i += 4;
      continue;
    }
    const payload = buf.subarray(i + 4, i + len);
    const band = payload[0];
    if (band === 1 || band === 2 || band === 3) text += payload.subarray(1).toString('utf8');
    else text += payload.toString('utf8');
    i += len;
  }
  return text;
}

export async function rawReceivePack(
  url: string,
  auth: { user: string; token: string } | null,
  body: Buffer,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; raw: Buffer; headers: Headers }> {
  const res = await fetch(`${url.replace(/\/$/, '')}/git-receive-pack`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-git-receive-pack-request',
      Accept: 'application/x-git-receive-pack-result',
      // The proxy only treats requests from a git client as git requests (routes/helper.ts validGitRequest).
      'User-Agent': 'git/2.43.0',
      ...(auth
        ? { Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.token}`).toString('base64')}` }
        : {}),
      ...headers,
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(180_000),
  });
  const raw = Buffer.from(await res.arrayBuffer());
  return { status: res.status, text: decodeSideband(raw), raw, headers: res.headers };
}

export const ZERO_SHA = '0'.repeat(40);

/** Remove ANSI colour codes the proxy puts in its messages. */
// eslint-disable-next-line no-control-regex
export const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
