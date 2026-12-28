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
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import os from 'os';
import path from 'path';
import * as fs from 'fs';
import { exec } from '../../src/proxy/processors/push-action/preReceive';
import { Action } from '../../src/proxy/actions';

// TODO: Replace with memfs to prevent test pollution issues
vi.mock('fs', { spy: true });

// Pre-receive hooks execute Unix shell scripts, which is not supported on Windows
describe.skipIf(process.platform === 'win32')('Pre-Receive Hook Execution', () => {
  let action: Action;
  let req: Request;

  beforeEach(() => {
    req = {} as Request;
    action = new Action('123', 'push', 'POST', 1234567890, 'test/repo.git');
    action.commitFrom = 'oldCommitHash';
    action.commitTo = 'newCommitHash';
    action.branch = 'feature-branch';
    action.proxyGitPath = 'test/preReceive/mock/repo';
    action.repoName = 'test-repo';
    action.setAutoApproval = vi.fn();
    action.setAutoRejection = vi.fn();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('should catch and handle unexpected errors', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/always-exit-0.sh');

    vi.mocked(fs.existsSync).mockImplementationOnce(() => {
      throw new Error('Unexpected FS error');
    });

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(true);
    expect(
      result.steps[0].logs.some((log: string) =>
        log.includes('Hook execution error: Unexpected FS error'),
      ),
    ).toBe(true);
    expect(action.setAutoApproval).not.toHaveBeenCalled();
    expect(action.setAutoRejection).not.toHaveBeenCalled();
  });

  it('should skip execution when hook file does not exist', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/missing-hook.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(false);
    expect(
      result.steps[0].logs.some((log: string) =>
        log.includes('Pre-receive hook not found, skipping execution.'),
      ),
    ).toBe(true);
    expect(action.setAutoApproval).not.toHaveBeenCalled();
    expect(action.setAutoRejection).not.toHaveBeenCalled();
  });

  it('should skip execution when hook directory does not exist', async () => {
    const scriptPath = path.resolve(__dirname, 'non-existent-directory/pre-receive.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(false);
    expect(
      result.steps[0].logs.some((log: string) =>
        log.includes('Pre-receive hook not found, skipping execution.'),
      ),
    ).toBe(true);
    expect(action.setAutoApproval).not.toHaveBeenCalled();
    expect(action.setAutoRejection).not.toHaveBeenCalled();
  });

  it('should approve push automatically when hook returns status 0', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/always-exit-0.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(false);
    expect(
      result.steps[0].logs.some((log: string) =>
        log.includes('Push automatically approved by pre-receive hook.'),
      ),
    ).toBe(true);
    expect(action.setAutoApproval).toHaveBeenCalledTimes(1);
    expect(action.setAutoRejection).not.toHaveBeenCalled();
  });

  it('should reject push automatically when hook returns status 1', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/always-exit-1.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(false);
    expect(
      result.steps[0].logs.some((log: string) =>
        log.includes('Push automatically rejected by pre-receive hook.'),
      ),
    ).toBe(true);
    expect(action.setAutoRejection).toHaveBeenCalledTimes(1);
    expect(action.setAutoApproval).not.toHaveBeenCalled();
  });

  it('should execute hook successfully and require manual approval', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/always-exit-2.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(false);
    expect(
      result.steps[0].logs.some((log: string) => log.includes('Push requires manual approval.')),
    ).toBe(true);
    expect(action.setAutoApproval).not.toHaveBeenCalled();
    expect(action.setAutoRejection).not.toHaveBeenCalled();
  });

  it('should handle unexpected hook status codes', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/always-exit-99.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].error).toBe(true);
    expect(
      result.steps[0].logs.some((log: string) => log.includes('Unexpected hook status: 99')),
    ).toBe(true);
    expect(
      result.steps[0].logs.some((log: string) => log.includes('Unknown pre-receive hook error.')),
    ).toBe(true);
    expect(action.setAutoApproval).not.toHaveBeenCalled();
    expect(action.setAutoRejection).not.toHaveBeenCalled();
  });

  it('should let other work run while the hook runs', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/sleep-then-exit-0.sh');
    let timerFired = false;
    setTimeout(() => (timerFired = true), 50);

    const result = await exec(req, action, scriptPath);

    expect(timerFired).toBe(true);
    expect(result.steps[0].error).toBe(false);
  });

  it('should approve push when the hook prints more than 1 MiB', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/large-output-exit-0.sh');

    const result = await exec(req, action, scriptPath);

    expect(result.steps[0].error).toBe(false);
    expect(action.setAutoApproval).toHaveBeenCalledTimes(1);
  });

  it('should fail and stop the hook with its children when it runs too long', async () => {
    const scriptPath = path.resolve(__dirname, 'pre-receive-hooks/never-exits.sh');
    const start = Date.now();

    const result = await exec(req, action, scriptPath, 200);

    // The hook's sleep holds stdout for 30 s, so finishing early means it was killed too
    expect(Date.now() - start).toBeLessThan(5000);
    expect(result.steps[0].error).toBe(true);
    expect(result.steps[0].errorMessage).toBe(
      'Hook execution error: the hook did not finish within 0.2s',
    );
    expect(action.setAutoApproval).not.toHaveBeenCalled();
  });

  it('should fail when the hook cannot be started', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-proxy-hook-'));
    const scriptPath = path.join(dir, 'pre-receive.sh');
    fs.writeFileSync(scriptPath, '#!/bin/bash\nexit 0\n', { mode: 0o644 });

    try {
      const result = await exec(req, action, scriptPath);

      expect(result.steps[0].error).toBe(true);
      expect(result.steps[0].errorMessage).toBe(
        'Hook execution error: could not start the hook (EACCES)',
      );
      expect(action.setAutoApproval).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
