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
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createWorld,
  extractPushId,
  listRemoteDir,
  type TestUser,
  type World,
} from './harness/world';
import { Workspace, rawReceivePack, receivePackBody, runGit, type GitResult } from './harness/git';
import { startUpstream, type Upstream } from './harness/upstream';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const MIB = 1024 * 1024;
const INVALID_REQUEST_BODY = '001f\x02\tInvalid request received\n0000';
// eslint-disable-next-line no-control-regex
const ANSI = /\x1B\[[0-9;]*m/g;
const strip = (s: string) => s.replace(ANSI, '');
const rejectingRepo = (url: string) => `Rejecting repo ${url} not in the authorised whitelist`;
/**
 * parseAction falls back to a github.com URL for any repo URL that is not in the DB, so on HEAD an
 * unlisted repo on a proxied host is reported as https://github.com/<host:port>/<path>.
 */
const rejectingFallback = (hostAndPath: string) =>
  rejectingRepo(`https://github.com/${hostAndPath}`);
const basic = (user: string, token: string) =>
  `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;

/** A raw HTTP request with exactly the headers given (node:http adds no User-Agent of its own). */
function rawHttp(
  url: string,
  opts: { method?: string; headers?: Record<string, string>; body?: Buffer } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body) headers['content-length'] = String(opts.body.length);
    const req = http.request(url, { method: opts.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          text: body.toString('utf8'),
        });
      });
      res.on('error', reject);
    });
    req.setTimeout(60_000, () => req.destroy(new Error('raw request timed out')));
    req.on('error', reject);
    req.end(opts.body);
  });
}

/** Run git outside any workspace, trusting the upstream CA. */
function gitAt(
  w: World,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  timeoutMs?: number,
): Promise<GitResult> {
  return runGit(args, { env: { ...w.gitEnv, ...env }, timeoutMs });
}

const localGitEnv = () => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});

/** Commit straight into a bare repo on local disk (no network, so a sync call is fine). */
function commitIntoBare(
  bare: string,
  branch: string,
  file: string,
  content: string,
  message: string,
): string {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-rt-seed-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: work,
      env: localGitEnv(),
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  git('init', '-q', `--initial-branch=${branch}`);
  git('config', 'user.name', 'Seed');
  git('config', 'user.email', 'seed@example.com');
  fs.writeFileSync(path.join(work, file), content);
  git('add', '.');
  git('commit', '-q', '-m', message);
  git('push', '-q', bare, `HEAD:refs/heads/${branch}`);
  const sha = git('rev-parse', 'HEAD');
  fs.rmSync(work, { recursive: true, force: true });
  return sha;
}

/** Copy every branch of one bare repo into another (local disk only). */
function mirrorBare(from: string, to: string): void {
  execFileSync('git', ['--git-dir', to, 'fetch', '-q', from, '+refs/heads/*:refs/heads/*'], {
    stdio: 'pipe',
    env: localGitEnv(),
  });
}

function setBareRef(bare: string, ref: string, sha: string): void {
  execFileSync('git', ['--git-dir', bare, 'update-ref', ref, sha], {
    stdio: 'pipe',
    env: localGitEnv(),
  });
}

const fsck = (up: Upstream, owner: string, name: string) =>
  execFileSync('git', ['--git-dir', up.repoPath(owner, name), 'fsck', '--full', '--strict'], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: localGitEnv(),
  });

/**
 * The harness gives the proxy only the world upstream's CA (NODE_EXTRA_CA_CERTS = its cert.pem).
 * To let the proxy talk TLS to extra upstreams, append their certificates to that file before the
 * proxy starts. The world's upstream directory is found by a marker repo created on it.
 */
function trustExtraUpstreams(marker: string, extra: Upstream[]): void {
  const tmp = os.tmpdir();
  for (const d of fs.readdirSync(tmp)) {
    if (d.startsWith('gp-upstream-') && fs.existsSync(path.join(tmp, d, 'repos', marker))) {
      fs.appendFileSync(
        path.join(tmp, d, 'cert.pem'),
        '\n' + extra.map((u) => fs.readFileSync(u.caFile, 'utf8')).join('\n'),
      );
      return;
    }
  }
  throw new Error(`world upstream with marker ${marker} not found`);
}

function hits(up: Upstream, pathPrefix: string): number {
  return up.requests.filter((r) => r.path.startsWith(pathPrefix)).length;
}

/** Every file under `dir` whose bytes contain `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && fs.readFileSync(p).includes(needle)) found.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return found;
}

/** The dashboard link printed for a held push, with ANSI colours removed. */
function dashboardLink(out: string): string | null {
  const m = strip(out).match(/(\S+\/dashboard\/push\/[A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

/** A new commit on top of the clone's HEAD, plus the receive-pack body that would push it to `ref`. */
async function rawPushBody(
  ws: Workspace,
  ref: string,
  file: string,
  caps?: string,
): Promise<{ base: string; tip: string; body: Buffer }> {
  const base = await ws.head();
  const tip = await ws.commitFile(file, `${file} ${Math.random()}\n`, `raw push ${file}`);
  const pack = await ws.packObjects([[tip, `^${base}`]]);
  return { base, tip, body: receivePackBody([{ oldSha: base, newSha: tip, ref }], pack, caps) };
}

/** Commit a file of `bytes` random (incompressible) bytes. */
async function commitRandom(ws: Workspace, file: string, bytes: number): Promise<string> {
  ws.write(file, randomBytes(bytes));
  await ws.git('add', file);
  await ws.git('commit', '-q', '-m', `random ${file}`);
  return ws.head();
}

type ListedRecord = { id: string; url?: string; error: boolean; type?: string; commitTo?: string };
const defaultRecords = (w: World) =>
  w.api.pushes(w.adminCookie, '?type=default') as Promise<ListedRecord[]>;

/** Clone through an arbitrary proxy URL (e.g. a .git-less one or another host) as the pusher. */
async function cloneUrl(w: World, url: string): Promise<{ ws: Workspace; result: GitResult }> {
  return Workspace.clone(url, { env: w.gitEnv, email: w.users.pusher.email, name: 'pusher' });
}

function withCreds(url: string, user: TestUser): string {
  const u = new URL(url);
  u.username = user.username;
  u.password = user.token;
  return u.href;
}

// ---------------------------------------------------------------------------------------------
// Main world: one upstream with several repos, plus two extra hosts added at runtime.
// ---------------------------------------------------------------------------------------------

describe('routing and access', () => {
  let w: World;
  let hostB: Upstream;
  let hostC: Upstream;
  let A: string; // "127.0.0.1:<port>" of the world's upstream
  let bMain: string;
  const marker = `rt${Math.random().toString(36).slice(2, 8)}`;

  beforeAll(async () => {
    hostB = await startUpstream();
    hostC = await startUpstream();
    // Host B serves acme/widgets too, with different history.
    hostB.createRepo('acme', 'widgets', { seed: false });
    bMain = commitIntoBare(
      hostB.repoPath('acme', 'widgets'),
      'main',
      'HOST.md',
      'served by host B\n',
      'host B only',
    );
    hostC.createRepo('acme', 'widgets');

    w = await createWorld({
      repos: [
        ['acme', 'widgets'],
        ['fork', 'widgets'],
        ['acme', 'my.github.io'],
        ['acme', 'foo.git.bar'],
        ['acme', 'private'],
        ['grp/sub', 'deep'],
      ],
      unlistedRepos: [
        ['acme', 'secret'],
        [marker, 'marker'],
      ],
      extraUsers: ['mallory', 'forker'],
      // Lets the large-pack test get a quick answer from parsePush once the body has been read.
      config: { limits: { maxDecompressedObjectSizeBytes: MIB } },
      prepareCwd: () => trustExtraUpstreams(marker, [hostB, hostC]),
    });
    A = `${w.upstream.host}:${w.upstream.port}`;

    // fork/widgets starts as a copy of acme/widgets, plus a branch only the fork has.
    mirrorBare(w.upstream.repoPath('acme', 'widgets'), w.upstream.repoPath('fork', 'widgets'));
    commitIntoBare(
      w.upstream.repoPath('fork', 'widgets'),
      'fork-only',
      'FORK.md',
      'fork\n',
      'only on the fork',
    );
    const main = w.upstream.refSha('acme', 'widgets', 'refs/heads/main')!;
    for (const o of ['acme', 'fork'])
      setBareRef(w.upstream.repoPath(o, 'widgets'), 'refs/heads/samefork', main);

    w.upstream.setPrivate('acme', 'private');

    // forker may push to acme/widgets only (not to fork/widgets).
    const acmeId = await w.api.repoId(w.adminCookie, w.upstream.repoUrl('acme', 'widgets'));
    await w.api.addCanPush(w.adminCookie, acmeId, 'forker');
  });

  afterAll(async () => {
    await w?.stop();
    await hostB?.close();
    await hostC?.close();
  });

  /** Push a new commit directly to the upstream (bypassing the proxy) on `branch`. */
  async function seedUpstream(branch: string, file: string): Promise<string> {
    const seeder = await w.clone('acme', 'widgets');
    const tip = await seeder.commitFile(file, `${file}\n`, `seeded ${file}`);
    const r = await seeder.run(
      'push',
      w.directRemote('acme', 'widgets'),
      `HEAD:refs/heads/${branch}`,
    );
    if (r.code !== 0) throw new Error(r.out);
    return tip;
  }

  // -------------------------------------------------------------------------------------------
  describe('fetch, clone and pull of listed repos', () => {
    it('clones a listed repo through the proxy and gets the upstream history', async () => {
      const before = w.upstream.requests.length;
      const ws = await w.clone('acme', 'widgets');
      expect(await ws.head()).toBe(w.upstream.refSha('acme', 'widgets', 'refs/heads/main'));
      expect(fs.readFileSync(path.join(ws.dir, 'README.md'), 'utf8')).toBe('# acme/widgets\n');
      const seen = w.upstream.requests.slice(before);
      expect(
        seen.some(
          (r) => r.method === 'POST' && r.service === 'git-upload-pack' && r.status === 200,
        ),
      ).toBe(true);
    });

    it('git ls-remote lists the upstream refs', async () => {
      const r = await gitAt(w, ['ls-remote', w.remote('acme', 'widgets')]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(
        `${w.upstream.refSha('acme', 'widgets', 'refs/heads/main')}\trefs/heads/main`,
      );
    });

    it('a shallow clone (--depth 1) works through the proxy', async () => {
      await seedUpstream('main-shallow', 'shallow.txt');
      const ws = await w.clone('acme', 'widgets', undefined, {
        args: ['--depth', '1', '--branch', 'main-shallow'],
      });
      expect(await ws.git('rev-parse', '--is-shallow-repository')).toBe('true');
      expect(await ws.head()).toBe(w.upstream.refSha('acme', 'widgets', 'refs/heads/main-shallow'));
      expect(await ws.git('rev-list', '--count', 'HEAD')).toBe('1');
    });

    it.each([
      ['0', false],
      ['2', true],
    ])('fetches new upstream commits with protocol v%s', async (version, isV2) => {
      const ws = await w.clone('acme', 'widgets');
      const branch = `proto-v${version}`;
      const tip = await seedUpstream(branch, `${branch}.txt`);
      const r = await runGit(['-c', `protocol.version=${version}`, 'fetch', 'origin', branch], {
        cwd: ws.dir,
        env: { ...ws.env, GIT_TRACE_PACKET: '1' },
      });
      expect(r.code, r.out).toBe(0);
      expect(await ws.git('rev-parse', 'FETCH_HEAD')).toBe(tip);
      // v2 commands only appear if the Git-Protocol header reached the upstream through the proxy.
      expect(r.stderr.includes('command=fetch')).toBe(isV2);
    });

    it('git pull fast-forwards to new upstream commits', async () => {
      await seedUpstream('pullme', 'pull-base.txt');
      const ws = await w.clone('acme', 'widgets', undefined, { args: ['--branch', 'pullme'] });
      const base = await ws.head();
      const tip = await (async () => {
        const seeder = await w.clone('acme', 'widgets', undefined, {
          args: ['--branch', 'pullme'],
        });
        const sha = await seeder.commitFile('pulled.txt', 'pulled\n', 'to be pulled');
        const r = await seeder.run(
          'push',
          w.directRemote('acme', 'widgets'),
          'HEAD:refs/heads/pullme',
        );
        if (r.code !== 0) throw new Error(r.out);
        return sha;
      })();

      const r = await ws.run('pull', '--ff-only');
      expect(r.code, r.out).toBe(0);
      expect(await ws.head()).toBe(tip);
      expect(await ws.git('rev-parse', 'HEAD~1')).toBe(base);
      expect(fs.readFileSync(path.join(ws.dir, 'pulled.txt'), 'utf8')).toBe('pulled\n');
    });

    it('a fetch with a long have-negotiation keeps its upload-pack request bodies intact', async () => {
      const ws = await w.clone('acme', 'widgets');
      // 400 local-only commits make the client send many "have" lines in its upload-pack POSTs.
      await ws.fastImportCommits(await ws.head(), 400);
      const tip = await seedUpstream('negotiation', 'negotiated.txt');
      for (const v of ['0', '2']) {
        const r = await ws.run(
          '-c',
          `protocol.version=${v}`,
          'fetch',
          'origin',
          `+negotiation:refs/remotes/origin/neg-v${v}`,
        );
        expect(r.code, r.out).toBe(0);
        expect(await ws.git('rev-parse', `origin/neg-v${v}`)).toBe(tip);
      }
    });

    it('fetches are not audited as pushes: upload-pack POSTs leave no record, ref discovery a "default" one', async () => {
      const ws = await w.clone('acme', 'widgets');
      expect((await ws.run('fetch', 'origin')).code).toBe(0);
      expect(await w.api.pushes(w.adminCookie, '?type=pull')).toEqual([]);
      const mine = (await defaultRecords(w)).filter(
        (d) => d.url === w.upstream.repoUrl('acme', 'widgets'),
      );
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((d) => d.error === false)).toBe(true);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('unknown and unlisted repos are not forwarded', () => {
    it('ls-remote of a repo that exists upstream but is not listed gets a readable remote error and no upstream traffic', async () => {
      const r = await gitAt(w, ['ls-remote', w.remote('acme', 'secret')]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(
        `fatal: remote error: ${rejectingFallback(`${A}/acme/secret.git`)}`,
      );
      expect(hits(w.upstream, '/acme/secret')).toBe(0);

      const rec = (await defaultRecords(w)).find(
        (d) => d.url === `https://github.com/${A}/acme/secret.git`,
      );
      expect(rec).toBeDefined();
      expect(rec!.error).toBe(true);
      const full = await w.getPush(rec!.id);
      expect(full.steps!.map((s) => s.stepName)).toEqual(['checkRepoInAuthorisedList']);
      expect(full.steps![0].errorMessage).toBe(rejectingFallback(`${A}/acme/secret.git`));
    });

    it('cloning an unauthorised repo prints the reason and leaves no directory behind', async () => {
      const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gp-rt-')), 'secret');
      const r = await gitAt(w, ['clone', w.remote('acme', 'secret'), dir]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(
        `fatal: remote error: ${rejectingFallback(`${A}/acme/secret.git`)}`,
      );
      expect(fs.existsSync(dir)).toBe(false);
      expect(hits(w.upstream, '/acme/secret')).toBe(0);
    });

    it('pushing to an unlisted repo is refused at ref discovery and nothing reaches the upstream', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile('secret.txt', 's\n', 'aimed at an unlisted repo');
      const r = await ws.push(w.remote('acme', 'secret'), 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(hits(w.upstream, '/acme/secret')).toBe(0);
    });

    it('a hand-built receive-pack POST to an unlisted repo is rejected and not forwarded', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { body } = await rawPushBody(ws, 'refs/heads/main', 'raw-secret.txt');
      const res = await rawReceivePack(
        w.remote('acme', 'secret', null),
        { user: 'pusher', token: w.users.pusher.token },
        body,
      );
      expect(res.status).toBe(200);
      // resolveUserFromToken runs first, against the github.com fallback URL of the unlisted repo.
      expect(res.text).toContain(
        "Push blocked: no SCM provider is configured for host 'github.com'",
      );
      expect(res.text).toContain('ng refs/heads/main rejected by GitProxy');
      expect(hits(w.upstream, '/acme/secret')).toBe(0);
    });

    it('a .git-less URL for an unlisted repo is rejected under the .git URL', async () => {
      const r = await gitAt(w, [
        'ls-remote',
        w.remote('acme', 'secret', undefined, { withGitSuffix: false }),
      ]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(
        `fatal: remote error: ${rejectingFallback(`${A}/acme/secret.git`)}`,
      );
      expect(hits(w.upstream, '/acme/secret')).toBe(0);
    });

    it('repo URLs are matched case-sensitively: /ACME/Widgets is not acme/widgets', async () => {
      const before = w.upstream.requests.length;
      const r = await gitAt(w, ['ls-remote', `${w.proxy.gitBase}/${A}/ACME/Widgets.git`]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(
        `fatal: remote error: ${rejectingFallback(`${A}/ACME/Widgets.git`)}`,
      );
      expect(w.upstream.requests.length).toBe(before);
    });

    it('an unknown host prefix and a legacy host-less path resolve to github.com URLs and are refused', async () => {
      const before = w.upstream.requests.length;
      const unknownHost = await gitAt(w, [
        'ls-remote',
        `${w.proxy.gitBase}/nohost.test/acme/widgets.git`,
      ]);
      expect(unknownHost.code).not.toBe(0);
      expect(unknownHost.stderr).toContain(
        `fatal: remote error: ${rejectingFallback('nohost.test/acme/widgets.git')}`,
      );

      const legacy = await gitAt(w, ['ls-remote', `${w.proxy.gitBase}/acme/widgets.git`]);
      expect(legacy.code).not.toBe(0);
      expect(legacy.stderr).toContain(
        `fatal: remote error: ${rejectingFallback('acme/widgets.git')}`,
      );
      expect(w.upstream.requests.length).toBe(before);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('HTTP filtering', () => {
    const infoRefs = () => `${w.remote('acme', 'widgets', null)}/info/refs?service=git-upload-pack`;

    it.each([
      ['no User-Agent', {}],
      ['a non-git User-Agent', { 'user-agent': 'curl/8.0' }],
      ['a browser User-Agent', { 'user-agent': 'Mozilla/5.0' }],
    ])(
      'ref discovery with %s gets "Invalid request received" (HTTP 200) and never reaches the upstream',
      async (_l, headers) => {
        const before = w.upstream.requests.length;
        const defaultsBefore = (await defaultRecords(w)).length;
        const res = await rawHttp(infoRefs(), { headers });
        expect(res.status).toBe(200);
        expect(res.text).toBe(INVALID_REQUEST_BODY);
        expect(w.upstream.requests.length).toBe(before);
        expect((await defaultRecords(w)).length).toBe(defaultsBefore); // the chain never ran
        // The proxy is still alive and serves a good request afterwards.
        const ok = await rawHttp(infoRefs(), { headers: { 'user-agent': 'git/2.43.0' } });
        expect(ok.status).toBe(200);
        expect(ok.text).toContain('# service=git-upload-pack');
      },
    );

    it.each([
      ['no Accept', {}],
      ['Accept */*', { accept: '*/*' }],
      ['Accept application/json', { accept: 'application/json' }],
    ])('an upload-pack POST with %s is refused as invalid', async (_l, headers) => {
      const before = w.upstream.requests.length;
      const res = await rawHttp(`${w.remote('acme', 'widgets', null)}/git-upload-pack`, {
        method: 'POST',
        headers: {
          'user-agent': 'git/2.43.0',
          'content-type': 'application/x-git-upload-pack-request',
          ...headers,
        },
        body: Buffer.from('0000'),
      });
      expect(res.status).toBe(200);
      expect(res.text).toBe(INVALID_REQUEST_BODY);
      expect(w.upstream.requests.length).toBe(before);
    });

    it('a receive-pack POST without a git Accept header is refused before the push chain runs', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { body } = await rawPushBody(ws, 'refs/heads/main', 'no-accept.txt');
      const pushesBefore = (await w.api.pushes(w.adminCookie)).length;
      const rpBefore = w.upstream.receivePackCount('acme', 'widgets');
      const res = await rawReceivePack(
        w.remote('acme', 'widgets', null),
        { user: 'pusher', token: w.users.pusher.token },
        body,
        { Accept: '*/*' },
      );
      expect(res.status).toBe(200);
      expect(res.raw.toString('utf8')).toBe(INVALID_REQUEST_BODY);
      expect((await w.api.pushes(w.adminCookie)).length).toBe(pushesBefore);
      expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(rpBefore);
      expect(listRemoteDir(w)).toEqual([]);
    });

    it.each([
      ['dumb-HTTP HEAD', '/HEAD'],
      ['dumb-HTTP objects/info/packs', '/objects/info/packs'],
      ['info/refs with an extra query parameter', '/info/refs?service=git-upload-pack&foo=.git'],
    ])('a %s request is refused as invalid', async (_l, suffix) => {
      const before = w.upstream.requests.length;
      const res = await rawHttp(`${w.remote('acme', 'widgets', null)}${suffix}`, {
        headers: { 'user-agent': 'git/2.43.0' },
      });
      expect(res.status).toBe(200);
      expect(res.text).toBe(INVALID_REQUEST_BODY);
      expect(w.upstream.requests.length).toBe(before);
    });

    it('a .git-less path with an extra query parameter is refused as invalid', async () => {
      const url = `${w.remote('acme', 'widgets', null, { withGitSuffix: false })}/info/refs?service=git-upload-pack&foo=.git`;
      const res = await rawHttp(url, { headers: { 'user-agent': 'git/2.43.0' } });
      expect(res.status).toBe(200);
      expect(res.text).toBe(INVALID_REQUEST_BODY);
    });

    it('a receive-pack POST with a query string is not treated as a pack POST and is refused', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { body } = await rawPushBody(ws, 'refs/heads/main', 'query.txt');
      const rpBefore = w.upstream.receivePackCount('acme', 'widgets');
      const res = await rawHttp(`${w.remote('acme', 'widgets', null)}/git-receive-pack?x=1`, {
        method: 'POST',
        headers: {
          'user-agent': 'git/2.43.0',
          accept: 'application/x-git-receive-pack-result',
          'content-type': 'application/x-git-receive-pack-request',
          authorization: basic('pusher', w.users.pusher.token),
        },
        body,
      });
      expect(res.status).toBe(200);
      expect(res.text).toBe(INVALID_REQUEST_BODY);
      expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(rpBefore);
    });

    it('a repo path over 512 characters is refused as invalid', async () => {
      const url = `${w.proxy.gitBase}/${A}/acme/${'a'.repeat(520)}.git/info/refs?service=git-upload-pack`;
      const res = await rawHttp(url, { headers: { 'user-agent': 'git/2.43.0' } });
      expect(res.status).toBe(200);
      expect(res.text).toBe(INVALID_REQUEST_BODY);
    });

    it.each(['/', '/foo'])('a browser GET %s is refused as invalid', async (p) => {
      const res = await rawHttp(`${w.proxy.gitBase}${p}`, {
        headers: { 'user-agent': 'Mozilla/5.0', accept: 'text/html' },
      });
      expect(res.status).toBe(200);
      expect(res.text).toBe(INVALID_REQUEST_BODY);
    });

    it('GET /healthcheck answers 200 OK with no-cache headers', async () => {
      const res = await rawHttp(`${w.proxy.gitBase}/healthcheck`);
      expect(res.status).toBe(200);
      expect(res.text).toBe('OK');
      expect(res.headers['cache-control']).toBe(
        'no-cache, no-store, must-revalidate, proxy-revalidate',
      );
    });

    it('git with a non-git User-Agent, and dumb-HTTP git, cannot clone; the upstream is untouched', async () => {
      const before = w.upstream.requests.length;
      const ua = await gitAt(w, [
        '-c',
        'http.userAgent=Mozilla/5.0',
        'ls-remote',
        w.remote('acme', 'widgets'),
      ]);
      expect(ua.code).not.toBe(0);
      const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gp-rt-')), 'dumb');
      const dumb = await gitAt(w, ['clone', w.remote('acme', 'widgets'), dir], {
        GIT_SMART_HTTP: '0',
      });
      expect(dumb.code).not.toBe(0);
      expect(w.upstream.requests.length).toBe(before);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('rejections are HTTP 200 with a readable message', () => {
    it('ref discovery of an unlisted repo answers 200 with a git ERR packet', async () => {
      const res = await rawHttp(
        `${w.remote('acme', 'secret', null)}/info/refs?service=git-upload-pack`,
        {
          headers: { 'user-agent': 'git/2.43.0' },
        },
      );
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/x-git-upload-pack-advertisement');
      expect(res.text).toMatch(
        /^[0-9a-f]{4}ERR Rejecting repo .* not in the authorised whitelist\n0000$/,
      );
      expect(parseInt(res.text.slice(0, 4), 16)).toBe(Buffer.byteLength(res.text) - 4);
    });

    it('an upload-pack POST (protocol v2 ls-refs) for an unlisted repo answers 200 with an ERR packet', async () => {
      const res = await rawHttp(`${w.remote('acme', 'secret', null)}/git-upload-pack`, {
        method: 'POST',
        headers: {
          'user-agent': 'git/2.43.0',
          accept: 'application/x-git-upload-pack-result',
          'content-type': 'application/x-git-upload-pack-request',
          'git-protocol': 'version=2',
        },
        body: Buffer.from('0014command=ls-refs\n0000'),
      });
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/x-git-upload-pack-result');
      expect(res.text).toMatch(
        /^[0-9a-f]{4}ERR Rejecting repo .* not in the authorised whitelist\n0000$/,
      );
      expect(hits(w.upstream, '/acme/secret')).toBe(0);
    });

    it('a held push over raw HTTP answers 200 with the message on band 2 and a report-status on band 1', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { body } = await rawPushBody(ws, 'refs/heads/raw-held', 'raw-held.txt');
      const res = await rawReceivePack(
        w.remote('acme', 'widgets', null),
        { user: 'pusher', token: w.users.pusher.token },
        body,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/x-git-receive-pack-result');
      expect(res.text).toContain('GitProxy has received your push');
      expect(res.text).toContain('ng refs/heads/raw-held approval required');
      expect(res.raw.subarray(-4).toString()).toBe('0000');
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/raw-held')).toBeNull();
    });

    it('a push from a client without side-band/report-status is blocked with a readable message', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { body } = await rawPushBody(
        ws,
        'refs/heads/raw-nocaps',
        'raw-nocaps.txt',
        'agent=git/2.43.0',
      );
      const res = await rawReceivePack(
        w.remote('acme', 'widgets', null),
        { user: 'pusher', token: w.users.pusher.token },
        body,
      );
      expect(res.status).toBe(200);
      expect(res.text).toContain('git did not report whether it stored the pushed objects');
      expect(res.text).not.toContain('GitProxy has received your push');
      expect(res.raw.subarray(-4).toString()).toBe('0000');
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/raw-nocaps')).toBeNull();
    });

    it('an upstream 401 on a private repo is relayed as-is, not turned into 200', async () => {
      const res = await rawHttp(
        `${w.remote('acme', 'private', null)}/info/refs?service=git-upload-pack`,
        {
          headers: { 'user-agent': 'git/2.43.0' },
        },
      );
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Basic realm="upstream"');
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('push/pull classification by Content-Type', () => {
    it('a normal push is recorded with type "push"', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile('typed.txt', 't\n', 'classified as push');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/typed');
      const rec = await w.getPush(id);
      expect(rec.type).toBe('push');
      expect(rec.actionType).toBe('branch');
    });

    it('a receive-pack POST with a non-exact Content-Type gets the upstream answer and leaves no push record', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tip, body } = await rawPushBody(ws, 'refs/heads/ct-audit', 'ct-audit.txt');
      const res = await rawHttp(`${w.remote('acme', 'widgets', null)}/git-receive-pack`, {
        method: 'POST',
        headers: {
          'user-agent': 'git/2.43.0',
          accept: 'application/x-git-receive-pack-result',
          'content-type': 'application/x-git-receive-pack-request; charset=utf-8',
          authorization: basic('mallory', w.users.mallory.token),
        },
        body,
      });
      expect(res.status).toBe(415); // git http-backend's answer, relayed: the request was forwarded
      expect((await w.api.pushes(w.adminCookie)).filter((p) => p.commitTo === tip)).toEqual([]);
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/ct-audit')).toBeNull();
    });

    it('an upload-pack POST labelled as a receive-pack request runs the push chain and is not forwarded', async () => {
      const before = hits(w.upstream, '/acme/widgets.git/git-upload-pack');
      const res = await rawHttp(`${w.remote('acme', 'widgets', null)}/git-upload-pack`, {
        method: 'POST',
        headers: {
          'user-agent': 'git/2.43.0',
          accept: 'application/x-git-upload-pack-result',
          'content-type': 'application/x-git-receive-pack-request',
          authorization: basic('pusher', w.users.pusher.token),
        },
        body: Buffer.from('0032want 0000000000000000000000000000000000000000\n00000009done\n'),
      });
      expect(res.status).toBe(200);
      expect(res.text).toMatch(/^[0-9a-f]{4}ERR /);
      expect(hits(w.upstream, '/acme/widgets.git/git-upload-pack')).toBe(before);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('who may push (checkUserPushPermission, resolveUserFromToken)', () => {
    it('a user with no rights on the repo is blocked before the upstream is cloned', async () => {
      const ws = await w.clone('acme', 'widgets', w.users.mallory);
      const sha = await ws.commitFile('mallory.txt', 'm\n', 'not allowed');
      const before = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        `Your push has been blocked (mallory is not allowed to push on repo ${w.upstream.repoUrl('acme', 'widgets')})`,
      );
      expect(r.out).toMatch(/\[remote rejected\] HEAD -> main \(rejected by GitProxy\)/);
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(before);

      const rec = (await w.api.pushes(w.adminCookie, '?error=true&blocked=false')).find(
        (p) => p.commitTo === sha,
      );
      expect(rec).toBeDefined();
      const full = await w.getPush(rec!.id);
      expect(full.user).toBe('mallory');
      expect(full.permissionDenied).toBe(true);
      const names = full.steps!.map((s) => s.stepName);
      expect(names).toContain('checkUserPushPermission');
      expect(names).not.toContain('pullRemote');
      expect(names).not.toContain('authBlock');
    });

    it('a git push without credentials is refused and nothing is written upstream', async () => {
      const ws = await w.clone('acme', 'widgets', null);
      await ws.git('config', 'user.email', 'pusher@example.com');
      await ws.git('config', 'user.name', 'Anon');
      await ws.commitFile('anon.txt', 'a\n', 'anonymous push');
      const before = w.upstream.receivePackCount('acme', 'widgets');
      const r = await ws.push('origin', 'HEAD:refs/heads/anon');
      expect(r.code).not.toBe(0);
      expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(before);
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/anon')).toBeNull();
    });

    it.each([
      [
        'no Authorization header',
        null,
        'Push blocked: no credentials were presented, so the pusher cannot be identified.',
      ],
      [
        'a Bearer token',
        'Bearer abc',
        'Push blocked: only HTTP Basic credentials can be used to identify the pusher.',
      ],
    ])(
      'a receive-pack POST with %s is blocked before any other check',
      async (_l, authorization, message) => {
        const ws = await w.clone('acme', 'widgets');
        const { tip, body } = await rawPushBody(ws, 'refs/heads/raw-noauth', 'raw-noauth.txt');
        const rpBefore = w.upstream.receivePackCount('acme', 'widgets');
        const res = await rawReceivePack(
          w.remote('acme', 'widgets', null),
          null,
          body,
          authorization ? { Authorization: authorization } : {},
        );
        expect(res.status).toBe(200);
        expect(res.text).toContain(message);
        expect(res.text).toContain('ng refs/heads/raw-noauth rejected by GitProxy');
        expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(rpBefore);
        const rec = (await w.api.pushes(w.adminCookie, '?error=true')).find(
          (p) => p.commitTo === tip,
        );
        expect(rec).toBeDefined();
        const names = (await w.getPush(rec!.id)).steps!.map((s) => s.stepName);
        expect(names).toContain('resolveUserFromToken');
        expect(names).not.toContain('checkUserPushPermission');
        expect(names).not.toContain('pullRemote');
      },
    );

    it('a token containing colons identifies the pusher (Basic credentials split at the first colon)', async () => {
      const token = `ab:cd:ef-${Math.random().toString(36).slice(2, 8)}`;
      w.upstream.addToken(token, { login: 'pusher', id: 9001, email: 'pusher@example.com' });
      const ws = await w.clone('acme', 'widgets', { ...w.users.pusher, token });
      await ws.commitFile('colon.txt', 'c\n', 'token with colons');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/colon-token');
      expect((await w.getPush(id)).user).toBe('pusher');
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('repos are keyed by their full URL', () => {
    it('two repos with the same name under different owners are routed to their own upstream repo', async () => {
      const fork = await gitAt(w, ['ls-remote', w.remote('fork', 'widgets')]);
      expect(fork.code).toBe(0);
      expect(fork.stdout).toContain('refs/heads/fork-only');
      const acme = await gitAt(w, ['ls-remote', w.remote('acme', 'widgets')]);
      expect(acme.code).toBe(0);
      expect(acme.stdout).not.toContain('refs/heads/fork-only');
    });

    it('push rights on one repo do not carry over to a same-named fork', async () => {
      const ws = await w.clone('fork', 'widgets', w.users.forker);
      await ws.commitFile('forker.txt', 'f\n', 'forker on the fork');
      const r = await ws.push('origin', 'HEAD:refs/heads/forker');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        `Your push has been blocked (forker is not allowed to push on repo ${w.upstream.repoUrl('fork', 'widgets')})`,
      );
      expect(w.upstream.refSha('fork', 'widgets', 'refs/heads/forker')).toBeNull();

      const ok = await w.clone('acme', 'widgets', w.users.forker);
      await ok.commitFile('forker.txt', 'f\n', 'forker on acme');
      const { id } = await w.pushPending(ok, 'origin', 'HEAD:refs/heads/forker');
      expect((await w.getPush(id)).url).toBe(w.upstream.repoUrl('acme', 'widgets'));
    });

    it('the same commit pushed to two forks gets two reviews; approving one does not release the other', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.git('checkout', '-q', '-B', 'samefork', 'origin/samefork');
      await ws.git('remote', 'add', 'fork', w.remote('fork', 'widgets'));
      const sha = await ws.commitFile('same.txt', 'same\n', 'same commit, two forks');

      const a = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/samefork');
      const f = await w.pushPending(ws, 'fork', 'HEAD:refs/heads/samefork');
      expect(a.id).not.toBe(f.id);
      expect((await w.getPush(f.id)).url).toBe(w.upstream.repoUrl('fork', 'widgets'));

      await w.approveAndRepush(ws, a.id, 'origin', 'HEAD:refs/heads/samefork');
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/samefork')).toBe(sha);

      const again = await ws.push('fork', 'HEAD:refs/heads/samefork');
      expect(again.code).not.toBe(0);
      expect(extractPushId(again.out)).toBe(f.id);
      expect(w.upstream.refSha('fork', 'widgets', 'refs/heads/samefork')).not.toBe(sha);
    });

    it('a multi-level group path clones and pushes, recorded with project "grp/sub"', async () => {
      const ws = await w.clone('grp/sub', 'deep');
      expect(await ws.head()).toBe(w.upstream.refSha('grp/sub', 'deep', 'refs/heads/main'));
      await ws.commitFile('deep.txt', 'd\n', 'deep push');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      const rec = await w.getPush(id);
      expect(rec.url).toBe(w.upstream.repoUrl('grp/sub', 'deep'));
      expect(rec.project).toBe('grp/sub');
      expect(rec.repoName).toBe('deep.git');
    });

    it('a branch name containing refs/heads/ is kept whole through review and forwarding', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('refsy.txt', 'r\n', 'odd branch name');
      const ref = 'refs/heads/feature/refs/heads/x';
      const { id } = await w.pushPending(ws, 'origin', `HEAD:${ref}`);
      expect((await w.getPush(id)).branch).toBe(ref);
      await w.approveAndRepush(ws, id, 'origin', `HEAD:${ref}`);
      expect(w.upstream.refSha('acme', 'widgets', ref)).toBe(sha);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('repo names containing ".git" and URLs without a ".git" suffix', () => {
    it('clones and pushes through a .git-less URL; the upstream sees the client spelling, the record the .git URL', async () => {
      const before = w.upstream.requests.length;
      const { ws, result } = await cloneUrl(
        w,
        w.remote('acme', 'widgets', undefined, { withGitSuffix: false }),
      );
      expect(result.code, result.out).toBe(0);
      const seen = w.upstream.requests.slice(before);
      expect(seen.some((r) => r.path === '/acme/widgets/info/refs')).toBe(true);
      expect(seen.some((r) => r.path.startsWith('/acme/widgets.git'))).toBe(false);

      const sha = await ws.commitFile('nosuffix.txt', 'n\n', 'pushed without .git');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/nosuffix');
      expect((await w.getPush(id)).url).toBe(w.upstream.repoUrl('acme', 'widgets'));
      const rpBefore = w.upstream.requests.length;
      await w.approveAndRepush(ws, id, 'origin', 'HEAD:refs/heads/nosuffix');
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/nosuffix')).toBe(sha);
      expect(
        w.upstream.requests
          .slice(rpBefore)
          .some(
            (r) =>
              r.method === 'POST' &&
              r.path === '/acme/widgets/git-receive-pack' &&
              r.status === 200,
          ),
      ).toBe(true);
    });

    it.each([
      ['my.github.io', 'my.github.io.git'],
      ['foo.git.bar', 'foo.git.bar.git'],
    ])(
      'repo "%s" clones with and without the suffix, both spellings map to one review, and it can be approved',
      async (name, repoName) => {
        const withSuffix = await w.clone('acme', name);
        const { ws: without, result } = await cloneUrl(
          w,
          w.remote('acme', name, undefined, { withGitSuffix: false }),
        );
        expect(result.code, result.out).toBe(0);
        const main = w.upstream.refSha('acme', name, 'refs/heads/main');
        expect(await withSuffix.head()).toBe(main);
        expect(await without.head()).toBe(main);

        const sha = await withSuffix.commitFile('dotgit.txt', 'd\n', `push to ${name}`);
        const first = await w.pushPending(withSuffix, 'origin', 'HEAD:main');
        const rec = await w.getPush(first.id);
        expect(rec.url).toBe(w.upstream.repoUrl('acme', name));
        expect(rec.repoName).toBe(repoName);

        // The same commit through the .git-less URL is the same push.
        await withSuffix.git(
          'remote',
          'add',
          'nosuffix',
          w.remote('acme', name, undefined, { withGitSuffix: false }),
        );
        const second = await withSuffix.push('nosuffix', 'HEAD:main');
        expect(extractPushId(second.out)).toBe(first.id);

        // An authoriser of that repo can approve it, and it lands.
        await w.approveAndRepush(withSuffix, first.id, 'nosuffix', 'HEAD:main');
        expect(w.upstream.refSha('acme', name, 'refs/heads/main')).toBe(sha);
      },
    );
  });

  // -------------------------------------------------------------------------------------------
  describe('private upstream repos', () => {
    it('cloning a private repo through the proxy needs credentials and works with a valid token', async () => {
      const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gp-rt-')), 'anon');
      const anon = await gitAt(w, ['clone', w.remote('acme', 'private', null), dir]);
      expect(anon.code).not.toBe(0);

      const before = w.upstream.requests.length;
      const ws = await w.clone('acme', 'private');
      expect(await ws.head()).toBe(w.upstream.refSha('acme', 'private', 'refs/heads/main'));
      const refs = w.upstream.requests
        .slice(before)
        .filter((r) => r.path === '/acme/private.git/info/refs');
      // The upstream's challenge reached git through the proxy, and git answered it.
      expect(refs.map((r) => [r.user, r.status])).toEqual([
        [null, 401],
        ['pusher', 200],
      ]);
    });

    it('pushes to a private repo with the pusher token and leaves no credentials under the proxy directory', async () => {
      const ws = await w.clone('acme', 'private');
      const sha = await ws.commitFile('private.txt', 'p\n', 'private push');
      const before = w.upstream.requests.length;
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      // The proxy's own clone of the upstream (pullRemote) authenticated as the pusher.
      const proxyClone = w.upstream.requests
        .slice(before)
        .filter((r) => r.method === 'POST' && r.service === 'git-upload-pack');
      expect(proxyClone.length).toBeGreaterThan(0);
      expect(proxyClone.every((r) => r.user === 'pusher' && r.status === 200)).toBe(true);

      await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
      expect(w.upstream.refSha('acme', 'private', 'refs/heads/main')).toBe(sha);

      expect(filesContaining(w.proxy.cwd, w.users.pusher.token)).toEqual([]);
      expect(filesContaining(w.proxy.cwd, basic('pusher', w.users.pusher.token).slice(6))).toEqual(
        [],
      );
      expect(listRemoteDir(w)).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('dashboard link', () => {
    it('without domains.service the link points at the UI port, and a re-push shows the same link', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile('link.txt', 'l\n', 'link check');
      const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/link');
      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(strip(result.out)).toContain('GitProxy has received your push ✅');
      expect(dashboardLink(result.out)).toBe(`${w.proxy.uiBase}/dashboard/push/${id}`);
      const rec = await w.getPush(id);
      expect(rec.steps!.map((s) => s.stepName)).toContain('authBlock');
      expect(
        strip(String(rec.steps!.find((s) => s.stepName === 'authBlock')!.blockedMessage)),
      ).toContain(`${w.proxy.uiBase}/dashboard/push/${id}`);

      const again = await ws.push('origin', 'HEAD:refs/heads/link');
      expect(dashboardLink(again.out)).toBe(`${w.proxy.uiBase}/dashboard/push/${id}`);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('pack bodies survive the proxy', () => {
    it('a chunked 384 KB push arrives upstream intact after approval (sideband path, buffered re-send)', async () => {
      const ws = await w.clone('acme', 'widgets');
      // A small http.postBuffer makes git send the pack with chunked transfer encoding.
      await ws.git('config', 'http.postBuffer', '65536');
      const sha = await commitRandom(ws, 'big.bin', 384 * 1024);
      const blob = await ws.git('rev-parse', 'HEAD:big.bin');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/big');
      await w.approveAndRepush(ws, id, 'origin', 'HEAD:refs/heads/big');
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/big')).toBe(sha);
      expect(w.upstream.hasObject('acme', 'widgets', blob)).toBe(true);
      expect(() => fsck(w.upstream, 'acme', 'widgets')).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------------------------
  describe('several upstream hosts', () => {
    const proxyUrlFor = (up: Upstream) =>
      `${w.proxy.gitBase}/${up.host}:${up.port}/acme/widgets.git`;

    it('adding a repo on a new host through the API restarts routing, and that host serves its own content', async () => {
      const urlB = hostB.repoUrl('acme', 'widgets');
      const res = await w.api.req(w.adminCookie, 'POST', '/api/v1/repo', {
        project: 'acme',
        name: 'widgets',
        url: urlB,
      });
      expect(res.status).toBe(200);
      const idB = await w.api.repoId(w.adminCookie, urlB);
      await w.api.addCanPush(w.adminCookie, idB, 'pusher');
      await w.api.addCanAuthorise(w.adminCookie, idB, 'approver');
      hostB.addToken(w.users.pusher.token, {
        login: 'pusher',
        id: 100,
        email: 'pusher@example.com',
      });

      const aBefore = w.upstream.requests.length;
      const { ws, result } = await cloneUrl(w, withCreds(proxyUrlFor(hostB), w.users.pusher));
      expect(result.code, result.out).toBe(0);
      expect(await ws.head()).toBe(bMain);
      expect(fs.readFileSync(path.join(ws.dir, 'HOST.md'), 'utf8')).toBe('served by host B\n');
      expect(w.upstream.requests.length).toBe(aBefore);

      // A push to host B is reviewed against B's URL and lands on B only.
      const aMain = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
      const sha = await ws.commitFile('b.txt', 'b\n', 'push to host B');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      expect((await w.getPush(id)).url).toBe(urlB);
      await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
      expect(hostB.refSha('acme', 'widgets', 'refs/heads/main')).toBe(sha);
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(aMain);
      expect(w.upstream.requests.length).toBe(aBefore);
      expect(() => fsck(hostB, 'acme', 'widgets')).not.toThrow();
    });

    it('deleting the last repo of a host through the API stops routing to it, also for existing clones', async () => {
      const urlB = hostB.repoUrl('acme', 'widgets');
      const { ws } = await cloneUrl(w, proxyUrlFor(hostB));
      const idB = await w.api.repoId(w.adminCookie, urlB);
      const del = await w.api.req(w.adminCookie, 'DELETE', `/api/v1/repo/${idB}/delete`);
      expect(del.status).toBe(200);

      const bBefore = hostB.requests.length;
      const r = await gitAt(w, ['ls-remote', proxyUrlFor(hostB)]);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain(
        `fatal: remote error: ${rejectingFallback(`${hostB.host}:${hostB.port}/acme/widgets.git`)}`,
      );
      // An existing clone can no longer fetch either.
      const fetch = await ws.run('fetch', 'origin');
      expect(fetch.code).not.toBe(0);
      expect(fetch.stderr).toContain('fatal: remote error: Rejecting repo');
      expect(hostB.requests.length).toBe(bBefore);
    });
  });

  // -------------------------------------------------------------------------------------------
  // Last in this world: the expected-fail case leaves a request hanging inside the proxy.
  describe('large pack bodies', () => {
    // maxDecompressedObjectSizeBytes is 1 MiB in this world, so once the proxy has read the whole
    // body, parsePush rejects the big blob straight away; a timely answer proves the body was read.
    const pushRandom = async (label: string, bytes: number) => {
      const ws = await w.clone('acme', 'widgets');
      await commitRandom(ws, `${label}.bin`, bytes);
      const t0 = Date.now();
      const r = await ws.run(
        '-c',
        'http.lowSpeedLimit=1000',
        '-c',
        'http.lowSpeedTime=15',
        'push',
        'origin',
        `HEAD:refs/heads/${label}`,
      );
      return { r, ms: Date.now() - t0 };
    };
    const tooBig =
      'Unable to parse push. Please contact an administrator for support: PACK object decompressed size exceeds the safety limit.';

    it('a 7 MB pack body is read in full and answered by the chain', async () => {
      const { r, ms } = await pushRandom('seven-mb', 7 * MIB);
      expect(r.out).toContain(tooBig);
      expect(r.out).toMatch(/\[remote rejected\] HEAD -> seven-mb \(rejected by GitProxy\)/);
      expect(ms).toBeLessThan(15_000);
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Second world: sideband progress off (express-http-proxy streams the pack), a pack size limit,
// and a custom service URL for the dashboard link.
// ---------------------------------------------------------------------------------------------

describe('routing and access with sidebandProgress off, a 1 MiB pack limit and domains.service', () => {
  let w: World;

  beforeAll(async () => {
    w = await createWorld({
      config: {
        sidebandProgress: false,
        limits: { maxPackSizeBytes: MIB },
        domains: { service: 'https://review.example.test' },
      },
      extraUsers: ['mallory'],
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('the dashboard link uses domains.service', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('svc.txt', 's\n', 'service url');
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/svc');
    expect(dashboardLink(result.out)).toBe(`https://review.example.test/dashboard/push/${id}`);
    const rec = await w.getPush(id);
    expect(rec.blocked).toBe(true);
    expect(
      strip(String(rec.steps!.find((s) => s.stepName === 'authBlock')!.blockedMessage)),
    ).toContain(`https://review.example.test/dashboard/push/${id}`);
  });

  it('a chunked, streamed push (sidebandProgress off) arrives upstream intact after approval', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('config', 'http.postBuffer', '65536');
    await commitRandom(ws, 'stream.bin', 256 * 1024);
    const sha = await ws.commitFile('stream.txt', 'text\n', 'and a text file');
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:refs/heads/stream');
    expect(result.out).not.toContain('Checking commit messages');
    await w.approveAndRepush(ws, id, 'origin', 'HEAD:refs/heads/stream');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/stream')).toBe(sha);
    expect(
      w.upstream.hasObject('acme', 'widgets', await ws.git('rev-parse', 'HEAD~1:stream.bin')),
    ).toBe(true);
    expect(() => fsck(w.upstream, 'acme', 'widgets')).not.toThrow();
  });

  it('a user with no rights is blocked on the transparent-proxy push path too', async () => {
    const ws = await w.clone('acme', 'widgets', w.users.mallory);
    await ws.commitFile('m.txt', 'm\n', 'mallory again');
    const r = await ws.push('origin', 'HEAD:refs/heads/mallory');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(
      `Your push has been blocked (mallory is not allowed to push on repo ${w.upstream.repoUrl('acme', 'widgets')})`,
    );
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/mallory')).toBeNull();
  });
});
