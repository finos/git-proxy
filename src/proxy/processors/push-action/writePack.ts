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
import fs from 'fs';
import path from 'path';

import { Action, Step } from '../../actions';
import { getErrorMessage } from '../../../utils/errors';
import { parsePacketBuffers } from '../pktLineParser';
import { SidebandBand } from '../../sideband';
import { runGit } from './git-operations';

/** The text after "unpack " in receive-pack's report (undefined without one), and git's messages */
export const readUnpackStatus = (output: Buffer): { status?: string; messages: string } => {
  const [packets] = parsePacketBuffers(output);
  const sideband =
    packets.length > 0 && packets[0][0] >= SidebandBand.Data && packets[0][0] <= SidebandBand.Error;
  // Band 1 carries the report, maybe split; bands 2 and 3 carry messages
  const payloads = (isReport: boolean) =>
    Buffer.concat(
      packets.filter((p) => (p[0] === SidebandBand.Data) === isReport).map((p) => p.subarray(1)),
    );
  // Stay in bytes: decoding a ref name that isn't UTF-8 would change the packet lengths
  const report = sideband ? parsePacketBuffers(payloads(true))[0] : packets;
  const messages = sideband ? payloads(false).toString() : '';
  const unpack = report
    .map((line) => line.toString().trim())
    .find((line) => line.startsWith('unpack '));
  return { status: unpack?.slice('unpack '.length), messages: messages.trim() };
};

const exec = async (req: Request, action: Action) => {
  const step = new Step('writePack');
  try {
    if (!action.proxyGitPath || !action.repoName) {
      throw new Error('proxyGitPath and repoName must be defined');
    }
    const repoPath = path.join(action.proxyGitPath, action.repoName);

    const packDir = path.join(repoPath, '.git', 'objects', 'pack');
    const idxFiles = async () =>
      (await fs.promises.readdir(packDir)).filter((f) => f.endsWith('.idx'));

    const config = await runGit(['config', 'receive.unpackLimit', '0'], { cwd: repoPath });
    if (config.status !== 0) {
      throw new Error(`git config failed: ${config.stderr.trim()}`);
    }
    const before = new Set(await idxFiles());
    // Auto maintenance could repack the clone and drop the pack checkHiddenCommits reads
    const received = await runGit(
      ['-c', 'receive.autogc=false', 'receive-pack', '--stateless-rpc', action.repoName],
      { cwd: action.proxyGitPath, input: req.body },
    );
    const { status, messages } = readUnpackStatus(received.stdout);
    if (received.status !== 0) {
      throw new Error(`git receive-pack failed: ${received.stderr.trim() || messages}`);
    }
    if (status === undefined) {
      throw new Error('git did not report whether it stored the pushed objects');
    }
    // A ref git didn't move ("ng") is fine: only the objects are needed
    if (status !== 'ok') {
      throw new Error(
        `git could not store the pushed objects: ${status}${messages ? ` (${messages})` : ''}`,
      );
    }
    const newIdxFiles = [...new Set((await idxFiles()).filter((f) => !before.has(f)))];
    action.newIdxFiles = newIdxFiles;
    step.log(`new idx files: ${newIdxFiles}`);
  } catch (error: unknown) {
    const msg = getErrorMessage(error);
    step.setError(msg);
  } finally {
    action.addStep(step);
  }
  return action;
};

exec.displayName = 'writePack.exec';

export { exec };
