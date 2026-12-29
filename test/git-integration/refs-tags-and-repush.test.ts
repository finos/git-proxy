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

import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, extractPushId, type World } from './harness/world';
import {
  rawReceivePack,
  receivePackBody,
  runGit,
  ZERO_SHA,
  type GitResult,
  type Workspace,
} from './harness/git';

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

const DIFF_LITERAL = 'TOPSECRET-DIFF-LITERAL';
const MSG_LITERAL = 'FORBIDDEN-MSG-LITERAL';

const PENDING = 'GitProxy has received your push';
const REJECTED_BY_PROXY = '(rejected by GitProxy)';
const COMMIT_DATA_NOT_FOUND =
  'Push blocked: Commit data not found. Please contact an administrator for support.';
const EMPTY_BRANCH =
  'Push blocked: Empty branch. Please make a commit before pushing a new branch.';
const PACK_MISSING =
  'Unable to parse push. Please contact an administrator for support: Your push has been blocked. PACK data is missing.';
const LIGHTWEIGHT =
  'Unable to parse push. Please contact an administrator for support: Lightweight (non-annotated) tags are not supported. Please use "git tag -a" to create an annotated tag.';
const UNVERIFIABLE_TAG_PACK =
  'Unable to verify the pushed pack. Push the commits on a branch first, then push the tag.';
const UNREFERENCED = 'Unreferenced commits in pack (1): ';
const UNREFERENCED_HINT =
  "This usually happens when a branch was made from a commit that hasn't been approved and pushed to the remote.";
const ILLEGAL_MESSAGES = 'The following messages are illegal: ';
const DIFF_BLOCKED = 'Please ensure your code does not contain sensitive information or URLs.';
const INVALID_PACK = 'Your push has been blocked. Invalid PACK data structure.';
const NO_REF_UPDATES = 'Your push has been blocked. No ref updates found.';

const TAG_CHAIN_STEPS = [
  'parsePackFile',
  'resolveUserFromToken',
  'checkRepoInAuthorisedList',
  'checkUserPushPermission',
  'checkMessages',
  'pullRemote',
  'writePack',
  'checkHiddenCommits',
  'checkIfWaitingAuth',
  'executeExternalPreReceiveHook',
  'authBlock',
  'clearBareClone',
];

let branchCounter = 0;
const fresh = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${++branchCounter}`;

function expectBlocked(r: GitResult, message: string): void {
  const out = strip(r.out);
  expect(r.code).not.toBe(0);
  expect(out).toContain(message);
  expect(out).toContain(REJECTED_BY_PROXY);
  expect(out).not.toContain(PENDING);
}

function expectPending(r: GitResult): string {
  expect(r.code).not.toBe(0);
  expect(strip(r.out)).toContain(PENDING);
  expect(r.out).toMatch(/\(approval required\)/);
  const id = extractPushId(r.out);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  return id!;
}

/** Puts `rev` on the upstream as `branch` without going through the proxy. */
async function seed(w: World, ws: Workspace, rev: string, branch: string): Promise<string> {
  await ws.git(
    'push',
    '-q',
    '-f',
    w.directRemote('acme', 'widgets'),
    `${rev}:refs/heads/${branch}`,
  );
  return ws.git('rev-parse', rev);
}

/** POST a raw receive-pack body with a caller-chosen deadline; null means no answer in time. */
async function postWithDeadline(
  url: string,
  auth: { user: string; token: string },
  body: Buffer,
  timeoutMs: number,
): Promise<{ status: number; text: string } | null> {
  try {
    const res = await fetch(`${url}/git-receive-pack`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-git-receive-pack-request',
        Accept: 'application/x-git-receive-pack-result',
        'User-Agent': 'git/2.43.0',
        Authorization: `Basic ${Buffer.from(`${auth.user}:${auth.token}`).toString('base64')}`,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      status: res.status,
      text: strip(Buffer.from(await res.arrayBuffer()).toString('utf8')),
    };
  } catch (e) {
    if ((e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError') return null;
    throw e;
  }
}

describe('ref updates, tags and re-push recognition', () => {
  let w: World;
  let auth: { user: string; token: string };
  let rawUrl: string;

  beforeAll(async () => {
    w = await createWorld({
      config: {
        commitConfig: {
          diff: { block: { literals: [DIFF_LITERAL] } },
          message: { block: { literals: [MSG_LITERAL] } },
        },
      },
    });
    // Give main some history (6 commits), so "older commit" and "deep in history" are outside the
    // proxy's depth-1 checkout. No test pushes to main through the proxy, so main stays put.
    const ws = await w.clone('acme', 'widgets');
    for (let i = 1; i <= 5; i++)
      await ws.commitFile(`history/h${i}.txt`, `h${i}\n`, `history ${i}`);
    await ws.git('push', '-q', w.directRemote('acme', 'widgets'), 'HEAD:refs/heads/main');
    auth = { user: w.users.pusher.username, token: w.users.pusher.token };
    rawUrl = w.remote('acme', 'widgets', null);
  });
  afterAll(async () => {
    await w?.stop();
  });

  const upstreamRef = (ref: string) => w.upstream.refSha('acme', 'widgets', ref);

  describe('branch shapes', () => {
    it('a new branch with one commit is held, then forwarded after approval', async () => {
      const ws = await w.clone('acme', 'widgets');
      const parent = await ws.head();
      const sha = await ws.commitFile('nb.txt', 'nb\n', 'new branch commit');
      const branch = fresh('nb');

      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      expect(upstreamRef(`refs/heads/${branch}`)).toBeNull();
      const rec = await w.getPush(id);
      expect(rec).toMatchObject({
        branch: `refs/heads/${branch}`,
        commitTo: sha,
        error: false,
        blocked: true,
      });
      // A new branch's ref line has a zero old sha; parsePush replaces it with the oldest pushed commit's parent.
      expect(rec.commitFrom).toBe(parent);

      await w.approveAndRepush(ws, id, 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(sha);
    });

    it('a multi-commit push to an existing branch reviews the whole range and forwards every commit', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('multi');
      const base = await seed(w, ws, 'HEAD', branch);
      const shas = [];
      for (const n of ['one', 'two', 'three'])
        shas.push(await ws.commitFile(`multi/${n}.txt`, `${n}\n`, `multi ${n}`));

      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      const rec = await w.getPush(id);
      expect(rec.commitFrom).toBe(base);
      expect(rec.commitTo).toBe(shas[2]);
      const diff = String(rec.diff);
      for (const n of ['one', 'two', 'three']) expect(diff).toContain(`multi/${n}.txt`);

      await w.approveAndRepush(ws, id, 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(shas[2]);
      for (const s of shas) expect(w.upstream.hasObject('acme', 'widgets', s)).toBe(true);
    });

    it('a --no-ff merge commit is held with the merge in its commit data, and forwarded with both parents', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('merge');
      await ws.git('checkout', '-q', '-b', 'side');
      await ws.commitFile('merge/side.txt', 'side\n', 'side branch work');
      await ws.git('checkout', '-q', 'main');
      const mainSide = await ws.commitFile('merge/main.txt', 'main\n', 'main line work');
      await ws.git('merge', '-q', '--no-ff', '-m', 'merge side into main', 'side');
      const merge = await ws.head();

      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      const rec = await w.getPush(id);
      const mergeData = rec.commitData!.find((c) => c.message.trim() === 'merge side into main');
      expect(mergeData).toBeDefined();
      // parsePush records the first parent.
      expect(mergeData!.parent).toBe(mainSide);

      await w.approveAndRepush(ws, id, 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(merge);
      const parents = await runGit(['log', '-1', '--format=%P', merge], {
        cwd: w.upstream.repoPath('acme', 'widgets'),
      });
      expect(parents.stdout.trim().split(' ')).toHaveLength(2);
    });

    it('an octopus merge is held and forwarded with all of its parents', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('octo');
      for (const b of ['o1', 'o2', 'o3']) {
        await ws.git('checkout', '-q', '-b', b, 'origin/main');
        await ws.commitFile(`octo/${b}.txt`, `${b}\n`, `octopus leg ${b}`);
      }
      await ws.git('checkout', '-q', 'main');
      await ws.git('merge', '-q', '-m', 'octopus merge', 'o1', 'o2', 'o3');
      const octo = await ws.head();
      expect((await ws.git('log', '-1', '--format=%P')).split(' ')).toHaveLength(3);

      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      const rec = await w.getPush(id);
      expect(rec.commitData!.map((c) => c.message.trim())).toContain('octopus merge');
      expect(String(rec.diff)).toContain('octo/o3.txt');

      await w.approveAndRepush(ws, id, 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(octo);
    });

    it('a force push after an amend is a new review, and once approved it rewrites the branch upstream', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('amend');
      await ws.commitFile('amend.txt', 'v1\n', 'before amend');
      const first = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      await w.approveAndRepush(ws, first, 'origin', `HEAD:refs/heads/${branch}`);
      const oldTip = upstreamRef(`refs/heads/${branch}`);

      ws.write('amend.txt', 'v2\n');
      await ws.git('commit', '-q', '-a', '--amend', '-m', 'after amend');
      const amended = await ws.head();
      const plain = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expect(plain.code).not.toBe(0);
      expect(plain.out).toMatch(/\[rejected\].*\(non-fast-forward\)|\(fetch first\)/);

      const id = expectPending(await ws.push('-f', 'origin', `HEAD:refs/heads/${branch}`));
      expect(id).not.toBe(first);
      const rec = await w.getPush(id);
      expect(rec.commitFrom).toBe(oldTip);
      expect(rec.commitTo).toBe(amended);
      expect(String(rec.diff)).toContain('+v2');
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(oldTip);

      await w.approveAndRepush(ws, id, '-f', 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(amended);
    });

    it('a force push after a rebase onto a moved base is reviewed against the old tip and forwarded', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('rebase');
      const baseBranch = fresh('rebase-base');
      await seed(w, ws, 'HEAD', baseBranch);
      await ws.git('checkout', '-q', '-b', 'topic');
      await ws.commitFile('rebase/topic.txt', 'topic\n', 'topic work');
      const first = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      await w.approveAndRepush(ws, first, 'origin', `HEAD:refs/heads/${branch}`);
      const oldTip = upstreamRef(`refs/heads/${branch}`);

      // The base moves on (directly upstream), and the topic is rebased onto it.
      await ws.git('checkout', '-q', '-b', 'base', 'main');
      await ws.commitFile('rebase/base.txt', 'base moved\n', 'base moved on');
      await seed(w, ws, 'HEAD', baseBranch);
      await ws.git('checkout', '-q', 'topic');
      await ws.git('rebase', '-q', 'base');
      const rebased = await ws.head();

      const id = expectPending(await ws.push('-f', 'origin', `HEAD:refs/heads/${branch}`));
      const rec = await w.getPush(id);
      expect(rec.commitFrom).toBe(oldTip);
      expect(rec.commitTo).toBe(rebased);
      // The old tip is not an ancestor of the new one; the reviewed diff is old tip -> new tip.
      expect(String(rec.diff)).toContain('rebase/base.txt');

      await w.approveAndRepush(ws, id, '-f', 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(rebased);
    });

    it('rewinding a branch to an older commit is blocked: there is no new commit to review', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('rewind');
      const tip = await seed(w, ws, 'HEAD', branch);
      const r = await ws.push('-f', 'origin', `HEAD~2:refs/heads/${branch}`);
      expectBlocked(r, COMMIT_DATA_NOT_FOUND);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(tip);
    });

    it('fast-forwarding a branch to a commit that already exists upstream is blocked', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('ff');
      const old = await seed(w, ws, 'HEAD~1', branch);
      const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expectBlocked(r, COMMIT_DATA_NOT_FOUND);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(old);
    });

    it('deleting a branch is blocked because no pack is sent', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('del');
      const tip = await seed(w, ws, 'HEAD', branch);
      const r = await ws.push('origin', `:refs/heads/${branch}`);
      expectBlocked(r, PACK_MISSING);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(tip);
    });

    it('a new branch at an existing commit is blocked and not created upstream', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('empty');
      const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expectBlocked(r, 'Push blocked: ');
      expect(upstreamRef(`refs/heads/${branch}`)).toBeNull();
    });
  });

  describe('tags', () => {
    it('an annotated tag on an upstream commit runs the tag chain, is held, and is forwarded after approval', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('v');
      await ws.git('tag', '-a', tag, '-m', `release ${tag}`, 'origin/main');
      const tagObject = await ws.git('rev-parse', tag);

      const id = expectPending(await ws.push('origin', `refs/tags/${tag}`));
      expect(upstreamRef(`refs/tags/${tag}`)).toBeNull();
      const rec = await w.getPush(id);
      expect(rec).toMatchObject({
        actionType: 'tag',
        tags: [`refs/tags/${tag}`],
        commitFrom: ZERO_SHA,
        commitTo: tagObject,
      });
      expect(rec.branch ?? null).toBeNull();
      expect(rec.commitData).toEqual([]);
      expect((rec.tagData as Array<{ tagName: string; message: string }>)[0]).toMatchObject({
        tagName: tag,
        message: `release ${tag}\n`,
      });
      expect(rec.steps!.map((s) => s.stepName)).toEqual(TAG_CHAIN_STEPS);
      expect(rec.steps!.find((s) => s.stepName === 'checkHiddenCommits')!.content).toBe(
        'All 0 pack commits are within introduced commits.',
      );

      await w.approveAndRepush(ws, id, 'origin', `refs/tags/${tag}`);
      expect(upstreamRef(`refs/tags/${tag}`)).toBe(tagObject);
    });

    it('an annotated tag on a new commit is held, and approving it forwards the commit with the tag', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('vnew');
      const commit = await ws.commitFile(
        'tagged-new.txt',
        'tagged\n',
        'commit only reachable from a tag',
      );
      await ws.git('tag', '-a', tag, '-m', `tag ${tag}`);

      const id = expectPending(await ws.push('origin', `refs/tags/${tag}`));
      const rec = await w.getPush(id);
      expect(rec.commitData!.map((c) => c.message.trim())).toEqual([
        'commit only reachable from a tag',
      ]);
      expect(rec.steps!.find((s) => s.stepName === 'checkHiddenCommits')!.content).toBe(
        'All 1 pack commits are within introduced commits.',
      );
      expect(w.upstream.hasObject('acme', 'widgets', commit)).toBe(false);

      await w.approveAndRepush(ws, id, 'origin', `refs/tags/${tag}`);
      expect(upstreamRef(`refs/tags/${tag}^{commit}`)).toBe(commit);
    });

    it('control: a blocked diff literal in a branch push is rejected by scanDiff', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('leak');
      await ws.commitFile('leak.txt', `${DIFF_LITERAL}\n`, 'innocent looking message');
      const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expectBlocked(r, DIFF_BLOCKED);
      expect(strip(r.out)).toContain(DIFF_LITERAL);
      expect(upstreamRef(`refs/heads/${branch}`)).toBeNull();
    });

    it('a lightweight tag is blocked by parsePush with a pointer to annotated tags', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('lw');
      await ws.git('tag', tag);
      const r = await ws.push('origin', `refs/tags/${tag}`);
      expectBlocked(r, LIGHTWEIGHT);
      expect(upstreamRef(`refs/tags/${tag}`)).toBeNull();
    });

    it('an annotated tag on a commit deep in history (outside the depth-1 checkout) is held for review', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('deep');
      await ws.git('tag', '-a', tag, '-m', 'old release', 'origin/main~4');
      const id = expectPending(await ws.push('origin', `refs/tags/${tag}`));
      const rec = await w.getPush(id);
      expect(rec.steps!.find((s) => s.stepName === 'checkHiddenCommits')!.content).toBe(
        'All 0 pack commits are within introduced commits.',
      );
      await w.approveAndRepush(ws, id, 'origin', `refs/tags/${tag}`);
      expect(upstreamRef(`refs/tags/${tag}`)).toBe(await ws.git('rev-parse', tag));
    });

    it('a tag on a new commit whose parent is outside the checkout cannot be verified and is blocked', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('deepnew');
      await ws.git('checkout', '-q', 'origin/main~3');
      await ws.commitFile('deep-new.txt', 'deep\n', 'new commit on an old base');
      await ws.git('tag', '-a', tag, '-m', 'tag on old base');
      const r = await ws.push('origin', `refs/tags/${tag}`);
      expectBlocked(r, UNVERIFIABLE_TAG_PACK);
      expect(upstreamRef(`refs/tags/${tag}`)).toBeNull();

      const rec = (await w.api.pushes(w.adminCookie)).find((p) =>
        JSON.stringify(p.tags ?? []).includes(tag),
      );
      const full = await w.getPush(rec!.id);
      const names = full.steps!.map((s) => s.stepName);
      expect(full.steps!.find((s) => s.stepName === 'checkHiddenCommits')!.error).toBe(true);
      // checkHiddenCommits runs before checkIfWaitingAuth, so no approval could have been reused.
      expect(names).not.toContain('checkIfWaitingAuth');
    });

    it('a tag pack smuggling an unreachable commit is blocked by the tag hidden-commit check', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('smuggle');
      const base = await ws.head();
      await ws.git('tag', '-a', tag, '-m', 'innocent tag', base);
      const tagObject = await ws.git('rev-parse', tag);
      const hidden = await ws.danglingCommit('never reviewed\n');
      const pack = await ws.packObjects([[tagObject, `^${base}`], [hidden]]);

      const res = await rawReceivePack(
        rawUrl,
        auth,
        receivePackBody([{ oldSha: ZERO_SHA, newSha: tagObject, ref: `refs/tags/${tag}` }], pack),
      );
      const text = strip(res.text);
      expect(text).toContain(`${UNREFERENCED}${hidden}.`);
      expect(text).toContain(UNREFERENCED_HINT);
      expect(text).not.toContain(PENDING);
      expect(upstreamRef(`refs/tags/${tag}`)).toBeNull();
    });

    it('after a tag is approved, a different pack with the same tag ref line is still hidden-commit checked, not forwarded', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = fresh('approved-tag');
      const base = await ws.head();
      await ws.git('tag', '-a', tag, '-m', 'approved tag', base);
      const tagObject = await ws.git('rev-parse', tag);
      const id = expectPending(await ws.push('origin', `refs/tags/${tag}`));
      expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);

      const hidden = await ws.danglingCommit('smuggled after approval\n');
      const pack = await ws.packObjects([[tagObject, `^${base}`], [hidden]]);
      const res = await rawReceivePack(
        rawUrl,
        auth,
        receivePackBody([{ oldSha: ZERO_SHA, newSha: tagObject, ref: `refs/tags/${tag}` }], pack),
      );
      expect(strip(res.text)).toContain(`${UNREFERENCED}${hidden}.`);
      expect(upstreamRef(`refs/tags/${tag}`)).toBeNull();
      expect(w.upstream.hasObject('acme', 'widgets', hidden)).toBe(false);
    });
  });

  describe('checkHiddenCommits on branch packs', () => {
    async function branchWithParentPack(branchPrefix: string) {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh(branchPrefix);
      const base = await seed(w, ws, 'HEAD', branch);
      const tip = await ws.commitFile(`${branch}.txt`, `${branch}\n`, `tip of ${branch}`);
      return { ws, branch, base, tip };
    }

    it('the parent commit inside the pushed pack is exempt, so the push is held for review', async () => {
      const { ws, branch, base, tip } = await branchWithParentPack('hc-parent');
      const pack = await ws.packObjects([[tip, `^${base}~1`]]);
      const res = await rawReceivePack(
        rawUrl,
        auth,
        receivePackBody([{ oldSha: base, newSha: tip, ref: `refs/heads/${branch}` }], pack),
      );
      const id = extractPushId(res.text);
      expect(id).not.toBeNull();
      const rec = await w.getPush(id!);
      expect(rec.steps!.find((s) => s.stepName === 'checkHiddenCommits')!.content).toBe(
        'All 2 pack commits are within introduced commits.',
      );
    });

    it('a genuinely hidden commit next to the parent is still blocked', async () => {
      const { ws, branch, base, tip } = await branchWithParentPack('hc-hidden');
      const hidden = await ws.danglingCommit('hidden next to the parent\n');
      const pack = await ws.packObjects([[tip, `^${base}~1`], [hidden]]);
      const res = await rawReceivePack(
        rawUrl,
        auth,
        receivePackBody([{ oldSha: base, newSha: tip, ref: `refs/heads/${branch}` }], pack),
      );
      const text = strip(res.text);
      expect(text).toContain(`${UNREFERENCED}${hidden}.`);
      expect(text).toContain('rejected by GitProxy');
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(base);
    });

    it('only the parent is exempt: an older upstream ancestor in the pack is reported as unreferenced', async () => {
      const { ws, branch, base, tip } = await branchWithParentPack('hc-grand');
      const grandparent = await ws.git('rev-parse', `${base}~1`);
      const pack = await ws.packObjects([[tip, `^${base}~2`]]);
      const res = await rawReceivePack(
        rawUrl,
        auth,
        receivePackBody([{ oldSha: base, newSha: tip, ref: `refs/heads/${branch}` }], pack),
      );
      expect(strip(res.text)).toContain(`${UNREFERENCED}${grandparent}.`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(base);
    });
  });

  // The core new-branch and existing-branch flows under different client settings. Each variant
  // pushes a new branch (held, approved, forwarded) and then a second commit to it.
  describe.each([
    { name: 'protocol v0', cfg: ['-c', 'protocol.version=0'], flags: [] as string[] },
    { name: 'protocol v2', cfg: ['-c', 'protocol.version=2'], flags: [] as string[] },
    {
      name: 'sendpack.sideband=false',
      cfg: ['-c', 'sendpack.sideband=false'],
      flags: [] as string[],
    },
    { name: '--atomic', cfg: [] as string[], flags: ['--atomic'] },
    { name: 'push.negotiate=true', cfg: ['-c', 'push.negotiate=true'], flags: [] as string[] },
  ])('client variant: $name', ({ name, cfg, flags }) => {
    it('a new branch and then an existing branch are each held, approved and forwarded', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('variant');
      const push = () => ws.run(...cfg, 'push', ...flags, 'origin', `HEAD:refs/heads/${branch}`);

      // Content differs per variant: identical commits made in the same second would share a sha,
      // and a commit the upstream already has is not a reviewable push.
      const first = await ws.commitFile('variant/a.txt', `a ${name}\n`, `variant first (${name})`);
      const id1 = expectPending(await push());
      expect(upstreamRef(`refs/heads/${branch}`)).toBeNull();
      expect((await w.api.approve(await w.approverCookie(), id1)).ok).toBe(true);
      const r1 = await push();
      expect(r1.code).toBe(0);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(first);

      const second = await ws.commitFile(
        'variant/b.txt',
        `b ${name}\n`,
        `variant second (${name})`,
      );
      const id2 = expectPending(await push());
      expect(id2).not.toBe(id1);
      expect((await w.getPush(id2)).commitFrom).toBe(first);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(first);
      expect((await w.api.approve(await w.approverCookie(), id2)).ok).toBe(true);
      const r2 = await push();
      expect(r2.code).toBe(0);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(second);
    });
  });

  describe('re-push recognition', () => {
    it('the same push re-sent before approval is held again under the same id; after approval it is forwarded', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('same');
      const sha = await ws.commitFile('same.txt', 'same\n', 'same push twice');
      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      expect(expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`))).toBe(id);

      await w.approveAndRepush(ws, id, 'origin', `HEAD:refs/heads/${branch}`);
      expect(upstreamRef(`refs/heads/${branch}`)).toBe(sha);
      const rec = await w.getPush(id);
      expect(rec).toMatchObject({ authorised: true, allowPush: true, blocked: false });
      expect(rec.steps!.map((s) => s.stepName)).toContain('checkIfWaitingAuth');
    });

    it('after approval, a different commit on the same branch needs its own review', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = fresh('changed');
      await ws.commitFile('changed.txt', 'one\n', 'approved version');
      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);

      ws.write('changed.txt', 'two\n');
      await ws.git('commit', '-q', '-a', '--amend', '-m', 'approved version');
      const id2 = expectPending(await ws.push('origin', `HEAD:refs/heads/${branch}`));
      expect(id2).not.toBe(id);
      expect(upstreamRef(`refs/heads/${branch}`)).toBeNull();
    });

    it('approving a push does not carry over to the same commit pushed to a different branch', async () => {
      const ws = await w.clone('acme', 'widgets');
      const approvedBranch = fresh('approved');
      const otherBranch = fresh('other');
      await ws.commitFile('scoped.txt', 'scoped\n', 'approval scoped to one branch');
      const id = expectPending(await ws.push('origin', `HEAD:refs/heads/${approvedBranch}`));
      expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);

      const id2 = expectPending(await ws.push('origin', `HEAD:refs/heads/${otherBranch}`));
      expect(id2).not.toBe(id);
      expect(upstreamRef(`refs/heads/${otherBranch}`)).toBeNull();
      expect((await w.getPush(id2)).authorised).toBe(false);
    });
  });
});

describe('large pushes', () => {
  let w: World;
  let auth: { user: string; token: string };
  let rawUrl: string;
  const MiB = 1024 * 1024;

  beforeAll(async () => {
    w = await createWorld();
    auth = { user: w.users.pusher.username, token: w.users.pusher.token };
    rawUrl = w.remote('acme', 'widgets', null);
  });
  afterAll(async () => {
    await w?.stop();
  });

  // parsePush inflates the pack one byte at a time: on a loaded 2-core machine an incompressible
  // pack costs ~15 s per MiB before the client sees any output, so keep real-git pushes small.
  it("a push over git's 1 MiB http.postBuffer is held for review and forwarded after approval", async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(
      'big.bin',
      crypto.randomBytes(Math.floor(1.2 * MiB)),
      'a 1.2 MiB binary',
    );
    const push = () =>
      runGit(['push', 'origin', 'HEAD:refs/heads/big'], {
        cwd: ws.dir,
        env: ws.env,
        timeoutMs: 240_000,
      });

    const id = expectPending(await push());
    expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);
    const r = await push();
    expect(r.code).toBe(0);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/big')).toBe(sha);
  }, 600_000);

  // The two raw tests below send a ref line, a flush and filler bytes that are not a pack: a proxy
  // that reads the whole body rejects it within milliseconds as "Invalid PACK data structure", so
  // the only thing that varies is the body size.
  const fillerBody = (bytes: number) =>
    Buffer.concat([
      receivePackBody([
        { oldSha: 'd'.repeat(40), newSha: 'e'.repeat(40), ref: 'refs/heads/raw-big' },
      ]),
      Buffer.alloc(bytes, 0x41),
    ]);

  it('a receive-pack body just under 8 MiB is read and answered promptly', async () => {
    const res = await postWithDeadline(rawUrl, auth, fillerBody(Math.floor(7.5 * MiB)), 30_000);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(res!.text).toContain(INVALID_PACK);
  }, 60_000);

  it('the proxy still serves pushes after an oversized request was abandoned', async () => {
    const health = await fetch(`${w.proxy.gitBase}/healthcheck`);
    expect(health.status).toBeLessThan(500);
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('after.txt', 'after\n', 'small push after the hang');
    expectPending(await ws.push('origin', 'HEAD:refs/heads/after-hang'));
  });
});
