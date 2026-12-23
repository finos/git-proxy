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

import { Action, PushType, Step } from '../../actions';
import { EMPTY_COMMIT_HASH } from '../../constants';
import { Request } from 'express';
import { getErrorMessage } from '../../../utils/errors';
import { commitsInPack, gitLines, knownRefs } from './git-operations';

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
    const revList = async (...revs: string[]) =>
      new Set(packCommits.size ? await gitLines(repoPath, ['rev-list', ...revs]) : []);
    // Tags, and branches whose first commit has no parent, have no base to stop at
    const noBase = oldOid === EMPTY_COMMIT_HASH || isTagPush;
    let introducedCommits = noBase
      ? await revList(newOid, '--not', knownRefs(action.branch))
      : await revList(`${oldOid}..${newOid}`);
    if (noBase && ![...packCommits].every((sha) => introducedCommits.has(sha))) {
      // A client that hasn't fetched may also send commits the remote already has
      step.log('Not every pack commit is new, checking the whole history.');
      introducedCommits = await revList(newOid);
    }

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
