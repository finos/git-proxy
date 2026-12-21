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

import { spawn } from 'child_process';
import { Request } from 'express';
import fs from 'fs';
import path from 'path';

import { Action, Step } from '../../actions';
import { getErrorMessage } from '../../../utils/errors';

const sanitizeInput = (_req: Request, action: Action): string => {
  return `${action.commitFrom} ${action.commitTo} ${action.branch} \n`;
};

const runHook = (
  file: string,
  input: string,
  cwd: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const hook = spawn(file, [], { cwd });
    let stdout = '';
    let stderr = '';
    hook.stdout.setEncoding('utf-8').on('data', (chunk) => (stdout += chunk));
    hook.stderr.setEncoding('utf-8').on('data', (chunk) => (stderr += chunk));
    // The hook may exit without reading its input
    hook.stdin.on('error', () => {});
    hook.stdin.end(input);
    // The error names the hook's path on the proxy, which the client shouldn't see
    hook.on('error', (error: NodeJS.ErrnoException) =>
      reject(new Error(`could not start the hook (${error.code ?? error.message})`)),
    );
    hook.on('close', (status) => resolve({ status, stdout, stderr }));
  });

const exec = async (
  req: Request,
  action: Action,
  hookFilePath: string = './hooks/pre-receive.sh',
): Promise<Action> => {
  const step = new Step('executeExternalPreReceiveHook');
  let stderrTrimmed = '';

  // Pre-receive hooks execute Unix shell scripts, which is not supported on Windows
  if (process.platform === 'win32') {
    step.log('Warning: Pre-receive hooks are not supported on Windows, skipping execution.');
    action.addStep(step);
    return action;
  }

  try {
    const resolvedPath = path.resolve(hookFilePath);
    const hookDir = path.dirname(resolvedPath);

    if (!fs.existsSync(hookDir) || !fs.existsSync(resolvedPath)) {
      step.log('Pre-receive hook not found, skipping execution.');
      action.addStep(step);
      return action;
    }

    const repoPath = `${action.proxyGitPath}/${action.repoName}`;

    step.log(`Executing pre-receive hook from: ${resolvedPath}`);

    const sanitizedInput = sanitizeInput(req, action);

    const { stdout, stderr, status } = await runHook(resolvedPath, sanitizedInput, repoPath);

    stderrTrimmed = stderr ? stderr.trim() : '';
    const stdoutTrimmed = stdout ? stdout.trim() : '';

    step.log(`Hook exited with status ${status}`);

    if (status === 0) {
      step.log('Push automatically approved by pre-receive hook.');
      action.addStep(step);
      action.setAutoApproval();
    } else if (status === 1) {
      step.log('Push automatically rejected by pre-receive hook.');
      action.addStep(step);
      action.setAutoRejection();
    } else if (status === 2) {
      step.log('Push requires manual approval.');
      action.addStep(step);
    } else {
      step.log(`Unexpected hook status: ${status}`);
      step.setError(stdoutTrimmed || 'Unknown pre-receive hook error.');
      action.addStep(step);
    }
    return action;
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    const stdErrSuffix = stderrTrimmed ? `\nHook stderr: ${stderrTrimmed}` : '';
    step.log('Push failed, pre-receive hook returned an error.');
    step.setError(`Hook execution error: ${msg}${stdErrSuffix}`);
    action.addStep(step);
    return action;
  }
};

exec.displayName = 'executeExternalPreReceiveHook.exec';
exec.isCollectible = true;

export { exec };
