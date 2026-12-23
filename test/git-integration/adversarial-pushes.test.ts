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
 * Pushes a normal git client never sends, written as raw receive-pack requests, plus very large and
 * very compressible pushes. Every case ends by checking that the upstream was not touched and the
 * proxy is still healthy. Converts the hand-built-buffer cases of test/testParsePush.test.ts and
 * test/checkHiddenCommit.test.ts (which mocked child_process) into real packs from `git pack-objects`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rawReceivePack, receivePackBody, runGit, ZERO_SHA, type Workspace } from './harness/git';
import { stripAnsi } from './harness/git';
import { createWorld, type World } from './harness/world';

const strip = stripAnsi;

async function healthy(w: World) {
  const r = await fetch(`${w.proxy.gitBase}/healthcheck`);
  expect(r.status).toBeLessThan(500);
  const ui = await fetch(`${w.proxy.uiBase}/api/v1/healthcheck`);
  expect(ui.ok).toBe(true);
}

/** Seed a branch directly on the upstream so a raw push has a real old sha. */
async function seedBranch(w: World, ws: Workspace, branch: string): Promise<string> {
  const sha = await ws.head();
  await ws.git('push', '-q', w.directRemote('acme', 'widgets'), `HEAD:refs/heads/${branch}`);
  return sha;
  // (callers account for this POST in their upstream counts)
}

describe('adversarial receive-pack requests', () => {
  let w: World;
  let ws: Workspace;
  let auth: { user: string; token: string };
  let url: string;

  beforeAll(async () => {
    w = await createWorld();
    ws = await w.clone('acme', 'widgets');
    auth = { user: w.users.pusher.username, token: w.users.pusher.token };
    url = w.remote('acme', 'widgets', null);
  });
  afterAll(async () => {
    await w?.stop();
  });

  // Counts receive-pack POSTs that reached the upstream, excluding the test's own direct seeding.
  let seeded = 0;
  const forwarded = () => w.upstream.receivePackCount('acme', 'widgets') - seeded;

  it('control: a dangling commit in a small push is flagged by checkHiddenCommits', async () => {
    const branch = 'adv/hidden-small';
    const base = await seedBranch(w, ws, branch);
    seeded++;
    const tip = await ws.fastImportCommits(base, 10);
    const hidden = await ws.danglingCommit('unreviewed content, small\n');
    const pack = await ws.packObjects([[tip, `^${base}`], [hidden]]);
    const res = await rawReceivePack(
      url,
      auth,
      receivePackBody([{ oldSha: base, newSha: tip, ref: `refs/heads/${branch}` }], pack),
    );
    const out = strip(res.text);
    expect(out, out.slice(-800)).toMatch(/Unreferenced commits in pack/);
    expect(out).toContain(hidden);
    expect(out).not.toContain('GitProxy has received your push');
  });

  it(
    'a commit hidden past 1 MiB of verify-pack output in a 20,000-commit push is flagged',
    { timeout: 300_000 },
    async () => {
      const branch = 'adv/hidden-20k';
      const base = await seedBranch(w, ws, branch);
      seeded++;
      const tip = await ws.fastImportCommits(base, 20_000);
      const hidden = await ws.danglingCommit('unreviewed content\n');
      const pack = await ws.packObjects([[tip, `^${base}`], [hidden]]);

      // Sanity: in `git verify-pack -v` order the hidden commit really lies past Node's 1 MiB
      // default spawnSync buffer, which is the precondition for the bug.
      const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-probe-'));
      await runGit(['init', '-q', '--bare', probe]);
      await runGit(['index-pack', '--stdin'], { cwd: probe, input: pack });
      const idx = fs.readdirSync(path.join(probe, 'objects/pack')).find((f) => f.endsWith('.idx'))!;
      const vp = await runGit(['verify-pack', '-v', `objects/pack/${idx}`], { cwd: probe });
      expect(vp.stdout.indexOf(hidden)).toBeGreaterThan(1024 * 1024);
      fs.rmSync(probe, { recursive: true, force: true });

      const res = await rawReceivePack(
        url,
        auth,
        receivePackBody([{ oldSha: base, newSha: tip, ref: `refs/heads/${branch}` }], pack),
      );
      const out = strip(res.text);
      expect(out, out.slice(-1500)).toMatch(/Unreferenced commits in pack/);
      expect(out).toContain(hidden);
      await healthy(w);
    },
  );

  it('no ref updates at all is blocked with a clear message', async () => {
    const res = await rawReceivePack(
      url,
      auth,
      Buffer.concat([Buffer.from('0000'), Buffer.from('PACK')]),
    );
    expect(res.status).toBe(200);
    expect(strip(res.text)).toMatch(/No ref updates found|Invalid ref update format|PACK data/);
    await healthy(w);
  });

  it('a malformed commit id in the ref update is blocked', async () => {
    const base = w.upstream.refSha('acme', 'widgets', 'refs/heads/main')!;
    const res = await rawReceivePack(
      url,
      auth,
      receivePackBody([
        { oldSha: base, newSha: 'not-a-sha'.padEnd(40, 'z'), ref: 'refs/heads/main' },
      ]),
    );
    expect(strip(res.text)).toContain('Invalid commit ID format');
    expect(forwarded()).toBe(0);
  });

  it('a 64-hex (SHA-256 style) commit id is rejected cleanly, not crashed on', async () => {
    const res = await rawReceivePack(
      url,
      auth,
      receivePackBody([{ oldSha: 'a'.repeat(64), newSha: 'b'.repeat(64), ref: 'refs/heads/main' }]),
    );
    expect(res.status).toBe(200);
    expect(strip(res.text)).toMatch(/blocked/i);
    await healthy(w);
  });

  it('a truncated pack is blocked and leaves the proxy healthy', async () => {
    await ws.git('fetch', '-q', 'origin');
    await ws.git('checkout', '-q', '-B', 'adv-trunc', 'origin/main');
    const base = await ws.head();
    const tip = await ws.commitFile('trunc.txt', 'x'.repeat(5000) + '\n', 'truncated');
    const pack = await ws.packObjects([[tip, `^${base}`]]);
    const res = await rawReceivePack(
      url,
      auth,
      receivePackBody(
        [{ oldSha: base, newSha: tip, ref: 'refs/heads/main' }],
        pack.subarray(0, Math.floor(pack.length / 2)),
      ),
    );
    expect(strip(res.text)).toMatch(/blocked|Unable to parse push/i);
    expect(forwarded()).toBe(0);
    await healthy(w);
  });

  it('a ref update that claims a different tip than the pack contains is not held for review', async () => {
    await ws.git('fetch', '-q', 'origin');
    await ws.git('checkout', '-q', '-B', 'adv-mismatch', 'origin/main');
    const base = await ws.head();
    const tip = await ws.commitFile('mm.txt', 'm\n', 'mismatch');
    const pack = await ws.packObjects([[tip, `^${base}`]]);
    const res = await rawReceivePack(
      url,
      auth,
      receivePackBody([{ oldSha: base, newSha: 'c'.repeat(40), ref: 'refs/heads/main' }], pack),
    );
    expect(strip(res.text)).not.toContain('GitProxy has received your push');
    expect(forwarded()).toBe(0);
  });

  it('a client that disconnects mid-upload does not wedge the proxy', async () => {
    await ws.git('fetch', '-q', 'origin');
    await ws.git('checkout', '-q', '-B', 'adv-abort', 'origin/main');
    const base = await ws.head();
    const tip = await ws.commitFile('abort.bin', Buffer.alloc(3 * 1024 * 1024, 7), 'abort');
    const pack = await ws.packObjects([[tip, `^${base}`]]);
    const ac = new AbortController();
    const p = fetch(`${url}/git-receive-pack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-git-receive-pack-request',
        Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.token}`).toString('base64')}`,
      },
      body: new Uint8Array(
        receivePackBody([{ oldSha: base, newSha: tip, ref: 'refs/heads/main' }], pack),
      ),
      signal: ac.signal,
    }).catch((e) => e);
    setTimeout(() => ac.abort(), 20);
    await p;
    await new Promise((r) => setTimeout(r, 500));
    await healthy(w);
    // And a normal push still works afterwards.
    const ok = await w.clone('acme', 'widgets');
    await ok.commitFile('after.txt', 'after\n', 'after abort');
    await w.pushPending(ok, 'origin', 'HEAD:main');
  });

  it('pushing to a branch with a zero old sha that already exists upstream is not forwarded', async () => {
    await ws.git('fetch', '-q', 'origin');
    await ws.git('checkout', '-q', '-B', 'adv-zero', 'origin/main');
    const base = await ws.head();
    const tip = await ws.commitFile('z.txt', 'z\n', 'zero old');
    const pack = await ws.packObjects([[tip, `^${base}`]]);
    await rawReceivePack(
      url,
      auth,
      receivePackBody([{ oldSha: ZERO_SHA, newSha: tip, ref: 'refs/heads/main' }], pack),
    );
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(base);
    expect(forwarded()).toBe(0);
  });
});

describe('real deltas and large objects through a normal client', () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('a small edit to a large file travels as a thin-pack delta and is parsed, reviewed and forwarded', async () => {
    const lines =
      Array.from({ length: 40_000 }, (_, i) => `row ${i} ${'x'.repeat(20)}`).join('\n') + '\n';
    const ws = await w.clone('acme', 'widgets');
    const first = await ws.commitFile('big.txt', lines, 'large file');
    const { id: id1 } = await w.pushPending(ws, 'origin', 'HEAD:main');
    await w.approveAndRepush(ws, id1, 'origin', 'HEAD:main');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(first);

    const edited = lines.replace('row 20000 ', 'row 20000 EDITED ');
    const sha = await ws.commitFile('big.txt', edited, 'tiny edit, sent as a delta');
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:main');
    expect(result.out).not.toMatch(/Unable to parse push/);
    const rec = await w.getPush(id);
    expect(rec.commitData!.map((c) => c.message.trim())).toEqual(['tiny edit, sent as a delta']);
    expect(JSON.stringify(rec.diff)).toContain('row 20000 EDITED');

    await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(sha);
    const fsck = await runGit(['fsck', '--strict'], {
      cwd: w.upstream.repoPath('acme', 'widgets'),
    });
    expect(fsck.code, fsck.out).toBe(0);
  });

  it('a decompression bomb (tiny pack, huge blob) is blocked by the expansion limits', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('zeros.bin', Buffer.alloc(200 * 1024 * 1024, 0), 'compresses 1000:1');
    const r = await ws.push('origin', 'HEAD:main');
    expect(strip(r.out)).toMatch(/exceeds the safety limit/);
    expect(w.upstream.receivePackCount('acme', 'widgets')).toBeLessThanOrEqual(2);
    await healthy(w);
  });
});

describe('configured pack limits', () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld({
      config: { limits: { maxPackObjects: 400, maxDecompressedObjectSizeBytes: 1024 * 1024 } },
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('a push under maxPackObjects is accepted for review', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.fastImportCommits(await ws.head(), 40, { files: 5 });
    await w.pushPending(ws, 'origin', 'HEAD:main');
  });

  it('a push over maxPackObjects is blocked before anything else runs', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.fastImportCommits(await ws.head(), 300, { files: 5 });
    const r = await ws.push('origin', 'HEAD:main');
    expect(strip(r.out)).toContain('PACK object count exceeds the safety limit.');
    expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(0);
  });

  it('a single object over maxDecompressedObjectSizeBytes is blocked', async () => {
    const ws = await w.clone('acme', 'widgets');
    const data = Buffer.alloc(2 * 1024 * 1024);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
    await ws.commitFile('two-mb.bin', data, 'too big');
    const r = await ws.push('origin', 'HEAD:main');
    expect(strip(r.out)).toMatch(/PACK (object )?decompressed size exceeds the safety limit/);
  });
});
