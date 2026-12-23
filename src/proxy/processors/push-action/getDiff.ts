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

import { Request } from 'express';
import { simpleGit } from 'simple-git';

import { Action, Step } from '../../actions';
import { EMPTY_COMMIT_HASH } from '../../constants';
import { getErrorMessage } from '../../../utils/errors';

const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('diff');

  try {
    const path = `${action.proxyGitPath}/${action.repoName}`;
    const git = simpleGit(path);
    // https://stackoverflow.com/questions/40883798/how-to-get-git-diff-of-the-first-commit
    let commitFrom = `4b825dc642cb6eb9a060e54bf8d69288fbee4904`;

    if (!action.commitData || action.commitData.length === 0) {
      step.error = true;
      step.log('No commitData found');
      step.setError('Your push has been blocked because no commit data was found.');
      action.addStep(step);
      return action;
    }

    if (action.commitFrom === EMPTY_COMMIT_HASH) {
      if (action.commitData[action.commitData.length - 1].parent !== EMPTY_COMMIT_HASH) {
        commitFrom = `${action.commitData[action.commitData.length - 1].parent}`;
      }
    } else {
      commitFrom = `${action.commitFrom}`;
    }

    step.log(`Executing "git diff ${commitFrom} ${action.commitTo}" in ${path}`);
    const revisionRange = `${commitFrom}..${action.commitTo}`;
    const diff = await git.diff([revisionRange]);
    action.setDiff(diff);
    step.log(`Generated diff (${Buffer.byteLength(diff, 'utf8')} bytes)`);
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(msg);
  } finally {
    action.addStep(step);
  }
  return action;
};

exec.displayName = 'getDiff.exec';

export { exec };
