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
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, extractPushId, proxyPath, type World } from './harness/world';
import { runGit, Workspace, ZERO_SHA } from './harness/git';
import type { PushRecord } from './harness/api';

const HOOK = `#!/bin/sh
read from to ref
obs="$(dirname "$0")/../obs/$to"
mkdir -p "$obs"
pwd > "$obs/pwd"
stat -c %a .. > "$obs/mode"
stat -c %a ../.. > "$obs/parentMode"
umask > "$obs/umask"
git remote -v > "$obs/remote" 2>&1
git for-each-ref --format='%(refname) %(objectname)' > "$obs/refs" 2>&1
cat .git/config > "$obs/config" 2>&1
echo "$ref" > "$obs/ref"
exit 2
`;

const prepareHook = (cwd: string) => {
  fs.mkdirSync(path.join(cwd, 'hooks'));
  fs.writeFileSync(path.join(cwd, 'hooks', 'pre-receive.sh'), HOOK, { mode: 0o755 });
};

interface Observation {
  pwd: string;
  mode: string;
  parentMode: string;
  umask: string;
  remote: string;
  refs: string;
  config: string;
}

function observed(w: World, sha: string): Observation {
  const dir = proxyPath(w, 'obs', sha);
  if (!fs.existsSync(dir)) throw new Error(`the pre-receive hook did not run for ${sha}`);
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8').trim();
  return {
    pwd: read('pwd'),
    mode: read('mode'),
    parentMode: read('parentMode'),
    umask: read('umask'),
    remote: read('remote'),
    refs: read('refs'),
    config: read('config'),
  };
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const checkoutDirName = (pushId: string) => sha256(pushId).slice(0, 32);
/** Mirrors Action.ts buildPushId for a branch push without tags. */
const pushIdFor = (
  w: World,
  owner: string,
  repo: string,
  branch: string,
  from: string,
  to: string,
) => sha256([w.upstream.repoUrl(owner, repo), `refs/heads/${branch}`, '', from, to].join('\0'));

const remoteEntries = (w: World) => fs.readdirSync(proxyPath(w, '.remote'));
const stepNamed = (rec: PushRecord, name: string) => rec.steps?.find((s) => s.stepName === name);
const stepNames = (rec: PushRecord) => (rec.steps ?? []).map((s) => s.stepName);
const diffText = (rec: PushRecord) =>
  typeof rec.diff === 'string' ? rec.diff : JSON.stringify(rec.diff);

async function recordFor(w: World, commitTo: string): Promise<PushRecord> {
  const all = await w.api.pushes(w.adminCookie);
  const hit = all.find((p) => p.commitTo === commitTo);
  if (!hit) throw new Error(`no push record with commitTo ${commitTo}`);
  return w.getPush(hit.id);
}

/** Create `branch` on the upstream (bypassing the proxy) with one commit on top of main. */
async function seedBranch(
  w: World,
  owner: string,
  repo: string,
  branch: string,
  file: string,
): Promise<string> {
  const ws = await w.clone(owner, repo);
  await ws.git('checkout', '-q', '-b', branch);
  const sha = await ws.commitFile(file, `${branch}\n`, `seed ${branch}`);
  await ws.git('push', '-q', w.directRemote(owner, repo), `HEAD:refs/heads/${branch}`);
  return sha;
}

/** Advance `branch` on the upstream directly (bypassing the proxy). */
async function advanceUpstream(
  w: World,
  owner: string,
  repo: string,
  branch: string,
  file: string,
): Promise<string> {
  const ws = await w.clone(owner, repo);
  if (branch !== 'main') await ws.git('checkout', '-q', branch);
  const sha = await ws.commitFile(file, 'direct\n', `direct commit to ${branch}`);
  await ws.git('push', '-q', w.directRemote(owner, repo), `HEAD:refs/heads/${branch}`);
  return sha;
}

const bareGit = (dir: string, ...args: string[]) =>
  execFileSync('git', [`--git-dir=${dir}`, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

/** Files under `dir` whose bytes contain `needle` (grep exits 1 when there are none). */
function filesContaining(dir: string, needle: string): string[] {
  try {
    return execFileSync('grep', ['-rlF', '--', needle, dir], { encoding: 'utf8', stdio: 'pipe' })
      .trim()
      .split('\n');
  } catch (e) {
    if ((e as { status?: number }).status === 1) return [];
    throw e;
  }
}

/** Upload-pack requests the upstream saw for a repo since `from` (an index into upstream.requests). */
const uploadPacks = (w: World, repo: string, from: number) =>
  w.upstream.requests
    .slice(from)
    .filter((r) => r.service === 'git-upload-pack' && r.path.startsWith(`/acme/${repo}`));

/** Drop the upstream repo's only branch (local disk only) and return a fresh local repo whose origin is the proxy. */
async function emptyRepoWorkspace(w: World, repo: string): Promise<Workspace> {
  execFileSync('git', ['update-ref', '-d', 'refs/heads/main'], {
    cwd: w.upstream.repoPath('acme', repo),
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  expect(w.upstream.refSha('acme', repo, 'refs/heads/main')).toBeNull();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-ws-root-'));
  const init = await runGit(['init', '-q', '-b', 'main', dir]);
  if (init.code !== 0) throw new Error(init.out);
  const ws = new Workspace(dir, w.gitEnv);
  await ws.git('config', 'user.name', w.users.pusher.username);
  await ws.git('config', 'user.email', w.users.pusher.email);
  await ws.git('config', 'commit.gpgsign', 'false');
  await ws.git('remote', 'add', 'origin', w.remote('acme', repo));
  return ws;
}

const BLOCKED_MESSAGE =
  'Please ensure your commit/tag message(s) does not contain sensitive information or URLs.';
const CHAIN_ERROR = 'An unexpected error occurred when executing the chain: ';
const GUARD_MESSAGE =
  'The checkout folder already exists - we may be processing a concurrent request for this push. If this issue persists the proxy may need to be restarted.';

describe.skipIf(process.platform === 'win32')(
  'the per-push checkout under .remote (uncached pullRemote)',
  () => {
    let w: World;
    let preloadDir: string;

    beforeAll(async () => {
      // The proxy runs with umask 000, so a directory created with the old 0777 mode would really
      // be world-writable; 0755 has to come from the mode passed to mkdir.
      preloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-umask-'));
      const preload = path.join(preloadDir, 'umask0.cjs');
      fs.writeFileSync(preload, 'process.umask(0);\n');
      w = await createWorld({
        repos: [
          ['acme', 'widgets'],
          ['acme', 'fresh'],
          ['acme', 'fresh2'],
        ],
        extraUsers: ['mallory'],
        config: { commitConfig: { message: { block: { literals: ['do-not-push'] } } } },
        prepareCwd: prepareHook,
        env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${preload}`.trim() },
      });
      // mallory may read (clone) but has no push rights on any repo.
    });
    afterAll(async () => {
      await w?.stop();
      if (preloadDir) fs.rmSync(preloadDir, { recursive: true, force: true });
    });

    it('removes the checkout after a pending push, and the checkout lived at .remote/<sha256(push id)[:32]>/<repo>', async () => {
      const ws = await w.clone('acme', 'widgets');
      const from = w.upstream.refSha('acme', 'widgets', 'refs/heads/main')!;
      const sha = await ws.commitFile('pending.txt', 'p\n', 'pending push');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

      expect(id).toBe(pushIdFor(w, 'acme', 'widgets', 'main', from, sha));
      const obs = observed(w, sha);
      expect(obs.pwd).toBe(
        path.join(fs.realpathSync(w.proxy.cwd), '.remote', checkoutDirName(id), 'widgets.git'),
      );

      expect(remoteEntries(w)).toEqual([]);
      const rec = await w.getPush(id);
      const last = rec.steps!.at(-1)!;
      expect(last.stepName).toBe('clearBareClone');
      expect(last.error).toBe(false);
      expect(last.logs!.join('\n')).toContain('.remote is deleted!');
      expect(stepNamed(rec, 'pullRemote')!.content).toBe(
        `Completed git clone ${w.upstream.repoUrl('acme', 'widgets')}`,
      );
    });

    it('removes the checkout after a push that is blocked by a later check', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('blocked.txt', 'b\n', 'please do-not-push this');
      const r = await ws.push('origin', 'HEAD:main');

      expect(r.code).not.toBe(0);
      expect(r.out).toContain(BLOCKED_MESSAGE);
      expect(r.out).toMatch(/\[remote rejected\] HEAD -> main \(rejected by GitProxy\)/);
      expect(r.out).not.toContain('GitProxy has received your push');
      // The checkout really was made (the hook ran inside it) and is gone now.
      expect(observed(w, sha).pwd).toContain(`${path.sep}.remote${path.sep}`);
      expect(remoteEntries(w)).toEqual([]);

      const rec = await recordFor(w, sha);
      expect(rec.error).toBe(true);
      expect(stepNamed(rec, 'pullRemote')!.error).toBe(false);
      expect(stepNamed(rec, 'checkMessages')!.error).toBe(true);
      expect(rec.steps!.at(-1)!.stepName).toBe('clearBareClone');
      expect(stepNames(rec)).not.toContain('authBlock');
    });

    it('a push stopped before pullRemote never creates a checkout', async () => {
      const ws = await w.clone('acme', 'widgets', w.users.mallory);
      const sha = await ws.commitFile('mallory.txt', 'm\n', 'no rights');
      const r = await ws.push('origin', 'HEAD:main');

      expect(r.code).not.toBe(0);
      expect(r.out).toMatch(/rejected by GitProxy/);
      expect(fs.existsSync(proxyPath(w, 'obs', sha))).toBe(false);
      expect(remoteEntries(w)).toEqual([]);
      const names = stepNames(await recordFor(w, sha));
      expect(names).toContain('checkUserPushPermission');
      expect(names).not.toContain('pullRemote');
      expect(names).not.toContain('clearBareClone');
    });

    it('a failed clone of the upstream is reported to the pusher and leaves nothing behind, so a retry works', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('retry.txt', 'r\n', 'clone will fail once');
      const fromIdx = w.upstream.requests.length;
      w.upstream.failNext('git-upload-pack', 500);
      const r = await ws.push('origin', 'HEAD:main');

      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`${CHAIN_ERROR}HTTP Error: 500 Internal Server Error`);
      expect(r.out).toMatch(/\[remote rejected\] HEAD -> main \(rejected by GitProxy\)/);
      expect(uploadPacks(w, 'widgets', fromIdx).map((x) => x.status)).toEqual([500]);
      expect(remoteEntries(w)).toEqual([]);
      expect(fs.existsSync(proxyPath(w, 'obs', sha))).toBe(false);

      const rec = await recordFor(w, sha);
      const pull = stepNamed(rec, 'pullRemote')!;
      expect(pull.error).toBe(true);
      expect(pull.errorMessage).toContain('HTTP Error: 500');
      expect(pull.logs!.join('\n')).toContain('.remote is deleted!');
      expect(stepNames(rec)).not.toContain('writePack');
      expect(rec.errorMessage).toContain(`${CHAIN_ERROR}HTTP Error: 500`);

      // Same commit, same push id, same checkout dir name: a leftover dir would block this retry.
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      expect(id).toBe(rec.id);
      expect(remoteEntries(w)).toEqual([]);
    });

    it('an existing checkout dir for the same push is refused and left alone, not deleted', async () => {
      const ws = await w.clone('acme', 'widgets');
      const from = w.upstream.refSha('acme', 'widgets', 'refs/heads/main')!;
      const sha = await ws.commitFile('guard.txt', 'g\n', 'checkout guard');
      const dir = proxyPath(
        w,
        '.remote',
        checkoutDirName(pushIdFor(w, 'acme', 'widgets', 'main', from, sha)),
      );
      fs.mkdirSync(path.join(dir, 'sentinel'), { recursive: true });

      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(CHAIN_ERROR);
      expect(r.out).toContain(
        'The checkout folder already exists - we may be processing a concurrent request for this push.',
      );
      expect(fs.existsSync(path.join(dir, 'sentinel'))).toBe(true);
      const rec = await recordFor(w, sha);
      expect(stepNamed(rec, 'pullRemote')!.errorMessage).toBe(GUARD_MESSAGE);
      expect(stepNames(rec)).not.toContain('clearBareClone');

      fs.rmSync(dir, { recursive: true, force: true });
      await w.pushPending(ws, 'origin', 'HEAD:main');
      expect(remoteEntries(w)).toEqual([]);
    });

    it('concurrent pushes to the same repo from two clones each get their own checkout and outcome', async () => {
      const good = await w.clone('acme', 'widgets');
      const bad = await w.clone('acme', 'widgets');
      const goodSha = await good.commitFile('race-good.txt', 'good\n', 'race: fine');
      const badSha = await bad.commitFile('race-bad.txt', 'bad\n', 'race: do-not-push');

      const [rg, rb] = await Promise.all([
        good.push('origin', 'HEAD:main'),
        bad.push('origin', 'HEAD:main'),
      ]);

      const goodId = extractPushId(rg.out);
      expect(goodId, rg.out).toBeTruthy();
      expect(rg.out).toMatch(/\(approval required\)/);
      expect(rb.out).toContain(BLOCKED_MESSAGE);
      expect(rb.out).toMatch(/\(rejected by GitProxy\)/);
      expect(rb.out).not.toContain('GitProxy has received your push');

      const recGood = await w.getPush(goodId!);
      const recBad = await recordFor(w, badSha);
      expect(recGood.commitTo).toBe(goodSha);
      expect(recGood.error).toBe(false);
      expect(diffText(recGood)).toContain('race-good.txt');
      expect(diffText(recGood)).not.toContain('race-bad.txt');
      expect(recBad.error).toBe(true);
      expect(diffText(recBad)).toContain('race-bad.txt');
      expect(diffText(recBad)).not.toContain('race-good.txt');
      for (const rec of [recGood, recBad]) {
        expect(stepNamed(rec, 'pullRemote')!.error).toBe(false);
        expect(stepNamed(rec, 'writePack')!.error).toBe(false);
        expect(rec.steps!.at(-1)!.stepName).toBe('clearBareClone');
      }
      const [og, ob] = [observed(w, goodSha), observed(w, badSha)];
      expect(og.pwd).not.toBe(ob.pwd);
      expect(og.pwd).toContain(checkoutDirName(recGood.id));
      expect(ob.pwd).toContain(checkoutDirName(recBad.id));
      expect(remoteEntries(w)).toEqual([]);
    });

    it('the checkout dir is 0755 even under umask 000, and its remote holds no credentials', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('perm.txt', 'x\n', 'permissions');
      const fromIdx = w.upstream.requests.length;
      await w.pushPending(ws, 'origin', 'HEAD:main');

      const obs = observed(w, sha);
      expect(obs.umask).toBe('0000'); // the proxy (and so the hook) really runs with umask 000
      expect(obs.mode).toBe('755');
      const url = w.upstream.repoUrl('acme', 'widgets');
      expect(obs.remote).toContain(`origin\t${url} (fetch)`);
      for (const text of [obs.remote, obs.config]) {
        expect(text).not.toContain(w.users.pusher.token);
        expect(text).not.toMatch(/https:\/\/[^/\s]*@/);
      }
      // isomorphic-git asks anonymously and the public upstream never challenges it, so the
      // pusher's credentials are not even sent for the clone.
      const reqs = uploadPacks(w, 'widgets', fromIdx);
      expect(reqs.length).toBeGreaterThan(0);
      expect(reqs.every((x) => x.user === null)).toBe(true);
    });

    it('the checkout has every branch tip, so a push to a non-default branch based off it works', async () => {
      const f = await seedBranch(w, 'acme', 'widgets', 'feature-1305', 'feature.txt');
      const ws = await w.clone('acme', 'widgets');
      await ws.git('checkout', '-q', 'feature-1305');
      const g = await ws.commitFile('on-feature.txt', 'g\n', 'commit on feature');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:feature-1305');

      expect(observed(w, g).refs).toContain(`refs/remotes/origin/feature-1305 ${f}`);
      const rec = await w.getPush(id);
      expect(rec.commitFrom).toBe(f);
      expect(rec.steps!.filter((s) => s.error)).toEqual([]);
      expect(diffText(rec)).toContain('on-feature.txt');
      expect(diffText(rec)).not.toMatch(/b\/feature\.txt/);

      await w.approveAndRepush(ws, id, 'origin', 'HEAD:feature-1305');
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/feature-1305')).toBe(g);

      // A new branch off the non-default branch: commitFrom becomes the parent, which is not on main.
      await ws.git('checkout', '-q', '-b', 'topic-1305');
      const h = await ws.commitFile('topic.txt', 'h\n', 'topic off feature');
      const second = await w.pushPending(ws, 'origin', 'HEAD:topic-1305');
      const rec2 = await w.getPush(second.id);
      expect(rec2.commitFrom).toBe(g);
      expect(rec2.commitTo).toBe(h);
      expect(rec2.steps!.filter((s) => s.error)).toEqual([]);
      expect(diffText(rec2)).toContain('topic.txt');
      expect(diffText(rec2)).not.toContain('on-feature.txt');
    });

    it('a root commit pushed to an empty upstream records the zero sha as its parent and can be forwarded', async () => {
      const ws = await emptyRepoWorkspace(w, 'fresh');
      const root = await ws.commitFile('a.txt', 'alpha\n', 'root commit');

      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      const rec = await w.getPush(id);
      expect(rec.commitFrom).toBe(ZERO_SHA);
      expect(rec.commitTo).toBe(root);
      expect(rec.commitData!.map((c) => c.parent)).toEqual([ZERO_SHA]);
      expect(rec.steps!.filter((s) => s.error)).toEqual([]);
      expect(diffText(rec)).toContain('b/a.txt');

      await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
      expect(w.upstream.refSha('acme', 'fresh', 'refs/heads/main')).toBe(root);
    });

    it('an orphan branch on a repo with history records the zero sha as parent and reviews only its own files', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.git('checkout', '-q', '--orphan', 'orphan-752');
      await ws.git('rm', '-q', '-rf', '.');
      const sha = await ws.commitFile('orphan.txt', 'o\n', 'orphan root');
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:orphan-752');

      const rec = await w.getPush(id);
      expect(rec.commitTo).toBe(sha);
      expect(rec.commitFrom).toBe(ZERO_SHA);
      expect(rec.commitData!.map((c) => c.parent)).toEqual([ZERO_SHA]);
      expect(rec.steps!.filter((s) => s.error)).toEqual([]);
      expect(diffText(rec)).toContain('b/orphan.txt');
      expect(diffText(rec)).not.toContain('README.md');
    });

    it('a .remote dir deleted while the proxy runs is recreated on the next push, and .tmp exists in the proxy cwd', async () => {
      expect(fs.statSync(proxyPath(w, '.tmp')).isDirectory()).toBe(true);
      fs.rmSync(proxyPath(w, '.remote'), { recursive: true, force: true });

      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('recreate.txt', 'r\n', 'recreate .remote');
      await w.pushPending(ws, 'origin', 'HEAD:main');
      expect(observed(w, sha).mode).toBe('755');
      expect(fs.statSync(proxyPath(w, '.remote')).isDirectory()).toBe(true);
      expect(remoteEntries(w)).toEqual([]);
    });
  },
);

describe.skipIf(process.platform === 'win32')('the hybrid bare-repository cache', () => {
  let w: World;
  const cacheDir = () => proxyPath(w, 'repo-cache');
  /** The one mirror dir for a repo (fails if there are zero or several). */
  const mirrorOf = (repo: string): string => {
    const re = new RegExp(`^127\\.0\\.0\\.1-${w.upstream.port}__acme__${repo}\\.git-[0-9a-f]{64}$`);
    const hits = fs.readdirSync(cacheDir()).filter((e) => re.test(e));
    if (hits.length !== 1)
      throw new Error(
        `expected one mirror for ${repo}, found ${JSON.stringify(fs.readdirSync(cacheDir()))}`,
      );
    return path.join(cacheDir(), hits[0]);
  };
  const stagingLeft = () => fs.readdirSync(cacheDir()).filter((e) => e.startsWith('.staging-'));
  const pullLog = (rec: PushRecord) => (stepNamed(rec, 'pullRemote')!.logs ?? []).join('\n');

  beforeAll(async () => {
    w = await createWorld({
      repos: [
        ['acme', 'cached'],
        ['acme', 'refresh'],
        ['acme', 'broken'],
        ['acme', 'flaky'],
        ['acme', 'race'],
      ],
      config: { cache: { enabled: true, cacheDir: './repo-cache' } },
      prepareCwd: prepareHook,
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('a first push clones a bare mirror (MISS), a second push reuses it (HIT) with a cheaper fetch', async () => {
    const ws = await w.clone('acme', 'cached');
    const a = await ws.commitFile('a.txt', 'a\n', 'first cached push');
    let idx = w.upstream.requests.length;
    const first = await w.pushPending(ws, 'origin', 'HEAD:main');
    const missReqs = uploadPacks(w, 'cached', idx);

    const mirror = mirrorOf('cached');
    expect(bareGit(mirror, 'rev-parse', '--is-bare-repository')).toBe('true');
    expect(bareGit(mirror, 'rev-parse', 'refs/heads/main')).toBe(
      w.upstream.refSha('acme', 'cached', 'refs/heads/main'),
    );
    expect(remoteEntries(w)).toEqual([]);
    const rec1 = await w.getPush(first.id);
    expect(pullLog(rec1)).toContain(
      'Cloning repository over HTTPS through the bare repository cache',
    );
    expect(pullLog(rec1)).toContain(`Bare cache: MISS (`);
    expect(stepNamed(rec1, 'pullRemote')!.content).toBe(
      `Completed git clone --bare ${w.upstream.repoUrl('acme', 'cached')} + git clone ${path.relative(w.proxy.cwd, mirror)}`,
    );
    expect(rec1.pullAuthStrategy).toBe('basic');
    // The working copy was cloned from the mirror, not from the upstream.
    expect(observed(w, a).remote).toContain(`origin\t${mirror} (fetch)`);
    const inode = fs.statSync(mirror).ino;

    await ws.commitFile('b.txt', 'b\n', 'second cached push');
    idx = w.upstream.requests.length;
    const second = await w.pushPending(ws, 'origin', 'HEAD:main');
    const hitReqs = uploadPacks(w, 'cached', idx);

    const rec2 = await w.getPush(second.id);
    expect(pullLog(rec2)).toContain('Bare cache: HIT (');
    expect(stepNamed(rec2, 'pullRemote')!.content).toBe(
      `Completed git fetch (cached) + git clone ${path.relative(w.proxy.cwd, mirror)}`,
    );
    expect(fs.statSync(mirror).ino).toBe(inode);
    // Nothing changed upstream, so the fetch only lists refs: no pack is requested.
    expect(hitReqs.length).toBeGreaterThan(0);
    expect(hitReqs.length).toBeLessThan(missReqs.length);
    expect(remoteEntries(w)).toEqual([]);
  });

  it('the mirror picks up commits and branch deletions made directly on the upstream between pushes', async () => {
    await seedBranch(w, 'acme', 'refresh', 'old', 'old.txt');
    const ws = await w.clone('acme', 'refresh');
    await ws.commitFile('one.txt', '1\n', 'warm the cache');
    await w.pushPending(ws, 'origin', 'HEAD:main');
    const mirror = mirrorOf('refresh');
    expect(bareGit(mirror, 'for-each-ref', '--format=%(refname)')).toContain('refs/heads/old');

    // Upstream moves on without the proxy: main advances, `old` is deleted.
    const u = await advanceUpstream(w, 'acme', 'refresh', 'main', 'direct.txt');
    await ws.run('push', w.directRemote('acme', 'refresh'), ':refs/heads/old');
    expect(w.upstream.refSha('acme', 'refresh', 'refs/heads/old')).toBeNull();

    const fresh = await w.clone('acme', 'refresh');
    await fresh.commitFile('two.txt', '2\n', 'after upstream moved');
    const { id } = await w.pushPending(fresh, 'origin', 'HEAD:main');

    expect(bareGit(mirror, 'rev-parse', 'refs/heads/main')).toBe(u);
    expect(bareGit(mirror, 'for-each-ref', '--format=%(refname)')).not.toContain('refs/heads/old');
    const rec = await w.getPush(id);
    expect(pullLog(rec)).toContain('Bare cache: HIT (');
    expect(rec.commitFrom).toBe(u);
    expect(rec.steps!.filter((s) => s.error)).toEqual([]);
    expect(diffText(rec)).toContain('two.txt');
    expect(diffText(rec)).not.toContain('direct.txt');
  });

  it('a corrupted mirror is rebuilt, and a deleted one is re-cloned', async () => {
    const ws = await w.clone('acme', 'broken');
    await ws.commitFile('c1.txt', '1\n', 'warm');
    await w.pushPending(ws, 'origin', 'HEAD:main');
    const mirror = mirrorOf('broken');

    fs.rmSync(path.join(mirror, 'objects'), { recursive: true, force: true });
    fs.writeFileSync(path.join(mirror, 'HEAD'), 'garbage\n');
    await ws.commitFile('c2.txt', '2\n', 'after corruption');
    const second = await w.pushPending(ws, 'origin', 'HEAD:main');
    const rec2 = await w.getPush(second.id);
    expect(pullLog(rec2)).toContain('Fetch failed on a corrupted bare mirror, rebuilding it:');
    expect(rec2.steps!.filter((s) => s.error)).toEqual([]);
    expect(diffText(rec2)).toContain('c2.txt');
    expect(bareGit(mirrorOf('broken'), 'rev-parse', 'refs/heads/main')).toBe(
      w.upstream.refSha('acme', 'broken', 'refs/heads/main'),
    );
    expect(stagingLeft()).toEqual([]);

    fs.rmSync(mirrorOf('broken'), { recursive: true, force: true });
    await ws.commitFile('c3.txt', '3\n', 'after deletion');
    const third = await w.pushPending(ws, 'origin', 'HEAD:main');
    const rec3 = await w.getPush(third.id);
    expect(pullLog(rec3)).toContain('Bare cache: MISS (');
    expect(rec3.steps!.filter((s) => s.error)).toEqual([]);
    expect(bareGit(mirrorOf('broken'), 'rev-parse', '--is-bare-repository')).toBe('true');
    expect(remoteEntries(w)).toEqual([]);
  });

  it('a failed mirror clone is reported, leaves no mirror, staging dir or checkout, and a retry works', async () => {
    const ws = await w.clone('acme', 'flaky');
    const sha = await ws.commitFile('f.txt', 'f\n', 'mirror clone will fail once');
    w.upstream.failNext('git-upload-pack', 500);
    const r = await ws.push('origin', 'HEAD:main');

    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`${CHAIN_ERROR}Git clone failed: `);
    expect(r.out).toMatch(/\(rejected by GitProxy\)/);
    expect(() => mirrorOf('flaky')).toThrow(/expected one mirror/);
    expect(stagingLeft()).toEqual([]);
    expect(remoteEntries(w)).toEqual([]);
    const rec = await recordFor(w, sha);
    expect(stepNamed(rec, 'pullRemote')!.error).toBe(true);
    expect(stepNamed(rec, 'pullRemote')!.logs!.join('\n')).toContain('.remote is deleted!');

    await w.pushPending(ws, 'origin', 'HEAD:main');
    expect(bareGit(mirrorOf('flaky'), 'rev-parse', '--is-bare-repository')).toBe('true');
  });

  it('credentials reach the upstream only as a header: never in the mirror, its config or the checkout', async () => {
    const ws = await w.clone('acme', 'cached');
    const sha = await ws.commitFile('creds.txt', 'c\n', 'credential check');
    const idx = w.upstream.requests.length;
    await w.pushPending(ws, 'origin', 'HEAD:main');

    const reqs = uploadPacks(w, 'cached', idx);
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs.every((x) => x.user === w.users.pusher.username && x.status === 200)).toBe(true);

    const mirror = mirrorOf('cached');
    expect(bareGit(mirror, 'config', '--get', 'remote.origin.url')).toBe(
      w.upstream.repoUrl('acme', 'cached'),
    );
    expect(filesContaining(cacheDir(), w.users.pusher.token)).toEqual([]);
    const obs = observed(w, sha);
    expect(obs.config).not.toContain(w.users.pusher.token);
    expect(obs.config).not.toMatch(/https:\/\/[^/\s]*@/);
  });

  it('concurrent pushes to one uncached repo clone the mirror once and both go to review', async () => {
    const a = await w.clone('acme', 'race');
    const b = await w.clone('acme', 'race');
    await a.git('checkout', '-q', '-b', 'race-a');
    await b.git('checkout', '-q', '-b', 'race-b');
    const shaA = await a.commitFile('ra.txt', 'a\n', 'race a');
    const shaB = await b.commitFile('rb.txt', 'b\n', 'race b');

    const [ra, rb] = await Promise.all([
      a.push('origin', 'HEAD:race-a'),
      b.push('origin', 'HEAD:race-b'),
    ]);
    const ids = [extractPushId(ra.out), extractPushId(rb.out)];
    expect(ids[0], ra.out).toBeTruthy();
    expect(ids[1], rb.out).toBeTruthy();

    const recs = await Promise.all(ids.map((id) => w.getPush(id!)));
    expect(recs.map((r) => r.commitTo)).toEqual([shaA, shaB]);
    const logs = recs.map(pullLog);
    expect(logs.filter((l) => l.includes('Bare cache: MISS (')).length).toBe(1);
    expect(logs.filter((l) => l.includes('Bare cache: HIT (')).length).toBe(1);
    for (const rec of recs) expect(rec.steps!.filter((s) => s.error)).toEqual([]);
    expect(mirrorOf('race')).toBeTruthy();
    expect(remoteEntries(w)).toEqual([]);
  });
});
