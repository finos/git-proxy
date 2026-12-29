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

import { spawn } from 'node:child_process';
import { PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import { Request } from 'express';

import { Action, Step } from '../../actions';
import { getAPIs } from '../../../config';
import { handleErrorAndLogInStep } from '../../../utils/errors';
import { checkGitVersion } from './git-operations';
const EXIT_CODE = 99;

function runCommand(
  cwd: string,
  command: string,
  args: readonly string[] = [],
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    // No shell. With shell:true Node hands the whole command line to the
    // platform shell, and cmd.exe neither treats ' as a quote nor leaves ^
    // alone, so any argument carrying a space or a git ^ arrives corrupted.
    // GIT_NO_REPLACE_OBJECTS: a pushed refs/replace/* ref must not hide a commit, neither
    // from our git nor from the git that gitleaks runs.
    const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };
    const child = spawn(command, args, { cwd, env });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      stdout += data?.toString() ?? '';
    });

    child.stderr.on('data', (data) => {
      stderr += data?.toString() ?? '';
    });

    child.on('close', (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });

    child.on('error', (err) => {
      reject(err);
    });
  });
}

type ConfigOptions = {
  enabled: boolean;
  ignoreGitleaksAllow: boolean;
  noColor: boolean;
  configPath: string | undefined;
};

const DEFAULT_CONFIG: ConfigOptions = {
  // adding gitleaks into main git-proxy for now as default off
  // in the future will likely be moved to a plugin where it'll be default on
  enabled: false,
  ignoreGitleaksAllow: true,
  noColor: false,
  configPath: undefined,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

async function fileIsReadable(path: PathLike): Promise<boolean> {
  try {
    if (!(await fs.stat(path)).isFile()) {
      return false;
    }
    await fs.access(path, fs.constants.R_OK);
    return true;
  } catch (error: unknown) {
    return false;
  }
}

const getPluginConfig = async (): Promise<ConfigOptions> => {
  const userConfig = getAPIs();
  if (typeof userConfig !== 'object') {
    return DEFAULT_CONFIG;
  }
  if (!Object.hasOwn(userConfig, 'gitleaks')) {
    return DEFAULT_CONFIG;
  }
  const gitleaksConfig = userConfig.gitleaks;
  if (!isRecord(gitleaksConfig)) {
    return DEFAULT_CONFIG;
  }

  let configPath: string | undefined = undefined;
  if (gitleaksConfig.enabled === true && typeof gitleaksConfig.configPath === 'string') {
    const userConfigPath = gitleaksConfig.configPath.trim();
    if (userConfigPath.length > 0 && (await fileIsReadable(userConfigPath))) {
      configPath = userConfigPath;
    } else {
      throw new Error(`Unable to read file at the provided config path: ${userConfigPath}`);
    }
  }

  // TODO: integrate zod
  return {
    enabled:
      typeof gitleaksConfig.enabled === 'boolean' ? gitleaksConfig.enabled : DEFAULT_CONFIG.enabled,
    ignoreGitleaksAllow:
      typeof gitleaksConfig.ignoreGitleaksAllow === 'boolean'
        ? gitleaksConfig.ignoreGitleaksAllow
        : DEFAULT_CONFIG.ignoreGitleaksAllow,
    noColor:
      typeof gitleaksConfig.noColor === 'boolean' ? gitleaksConfig.noColor : DEFAULT_CONFIG.noColor,
    configPath,
  };
};

/**
 * `git log` options that select every commit this push adds to the remote.
 *
 * Does not use action.commitFrom: for a new branch it is derived from the pack order,
 * which the client controls, so it can be one of the pushed commits.
 */
const getLogOptions = ({ commitTo, branch }: Action): string[] => [
  // without --first-parent, so that the commits of merged side branches are scanned too
  '--diff-merges=first-parent',
  `${commitTo}`,
  '--not',
  // writePack updates the pushed ref, so only exclude refs that this push cannot have moved
  branch?.startsWith('refs/heads/') ? '--remotes=origin' : '--branches',
];

const exec = async (_req: Request, action: Action): Promise<Action> => {
  const step = new Step('gitleaks');

  let config: ConfigOptions;
  try {
    config = await getPluginConfig();
  } catch (error: unknown) {
    handleErrorAndLogInStep(step, error, 'Failed to get gitleaks config');
    action.addStep(step);
    return action;
  }

  if (!config.enabled) {
    step.log('Gitleaks is disabled, skipping.');
    action.addStep(step);
    return action;
  }

  try {
    await checkGitVersion('Gitleaks');
  } catch (error: unknown) {
    handleErrorAndLogInStep(step, error);
    action.addStep(step);
    return action;
  }

  const workingDir = `${action.proxyGitPath}/${action.repoName}`;
  const logOptions = getLogOptions(action);
  step.log(`Scanning with gitleaks: git log ${logOptions.join(' ')} in ${workingDir}`);

  try {
    // gitleaks exits with 0 when its git log fails, so check that git accepts the options first
    const gitLog = await runCommand(workingDir, 'git', ['log', ...logOptions, '-s', '--format=%H']);
    if (gitLog.exitCode !== 0) {
      step.log(`git log failed: ${gitLog.stderr}`);
      step.setError('Could not determine which commits to scan, please contact an administrator.');
      action.addStep(step);
      return action;
    }

    const gitleaksArgs = [
      `--exit-code=${EXIT_CODE}`,
      '--platform=none',
      config.configPath ? `--config=${config.configPath}` : undefined, // allow for custom config
      config.ignoreGitleaksAllow ? '--ignore-gitleaks-allow' : undefined, // force scanning for security
      '--no-banner', // reduce git-proxy error output
      config.noColor ? '--no-color' : undefined, // colour output should appear properly in the console
      '--redact', // avoid printing the contents
      '--verbose',
      'git',
      `--log-opts=${logOptions.join(' ')}`,
    ].filter((v) => typeof v === 'string');
    const gitleaks = await runCommand(workingDir, 'gitleaks', gitleaksArgs);

    if (gitleaks.exitCode !== 0) {
      // any failure
      if (gitleaks.exitCode !== EXIT_CODE) {
        step.setError('Failed to run gitleaks, please contact an administrator.');
      } else {
        // exit code matched our gitleaks findings exit code
        // newline prefix to avoid tab indent at the start
        step.setError('\n' + gitleaks.stdout + gitleaks.stderr);
      }
    } else {
      step.log('Succeeded.');
      step.log(`Gitleaks output: ${gitleaks.stderr}`);
    }
  } catch (error: unknown) {
    handleErrorAndLogInStep(step, error, 'Failed to spawn gitleaks');
  }

  action.addStep(step);
  return action;
};

exec.displayName = 'gitleaks.exec';
exec.isCollectible = true;

export { exec };
