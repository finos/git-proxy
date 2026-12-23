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
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, extractPushId, type World } from './harness/world';
import { Workspace, ZERO_SHA, runGit } from './harness/git';
import type { PushRecord } from './harness/api';

const BLOCKED_MSG_LITERAL = 'forbidden-literal';
const BLOCKED_DIFF_LITERAL = 'AKIAFAKEPACKPARSE1234';
const ALLOWED_DOMAIN = '^example\\.com$';
// Same lengths as the ordinary values, so the special commit is not the biggest (see similarChain).
const OUTSIDE_EMAIL = 'intruder@evil.test'; // as long as pusher@example.com
const FILLER_WORD = 'permitted-literal'; // as long as BLOCKED_MSG_LITERAL

// Exact user-facing strings from src/ on HEAD.
const MESSAGES_ILLEGAL = 'The following messages are illegal:';
const EMAIL_BLOCKED =
  'Your push has been blocked. Please verify your Git configured e-mail address is valid (e.g. john.smith@example.com)';
const DIFF_BLOCKED = 'Please ensure your code does not contain sensitive information or URLs.';
const REJECTED = '(rejected by GitProxy)';

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;

/**
 * A long body shared by every commit of a chain. Commits whose messages are long and nearly equal
 * are what pack-objects deltifies against each other (short unsigned commits are stored whole).
 */
const SHARED_BODY = Array.from(
  { length: 60 },
  (_, i) =>
    `Line ${i} of the shared commit body that is repeated verbatim across every commit in the chain.`,
).join('\n');

interface ChainOptions {
  /** 1-based index of the commit that carries the policy violation. */
  special?: number;
  /**
   * Word on the special commit's `scan-tag:` line, instead of `permitted-literal`. Keep it the same
   * length: pack-objects picks the largest object as the delta base and stores it whole.
   */
  specialWord?: string;
  /** Author e-mail of the special commit. */
  specialEmail?: string;
  /** File added by the special commit (kept by every later commit). */
  specialFile?: [string, string];
}

/**
 * `n` linear commits on top of HEAD with long, similar messages and similar trees, built with
 * fast-import and fixed dates. Returns the shas oldest first; the working tree ends at the tip.
 */
async function similarChain(ws: Workspace, n: number, o: ChainOptions = {}): Promise<string[]> {
  const base = await ws.head();
  const ref = `refs/heads/${uniq('chain')}`;
  const parts: string[] = [];
  for (let i = 1; i <= n; i++) {
    const special = i === o.special;
    const email = special && o.specialEmail ? o.specialEmail : 'pusher@example.com';
    const word = special && o.specialWord ? o.specialWord : FILLER_WORD;
    const msg = `change ${i} of ${n}\n\n${SHARED_BODY}\nscan-tag: ${word}\n`;
    const data = `entry ${i}\n`;
    parts.push(
      `commit ${ref}\nmark :${i}\n`,
      `author Test Pusher <${email}> ${1_700_000_000 + i} +0000\n`,
      `committer Test Pusher <pusher@example.com> ${1_700_000_000 + i} +0000\n`,
      `data ${Buffer.byteLength(msg)}\n${msg}`,
      i === 1 ? `from ${base}\n` : `from :${i - 1}\n`,
      `M 644 inline chain/log.txt\ndata ${Buffer.byteLength(data)}\n${data}\n`,
    );
    if (special && o.specialFile) {
      const [file, content] = o.specialFile;
      parts.push(`M 644 inline ${file}\ndata ${Buffer.byteLength(content)}\n${content}\n`);
    }
  }
  // Loose objects, like fresh commits in a real clone: fast-import would otherwise keep imports of
  // 100+ objects in its own pack with every commit stored whole, and push would reuse that.
  const r = await ws.runWithInput(
    parts.join(''),
    '-c',
    'fastimport.unpackLimit=1000000',
    'fast-import',
    '--quiet',
  );
  if (r.code !== 0) throw new Error(r.out);
  const tip = await ws.git('rev-parse', ref);
  await ws.git('reset', '-q', '--hard', tip);
  return (await ws.git('rev-list', '--reverse', `${base}..${tip}`)).split('\n');
}

/**
 * Which of `commits` git stores as deltas in the pack a push of `tip` over `base` sends. Builds the
 * same thin pack send-pack builds (`pack-objects --revs --thin --delta-base-offset`), indexes it in a
 * scratch repo that borrows the workspace's objects, and reads `git verify-pack -v`.
 */
async function deltaCommits(
  ws: Workspace,
  tip: string,
  base: string,
  commits: string[],
): Promise<Set<string>> {
  const pack = await ws.runWithInput(
    `${tip}\n^${base}\n`,
    'pack-objects',
    '--revs',
    '--thin',
    '--stdout',
    '--delta-base-offset',
    '-q',
  );
  if (pack.code !== 0) throw new Error(pack.out);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-pack-'));
  try {
    await runGit(['init', '-q', '--bare', scratch]);
    fs.writeFileSync(
      path.join(scratch, 'objects', 'info', 'alternates'),
      `${path.join(ws.dir, '.git', 'objects')}\n`,
    );
    const idx = await runGit(['index-pack', '--stdin', '--fix-thin'], {
      cwd: scratch,
      input: pack.stdoutBuffer,
    });
    if (idx.code !== 0) throw new Error(idx.out);
    const hash = idx.stdout.trim().split(/\s+/).pop();
    const vp = await runGit(
      ['verify-pack', '-v', path.join(scratch, 'objects', 'pack', `pack-${hash}.idx`)],
      { cwd: scratch },
    );
    const wanted = new Set(commits);
    const deltas = new Set<string>();
    for (const line of vp.stdout.split('\n')) {
      // "<sha> commit <size> <size-in-pack> <offset> [<depth> <base-sha>]": 7 fields means a delta.
      const f = line.trim().split(/\s+/);
      if (f[1] === 'commit' && f.length >= 7 && wanted.has(f[0])) deltas.add(f[0]);
    }
    return deltas;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

interface RawCommit {
  tree: string;
  parents: string[];
  author: string;
  committer: string;
  /** Extra header lines (already formatted, continuation lines included), after committer. */
  extraHeaders?: string;
  /** Raw message bytes after the blank separator line; null = no separator line at all. */
  message: string | Buffer | null;
}

/** Writes a commit object byte for byte with `git hash-object -t commit`, and moves HEAD to it. */
async function writeRawCommit(ws: Workspace, c: RawCommit): Promise<string> {
  const header =
    `tree ${c.tree}\n` +
    c.parents.map((p) => `parent ${p}\n`).join('') +
    `author ${c.author}\ncommitter ${c.committer}\n` +
    (c.extraHeaders ?? '');
  const body =
    c.message === null
      ? Buffer.from(header)
      : Buffer.concat([
          Buffer.from(`${header}\n`),
          Buffer.isBuffer(c.message) ? c.message : Buffer.from(c.message),
        ]);
  const r = await ws.runWithInput(body, 'hash-object', '-t', 'commit', '-w', '--stdin');
  if (r.code !== 0) throw new Error(r.out);
  const sha = r.stdout.trim();
  await ws.git('reset', '-q', '--hard', sha);
  return sha;
}

/** Stage a new file and return the tree of the index plus the current HEAD. */
async function stagedTree(
  ws: Workspace,
  file = `${uniq('raw')}.txt`,
): Promise<{ tree: string; parent: string }> {
  ws.write(file, `${file}\n`);
  await ws.git('add', '-A');
  return { tree: await ws.git('write-tree'), parent: await ws.head() };
}

const extractId = (out: string): string => {
  const id = extractPushId(out);
  if (!id) throw new Error(`no push id in:\n${out}`);
  return id;
};

const WHO = 'Test Pusher <pusher@example.com> 1700000000 +0000';

describe('pack parsing coverage with real git packs', () => {
  let w: World;
  const main = () => w.upstream.refSha('acme', 'widgets', 'refs/heads/main');

  /** The full audit record for the push whose tip is `sha` (the list API is a projection without steps). */
  const recordFor = async (sha: string): Promise<PushRecord> => {
    const hit = (await w.api.pushes(w.adminCookie)).find((p) => p.commitTo === sha);
    if (!hit) throw new Error(`no push record with commitTo ${sha}`);
    return w.getPush(hit.id);
  };

  /** Push and require it to be held; return the full record. */
  const pushHeld = async (ws: Workspace, ref: string): Promise<PushRecord> => {
    const { id, result } = await w.pushPending(ws, 'origin', ref);
    expect(result.out).toContain('GitProxy has received your push');
    const rec = await w.getPush(id);
    expect(rec.steps!.filter((s) => s.error)).toEqual([]);
    return rec;
  };

  beforeAll(async () => {
    w = await createWorld({
      repos: [
        ['acme', 'widgets'],
        ['acme', 'empty'],
      ],
      config: {
        commitConfig: {
          author: { email: { domain: { allow: ALLOWED_DOMAIN } } },
          message: { block: { literals: [BLOCKED_MSG_LITERAL] } },
          diff: { block: { literals: [BLOCKED_DIFF_LITERAL] } },
        },
      },
    });
  });
  afterAll(async () => {
    await w?.stop();
  });

  describe('deltified commit objects', () => {
    const clone = async () => {
      const ws = await w.clone('acme', 'widgets');
      // Single-threaded delta search, so the local verify-pack check and the push build the same pack.
      await ws.git('config', 'pack.threads', '1');
      return ws;
    };

    for (const n of [10, 50, 200]) {
      const mid = Math.ceil(n / 2);

      it(`real git stores the middle commit of a ${n}-commit push as a delta (precondition)`, async () => {
        const ws = await clone();
        const base = await ws.head();
        const commits = await similarChain(ws, n, {
          special: mid,
          specialWord: BLOCKED_MSG_LITERAL,
        });
        const deltas = await deltaCommits(ws, commits[n - 1], base, commits);
        expect(deltas.has(commits[mid - 1])).toBe(true);
        // Most of the chain is deltified, so a parser that skips deltas misses most commits.
        expect(deltas.size).toBeGreaterThan(n / 2);
      });

      it('blocks a blocked diff literal in a deltified middle commit on an existing branch (range comes from the ref update)', async () => {
        const ws = await clone();
        const base = await ws.head();
        const commits = await similarChain(ws, 10, {
          special: 5,
          specialFile: ['chain/secret.txt', `key = ${BLOCKED_DIFF_LITERAL}\n`],
        });
        expect((await deltaCommits(ws, commits[9], base, commits)).has(commits[4])).toBe(true);
        const r = await ws.push('origin', 'HEAD:main');
        expect(r.code).not.toBe(0);
        expect(r.out).toContain(DIFF_BLOCKED);
        expect(r.out).toContain(`DETECTED: ${BLOCKED_DIFF_LITERAL}`);
        expect(main()).toBe(base);
      });

      it('real git stores the first commit of a new 10-commit branch as a delta (precondition)', async () => {
        const ws = await clone();
        const base = await ws.head();
        const commits = await similarChain(ws, 10, {
          special: 1,
          specialFile: ['chain/secret.txt', `key = ${BLOCKED_DIFF_LITERAL}\n`],
        });
        expect((await deltaCommits(ws, commits[9], base, commits)).has(commits[0])).toBe(true);
      });

      it('blocks a new branch whose first (deltified) commit adds a blocked diff literal', async () => {
        const ws = await clone();
        const commits = await similarChain(ws, 10, {
          special: 1,
          specialFile: ['chain/secret.txt', `key = ${BLOCKED_DIFF_LITERAL}\n`],
        });
        const branch = uniq('newdelta');
        const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
        expect(r.code).not.toBe(0);
        expect(r.out).toContain(REJECTED);
        expect(w.upstream.refSha('acme', 'widgets', `refs/heads/${branch}`)).toBeNull();
        expect(w.upstream.hasObject('acme', 'widgets', commits[0])).toBe(false);
        // On HEAD the block comes from checkHiddenCommits, not scanDiff: parsePush moved commitFrom to the
        // parent of the last commit it decoded, so the deltified older commits look "unreferenced", and
        // the chain stops before diff/scanDiff ever run. See the next test.
        const rec = await recordFor(commits[9]);
        expect(rec.steps!.some((s) => s.error)).toBe(true);
      });
    }
  });

  describe('commit headers and messages are parsed exactly', () => {
    const commitOf = (rec: PushRecord, message: string) => {
      const c = rec.commitData!.find((x) => x.message === message);
      if (!c)
        throw new Error(
          `no commitData entry with message ${JSON.stringify(message)}: ${JSON.stringify(rec.commitData)}`,
        );
      return c as Record<string, unknown>;
    };

    it('records tree, parent, author, committer and message as git cat-file shows them', async () => {
      const ws = await w.clone('acme', 'widgets');
      const before = main()!;
      const sha = await ws.commitFile(
        `${uniq('plain')}.txt`,
        'plain\n',
        'plain subject',
        '-m',
        'plain body line',
      );
      const tree = await ws.git('rev-parse', `${sha}^{tree}`);
      const committerTs = (await ws.git('show', '-s', '--format=%ct', sha)).trim();

      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.branch).toBe('refs/heads/main');
      expect(rec.commitFrom).toBe(before);
      expect(rec.commitTo).toBe(sha);
      const caps = rec.capabilities as string[];
      expect(caps).toContain('side-band-64k');
      expect(caps.some((c) => c.startsWith('report-status'))).toBe(true);
      expect(caps.some((c) => c.startsWith('agent=git/'))).toBe(true);
      expect(rec.commitData).toHaveLength(1);
      expect(rec.commitData![0]).toMatchObject({
        tree,
        parent: before,
        author: 'pusher',
        authorEmail: 'pusher@example.com',
        committer: 'pusher',
        committerEmail: 'pusher@example.com',
        commitTimestamp: committerTs,
        message: 'plain subject\n\nplain body line',
      });
    });

    it('keeps unicode and emoji in a commit message byte-exact, and the client sees no protocol error', async () => {
      const ws = await w.clone('acme', 'widgets');
      const message =
        'feat: 日本語のコミット 🚀✨\n\nÜñíçødé body — with an em dash and 👩‍💻 ZWJ emoji';
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: `${message}\n`,
      });
      const { result } = await w.pushPending(ws, 'origin', 'HEAD:main');
      expect(result.out).toContain('GitProxy has received your push ✅');
      expect(result.out).not.toMatch(/protocol error|bad line length|hung up unexpectedly/);
      expect((await w.getPush(extractId(result.out))).commitData![0].message).toBe(message);
    });

    it('keeps CRLF line endings inside a commit message (only the ends are trimmed)', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: 'CRLF subject\r\n\r\nCRLF body line one\r\nCRLF body line two\r\n',
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0].message).toBe(
        'CRLF subject\r\n\r\nCRLF body line one\r\nCRLF body line two',
      );
    });

    it('records a 100 KB commit message in full', async () => {
      const ws = await w.clone('acme', 'widgets');
      const lines = Array.from(
        { length: 2200 },
        (_, i) =>
          `body line ${i} ${((i * 2654435761) % 4294967296).toString(36)} lorem ipsum dolor sit amet`,
      );
      const message = `huge message subject\n\n${lines.join('\n')}`;
      expect(Buffer.byteLength(message)).toBeGreaterThan(100 * 1024);
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: `${message}\n`,
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0].message.length).toBe(message.length);
      expect(rec.commitData![0].message).toBe(message);
    });

    it('checks a blocked literal on the last line of a 100 KB commit message', async () => {
      const ws = await w.clone('acme', 'widgets');
      const before = main();
      const body = Array.from(
        { length: 1900 },
        (_, i) => `filler line ${i} of a very long commit message body here`,
      ).join('\n');
      const message = `long subject\n\n${body}\nthe end: ${BLOCKED_MSG_LITERAL}`;
      expect(Buffer.byteLength(message)).toBeGreaterThan(100 * 1024);
      const { tree, parent } = await stagedTree(ws);
      const sha = await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message,
      });
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(MESSAGES_ILLEGAL);
      expect(r.out).toContain(REJECTED);
      expect(main()).toBe(before);
      expect((await recordFor(sha)).commitData![0].message).toBe(message);
    });

    it('records a single-line commit message without a trailing newline', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: 'subject without newline',
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0].message).toBe('subject without newline');
    });

    it('records the last line of a multi-line message without a trailing newline', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: 'subject line\n\nbody line\nlast line without newline',
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0].message).toBe(
        'subject line\n\nbody line\nlast line without newline',
      );
    });

    it('trims trailing blank lines and spaces from a commit message', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: 'trailing whitespace   \n\n\n',
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0].message).toBe('trailing whitespace');
    });

    // An empty message is a policy violation on HEAD (checkMessages rejects ''), so these are blocked,
    // not held; the parse itself succeeds and the record still carries the commit.
    it('parses a commit with an empty message (--allow-empty-message) and checkMessages blocks it', async () => {
      const ws = await w.clone('acme', 'widgets');
      ws.write(`${uniq('empty')}.txt`, 'x\n');
      await ws.git('add', '-A');
      await ws.git('commit', '-q', '--allow-empty-message', '-m', '');
      const sha = await ws.head();
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`${MESSAGES_ILLEGAL} [""]`);
      const rec = await recordFor(sha);
      expect(rec.steps!.find((s) => s.stepName === 'parsePackFile')!.error).toBe(false);
      expect(rec.commitData).toHaveLength(1);
      expect(rec.commitData![0]).toMatchObject({
        message: '',
        author: 'pusher',
        authorEmail: 'pusher@example.com',
      });
    });

    it('parses a commit with no blank separator line and no message at all', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      const sha = await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        message: null,
      });
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`${MESSAGES_ILLEGAL} [""]`);
      const rec = await recordFor(sha);
      expect(rec.steps!.find((s) => s.stepName === 'parsePackFile')!.error).toBe(false);
      expect(rec.commitData![0]).toMatchObject({ message: '', tree, parent });
    });

    const PGP_SIG =
      'gpgsig -----BEGIN PGP SIGNATURE-----\n' +
      ' \n' +
      ' iQEzBAABCAAdFiEEfakefakefakefakefakefakefakefakeFAKEFAKEFAKE\n' +
      ' author Mallory <mallory@evil.test> 1700000000 +0000\n' +
      ' =FAKE\n' +
      ' -----END PGP SIGNATURE-----\n';

    it('parses a commit with a gpgsig header (blank and author-like continuation lines are not headers)', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      const sha = await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        extraHeaders: PGP_SIG,
        message: 'signed subject\n\nsigned body\n',
      });
      expect(await ws.git('cat-file', '-p', sha)).toContain('gpgsig -----BEGIN PGP SIGNATURE-----');
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData).toHaveLength(1);
      expect(rec.commitData![0]).toMatchObject({
        tree,
        parent,
        message: 'signed subject\n\nsigned body',
        author: 'Test Pusher',
        authorEmail: 'pusher@example.com',
        committerEmail: 'pusher@example.com',
        commitTimestamp: '1700000000',
      });
    });

    it('still checks the message of a signed commit', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      const sha = await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        extraHeaders: PGP_SIG,
        message: `signed but says ${BLOCKED_MSG_LITERAL}\n`,
      });
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.out).toContain(MESSAGES_ILLEGAL);
      expect(r.out).toContain(REJECTED);
      expect((await recordFor(sha)).commitData![0].message).toBe(
        `signed but says ${BLOCKED_MSG_LITERAL}`,
      );
    });

    it('ignores an encoding header and records an ASCII message exactly', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: WHO,
        committer: WHO,
        extraHeaders: 'encoding ISO-8859-1\n',
        message: 'plain ascii under an encoding header\n',
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0]).toMatchObject({
        message: 'plain ascii under an encoding header',
        tree,
        parent,
      });
    });

    it('parses an author with a +1345 timezone and a unicode name, and a committer with -0930', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { tree, parent } = await stagedTree(ws);
      const authorName = 'Zoë Ångström 李雷 🚀 (contractor)';
      await writeRawCommit(ws, {
        tree,
        parents: [parent],
        author: `${authorName} <pusher@example.com> 1700000123 +1345`,
        committer: 'Jürgen Ølsen <committer@example.com> 1700000456 -0930',
        message: 'odd timezones\n',
      });
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(rec.commitData![0]).toMatchObject({
        author: authorName,
        authorEmail: 'pusher@example.com',
        committer: 'Jürgen Ølsen',
        committerEmail: 'committer@example.com',
        commitTimestamp: '1700000456',
        message: 'odd timezones',
        parent,
      });
    });

    /**
     * `sides` side branches off main, one mainline commit, then a --no-ff merge of all of them.
     * Commit messages are passed in so a test can control their sizes (see similarChain).
     */
    const mergeScenario = async (
      ws: Workspace,
      sideMsgs: string[],
      mainMsg: string,
      mergeMsg: string,
    ) => {
      const base = await ws.head();
      const names = sideMsgs.map(() => uniq('side'));
      const tips: string[] = [];
      for (const [k, b] of names.entries()) {
        await ws.git('checkout', '-q', '-b', b, base);
        tips.push(await ws.commitFile(`${b}.txt`, `${b}\n`, sideMsgs[k]));
      }
      await ws.git('checkout', '-q', '-B', 'work', base);
      const m1 = await ws.commitFile(`${uniq('mainline')}.txt`, 'main\n', mainMsg);
      await ws.git('merge', '-q', '--no-ff', '-m', mergeMsg, ...names);
      const merge = await ws.head();
      expect((await ws.git('rev-list', '--parents', '-n', '1', merge)).split(' ')).toEqual([
        merge,
        m1,
        ...tips,
      ]);
      return { base, names, tips, m1, merge };
    };

    it('parses a two-parent merge commit and records its first parent', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { m1, names } = await mergeScenario(
        ws,
        ['side commit'],
        'mainline commit',
        'merge two parents',
      );
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(commitOf(rec, 'merge two parents')).toMatchObject({
        parent: m1,
        author: 'pusher',
        authorEmail: 'pusher@example.com',
      });
      const diff = typeof rec.diff === 'string' ? rec.diff : JSON.stringify(rec.diff);
      expect(diff).toContain(`+++ b/${names[0]}.txt`);
    });

    it('parses a three-parent (octopus) merge commit and records its first parent', async () => {
      const ws = await w.clone('acme', 'widgets');
      const { m1 } = await mergeScenario(
        ws,
        ['octopus side a', 'octopus side b'],
        'octopus mainline',
        'merge three parents',
      );
      const rec = await pushHeld(ws, 'HEAD:main');
      expect(commitOf(rec, 'merge three parents')).toMatchObject({ parent: m1, author: 'pusher' });
    });

    it('real git deltifies the sibling commits under a merge (precondition)', async () => {
      for (const sides of [
        ['side: ' + BLOCKED_MSG_LITERAL],
        ['octopus side a', 'octopus side b'],
      ]) {
        const ws = await w.clone('acme', 'widgets');
        const s = await mergeScenario(
          ws,
          sides,
          'mainline work: a longer message than the sides',
          'merge of the side work',
        );
        const deltas = await deltaCommits(ws, s.merge, s.base, [s.m1, ...s.tips, s.merge]);
        expect(s.tips.every((t) => deltas.has(t))).toBe(true);
      }
    });

    it('parses a root commit on a new orphan branch: parent and commitFrom are the zero id', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = uniq('orphan');
      await ws.git('checkout', '-q', '--orphan', branch);
      await ws.git('rm', '-rq', '--cached', '.');
      for (const f of fs.readdirSync(ws.dir))
        if (f !== '.git') fs.rmSync(path.join(ws.dir, f), { recursive: true });
      const sha = await ws.commitFile('orphan-root.txt', 'root\n', 'orphan root commit');
      expect(await ws.git('rev-list', '--parents', '-n', '1', sha)).toBe(sha);

      const rec = await pushHeld(ws, `HEAD:refs/heads/${branch}`);
      expect(rec.commitFrom).toBe(ZERO_SHA);
      expect(rec.commitData).toHaveLength(1);
      expect(rec.commitData![0]).toMatchObject({
        parent: ZERO_SHA,
        message: 'orphan root commit',
        tree: await ws.git('rev-parse', `${sha}^{tree}`),
      });
      const diff = typeof rec.diff === 'string' ? rec.diff : JSON.stringify(rec.diff);
      expect(diff).toContain('+++ b/orphan-root.txt');
      expect(diff).not.toContain('README');
    });
  });
});
