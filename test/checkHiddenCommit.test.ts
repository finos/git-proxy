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

import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { Request } from 'express';

import { exec as checkHidden } from '../src/proxy/processors/push-action/checkHiddenCommits';
import { exec as writePack } from '../src/proxy/processors/push-action/writePack';
import * as gitOps from '../src/proxy/processors/push-action/git-operations';
import { Action, PushType, Step } from '../src/proxy/actions';
import { TagData } from '../src/types/models';
import { EMPTY_COMMIT_HASH } from '../src/proxy/constants';
import { createPushFixture, PushFixture, pushRequest } from './processors/pushFixture';

vi.mock('../src/proxy/processors/push-action/git-operations', async (importOriginal) => {
  const original = await importOriginal<typeof gitOps>();
  return {
    ...original,
    gitLines: vi.fn(original.gitLines),
    commitsInPack: vi.fn(original.commitsInPack),
  };
});

const gitLinesMock = vi.mocked(gitOps.gitLines);
const commitsInPackMock = vi.mocked(gitOps.commitsInPack);

const hiddenStep = (action: Action) =>
  action.steps.find((s) => s.stepName === 'checkHiddenCommits')!;

const revLists = () =>
  gitLinesMock.mock.calls.map(([, args]) => args).filter((args) => args[0] === 'rev-list');

describe('checkHiddenCommits.exec', () => {
  let fixture: PushFixture;
  let base: string;

  beforeEach(() => {
    gitLinesMock.mockClear();
    fixture = createPushFixture(3);
    base = fixture.git(fixture.client, 'rev-parse', 'HEAD');
  });

  afterEach(() => fixture.cleanup());

  const newAction = (from: string, to: string, type = PushType.BRANCH) => {
    const action = new Action('1', 'push', 'POST', 1, 'https://github.com/finos/git-proxy.git');
    action.proxyGitPath = fixture.proxyGitPath;
    action.repoName = fixture.repoName;
    action.commitFrom = from;
    action.commitTo = to;
    action.actionType = type;
    return action;
  };

  const check = async (
    push: { ref: string; from: string; to: string; revs: string[] },
    type = PushType.BRANCH,
  ) => {
    const action = newAction(push.from, push.to, type);
    if (type === PushType.BRANCH) action.branch = push.ref;
    await writePack({ body: pushRequest(fixture, push) } as Request, action);
    expect(action.newIdxFiles).toHaveLength(1);
    await checkHidden({} as Request, action);
    return action;
  };

  const pushOnMain = () => {
    fixture.commit('one');
    fixture.commit('two');
    const tip = fixture.commit('three');
    return { ref: 'refs/heads/main', from: base, to: tip, revs: [tip, `^${base}`] };
  };

  it('accepts the commits of a branch push', async () => {
    const action = await check(pushOnMain());

    expect(action.error).toBe(false);
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total commits in the pack: 3');
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total introduced commits: 4');
    expect(hiddenStep(action).logs).toContain(
      'checkHiddenCommits - All pack commits are referenced in the introduced range.',
    );
  });

  it('accepts a new branch', async () => {
    fixture.git(fixture.client, 'checkout', '-q', '-b', 'feature');
    const tip = fixture.commit('feature');

    const action = await check({
      ref: 'refs/heads/feature',
      from: EMPTY_COMMIT_HASH,
      to: tip,
      revs: [tip, `^${base}`],
    });

    expect(action.error).toBe(false);
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total commits in the pack: 1');
  });

  it('accepts a new branch whose first commit has no parent', async () => {
    fixture.git(fixture.client, 'checkout', '-q', '--orphan', 'orphan');
    const tip = fixture.commit('orphan');

    const action = await check({
      ref: 'refs/heads/orphan',
      from: EMPTY_COMMIT_HASH,
      to: tip,
      revs: [tip],
    });

    expect(action.error).toBe(false);
    expect(revLists()).toEqual([['rev-list', tip, '--not', '--remotes=origin']]);
  });

  it('accepts a pack that also carries the parent commit', async () => {
    const tip = fixture.commit('next');

    const action = await check({
      ref: 'refs/heads/main',
      from: base,
      to: tip,
      revs: [tip, base, `^${base}~1`],
    });

    expect(action.error).toBe(false);
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total commits in the pack: 2');
  });

  it('accepts an annotated tag pushed with its commit', async () => {
    const tip = fixture.commit('release');
    fixture.git(fixture.client, 'tag', '-a', 'v2', '-m', 'v2', tip);
    const tag = fixture.git(fixture.client, 'rev-parse', 'v2');

    const action = await check(
      { ref: 'refs/tags/v2', from: EMPTY_COMMIT_HASH, to: tag, revs: [tag, `^${base}`] },
      PushType.TAG,
    );

    expect(action.error).toBe(false);
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total commits in the pack: 1');
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total introduced commits: 1');
    expect(revLists()).toEqual([['rev-list', tag, '--not', '--branches']]);
  });

  it('checks the whole history when a tag also carries commits the remote has', async () => {
    const tip = fixture.commit('release');
    fixture.git(fixture.client, 'tag', '-a', 'v2', '-m', 'v2', tip);
    const tag = fixture.git(fixture.client, 'rev-parse', 'v2');

    const action = await check(
      { ref: 'refs/tags/v2', from: EMPTY_COMMIT_HASH, to: tag, revs: [tag, `^${base}~1`] },
      PushType.TAG,
    );

    expect(action.error).toBe(false);
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total commits in the pack: 2');
    expect(revLists()).toEqual([
      ['rev-list', tag, '--not', '--branches'],
      ['rev-list', tag],
    ]);
  });

  it('blocks a pack commit outside the history of a tag', async () => {
    fixture.git(fixture.client, 'checkout', '-q', '-b', 'other');
    const other = fixture.commit('other');
    fixture.git(fixture.client, 'checkout', '-q', 'main');
    const tip = fixture.commit('release');
    fixture.git(fixture.client, 'tag', '-a', 'v2', '-m', 'v2', tip);
    const tag = fixture.git(fixture.client, 'rev-parse', 'v2');

    const action = await check(
      { ref: 'refs/tags/v2', from: EMPTY_COMMIT_HASH, to: tag, revs: [tag, other, `^${base}`] },
      PushType.TAG,
    );

    expect(action.error).toBe(true);
    expect(hiddenStep(action).errorMessage).toContain(
      `Unreferenced commits in pack (1): ${other}.`,
    );
    expect(revLists()).toEqual([
      ['rev-list', tag, '--not', '--branches'],
      ['rev-list', tag],
    ]);
  });

  it('checks every commit when git lists more than 1 MiB of them', async () => {
    const tip = fixture.commits(30000);

    const action = await check({
      ref: 'refs/heads/main',
      from: base,
      to: tip,
      revs: [tip, `^${base}`],
    });

    expect(action.error).toBe(false);
    expect(hiddenStep(action).logs).toContain(
      'checkHiddenCommits - Total commits in the pack: 30000',
    );
  }, 60000);

  it('blocks a pack commit outside the pushed range', async () => {
    fixture.git(fixture.client, 'checkout', '-q', '-b', 'other');
    const other = fixture.commit('other');
    fixture.git(fixture.client, 'checkout', '-q', 'main');
    const tip = fixture.commit('next');

    const action = await check({
      ref: 'refs/heads/main',
      from: base,
      to: tip,
      revs: [tip, other, `^${base}`],
    });

    expect(action.error).toBe(true);
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Referenced commits: 1');
    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Unreferenced commits: 1');
    expect(hiddenStep(action).errorMessage).toBe(
      `Unreferenced commits in pack (1): ${other}.\n` +
        `This usually happens when a branch was made from a commit that hasn't been approved and pushed to the remote.\n` +
        `Please rebase the branch and push again.`,
    );
  });

  it('blocks the push when git cannot list the pushed range', async () => {
    const push = pushOnMain();
    const action = newAction('f'.repeat(40), push.to);
    await writePack({ body: pushRequest(fixture, push) } as Request, action);

    await expect(checkHidden({} as Request, action)).rejects.toThrow(/git rev-list failed/);

    expect(hiddenStep(action).error).toBe(true);
  });

  it('blocks the push when git cannot read the pack', async () => {
    const packDir = path.join(fixture.repo, '.git', 'objects', 'pack');
    fs.writeFileSync(path.join(packDir, 'pack-broken.idx'), 'not an index');
    const action = newAction(base, base);
    action.newIdxFiles = ['pack-broken.idx'];

    await expect(checkHidden({} as Request, action)).rejects.toThrow(/git show-index failed/);

    expect(hiddenStep(action).error).toBe(true);
  });

  it('throws if commitFrom or commitTo is missing', async () => {
    const action = newAction(base, base);
    delete action.commitFrom;

    await expect(checkHidden({} as Request, action)).rejects.toThrow(
      /Both action.commitFrom and action.commitTo must be defined/,
    );
  });
});

describe('checkHiddenCommits.exec - tag pushes whose pack could not be indexed', () => {
  const TAG_OID = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const PEELED_COMMIT = 'ffffffffffffffffffffffffffffffffffffffff';
  let action: Action;

  const addParsePackStep = (entries: number) => {
    const parseStep = new Step('parsePackFile');
    parseStep.content = { meta: { sig: 'PACK', version: 2, entries } };
    action.addStep(parseStep);
  };

  beforeEach(() => {
    gitLinesMock.mockClear();
    commitsInPackMock.mockClear();
    action = new Action('some-id', 'push', 'POST', Date.now(), 'repo.git');
    action.proxyGitPath = '/fake';
    action.commitFrom = EMPTY_COMMIT_HASH;
    action.commitTo = TAG_OID;
    action.actionType = PushType.TAG;
    action.newIdxFiles = [];
    action.tagData = [{ object: PEELED_COMMIT } as TagData];
  });

  it('fails when the pack carries more than tag objects', async () => {
    addParsePackStep(4);

    await checkHidden({} as Request, action);

    expect(hiddenStep(action).error).toBe(true);
    expect(hiddenStep(action).errorMessage).toBe(
      'Unable to verify the pushed pack. Push the commits on a branch first, then push the tag.',
    );
    expect(action.error).toBe(true);
    expect(gitLinesMock).not.toHaveBeenCalled();
    expect(commitsInPackMock).not.toHaveBeenCalled();
  });

  it('fails when the pack metadata is unavailable', async () => {
    await checkHidden({} as Request, action);

    expect(action.error).toBe(true);
    expect(gitLinesMock).not.toHaveBeenCalled();
    expect(commitsInPackMock).not.toHaveBeenCalled();
  });

  it('allows a pack holding only the tag object', async () => {
    addParsePackStep(1);

    await checkHidden({} as Request, action);

    expect(hiddenStep(action).logs).toContain('checkHiddenCommits - Total commits in the pack: 0');
    expect(action.error).toBe(false);
    expect(gitLinesMock).not.toHaveBeenCalled();
    expect(commitsInPackMock).not.toHaveBeenCalled();
  });
});
