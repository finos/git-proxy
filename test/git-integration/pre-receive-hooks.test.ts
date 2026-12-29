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

import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, type World } from './harness/world';
import type { PushRecord } from './harness/api';

type Mode = '0' | '1' | '2' | '99' | '99-stdout' | 'stderr';

const HOOK = (dir: string) => `#!/bin/bash
D='${dir}'
cat > "$D/stdin.txt"
read -r old new ref < "$D/stdin.txt"
printf '%s\\n' "$PWD" > "$D/pwd.txt"
git cat-file -t "$new" > "$D/objtype.txt" 2>&1
mode=$(cat "$D/mode" 2>/dev/null)
case "$mode" in
  0) echo "Push allowed to $ref"; exit 0 ;;
  1) echo "Push rejected to $ref"; exit 1 ;;
  2) echo "Push need manual approve to $ref"; exit 2 ;;
  99) exit 99 ;;
  99-stdout) echo "policy XYZ violated for $ref"; exit 99 ;;
  stderr) echo "details only on stderr" >&2; exit 3 ;;
  *) exit 2 ;;
esac
`;

const NO_HOOK = 'Pre-receive hook not found, skipping execution.';
const UNKNOWN_HOOK_ERROR = 'Unknown pre-receive hook error.';

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;

describe.skipIf(process.platform === 'win32')('external pre-receive hook', () => {
  let w: World;
  let hookDir: string;
  let hookFile: string;

  const setMode = (m: Mode) => {
    fs.writeFileSync(path.join(hookDir, 'mode'), m);
    for (const f of ['stdin.txt', 'pwd.txt', 'objtype.txt'])
      fs.rmSync(path.join(hookDir, f), { force: true });
  };
  const seen = (f: 'stdin.txt' | 'pwd.txt' | 'objtype.txt') =>
    fs.readFileSync(path.join(hookDir, f), 'utf8');
  const hookStep = (rec: PushRecord) =>
    rec.steps!.find((s) => s.stepName === 'executeExternalPreReceiveHook')!;
  const hookLogs = (rec: PushRecord) => (hookStep(rec).logs ?? []).join('\n');

  /** The DB update after an auto-approval/rejection happens after the response is sent: poll for it. */
  async function waitFor(
    id: string,
    pred: (r: PushRecord) => boolean,
    ms = 10_000,
  ): Promise<PushRecord> {
    const deadline = Date.now() + ms;
    for (;;) {
      const rec = await w.getPush(id);
      if (pred(rec)) return rec;
      if (Date.now() > deadline)
        throw new Error(`push ${id} never reached the expected state: ${JSON.stringify(rec)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** The full record for a push whose tip is `sha` (blocked pushes print no id). */
  const recordFor = async (sha: string): Promise<PushRecord> => {
    const hit = (await w.api.pushes(w.adminCookie)).find((p) => p.commitTo === sha);
    if (!hit) throw new Error(`no audit record with commitTo ${sha}`);
    return w.getPush(hit.id);
  };

  beforeAll(async () => {
    w = await createWorld({
      config: { commitConfig: { message: { block: { literals: ['forbidden'] } } } },
      prepareCwd: (cwd) => {
        hookDir = path.join(cwd, 'hooks');
        hookFile = path.join(hookDir, 'pre-receive.sh');
        fs.mkdirSync(hookDir, { recursive: true });
        fs.writeFileSync(hookFile, HOOK(hookDir), { mode: 0o755 });
      },
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  describe('what the hook runs with', () => {
    it('skips the step when no hook is installed, and the push waits for review', async () => {
      fs.renameSync(hookFile, `${hookFile}.off`);
      try {
        const ws = await w.clone('acme', 'widgets');
        await ws.commitFile(`${uniq('nohook')}.txt`, 'n\n', 'no hook installed');
        const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('nohook')}`);
        const rec = await w.getPush(id);
        expect(hookStep(rec).error).toBe(false);
        expect(hookLogs(rec)).toContain(NO_HOOK);
        expect(rec.authorised).toBe(false);
      } finally {
        fs.renameSync(`${hookFile}.off`, hookFile);
      }
    });

    it('feeds "<old> <new> <ref>" on stdin and runs in a checkout that holds the pushed commit', async () => {
      setMode('2');
      const ws = await w.clone('acme', 'widgets');
      const before = w.upstream.refSha('acme', 'widgets', 'refs/heads/main')!;
      const sha = await ws.commitFile(`${uniq('stdin')}.txt`, 's\n', 'stdin check');

      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      // Exactly one line, with a space before the newline.
      expect(seen('stdin.txt')).toBe(`${before} ${sha} refs/heads/main \n`);
      expect(seen('pwd.txt').trim()).toMatch(
        new RegExp(`^${w.proxy.cwd}/\\.remote/[^/]+/widgets(\\.git)?$`),
      );
      expect(seen('objtype.txt').trim()).toBe('commit');

      const rec = await w.getPush(id);
      expect(hookLogs(rec)).toContain(`Executing pre-receive hook from: ${hookFile}`);
      expect(hookLogs(rec)).toContain('Hook exited with status 2');
    });

    it('gives a new branch the parent of the pushed commits as <old>, not the zero sha', async () => {
      // Pinned: parsePush replaces the zero sha of a branch creation with the parent of the
      // last commit in the pack, so the hook cannot tell a new branch from an update.
      setMode('2');
      const ws = await w.clone('acme', 'widgets');
      const base = await ws.head();
      await ws.commitFile(`${uniq('nb1')}.txt`, '1\n', 'new branch one');
      const tip = await ws.commitFile(`${uniq('nb2')}.txt`, '2\n', 'new branch two');
      const branch = uniq('feature');
      await w.pushPending(ws, 'origin', `HEAD:refs/heads/${branch}`);
      expect(seen('stdin.txt')).toBe(`${base} ${tip} refs/heads/${branch} \n`);
    });

    it('feeds the tag object and old value of a tag push', async () => {
      setMode('2');
      const ws = await w.clone('acme', 'widgets');
      const tag = uniq('v');
      await ws.git('tag', '-a', tag, '-m', 'release');
      const tagObj = await ws.git('rev-parse', tag);
      await w.pushPending(ws, 'origin', tag);
      const [old, nw] = seen('stdin.txt').split(' ');
      expect(old).toBe('0'.repeat(40));
      expect(nw).toBe(tagObj);
      expect(seen('objtype.txt').trim()).toBe('tag');
    });

    it('does not show the hook output to the pusher on exit 0, 1 or 2', async () => {
      for (const m of ['0', '1', '2'] as const) {
        setMode(m);
        const ws = await w.clone('acme', 'widgets');
        await ws.commitFile(`${uniq('quiet')}.txt`, 'q\n', `quiet ${m}`);
        const { result } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('quiet')}`);
        expect(result.out, m).not.toMatch(/Push (allowed|rejected|need manual approve) to/);
      }
    });
  });

  describe('hook failures are shown to the pusher', () => {
    it('blocks on an unexpected exit code and shows the hook stdout', async () => {
      setMode('99-stdout');
      const ws = await w.clone('acme', 'widgets');
      const before = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
      const sha = await ws.commitFile(`${uniq('x99')}.txt`, 'x\n', 'policy breaker');
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('policy XYZ violated for refs/heads/main');
      expect(r.out).toContain('(rejected by GitProxy)');
      expect(r.out).not.toMatch(/dashboard\/push\//);
      expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(before);

      const rec = await recordFor(sha);
      expect(hookStep(rec).error).toBe(true);
      expect(hookLogs(rec)).toContain('Unexpected hook status: 99');
    });

    it('reports a generic error when the hook fails without stdout', async () => {
      setMode('99');
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile(`${uniq('silent')}.txt`, 's\n', 'silent failure');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('silent')}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(UNKNOWN_HOOK_ERROR);
      expect(r.out).toContain('(rejected by GitProxy)');
    });

    it('does not show hook stderr to the pusher', async () => {
      setMode('stderr');
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile(`${uniq('stderr')}.txt`, 's\n', 'stderr only');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('stderr')}`);
      expect(r.out).toContain(UNKNOWN_HOOK_ERROR);
      expect(r.out).not.toContain('details only on stderr');
      expect(hookLogs(await recordFor(sha))).toContain('Unexpected hook status: 3');
    });

    it('blocks the push when the hook file is not executable', async () => {
      setMode('0');
      fs.chmodSync(hookFile, 0o644);
      try {
        const ws = await w.clone('acme', 'widgets');
        const sha = await ws.commitFile(`${uniq('noexec')}.txt`, 'n\n', 'hook not executable');
        const r = await ws.push('origin', `HEAD:refs/heads/${uniq('noexec')}`);
        expect(r.code).not.toBe(0);
        expect(r.out).toContain('Hook execution error: could not start the hook (EACCES)');
        // The error must not reveal where the hook lives on the proxy host
        expect(r.out).not.toContain(hookFile);
        const rec = await recordFor(sha);
        expect(hookLogs(rec)).toContain('Push failed, pre-receive hook returned an error.');
        expect(rec.authorised).toBe(false);
      } finally {
        fs.chmodSync(hookFile, 0o755);
      }
    });

    it('collects a hook failure together with a commit message failure', async () => {
      setMode('99');
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile(`${uniq('two')}.txt`, 't\n', 'add forbidden thing');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('two')}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('The following 2 checks failed:');
      expect(r.out).toContain('1. Your push has been blocked.');
      expect(r.out).toContain(`2. ${UNKNOWN_HOOK_ERROR}`);
    });
  });

  describe('auto-approval and auto-rejection by exit code', () => {
    it('exit 0: the push is held, approved by the system, and the re-push goes through', async () => {
      setMode('0');
      const ws = await w.clone('acme', 'widgets');
      const branch = uniq('auto-ok');
      const sha = await ws.commitFile(`${branch}.txt`, 'a\n', 'auto approve me');

      const { id, result } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${branch}`);
      expect(result.out).toMatch(/\(approval required\)/);
      expect(w.upstream.refSha('acme', 'widgets', `refs/heads/${branch}`)).toBeNull();

      const rec = await waitFor(id, (r) => r.authorised);
      expect(rec).toMatchObject({
        autoApproved: true,
        authorised: true,
        rejected: false,
        pusherVerified: true,
      });
      expect(rec.attestation).toMatchObject({
        automated: true,
        reviewer: { username: 'system', email: 'system@git-proxy.com' },
      });
      expect(hookLogs(rec)).toContain('Push automatically approved by pre-receive hook.');

      const again = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expect(again.code).toBe(0);
      expect(w.upstream.refSha('acme', 'widgets', `refs/heads/${branch}`)).toBe(sha);
    });

    it('exit 1: the push is held, rejected by the system, and a re-push never reaches the upstream', async () => {
      setMode('1');
      const ws = await w.clone('acme', 'widgets');
      const branch = uniq('auto-no');
      await ws.commitFile(`${branch}.txt`, 'r\n', 'auto reject me');

      // The first push looks like any held push to the pusher.
      const { id, result } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${branch}`);
      expect(result.out).toMatch(/\(approval required\)/);

      const rec = await waitFor(id, (r) => r.rejected);
      expect(rec).toMatchObject({ autoRejected: true, rejected: true, authorised: false });
      expect(rec.rejection).toMatchObject({
        automated: true,
        reason: 'Auto-rejected by system',
        reviewer: { username: 'system' },
      });
      expect(hookLogs(rec)).toContain('Push automatically rejected by pre-receive hook.');

      const again = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expect(again.code).not.toBe(0);
      expect(w.upstream.refSha('acme', 'widgets', `refs/heads/${branch}`)).toBeNull();
    });

    it('exit 2: the push waits for a person; approval then lets the re-push through', async () => {
      setMode('2');
      const ws = await w.clone('acme', 'widgets');
      const branch = uniq('manual');
      const sha = await ws.commitFile(`${branch}.txt`, 'm\n', 'manual review');
      const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${branch}`);
      await new Promise((r) => setTimeout(r, 500));
      const rec = await w.getPush(id);
      expect(rec.authorised).toBe(false);
      expect(rec.rejected).toBe(false);
      expect(rec.autoApproved).toBeFalsy();
      expect(rec.autoRejected).toBeFalsy();
      expect(hookLogs(rec)).toContain('Push requires manual approval.');

      await w.approveAndRepush(ws, id, 'origin', `HEAD:refs/heads/${branch}`);
      expect(w.upstream.refSha('acme', 'widgets', `refs/heads/${branch}`)).toBe(sha);
    });

    it('exit 0 does not approve a push that failed another check', async () => {
      setMode('0');
      const ws = await w.clone('acme', 'widgets');
      const branch = uniq('auto-but-bad');
      const sha = await ws.commitFile(`${branch}.txt`, 'b\n', 'add forbidden thing');
      const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('The following messages are illegal: ["add forbidden thing"]');

      await new Promise((res) => setTimeout(res, 1000));
      const rec = await recordFor(sha);
      expect(rec.autoApproved).toBe(true);
      expect(rec.authorised).toBe(false);
      expect(rec.attestation ?? null).toBeNull();

      const again = await ws.push('origin', `HEAD:refs/heads/${branch}`);
      expect(again.code).not.toBe(0);
      expect(w.upstream.refSha('acme', 'widgets', `refs/heads/${branch}`)).toBeNull();
    });

    it('exit 1 still records the auto-rejection when another check also failed', async () => {
      setMode('1');
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile(`${uniq('rej-bad')}.txt`, 'b\n', 'another forbidden thing');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('rej-bad')}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('(rejected by GitProxy)');
      const { id } = await recordFor(sha);
      const rec = await waitFor(id, (x) => x.rejected);
      expect(rec.rejection).toMatchObject({ automated: true, reason: 'Auto-rejected by system' });
    });

    it('exit 0 on a tag push: approved by the system, and the re-push creates the tag upstream', async () => {
      setMode('0');
      const ws = await w.clone('acme', 'widgets');
      const tag = uniq('rel');
      await ws.git('tag', '-a', tag, '-m', 'auto approved tag');
      const tagObj = await ws.git('rev-parse', tag);
      const { id } = await w.pushPending(ws, 'origin', tag);
      await waitFor(id, (r) => r.authorised);

      const again = await ws.push('origin', tag);
      expect(again.code).toBe(0);
      expect(w.upstream.refSha('acme', 'widgets', `refs/tags/${tag}`)).toBe(tagObj);
    });
  });
});
