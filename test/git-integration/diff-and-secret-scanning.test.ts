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

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, extractPushId, type World } from './harness/world';
import { rawReceivePack, receivePackBody, ZERO_SHA, type Workspace } from './harness/git';
import type { PushRecord } from './harness/api';

// Built at runtime so the repository itself holds no token-shaped strings
const AWS_KEY_A = 'AKIA' + 'IOSFODNN7EXAMPLE';
const AWS_KEY_B = 'AKIA' + 'IOSFODNN8EXAMPLE';
const AWS_PROVIDER = 'AWS (Amazon Web Services) Access Key ID';
const AWS_REGEX = 'A(AG|CC|GP|ID|IP|KI|NP|NV|PK|RO|SC|SI)A[A-Z0-9]{16}';
const GL_SECRET = 'GPTEST-SECRET-' + '12345678';
const GL_RULE_ID = 'gitproxy-test-secret';

const DIFF_BLOCK = {
  literals: ['blockedTestLiteral', 'a.b*c(', 'blocked.Te$t.Literal?'],
  patterns: ['internal\\.corp\\.example'],
  providers: { [AWS_PROVIDER]: AWS_REGEX },
};

function gitleaksBinary(): string | null {
  const candidates = [process.env.GITLEAKS_BIN, 'gitleaks'].filter((c): c is string => !!c);
  for (const c of candidates) {
    const r = spawnSync(c, ['version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}
const GITLEAKS = gitleaksBinary();
const hasGitleaks = GITLEAKS !== null;

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

let nameCounter = 0;
const freshName = (stem: string) => `${stem}-${Date.now().toString(36)}-${++nameCounter}`;

function step(rec: PushRecord, name: string) {
  const s = rec.steps?.find((x) => x.stepName === name);
  if (!s) throw new Error(`no ${name} step in ${rec.steps?.map((x) => x.stepName).join(', ')}`);
  return s;
}

/** The detailed record of the push whose commitTo is `sha` (blocked pushes print no push id). */
async function pushRecordFor(w: World, sha: string): Promise<PushRecord> {
  const list = await w.api.pushes(w.adminCookie, `?commitTo=${sha}`);
  if (list.length !== 1)
    throw new Error(`expected one push record for ${sha}, found ${list.length}`);
  return w.getPush(list[0].id);
}

const diffText = (rec: PushRecord) =>
  typeof rec.diff === 'string' ? rec.diff : JSON.stringify(rec.diff);

/** Push HEAD straight to the upstream (no proxy), then fetch it back through the proxy. */
async function seedUpstream(w: World, ws: Workspace, ref: string) {
  await ws.git('push', '-q', w.directRemote('acme', 'widgets'), `HEAD:${ref}`);
  await ws.git('fetch', '-q', 'origin');
}

describe('reviewed diff and diff block rules (scanDiff)', () => {
  let w: World;

  beforeAll(async () => {
    w = await createWorld({ config: { commitConfig: { diff: { block: DIFF_BLOCK } } } });
  });
  afterAll(async () => {
    await w?.stop();
  });

  it('diff block rules from the proxy config file are applied to pushes', async () => {
    const ws = await w.clone('acme', 'widgets');
    const main = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
    await ws.commitFile('notes.md', 'see https://internal.corp.example/wiki\n', 'add a link');
    const r = await ws.push('origin', 'HEAD:main');

    expect(r.code).not.toBe(0);
    expect(r.out).toContain('Your push has been blocked.');
    expect(r.out).toContain('Policy Exception Type: Offending Pattern');
    expect(r.out).toContain('DETECTED: internal.corp.example');
    expect(r.out).toMatch(/\[remote rejected\] HEAD -> main \(rejected by GitProxy\)/);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(main);
  });

  it('a blocked push lists every violation with its file and numbered lines', async () => {
    const ws = await w.clone('acme', 'widgets');
    const main = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
    const sha = await ws.commitFile(
      'secrets.txt',
      `${AWS_KEY_A}\n${AWS_KEY_A}\n${AWS_KEY_B}\nblockedTestLiteral\n`,
      'add secrets',
    );
    const r = await ws.push('origin', 'HEAD:main');

    expect(r.code).not.toBe(0);
    const out = r.out;
    expect(out).toContain('remote: Your push has been blocked.');
    expect(out).toContain(
      'remote: Please ensure your code does not contain sensitive information or URLs.',
    );
    // The three findings, in order, each with its own numbered header and grouped line numbers.
    const expected = [
      `---------------------------------- #1 ${AWS_PROVIDER} ------------------------------`,
      `    Policy Exception Type: ${AWS_PROVIDER}`,
      `    DETECTED: ${AWS_KEY_A} `,
      `    FILE(S) LOCATED: secrets.txt`,
      `    Line(s) of code: 1,2`,
      `---------------------------------- #2 ${AWS_PROVIDER} ------------------------------`,
      `    Policy Exception Type: ${AWS_PROVIDER}`,
      `    DETECTED: ${AWS_KEY_B} `,
      `    FILE(S) LOCATED: secrets.txt`,
      `    Line(s) of code: 3`,
      `---------------------------------- #3 Offending Literal ------------------------------`,
      `    Policy Exception Type: Offending Literal`,
      `    DETECTED: blockedTestLiteral `,
      `    FILE(S) LOCATED: secrets.txt`,
      `    Line(s) of code: 4`,
    ];
    let at = 0;
    for (const line of expected) {
      const i = out.indexOf(`remote: ${line}`, at);
      expect(i, `missing or out of order: ${JSON.stringify(line)}`).toBeGreaterThan(-1);
      at = i + line.length;
    }
    expect(out).not.toContain('#4 ');
    expect(out).toMatch(/\[remote rejected\] HEAD -> main \(rejected by GitProxy\)/);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(main);

    // The audit record carries the same report and still holds the diff the scan ran on.
    const rec = await pushRecordFor(w, sha);
    expect(rec.error).toBe(true);
    const scan = step(rec, 'scanDiff');
    expect(scan.error).toBe(true);
    expect(scan.errorMessage).toContain('#3 Offending Literal');
    expect(scan.errorMessage).toContain('Line(s) of code: 1,2');
    expect(diffText(rec)).toContain('+blockedTestLiteral');
    expect(rec.steps!.map((s) => s.stepName)).not.toContain('authBlock');
  });

  it('block literals with regex metacharacters are matched literally and case-insensitively', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile(
      'meta.txt',
      'nothing to see\ncall a.b*c( here\nemdedded_blocked.Te$t.Literal?\nBLOCKED.TE$T.LITERAL?\n',
      'regex metacharacters',
    );
    const r = await ws.push('origin', 'HEAD:main');

    expect(r.code).not.toBe(0);
    expect(r.out).toContain('Your push has been blocked.');
    expect(r.out).toContain('DETECTED: a.b*c( ');
    expect(r.out).toContain('DETECTED: blocked.Te$t.Literal? ');
    expect(r.out).toContain('DETECTED: BLOCKED.TE$T.LITERAL? ');
    expect(r.out).toContain('FILE(S) LOCATED: meta.txt');
    expect(r.out).toContain('Line(s) of code: 2');
    expect(r.out).toContain('Line(s) of code: 3');
    expect(r.out).toContain('Line(s) of code: 4');
    expect(r.out).not.toMatch(/Invalid regular expression|unexpected error/i);
  });

  it('text that would only match a metacharacter literal as a regex is not blocked', async () => {
    const ws = await w.clone('acme', 'widgets');
    // `.` and `*` would be wildcards if the literals were compiled as regexes ("a.b*c(" is not even
    // a valid regex: compiling it would throw).
    await ws.commitFile(
      'near-miss.txt',
      'aXbbbc(\nblockedXTe$tXLiteral\nblockedXTe\n',
      'near misses',
    );
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:main');

    expect(result.out).not.toContain('Your push has been blocked.');
    const rec = await w.getPush(id);
    expect(step(rec, 'scanDiff').error).toBe(false);
  });

  it('a block literal that appears only in a removed line is not flagged', async () => {
    const seed = await w.clone('acme', 'widgets');
    const branch = freshName('removed-line');
    await seed.commitFile(
      'legacy.cfg',
      'keep me\nblockedTestLiteral\nkeep me too\n',
      'legacy config',
    );
    await seedUpstream(w, seed, `refs/heads/${branch}`);

    const ws = await w.clone('acme', 'widgets', undefined, { args: ['--branch', branch] });
    await ws.commitFile('legacy.cfg', 'keep me\nkeep me too\n', 'drop the blocked line');
    const { id, result } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${branch}`);

    expect(result.out).not.toContain('Your push has been blocked.');
    const rec = await w.getPush(id);
    expect(diffText(rec)).toContain('-blockedTestLiteral');
    expect(step(rec, 'scanDiff').error).toBe(false);
  });

  it('a block literal added in an earlier commit of a multi-commit push is flagged', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('first.txt', 'blockedTestLiteral\n', 'first adds the literal');
    await ws.commitFile('second.txt', 'harmless\n', 'second is clean');
    const r = await ws.push('origin', 'HEAD:main');

    expect(r.code).not.toBe(0);
    expect(r.out).toContain('DETECTED: blockedTestLiteral');
    expect(r.out).toContain('FILE(S) LOCATED: first.txt');
  });

  it('a block literal in the first commit of a new branch is flagged', async () => {
    const ws = await w.clone('acme', 'widgets');
    const base = await ws.head();
    await ws.commitFile('nb1.txt', 'blockedTestLiteral\n', 'new-branch-1');
    await ws.commitFile('nb2.txt', 'two\n', 'new-branch-2');
    const tip = await ws.commitFile('nb3.txt', 'three\n', 'new-branch-3');
    const r = await ws.push('origin', `HEAD:refs/heads/${freshName('new-branch')}`);

    expect(r.code).not.toBe(0);
    expect(r.out).toContain('DETECTED: blockedTestLiteral');
    expect(r.out).toContain('FILE(S) LOCATED: nb1.txt');
    // git sends the oldest commit last, so the diff base is the parent of the first pushed commit.
    expect((await pushRecordFor(w, tip)).commitFrom).toBe(base);
  });

  it('a single-commit orphan branch is diffed against the empty tree', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('checkout', '-q', '--orphan', 'fresh');
    await ws.commitFile('root.txt', 'root\n', 'orphan root');
    const { id } = await w.pushPending(ws, 'origin', `HEAD:refs/heads/${freshName('orphan')}`);

    const diff = diffText(await w.getPush(id));
    expect(diff).toContain('diff --git a/README.md b/README.md\nnew file mode 100644');
    expect(diff).toContain('+root');
  });

  it('a commit that only changes a file mode is allowed and its mode change is recorded', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('update-index', '--chmod=+x', 'README.md');
    await ws.git('commit', '-q', '-m', 'make README executable');
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:main');

    expect(result.out).not.toContain('Your push has been blocked.');
    const rec = await w.getPush(id);
    expect(rec.diff).toBe('diff --git a/README.md b/README.md\nold mode 100644\nnew mode 100755\n');
    expect(step(rec, 'scanDiff').error).toBe(false);
  });

  it('an empty commit made with --allow-empty is allowed with an empty diff', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('commit', '-q', '--allow-empty', '-m', 'empty commit');
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:main');

    expect(result.out).not.toContain('Your push has been blocked.');
    const rec = await w.getPush(id);
    expect(rec.diff).toBe('');
    expect(step(rec, 'diff').logs).toContain('diff - Generated diff (0 bytes)');
    const scan = step(rec, 'scanDiff');
    expect(scan.error).toBe(false);
    expect(scan.logs).toContain(
      'scanDiff - No commit diff found, but this may be legitimate (empty diff).',
    );
  });

  it('the stored diff covers every commit of a multi-commit push, including a binary file', async () => {
    const ws = await w.clone('acme', 'widgets');
    const base = await ws.head();
    await ws.commitFile('docs/old-name.md', 'one\ntwo\nthree\nfour\nfive\n', 'add a doc');
    await ws.commitFile(
      'assets/logo.bin',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]),
      'add a binary',
    );
    await ws.git('mv', 'docs/old-name.md', 'docs/new-name.md');
    await ws.git('commit', '-q', '-m', 'rename the doc');
    await ws.commitFile('CHANGELOG.md', 'third commit line\n', 'changelog');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

    const rec = await w.getPush(id);
    expect(rec.commitFrom).toBe(base);
    expect(rec.commitData).toHaveLength(4);
    const diff = diffText(rec);
    // Relative to the push's base the doc is simply new under its final name: the rename happened
    // inside the push, so the reviewed (net) diff never shows the old name.
    expect(diff).toContain('diff --git a/docs/new-name.md b/docs/new-name.md');
    expect(diff).toContain('+five');
    expect(diff).not.toContain('old-name.md');
    expect(diff).toContain('diff --git a/assets/logo.bin b/assets/logo.bin');
    expect(diff).toContain('Binary files /dev/null and b/assets/logo.bin differ');
    expect(diff).toContain('+third commit line');

    const d = step(rec, 'diff');
    expect(d.content ?? null).toBeNull();
    expect(d.logs).toContain(`diff - Generated diff (${Buffer.byteLength(diff, 'utf8')} bytes)`);
  });

  it('the stored diff shows a rename of a file that is already upstream', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('mv', 'README.md', 'README.txt');
    await ws.git('commit', '-q', '-m', 'rename README');
    await ws.commitFile('extra.txt', 'extra\n', 'and another commit');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

    const diff = diffText(await w.getPush(id));
    expect(diff).toContain('rename from README.md');
    expect(diff).toContain('rename to README.txt');
    expect(diff).toContain('+extra');
  });

  it('a .gitattributes "-diff" added by the push does not hide content from the scanner', async () => {
    const ws = await w.clone('acme', 'widgets');
    ws.write('.gitattributes', 'hidden.txt -diff\n');
    await ws.git('add', '.gitattributes');
    await ws.commitFile('hidden.txt', 'blockedTestLiteral\n', 'mark hidden.txt as binary');
    const r = await ws.push('origin', 'HEAD:main');

    expect(r.code).not.toBe(0);
    expect(r.out).toContain('DETECTED: blockedTestLiteral');
    expect(r.out).toContain('FILE(S) LOCATED: hidden.txt');
  });

  it('gitleaks is disabled by default and does not block', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('token.txt', `${GL_SECRET}\n`, 'gitleaks-style secret');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');

    const gl = step(await w.getPush(id), 'gitleaks');
    expect(gl.error).toBe(false);
    expect(gl.logs).toContain('gitleaks - Gitleaks is disabled, skipping.');
  });
});

describe('gitleaks configuration (no gitleaks binary needed)', () => {
  describe('enabled with an unreadable configPath', () => {
    let w: World;
    beforeAll(async () => {
      w = await createWorld({
        config: { api: { gitleaks: { enabled: true, configPath: '/nonexistent/gitleaks.toml' } } },
      });
    });
    afterAll(async () => {
      await w?.stop();
    });

    it('blocks the push with a config error', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('a.txt', 'a\n', 'clean change');
      const r = await ws.push('origin', 'HEAD:main');

      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        'Failed to get gitleaks config: Unable to read file at the provided config path: /nonexistent/gitleaks.toml',
      );
      expect(r.out).toMatch(/\(rejected by GitProxy\)/);
      expect(step(await pushRecordFor(w, sha), 'gitleaks').error).toBe(true);
    });
  });

  describe.skipIf(hasGitleaks)('enabled but the binary is missing', () => {
    let w: World;
    beforeAll(async () => {
      w = await createWorld({
        config: {
          api: { gitleaks: { enabled: true } },
          privateOrganizations: ['acme'],
          commitConfig: { diff: { block: DIFF_BLOCK } },
        },
      });
    });
    afterAll(async () => {
      await w?.stop();
    });

    it('blocks the push with a spawn error after selecting the commits to scan', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('a.txt', 'a\n', 'clean change');
      const r = await ws.push('origin', 'HEAD:main');

      expect(r.code).not.toBe(0);
      expect(r.out).toContain('Failed to spawn gitleaks: spawn gitleaks ENOENT');
      const gl = step(await pushRecordFor(w, sha), 'gitleaks');
      expect(gl.error).toBe(true);
      expect(gl.logs!.join('\n')).toContain(
        `gitleaks - Scanning with gitleaks: git log --diff-merges=first-parent ${sha} --not --remotes=origin in `,
      );
    });

    it('reports a gitleaks failure and a diff violation together', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile('a.txt', 'blockedTestLiteral\n', 'literal');
      const r = await ws.push('origin', 'HEAD:main');

      expect(r.code).not.toBe(0);
      expect(r.out).toContain('The following 2 checks failed:');
      expect(r.out).toContain('1. Failed to spawn gitleaks: spawn gitleaks ENOENT');
      expect(r.out).toContain('2. Your push has been blocked.');
      expect(r.out).toContain('DETECTED: blockedTestLiteral');
    });

    it('diff provider rules are skipped for a private organisation but literals still apply', async () => {
      const ws = await w.clone('acme', 'widgets');
      const sha = await ws.commitFile('k.txt', `${AWS_KEY_A}\n`, 'provider-only secret');
      const r = await ws.push('origin', 'HEAD:main');
      expect(r.out).not.toContain(AWS_PROVIDER);
      expect(step(await pushRecordFor(w, sha), 'scanDiff').error).toBe(false);
    });

    const expectRangeResolved = async (w: World, ws: Workspace, ref: string) => {
      const tip = await ws.head();
      const r = await ws.push('origin', `HEAD:${ref}`);
      expect(r.out).not.toContain('Could not determine which commits to scan');
      expect(r.out).toContain('Failed to spawn gitleaks: spawn gitleaks ENOENT');
      const gl = step(await pushRecordFor(w, tip), 'gitleaks');
      expect(gl.logs!.join('\n')).toContain(
        `git log --diff-merges=first-parent ${tip} --not --remotes=origin in `,
      );
    };

    it('resolves the scan range for new commits on an existing non-default branch', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = freshName('feature');
      await ws.commitFile('f1.txt', '1\n', 'feature-1');
      await ws.commitFile('f2.txt', '2\n', 'feature-2');
      await seedUpstream(w, ws, `refs/heads/${branch}`);
      await ws.commitFile('f3.txt', `${GL_SECRET}\n`, 'feature-3');
      await ws.commitFile('f4.txt', '4\n', 'feature-4');
      await expectRangeResolved(w, ws, `refs/heads/${branch}`);
    });

    it('resolves the scan range for a new branch of several commits', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.commitFile('n1.txt', `${GL_SECRET}\n`, 'new-1');
      await ws.commitFile('n2.txt', '2\n', 'new-2');
      await ws.commitFile('n3.txt', '3\n', 'new-3');
      await expectRangeResolved(w, ws, `refs/heads/${freshName('new')}`);
    });

    it('resolves the scan range for a merge of a side branch', async () => {
      const ws = await w.clone('acme', 'widgets');
      const branch = freshName('merge-target');
      await seedUpstream(w, ws, `refs/heads/${branch}`);
      await ws.git('checkout', '-q', '-b', 'side');
      await ws.commitFile('side.txt', `${GL_SECRET}\n`, 'side-1');
      await ws.git('checkout', '-q', 'main');
      await ws.commitFile('mainline.txt', 'x\n', 'mainline');
      await ws.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
      await expectRangeResolved(w, ws, `refs/heads/${branch}`);
    });

    // A single root commit: an orphan branch of several commits fails earlier, in getDiff (see the
    // orphan test in the scanDiff block).
    it('resolves the scan range for an orphan branch', async () => {
      const ws = await w.clone('acme', 'widgets');
      await ws.git('checkout', '-q', '--orphan', 'fresh');
      await ws.commitFile('root.txt', `${GL_SECRET}\n`, 'orphan root');
      await expectRangeResolved(w, ws, `refs/heads/${freshName('orphan')}`);
    });
  });
});

describe.skipIf(!hasGitleaks)('gitleaks scanning with the real binary', () => {
  let w: World;
  let tomlDir: string;

  beforeAll(async () => {
    // Absolute path: gitleaks runs with the per-push checkout as its cwd.
    tomlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-gitleaks-'));
    const configPath = path.join(tomlDir, 'gitleaks.toml');
    fs.writeFileSync(
      configPath,
      `[[rules]]\nid = "${GL_RULE_ID}"\ndescription = "git-integration test secret"\nregex = '''GPTEST-SECRET-[0-9]{8}'''\n`,
    );
    w = await createWorld({
      config: { api: { gitleaks: { enabled: true, noColor: true, configPath } } },
      env:
        GITLEAKS && GITLEAKS !== 'gitleaks'
          ? {
              PATH: `${path.dirname(path.resolve(GITLEAKS))}${path.delimiter}${process.env.PATH}`,
            }
          : {},
    });
  });
  afterAll(async () => {
    await w?.stop();
    if (tomlDir) fs.rmSync(tomlDir, { recursive: true, force: true });
  });

  // The secret itself is redacted, so findings are identified by rule id and commit sha.
  const expectLeak = (out: string, commit: string) => {
    const o = stripAnsi(out);
    expect(o).toContain(GL_RULE_ID);
    expect(o).toContain(commit);
    expect(o).not.toContain('12345678'); // --redact
    expect(o).toMatch(/\(rejected by GitProxy\)/);
  };

  it('blocks a secret in a pushed commit and reports the rule and commit, redacted', async () => {
    const ws = await w.clone('acme', 'widgets');
    const main = w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
    const sha = await ws.commitFile('token.txt', `${GL_SECRET}\n`, 'secret');
    const r = await ws.push('origin', 'HEAD:main');
    expectLeak(r.out, sha);
    expect(step(await pushRecordFor(w, sha), 'gitleaks').error).toBe(true);
    expect(w.upstream.refSha('acme', 'widgets', 'refs/heads/main')).toBe(main);
  });

  it('lets a clean push through to review', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile('clean.txt', 'nothing secret\n', 'clean');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    expect(step(await w.getPush(id), 'gitleaks').logs).toContain('gitleaks - Succeeded.');
  });

  it('blocks a secret added in an earlier commit and deleted in a later commit of the same push', async () => {
    const ws = await w.clone('acme', 'widgets');
    const leaky = await ws.commitFile('token.txt', `${GL_SECRET}\n`, 'add secret');
    await ws.git('rm', '-q', 'token.txt');
    await ws.git('commit', '-q', '-m', 'delete secret');
    const r = await ws.push('origin', 'HEAD:main');
    expectLeak(r.out, leaky);
  });

  it('blocks a secret on a merged side branch', async () => {
    const ws = await w.clone('acme', 'widgets');
    const branch = freshName('feature');
    await seedUpstream(w, ws, `refs/heads/${branch}`);
    await ws.git('checkout', '-q', '-b', 'side');
    const leaky = await ws.commitFile('side.txt', `${GL_SECRET}\n`, 'side secret');
    await ws.git('checkout', '-q', 'main');
    await ws.commitFile('mainline.txt', 'x\n', 'mainline');
    await ws.git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
    expectLeak(r.out, leaky);
  });

  it('blocks a secret in new commits on an existing non-default branch', async () => {
    const ws = await w.clone('acme', 'widgets');
    const branch = freshName('feature');
    await ws.commitFile('f1.txt', '1\n', 'feature-1');
    await ws.commitFile('f2.txt', '2\n', 'feature-2');
    await seedUpstream(w, ws, `refs/heads/${branch}`);
    const leaky = await ws.commitFile('f3.txt', `${GL_SECRET}\n`, 'feature-3');
    await ws.commitFile('f4.txt', '4\n', 'feature-4');
    const r = await ws.push('origin', `HEAD:refs/heads/${branch}`);
    expectLeak(r.out, leaky);
  });

  it('blocks a secret in the first commit of a new branch', async () => {
    const ws = await w.clone('acme', 'widgets');
    const leaky = await ws.commitFile('n1.txt', `${GL_SECRET}\n`, 'new-1');
    await ws.commitFile('n2.txt', '2\n', 'new-2');
    await ws.commitFile('n3.txt', '3\n', 'new-3');
    const r = await ws.push('origin', `HEAD:refs/heads/${freshName('new')}`);
    expectLeak(r.out, leaky);
  });

  // A single root commit: an orphan branch of several commits is blocked earlier, by getDiff.
  it('blocks a secret in the root commit of an orphan branch', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.git('checkout', '-q', '--orphan', 'fresh');
    const leaky = await ws.commitFile('root.txt', `${GL_SECRET}\n`, 'orphan root');
    const r = await ws.push('origin', `HEAD:refs/heads/${freshName('orphan')}`);
    expectLeak(r.out, leaky);
  });

  it('scans commits that the upstream has only under a tag', async () => {
    const ws = await w.clone('acme', 'widgets');
    const tag = freshName('v-up');
    const leaky = await ws.commitFile('tagged.txt', `${GL_SECRET}\n`, 'tag-only secret');
    await ws.git('tag', '-a', tag, '-m', 'upstream-only tag');
    await ws.git('push', '-q', w.directRemote('acme', 'widgets'), `refs/tags/${tag}`);
    await ws.commitFile('on-top.txt', 'clean\n', 'clean on top of the tag');
    const r = await ws.push('origin', `HEAD:refs/heads/${freshName('from-tag')}`);
    expectLeak(r.out, leaky);
  });
});
