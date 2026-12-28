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
import { createWorld, type World } from './harness/world';

describe('push lifecycle', () => {
  let w: World;

  beforeAll(async () => {
    w = await createWorld();
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('holds a push for review without touching the upstream', async () => {
    const ws = await w.clone('acme', 'widgets');
    const before = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
    await ws.commitFile('held.txt', 'held\n', 'held for review');

    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:main');

    expect(result.code).not.toBe(0);
    expect(result.out).toContain('GitProxy has received your push');
    expect(result.out).toMatch(/\[remote rejected\] HEAD -> main \(approval required\)/);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(before);
    expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(0);

    const rec = await w.getPush(id);
    expect(rec).toMatchObject({
      authorised: false,
      rejected: false,
      blocked: true,
      error: false,
      branch: 'refs/heads/main',
    });
    expect(rec.user).toBe('pusher');
    expect(rec.commitFrom).toBe(before);
    expect(rec.commitTo).toBe(await ws.head());
  });

  it('runs the documented push chain in order and records every step', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('order.txt', 'order\n', 'chain order');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const names = (await w.getPush(id)).steps!.map((s) => s.stepName);
    expect(names).toEqual([
      'parsePackFile',
      'resolveUserFromToken',
      'checkRepoInAuthorisedList',
      'checkMessages',
      'checkAuthorEmails',
      'checkUserPushPermission',
      'pullRemote',
      'writePack',
      'checkHiddenCommits',
      'checkIfWaitingAuth',
      'executeExternalPreReceiveHook',
      'diff',
      'gitleaks',
      'scanDiff',
      'authBlock',
      'clearBareClone',
    ]);
  });

  it('stores commit metadata and the reviewed diff on the push record', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('docs/a.md', 'alpha\n', 'first of two');
    await ws.commitFile('docs/b.md', 'bravo\n', 'second of two');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const rec = await w.getPush(id);

    expect(rec.commitData!.map((c) => c.message.trim()).sort()).toEqual([
      'first of two',
      'second of two',
    ]);
    expect(rec.commitData!.every((c) => c.authorEmail === 'pusher@example.com')).toBe(true);
    const diff = typeof rec.diff === 'string' ? rec.diff : JSON.stringify(rec.diff);
    expect(diff).toContain('docs/a.md');
    expect(diff).toContain('+bravo');
  });

  it('forwards the re-push only after approval, and the upstream ends at the pushed commit', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile('approved.txt', 'ok\n', 'to be approved');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

    // Re-pushing before approval is still held.
    const again = await ws.push('origin', 'HEAD:main');
    expect(again.code).not.toBe(0);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).not.toBe(sha);

    await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(sha);
    expect((await w.getPush(id)).authorised).toBe(true);
  });

  it('an approval covers exactly the approved commit: a new commit on top needs its own review', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('one.txt', '1\n', 'approved one');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);

    const extra = await ws.commitFile('two.txt', '2\n', 'sneaked in after approval');
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('GitProxy has received your push');
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).not.toBe(extra);
  });

  it('the pusher cannot approve their own push even with authorise rights', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('self.txt', 'self\n', 'self approval attempt');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

    const repoId = await w.api.repoId(w.adminCookie, w.upstream.repoUrl('acme', 'widgets'));
    await w.api.addCanAuthorise(w.adminCookie, repoId, 'pusher');
    const pusherCookie = await w.api.login('pusher', w.users.pusher.password);
    const res = await w.api.approve(pusherCookie, id);
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/Cannot approve your own changes/);
    expect((await w.getPush(id)).authorised).toBe(false);
  });

  it('a rejected push stays out of the upstream and records the reason', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile('nope.txt', 'nope\n', 'will be rejected');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

    const empty = await w.api.reject(await w.approverCookie(), id, '   ');
    expect(empty.status).toBe(400);
    expect(await empty.text()).toContain('Rejection reason is required');

    const res = await w.api.reject(await w.approverCookie(), id, 'Needs a ticket reference');
    expect(res.ok).toBe(true);
    const rec = await w.getPush(id);
    expect(rec.rejected).toBe(true);
    expect(JSON.stringify(rec)).toContain('Needs a ticket reference');

    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).not.toBe(sha);
  });

  it('rejections reach the git client as readable remote messages, not HTTP errors', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('x.txt', 'x\n', 'x');
    const r = await ws.push('origin', 'HEAD:main');
    // An HTTP 4xx/5xx would make git print "The requested URL returned error"; a 200 with a
    // report-status rejection prints the proxy's own message.
    expect(r.out).not.toMatch(/The requested URL returned error/);
    expect(r.out).toMatch(/remote: /);
  });

  it('keeps one audit record per push across the hold and the approved re-push', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile('dedupe.txt', 'd\n', 'dedupe audit');
    const before = (await w.api.pushes(w.adminCookie)).filter((p) => p.commitTo === sha).length;
    expect(before).toBe(0);
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
    const records = (await w.api.pushes(w.adminCookie)).filter((p) => p.commitTo === sha);
    expect(records.map((p) => p.id)).toEqual([id]);
    expect(w.upstream.receivePackCount('acme', 'widgets')).toBeGreaterThan(0);
  });
});
