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
import { Workspace, rawReceivePack, receivePackBody, type GitResult } from './harness/git';
import type { TestUser } from './harness/world';
import type { PushRecord } from './harness/api';

const MSG_BLOCKED_HEAD = 'Your push has been blocked.';
const MSG_BLOCKED_HINT =
  'Please ensure your commit/tag message(s) does not contain sensitive information or URLs.';
const EMAIL_BLOCKED =
  'Your push has been blocked. Please verify your Git configured e-mail address is valid (e.g. john.smith@example.com)';
const TOKEN_REJECTED =
  'Push blocked: upstream did not accept the credential presented with this push (invalid token, or missing the scope to read the token owner).';

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;

/** A commit built byte for byte with `git hash-object -t commit`, so the message is exactly `body`. */
async function hashObjectCommit(ws: Workspace, body: string, file = uniq('raw')): Promise<string> {
  ws.write(`${file}.txt`, `${file}\n`);
  await ws.git('add', '-A');
  const tree = await ws.git('write-tree');
  const parent = await ws.head();
  const who = 'Test Pusher <pusher@example.com> 1700000000 +0000';
  const raw = `tree ${tree}\nparent ${parent}\nauthor ${who}\ncommitter ${who}\n${body}`;
  const r = await ws.runWithInput(raw, 'hash-object', '-t', 'commit', '-w', '--stdin');
  if (r.code !== 0) throw new Error(r.out);
  const sha = r.stdout.trim();
  await ws.git('reset', '-q', '--hard', sha);
  return sha;
}

/** Commit with an explicit author and committer, independent of the workspace's git config. */
async function commitAs(
  ws: Workspace,
  author: string,
  committer: string | null,
  message: string,
  file = uniq('f'),
): Promise<string> {
  ws.write(`${file}.txt`, `${file}\n`);
  await ws.git('add', '-A');
  const m = committer?.match(/^(.*) <(.*)>$/);
  const cfg = m ? ['-c', `user.name=${m[1]}`, '-c', `user.email=${m[2]}`] : [];
  await ws.git(...cfg, 'commit', '-q', '-m', message, `--author=${author}`);
  return ws.head();
}

describe('identity and commit policy', () => {
  let w: World;
  const main = () => w.upstream.refSha('acme', 'widgets', 'refs/heads/main');

  /** The full audit record for a push whose tip is `sha`, if one was written (the list is a projection). */
  const recordFor = async (sha: string): Promise<PushRecord | undefined> => {
    const hit = (await w.api.pushes(w.adminCookie)).find((p) => p.commitTo === sha);
    return hit ? w.getPush(hit.id) : undefined;
  };
  const GIT_UA = { 'User-Agent': 'git/2.43.0' };

  /** A credential that has never been used, so the proxy's token cache cannot answer for it. */
  const freshCredential = (login: string, username = login): TestUser => {
    const token = uniq(`tok-${login}`);
    w.upstream.addToken(token, { login, id: 5000 + seq, email: `${login}@example.com` });
    return { username, password: 'unused', email: `${login}@example.com`, token };
  };

  beforeAll(async () => {
    w = await createWorld({
      extraUsers: ['mallory'],
      config: {
        commitConfig: {
          author: { email: { domain: { allow: '^example\\.com$' }, local: { block: '^noreply' } } },
          message: {
            block: { literals: ['password', 'blocked-literal', 'Te$t?'], patterns: ['https?://'] },
          },
        },
      },
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  describe('push identity comes from the token', () => {
    it('attributes the push to the token owner, not to git user.name/user.email', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.git('config', 'user.name', 'approver');
      await ws.git('config', 'user.email', 'approver@example.com');
      await ws.commitFile(`${uniq('who')}.txt`, 'who\n', 'pretending to be the approver');

      const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('who')}`);
      const rec = await w.getPush(id);
      expect(rec.user).toBe('pusher');
      expect(rec.userEmail).toBe('pusher@example.com');
      expect(rec.pusherVerified).toBe(true);
      expect(rec.commitData![0].author).toBe('approver');
      expect(rec.commitData![0].authorEmail).toBe('approver@example.com');

      const logs = rec.steps!.find((s) => s.stepName === 'resolveUserFromToken')!.logs!.join('\n');
      expect(logs).toContain("upstream: credential belongs to 'pusher'");
      expect(logs).toContain("Mapped upstream:pusher to git-proxy user 'pusher'");
    });

    it('answers a repeated credential from the token cache', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile(`${uniq('cache')}.txt`, 'c\n', 'cache check');
      const branch = `HEAD:refs/heads/${uniq('cache')}`;
      await w.pushPending(ws, 'origin', branch);
      const { id } = await w.pushPending(ws, 'origin', branch);
      const logs = (await w.getPush(id))
        .steps!.find((s) => s.stepName === 'resolveUserFromToken')!
        .logs!.join('\n');
      expect(logs).toContain("upstream: credential belongs to 'pusher' (cached)");
    });

    it('ignores the Basic-auth username half: the token alone names the pusher', async () => {
      const ws = await w.clone('acme', 'widgets');
      const base = await ws.head();
      const tip = await ws.commitFile(`${uniq('half')}.txt`, 'h\n', 'basic username half');
      const pack = await ws.packObjects([[tip, `^${base}`]]);
      const url = w.remote('acme', 'widgets', null);
      const res = await rawReceivePack(
        url,
        { user: 'approver', token: w.users.pusher.token },
        receivePackBody([{ oldSha: base, newSha: tip, ref: `refs/heads/${uniq('half')}` }], pack),
        GIT_UA,
      );
      expect(res.text).toMatch(/dashboard\/push\//);
      expect((await recordFor(tip))?.user).toBe('pusher');
    });

    it('matches the provider login case-insensitively', async () => {
      const ws = await w.clone('acme', 'widgets');
      const cred = freshCredential('PUSHER');
      await ws.git('remote', 'set-url', 'origin', w.remote('acme', 'widgets', cred));
      await ws.commitFile(`${uniq('case')}.txt`, 'c\n', 'upper-case login');
      const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('case')}`);
      expect((await w.getPush(id)).user).toBe('pusher');
    });

    it('blocks a token whose upstream login is not linked to any GitProxy user', async () => {
      const ws = await w.clone('acme', 'widgets');
      const cred = freshCredential('stranger');
      await ws.git('remote', 'set-url', 'origin', w.remote('acme', 'widgets', cred));
      const before = main();
      await ws.commitFile(`${uniq('stranger')}.txt`, 's\n', 'from an unlinked account');

      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        "Push blocked: upstream account 'stranger' is not linked to a git-proxy user. Link it from your profile or ask an administrator.",
      );
      expect(r.out).toContain('(rejected by GitProxy)');
      expect(r.out).not.toMatch(/dashboard\/push\//);
      expect(main()).toBe(before);
    });

    it('blocks a token the provider API rejects, before anything reaches the upstream', async () => {
      const ws = await w.clone('acme', 'widgets');
      const base = await ws.head();
      const tip = await ws.commitFile(`${uniq('bad')}.txt`, 'b\n', 'unknown token');
      const pack = await ws.packObjects([[tip, `^${base}`]]);
      const receives = w.upstream.receivePackCount('acme', 'widgets');
      const res = await rawReceivePack(
        w.remote('acme', 'widgets', null),
        { user: 'pusher', token: 'tok-nobody-knows-this' },
        receivePackBody([{ oldSha: base, newSha: tip, ref: 'refs/heads/main' }], pack),
        GIT_UA,
      );
      expect(res.text).toContain(TOKEN_REJECTED);
      expect(res.text).not.toMatch(/dashboard\/push\//);
      expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(receives);
      expect(main()).toBe(base);
    });

    it("a user without push rights is blocked even when the commits carry an authorised user's email", async () => {
      const ws = await w.clone('acme', 'widgets', w.users.mallory, { email: w.users.pusher.email });
      await ws.git('config', 'user.name', 'pusher');
      const before = main();
      const sha = await commitAs(
        ws,
        'pusher <pusher@example.com>',
        'pusher <pusher@example.com>',
        'spoofed identity',
      );

      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        `Your push has been blocked (mallory is not allowed to push on repo ${w.upstream.repoUrl('acme', 'widgets')})`,
      );
      expect(r.out).toContain('(rejected by GitProxy)');
      expect(main()).toBe(before);
      const rec = await recordFor(sha);
      expect(rec?.user).toBe('mallory');
      expect(rec?.permissionDenied).toBe(true);
    });

    it('spoofed author and committer emails do not change who the push is attributed to', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await commitAs(
        ws,
        'Approver <approver@example.com>',
        'Someone Else <someone.else@example.com>',
        'commit lines name other people',
      );
      const branch = `HEAD:refs/heads/${uniq('spoof')}`;
      const { id } = await w.pushPending(ws, 'origin', branch);
      const rec = await w.getPush(id);
      expect(rec.user).toBe('pusher');
      expect(rec.userEmail).toBe('pusher@example.com');
      expect(rec.commitData![0]).toMatchObject({
        authorEmail: 'approver@example.com',
        committerEmail: 'someone.else@example.com',
      });

      // Four-eyes works on the token identity: the approver whose email is on the commit is not the
      // pusher, so they may approve, and the approved push goes through.
      await w.approveAndRepush(ws, id, 'origin', branch);
      expect(w.upstream.refSha('acme', 'widgets', branch.replace('HEAD:', ''))).toBe(sha);
    });
  });

  describe('checkAuthorEmails', () => {
    it('blocks an author email outside the allowed domain and lists it in the step log', async () => {
      const ws = await w.clone('acme', 'widgets');
      const before = main();
      const sha = await commitAs(ws, 'Eve <eve@evil.com>', null, 'author from another domain');
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(EMAIL_BLOCKED);
      expect(r.out).toContain('(rejected by GitProxy)');
      expect(main()).toBe(before);

      const step = (await recordFor(sha))?.steps?.find((s) => s.stepName === 'checkAuthorEmails');
      expect(step?.error).toBe(true);
      expect(step?.logs?.join('\n')).toContain(
        'The following commit author e-mails are illegal: eve@evil.com',
      );
    });

    it('anchors the domain rule: a look-alike domain or a subdomain is not allowed', async () => {
      for (const email of ['a@notexample.com', 'a@sub.example.com', 'a@example.com.evil.org']) {
        const ws = await w.clone('acme', 'widgets');
        await commitAs(ws, `A <${email}>`, null, `author ${email}`);
        const r = await ws.push('origin', `HEAD:refs/heads/${uniq('dom')}`);
        expect(r.out, email).toContain(EMAIL_BLOCKED);
      }
    });

    it('matches the domain case-insensitively', async () => {
      const ws = await w.clone('acme', 'widgets');
      await commitAs(ws, 'Alice <Alice@EXAMPLE.COM>', null, 'upper-case domain');
      await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('upper')}`);
    });

    it('blocks a local part matching commitConfig.author.email.local.block', async () => {
      const ws = await w.clone('acme', 'widgets');
      await commitAs(ws, 'Bot <noreply@example.com>', null, 'from a noreply address');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('noreply')}`);
      expect(r.out).toContain(EMAIL_BLOCKED);

      const ok = await w.clone('acme', 'widgets');
      await commitAs(ok, 'Bot <reply-noreply@example.com>', null, 'block rule is anchored');
      await w.pushPending(ok, 'origin', `HEAD:refs/heads/${uniq('noreply-ok')}`);
    });

    it('blocks a malformed or empty author email', async () => {
      for (const author of ['Nobody <not-an-email>', 'Nobody <>']) {
        const ws = await w.clone('acme', 'widgets');
        await commitAs(ws, author, null, `author ${author}`);
        const r = await ws.push('origin', `HEAD:refs/heads/${uniq('bad-email')}`);
        expect(r.out, author).toContain(EMAIL_BLOCKED);
      }
    });

    it('blocks a push where only one of several commits has a bad author email', async () => {
      const ws = await w.clone('acme', 'widgets');
      await commitAs(ws, 'Alice <alice@example.com>', null, 'good one');
      await commitAs(ws, 'Eve <eve@evil.com>', null, 'bad one');
      const sha = await commitAs(ws, 'Alice <alice@example.com>', null, 'good again');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('mixed')}`);
      expect(r.out).toContain(EMAIL_BLOCKED);
      const logs = (await recordFor(sha))?.steps
        ?.find((s) => s.stepName === 'checkAuthorEmails')
        ?.logs?.join('\n');
      expect(logs).toContain('The following commit author e-mails are illegal: eve@evil.com');
      expect(logs).not.toMatch(/illegal: .*alice@example\.com/);
    });

    it('checks author emails only: a committer email outside the allowed domain passes', async () => {
      const ws = await w.clone('acme', 'widgets');
      await commitAs(ws, 'Alice <alice@example.com>', 'Eve <eve@evil.com>', 'committed elsewhere');
      await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('committer')}`);
    });
  });

  describe('checkMessages', () => {
    it('blocks a blocked literal case-insensitively and names the message', async () => {
      const ws = await w.clone('acme', 'widgets');
      const before = main();
      const sha = await ws.commitFile(`${uniq('lit')}.txt`, 'x\n', 'Set PASSWORD for db');
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(MSG_BLOCKED_HEAD);
      expect(r.out).toContain(MSG_BLOCKED_HINT);
      expect(r.out).toContain('The following messages are illegal: ["Set PASSWORD for db"]');
      expect(r.out).toContain('(rejected by GitProxy)');
      expect(main()).toBe(before);
      expect(
        (await recordFor(sha))?.steps?.find((s) => s.stepName === 'checkMessages')?.error,
      ).toBe(true);
    });

    it('blocks a literal inside a word, and treats regex characters in literals literally', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile(`${uniq('mid')}.txt`, 'x\n', 'rotate mypasswords now');
      expect((await ws.push('origin', `HEAD:refs/heads/${uniq('mid')}`)).out).toContain(
        'The following messages are illegal: ["rotate mypasswords now"]',
      );

      const meta = await w.clone('acme', 'widgets');
      await meta.commitFile(`${uniq('meta')}.txt`, 'x\n', 'mention Te$t? here');
      expect((await meta.push('origin', `HEAD:refs/heads/${uniq('meta')}`)).out).toContain(
        'The following messages are illegal: ["mention Te$t? here"]',
      );

      // As a regex, "Te$t?" would match "Te"; as a literal it does not.
      const ok = await w.clone('acme', 'widgets');
      await ok.commitFile(`${uniq('te')}.txt`, 'x\n', 'Text only');
      await w.pushPending(ok, 'origin', `HEAD:refs/heads/${uniq('te')}`);
    });

    it('blocks a message matching a blocked pattern', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile(`${uniq('pat')}.txt`, 'x\n', 'see HTTPS://example.com for details');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('pat')}`);
      expect(r.out).toContain(
        'The following messages are illegal: ["see HTTPS://example.com for details"]',
      );
    });

    it('lists only the illegal messages, once each, when one of several commits is bad', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.git('commit', '-q', '--allow-empty', '-m', 'ok one');
      await ws.git('commit', '-q', '--allow-empty', '-m', 'bad password');
      await ws.commitFile(`${uniq('m')}.txt`, 'x\n', 'ok two');
      await ws.git('commit', '-q', '--allow-empty', '-m', 'bad password');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('multi')}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('The following messages are illegal: ["bad password"]');
    });

    it('checks a blocked literal on the last line of a message with no trailing newline', async () => {
      const ws = await w.clone('acme', 'widgets');
      const before = main();
      await ws.commitRawMessage('subject\n\nbody line\nblocked-literal-here');
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        'The following messages are illegal: ["subject\\n\\nbody line\\nblocked-literal-here"]',
      );
      expect(main()).toBe(before);
    });

    it('keeps a single-line message with no trailing newline intact', async () => {
      const ws = await w.clone('acme', 'widgets');
      await hashObjectCommit(ws, '\nsubject without newline');
      const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('nonl')}`);
      expect((await w.getPush(id)).commitData![0].message).toBe('subject without newline');
    });

    it('stores a multi-paragraph message whole', async () => {
      const ws = await w.clone('acme', 'widgets');
      ws.write(`${uniq('para')}.txt`, 'p\n');
      await ws.git('add', '-A');
      await ws.git('commit', '-q', '-m', 'subj', '-m', 'body');
      const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('para')}`);
      expect((await w.getPush(id)).commitData![0].message).toBe('subj\n\nbody');
    });

    it('blocks a commit with no message at all, built with git hash-object', async () => {
      // No blank line after the header: the commit object ends after the committer line.
      const ws = await w.clone('acme', 'widgets');
      await hashObjectCommit(ws, '');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('nomsg')}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(MSG_BLOCKED_HEAD);
      expect(r.out).toContain('The following messages are illegal: [""]');

      // Header, blank line, nothing after it.
      const ws2 = await w.clone('acme', 'widgets');
      await hashObjectCommit(ws2, '\n');
      expect((await ws2.push('origin', `HEAD:refs/heads/${uniq('blank')}`)).out).toContain(
        'The following messages are illegal: [""]',
      );
    });

    it('blocks an empty or whitespace-only message made by git commit', async () => {
      const ws = await w.clone('acme', 'widgets');
      ws.write(`${uniq('e')}.txt`, 'e\n');
      await ws.git('add', '-A');
      await ws.git('commit', '-q', '--allow-empty-message', '-m', '');
      expect((await ws.push('origin', `HEAD:refs/heads/${uniq('empty')}`)).out).toContain(
        'The following messages are illegal: [""]',
      );

      const ws2 = await w.clone('acme', 'widgets');
      ws2.write(`${uniq('ws')}.txt`, 'w\n');
      await ws2.git('add', '-A');
      await ws2.git('commit', '-q', '--cleanup=verbatim', '-m', '   ');
      expect((await ws2.push('origin', `HEAD:refs/heads/${uniq('spaces')}`)).out).toContain(
        'The following messages are illegal: [""]',
      );
    });

    it('accepts a unicode message', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile(`${uniq('uni')}.txt`, 'u\n', '修正 ✅ émoji');
      const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${uniq('uni')}`);
      expect((await w.getPush(id)).commitData![0].message).toBe('修正 ✅ émoji');
    });

    it('checks annotated tag messages on tag pushes', async () => {
      const ws = await w.clone('acme', 'widgets');
      const tag = uniq('v');
      await ws.git('tag', '-a', tag, '-m', 'tag password');
      const r = await ws.push('origin', tag);
      expect(r.code).not.toBe(0);
      // Tag messages keep their trailing newline (commit messages are trimmed), hence the optional \n.
      expect(r.out).toMatch(/The following messages are illegal: \["tag password(\\n)?"\]/);
      expect(w.upstream.refSha('acme', 'widgets', `refs/tags/${tag}`)).toBeNull();
    });

    it('collects a message failure and an author email failure into one report', async () => {
      const ws = await w.clone('acme', 'widgets');
      await commitAs(ws, 'Eve <eve@evil.com>', null, 'leaks the password');
      const r = await ws.push('origin', `HEAD:refs/heads/${uniq('both')}`);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain('The following 2 checks failed:');
      expect(r.out).toMatch(
        /1\. Your push has been blocked\.\s*\n.*Please ensure your commit\/tag message/,
      );
      expect(r.out).toContain(`2. ${EMAIL_BLOCKED}`);
    });
  });

  describe('identity API slow or failing', () => {
    // The identity lookup timeout is not configurable on HEAD: tokenIdentity.ts IDENTITY_TIMEOUT_MS = 5000.
    const IDENTITY_TIMEOUT_MS = 5000;

    it('a hanging identity API fails the push after the identity timeout, and the next push works', async () => {
      const ws = await w.clone('acme', 'widgets');
      const cred = freshCredential('pusher');
      await ws.git('remote', 'set-url', 'origin', w.remote('acme', 'widgets', cred));
      await ws.commitFile(`${uniq('hang')}.txt`, 'h\n', 'identity api hangs');
      const before = main();

      w.upstream.setIdentityBehaviour('hang');
      let r: GitResult;
      const t0 = Date.now();
      try {
        r = await ws.push('origin', 'HEAD:main');
      } finally {
        w.upstream.setIdentityBehaviour('ok');
      }
      const elapsed = Date.now() - t0;
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(TOKEN_REJECTED);
      expect(r.out).toContain('(rejected by GitProxy)');
      expect(elapsed).toBeGreaterThanOrEqual(IDENTITY_TIMEOUT_MS - 500);
      expect(elapsed).toBeLessThan(IDENTITY_TIMEOUT_MS + 15_000);
      expect(main()).toBe(before);
      expect(w.proxy.logs()).toMatch(/upstream: failed to fetch identity from \S+\/api\/v1\/user/);

      // The failure was not cached: the same credential resolves once the API answers again.
      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      expect((await w.getPush(id)).user).toBe('pusher');
    });

    it('an identity API answering 500 fails the push at once, and the next push works', async () => {
      const ws = await w.clone('acme', 'widgets');
      const cred = freshCredential('pusher');
      await ws.git('remote', 'set-url', 'origin', w.remote('acme', 'widgets', cred));
      await ws.commitFile(`${uniq('e500')}.txt`, 'e\n', 'identity api errors');

      w.upstream.setIdentityBehaviour('error500');
      let r: GitResult;
      const t0 = Date.now();
      try {
        r = await ws.push('origin', 'HEAD:main');
      } finally {
        w.upstream.setIdentityBehaviour('ok');
      }
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(TOKEN_REJECTED);
      expect(Date.now() - t0).toBeLessThan(IDENTITY_TIMEOUT_MS);
      expect(w.proxy.logs()).toMatch(/upstream: \S+\/api\/v1\/user returned 500/);

      const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
      expect((await w.getPush(id)).user).toBe('pusher');
    });
  });
});
