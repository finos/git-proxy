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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stripAnsi } from './harness/git';
import { createWorld, type World } from './harness/world';

const strip = stripAnsi;

const policy = {
  commitConfig: {
    message: { block: { literals: ['forbidden'], patterns: [] } },
    author: { email: { domain: { allow: 'example\\.com$' }, local: { block: '' } } },
    diff: { block: { literals: ['SECRET_TOKEN'], patterns: [], providers: {} } },
  },
};

describe('collected failures', () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld({ config: policy, extraUsers: ['outsider'] });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('runs every check and reports all three failures in one numbered message', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('config', 'user.email', 'dev@evil.org');
    await ws.commitFile('config.txt', 'key=SECRET_TOKEN\n', 'forbidden word');
    const r = await ws.push('origin', 'HEAD:main');
    const out = strip(r.out);

    expect(r.code).not.toBe(0);
    expect(out).toContain('The following 3 checks failed:');
    expect(out).toContain('The following messages are illegal');
    expect(out).toContain('Please verify your Git configured e-mail address is valid');
    expect(out).toContain('SECRET_TOKEN');
    expect(out).toContain('(rejected by GitProxy)');
    expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(0);
  });

  it('records the later steps on the push even though earlier ones failed, and never asks for approval', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('config', 'user.email', 'dev@evil.org');
    const sha = await ws.commitFile('again.txt', 'SECRET_TOKEN\n', 'forbidden again');
    await ws.push('origin', 'HEAD:main');
    const listed = (await w.api.pushes(w.adminCookie)).find((p) => p.commitTo === sha)!;
    expect(listed).toBeDefined();
    const rec = await w.getPush(listed.id);
    const names = rec.steps!.map((s) => s.stepName);
    for (const n of [
      'checkMessages',
      'checkAuthorEmails',
      'checkUserPushPermission',
      'pullRemote',
      'diff',
      'scanDiff',
    ]) {
      expect(names).toContain(n);
    }
    expect(names).not.toContain('authBlock');
    expect(rec.error).toBe(true);
    expect(rec.diff).toBeTruthy();
  });

  it('a single failure keeps its own message instead of a numbered list', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('ok.txt', 'fine\n', 'forbidden but otherwise clean');
    const out = strip((await ws.push('origin', 'HEAD:main')).out);
    expect(out).toContain('The following messages are illegal');
    expect(out).not.toMatch(/The following \d+ checks failed/);
  });

  it('a fatal step stops the chain after collected failures and is listed with them', async () => {
    const ws = await w.clone('acme', 'widgets', w.users.outsider);
    const sha = await ws.commitFile('o.txt', 'o\n', 'forbidden from an outsider');
    const out = strip((await ws.push('origin', 'HEAD:main')).out);
    expect(out).toContain('The following 2 checks failed:');
    expect(out).toMatch(/is not allowed to push on repo/);
    const listed = (await w.api.pushes(w.adminCookie)).find((p) => p.commitTo === sha)!;
    const rec = await w.getPush(listed.id);
    expect(rec.steps!.map((s) => s.stepName)).not.toContain('pullRemote');
  });

  it('a fatal step before any collectible check stops at once (unlisted repo)', async () => {
    w.upstream.createRepo('acme', 'unlisted');
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('u.txt', 'u\n', 'forbidden');
    const url = w.remote('acme', 'unlisted');
    const out = strip((await ws.push(url, 'HEAD:main')).out);
    expect(out).not.toContain('The following messages are illegal');
    expect(w.upstream.receivePackCount('acme', 'unlisted')).toBe(0);
  });
});

describe('live progress over side-band', () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld({
      config: { commitConfig: { message: { block: { literals: ['forbidden'], patterns: [] } } } },
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('streams a progress line per step, in order, before the pending message', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('p.txt', 'p\n', 'progress please');
    const r = await ws.push('origin', 'HEAD:main');
    const out = strip(r.out);
    const order = [
      'Resolving user from token...',
      'Checking repository is authorised...',
      'Checking commit messages...',
      'Scanning diff contents...',
      'GitProxy has received your push',
    ];
    let at = -1;
    for (const label of order) {
      const i = out.indexOf(label);
      expect(i, `missing or out of order: ${label}\n${out}`).toBeGreaterThan(at);
      at = i;
    }
    expect(out).toContain('(approval required)');
    expect(out).not.toContain('the remote end hung up unexpectedly');
  });

  it('a blocked push shows the progress up to the failing check, then the reason', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('b.txt', 'b\n', 'forbidden');
    const out = strip((await ws.push('origin', 'HEAD:main')).out);
    expect(out.indexOf('Checking commit messages...')).toBeGreaterThan(-1);
    expect(out.indexOf('The following messages are illegal')).toBeGreaterThan(
      out.indexOf('Checking commit messages...'),
    );
    expect(out).toContain('(rejected by GitProxy)');
    expect(out).not.toContain('the remote end hung up unexpectedly');
  });

  it('progress also works for a client that turns side-band off (falls back to a plain report)', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('nsb.txt', 'n\n', 'no sideband');
    const r = await ws.run('-c', 'sendpack.sideband=false', 'push', 'origin', 'HEAD:main');
    expect(strip(r.out)).toContain('(approval required)');
  });

  it('the approved re-push reaches the upstream and git reports a normal success', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile('ok.txt', 'ok\n', 'approve me');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const r = await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
    expect(r.out).toMatch(/HEAD -> main/);
    expect(r.out).not.toContain('rejected');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(sha);
  });

  it('an upstream failure on the approved re-push is reported to the user and nothing moves', async () => {
    const ws = await w.clone('acme', 'widgets');
    const before = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
    await ws.commitFile('up.txt', 'up\n', 'upstream will fail');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);

    w.upstream.failNext('git-receive-pack', 500, 1, 'POST');
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(strip(r.out)).toContain('Push failed: upstream responded with status 500');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(before);

    // The approval still stands, so retrying once the upstream recovers succeeds.
    const retry = await ws.push('origin', 'HEAD:main');
    expect(retry.code, retry.out).toBe(0);
  });
});

describe('side-band disabled in config', () => {
  let w: World;
  beforeAll(async () => {
    w = await createWorld({ config: { sidebandProgress: false } });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('no progress lines, but the push is still held with a readable message', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('q.txt', 'q\n', 'quiet push');
    const out = strip((await ws.push('origin', 'HEAD:main')).out);
    expect(out).not.toContain('Resolving user from token...');
    expect(out).toContain('GitProxy has received your push');
    expect(out).toContain('(approval required)');
  });
});
