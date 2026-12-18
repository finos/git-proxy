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

import fs from 'fs';
import path from 'path';
import { Action, PushType, Step } from '../../actions';
import { EMPTY_COMMIT_HASH } from '../../constants';
import { Request } from 'express';
import { getErrorMessage } from '../../../utils/errors';
import { runGit } from './git-operations';

const gitLines = async (
  cwd: string,
  args: string[],
  input?: Buffer | string,
): Promise<string[]> => {
  // A pushed refs/replace/* ref must not change what git reports
  const result = await runGit(args, { cwd, input, env: { GIT_NO_REPLACE_OBJECTS: '1' } });
  if (result.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.toString().split('\n').filter(Boolean);
};

const commitsInPack = async (repoPath: string, idxFile: string): Promise<string[]> => {
  const idx = await fs.promises.readFile(path.join(repoPath, '.git', 'objects', 'pack', idxFile));
  const ids = (await gitLines(repoPath, ['show-index'], idx)).map((line) => line.split(' ')[1]);
  if (ids.length === 0) return [];
  const objects = await gitLines(
    repoPath,
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    `${ids.join('\n')}\n`,
  );
  return objects.filter((line) => line.startsWith('commit ')).map((line) => line.split(' ')[1]);
};

const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('checkHiddenCommits');

  try {
    const repoPath = `${action.proxyGitPath}/${action.repoName}`;

    const oldOid = action.commitFrom;
    const newOid = action.commitTo;
    if (!oldOid || !newOid) {
      throw new Error('Both action.commitFrom and action.commitTo must be defined');
    }

    const isTagPush = action.actionType === PushType.TAG;

    if (isTagPush && !action.newIdxFiles?.length) {
      const packMeta = action.steps.find((s) => s.stepName === 'parsePackFile')?.content?.meta;
      const onlyTagObjects = packMeta?.entries === (action.tagData?.length ?? 0);
      if (!onlyTagObjects) {
        step.setError(
          'Unable to verify the pushed pack. Push the commits on a branch first, then push the tag.',
        );
        action.error = true;
        return action;
      }
    }

    // build packCommits set
    const packCommits = new Set<string>();
    for (const idxFile of action.newIdxFiles || []) {
      (await commitsInPack(repoPath, idxFile)).forEach((sha) => packCommits.add(sha));
    }
    step.log(`Total commits in the pack: ${packCommits.size}`);

    // build introducedCommits set (rev-list fails without commits, e.g. on a branch deletion)
    const revRange = oldOid === EMPTY_COMMIT_HASH || isTagPush ? newOid : `${oldOid}..${newOid}`;
    const introducedCommits = new Set(
      packCommits.size ? await gitLines(repoPath, ['rev-list', revRange]) : [],
    );

    // The parent commit (commitFrom) is already present on the remote by
    // definition, so it is never a "hidden" commit even when it appears in the
    // pushed pack. In practice `git receive-pack` can write the already-present
    // base into its own pack, which writePack then records in newIdxFiles; that
    // base is not part of the exclusive commitFrom..commitTo range and would
    // otherwise be flagged as unreferenced. Only the parent is exempted here, so
    // a genuinely hidden commit (one built on an unapproved base) is still detected.
    if (oldOid !== EMPTY_COMMIT_HASH) {
      introducedCommits.add(oldOid);
    }
    step.log(`Total introduced commits: ${introducedCommits.size}`);

    // subset check
    const isSubset = [...packCommits].every((sha) => introducedCommits.has(sha));
    if (!isSubset) {
      // build detailed lists
      const [referenced, unreferenced] = [...packCommits].reduce<[string[], string[]]>(
        ([ref, unref], sha) =>
          introducedCommits.has(sha) ? [[...ref, sha], unref] : [ref, [...unref, sha]],
        [[], []],
      );

      step.log(`Referenced commits: ${referenced.length}`);
      step.log(`Unreferenced commits: ${unreferenced.length}`);

      step.setError(
        `Unreferenced commits in pack (${unreferenced.length}): ${unreferenced.join(', ')}.\n` +
          `This usually happens when a branch was made from a commit that hasn't been approved and pushed to the remote.\n` +
          `Please rebase the branch and push again.`,
      );
      action.error = true;
      step.setContent(`Referenced: ${referenced.length}, Unreferenced: ${unreferenced.length}`);
    } else {
      // all good, no logging of individual SHAs needed
      step.log('All pack commits are referenced in the introduced range.');
      step.setContent(`All ${packCommits.size} pack commits are within introduced commits.`);
    }
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(msg);
    throw error;
  } finally {
    action.addStep(step);
  }

  return action;
};

exec.displayName = 'checkHiddenCommits.exec';
export { exec };
