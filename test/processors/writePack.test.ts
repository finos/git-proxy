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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { Request } from 'express';

import { Action } from '../../src/proxy/actions';
import { EMPTY_COMMIT_HASH } from '../../src/proxy/constants';
import { exec, readUnpackStatus } from '../../src/proxy/processors/push-action/writePack';
import { encodeSidebandChunk, SidebandBand } from '../../src/proxy/sideband';
import * as gitOps from '../../src/proxy/processors/push-action/git-operations';
import { createPushFixture, FLUSH, pktLine, PushFixture, pushRequest } from './pushFixture';

vi.mock('../../src/proxy/processors/push-action/git-operations', async (importOriginal) => {
  const original = await importOriginal<typeof gitOps>();
  return { ...original, runGit: vi.fn(original.runGit) };
});

const runGitMock = vi.mocked(gitOps.runGit);

describe('readUnpackStatus', () => {
  it('reads a report sent without side-band', () => {
    const output = Buffer.concat([pktLine('unpack ok\n'), pktLine('ok refs/heads/main\n'), FLUSH]);

    expect(readUnpackStatus(output)).toEqual({ status: 'ok', messages: '' });
  });

  it('reads a report sent on side-band, whatever happened to the refs', () => {
    const report = Buffer.concat([
      pktLine('unpack ok\n'),
      pktLine('ng refs/heads/main branch is currently checked out\n'),
      FLUSH,
    ]);
    const output = Buffer.concat([
      encodeSidebandChunk(SidebandBand.Progress, 'error: refusing to update checked out branch\n'),
      encodeSidebandChunk(SidebandBand.Data, report),
      FLUSH,
    ]);

    expect(readUnpackStatus(output).status).toBe('ok');
  });

  it('joins a report split across side-band packets', () => {
    const report = Buffer.concat([pktLine('unpack ok\n'), FLUSH]);
    const output = Buffer.concat([
      encodeSidebandChunk(SidebandBand.Data, report.subarray(0, 5)),
      encodeSidebandChunk(SidebandBand.Data, report.subarray(5)),
      FLUSH,
    ]);

    expect(readUnpackStatus(output).status).toBe('ok');
  });

  it('reads a report whose ref name is not UTF-8', () => {
    const report = Buffer.concat([
      pktLine('unpack ok\n'),
      pktLine(Buffer.from('ok refs/heads/feat/caf\xe9\n', 'latin1')),
      FLUSH,
    ]);
    const output = Buffer.concat([encodeSidebandChunk(SidebandBand.Data, report), FLUSH]);

    expect(readUnpackStatus(output).status).toBe('ok');
  });

  it('returns the failure with the messages git sent alongside it', () => {
    const report = Buffer.concat([
      pktLine('unpack index-pack abnormal exit\n'),
      pktLine('ng refs/heads/main unpacker error\n'),
      FLUSH,
    ]);
    const output = Buffer.concat([
      encodeSidebandChunk(SidebandBand.Progress, 'fatal: early EOF\n'),
      encodeSidebandChunk(SidebandBand.Data, report),
      FLUSH,
    ]);

    expect(readUnpackStatus(output)).toEqual({
      status: 'index-pack abnormal exit',
      messages: 'fatal: early EOF',
    });
  });

  it('returns no status without a report', () => {
    expect(readUnpackStatus(Buffer.alloc(0)).status).toBeUndefined();
  });

  it('throws on a malformed report', () => {
    expect(() => readUnpackStatus(Buffer.from('004gunpack ok\n'))).toThrow(
      'Invalid packet line length 004g',
    );
  });
});

describe('writePack', () => {
  let fixture: PushFixture;
  let base: string;

  beforeEach(() => {
    fixture = createPushFixture(3);
    base = fixture.git(fixture.client, 'rev-parse', 'HEAD');
    runGitMock.mockClear();
  });

  afterEach(() => fixture.cleanup());

  const writePack = (body: Buffer) => {
    const action = new Action('1', 'push', 'POST', 1, 'https://github.com/finos/git-proxy.git');
    action.proxyGitPath = fixture.proxyGitPath;
    action.repoName = fixture.repoName;
    return exec({ body } as Request, action);
  };

  const pushOnMain = (sideband?: boolean) => {
    const tip = fixture.commit('pushed');
    const body = pushRequest(fixture, {
      ref: 'refs/heads/main',
      from: base,
      to: tip,
      revs: [tip, `^${base}`],
      sideband,
    });
    return { tip, body };
  };

  it.each([true, false])(
    'stores the pushed objects in a new pack (side-band: %s)',
    async (sideband) => {
      const { tip, body } = pushOnMain(sideband);

      const action = await writePack(body);

      expect(action.steps[0].error).toBe(false);
      expect(action.newIdxFiles).toHaveLength(1);
      expect(fixture.git(fixture.repo, 'cat-file', '-t', tip)).toBe('commit');
      // The clone refuses to move its checked-out branch, which is fine
      expect(fixture.git(fixture.repo, 'rev-parse', 'main')).toBe(base);
    },
  );

  it('accepts a tag whose commit is not in the shallow clone, without storing it', async () => {
    fixture.git(fixture.client, 'tag', '-a', 'v1', '-m', 'v1', 'HEAD~2');
    const tag = fixture.git(fixture.client, 'rev-parse', 'v1');
    const body = pushRequest(fixture, {
      ref: 'refs/tags/v1',
      from: EMPTY_COMMIT_HASH,
      to: tag,
      revs: [tag, `^${base}`],
    });

    const action = await writePack(body);

    expect(action.steps[0].error).toBe(false);
    expect(action.newIdxFiles).toEqual([]);
  });

  it('stops the push when git cannot unpack the pushed objects', async () => {
    const { body } = pushOnMain();

    const action = await writePack(body.subarray(0, body.length - 20));

    expect(action.steps[0].error).toBe(true);
    expect(action.steps[0].errorMessage).toMatch(/^git could not store the pushed objects: \S/);
  });

  it('stops the push when git does not report the unpack status', async () => {
    const tip = fixture.commit('pushed');
    const body = pushRequest(fixture, {
      ref: 'refs/heads/main',
      from: base,
      to: tip,
      revs: [tip, `^${base}`],
      reportStatus: false,
    });

    const action = await writePack(body);

    expect(action.steps[0].error).toBe(true);
    expect(action.steps[0].errorMessage).toBe(
      'git did not report whether it stored the pushed objects',
    );
  });

  it('turns off the auto maintenance that could repack the pushed pack away', async () => {
    const action = await writePack(pushOnMain().body);

    expect(action.steps[0].error).toBe(false);
    expect(runGitMock).toHaveBeenCalledWith(
      ['-c', 'receive.autogc=false', 'receive-pack', '--stateless-rpc', fixture.repoName],
      expect.anything(),
    );
  });

  it('stops the push when receive-pack fails', async () => {
    const action = await writePack(Buffer.from('not a git request'));

    expect(action.steps[0].error).toBe(true);
    expect(action.steps[0].errorMessage).toMatch(/^git receive-pack failed: \S/);
  });

  it('stops the push when git config fails', async () => {
    fs.appendFileSync(path.join(fixture.repo, '.git', 'config'), '[broken\n');

    const action = await writePack(pushOnMain().body);

    expect(action.steps[0].error).toBe(true);
    expect(action.steps[0].errorMessage).toMatch(/^git config failed: \S/);
  });

  it('should have the correct displayName', () => {
    expect(exec.displayName).toBe('writePack.exec');
  });
});
