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
import { Request } from 'express';

import { Action, Step } from '../../src/proxy/actions';

vi.mock('../../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config')>();
  return {
    ...actual,
    getAPIs: vi.fn(),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    default: {
      stat: vi.fn(),
      access: vi.fn(),
      constants: { R_OK: 0 },
    },
    stat: vi.fn(),
    access: vi.fn(),
    constants: { R_OK: 0 },
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(),
  };
});

vi.mock('../../src/proxy/processors/push-action/git-operations', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/proxy/processors/push-action/git-operations')>();
  return {
    ...actual,
    checkGitVersion: vi.fn(),
  };
});

describe('gitleaks', () => {
  describe('exec', () => {
    let exec: typeof import('../../src/proxy/processors/push-action/gitleaks').exec;
    let action: Action;
    let req: Request;
    let stepSpy: ReturnType<typeof vi.spyOn>;
    let getAPIs: typeof import('../../src/config').getAPIs;
    let fsModule: typeof import('node:fs/promises');
    let spawn: any;

    beforeEach(async () => {
      vi.clearAllMocks();

      const configModule = await import('../../src/config');
      getAPIs = configModule.getAPIs;

      const fsPromises = await import('node:fs/promises');
      fsModule = fsPromises.default || fsPromises;

      const childProcess = await import('node:child_process');
      spawn = childProcess.spawn;

      const gitleaksModule = await import('../../src/proxy/processors/push-action/gitleaks');
      exec = gitleaksModule.exec;

      req = {} as Request;
      action = new Action('1234567890', 'push', 'POST', 1234567890, 'test/repo.git');
      action.proxyGitPath = '/tmp';
      action.repoName = 'test-repo';
      action.commitFrom = 'abc123';
      action.commitTo = 'def456';

      stepSpy = vi.spyOn(Step.prototype, 'setError');
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should handle config loading failure', async () => {
      vi.mocked(getAPIs).mockImplementation(() => {
        throw new Error('Config error');
      });

      const result = await exec(req, action);

      // expect(result.error).toBe(true);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(true);
      expect(result.steps[0].logs[0]).toContain(
        'gitleaks - Failed to get gitleaks config: Config error',
      );
    });

    it('should skip scanning when plugin is disabled', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: false } });

      const result = await exec(req, action);

      expect(result.error).toBe(false);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(false);
      expect(result.steps[0].logs[0]).toContain('Gitleaks is disabled, skipping.');
    });

    it('should not check the config path when plugin is disabled', async () => {
      vi.mocked(getAPIs).mockReturnValue({
        gitleaks: { enabled: false, configPath: '/invalid/path.toml' },
      });
      vi.mocked(fsModule.stat).mockRejectedValue(new Error('File not found'));

      const result = await exec(req, action);

      expect(result.error).toBe(false);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(false);
      expect(result.steps[0].logs[0]).toContain('Gitleaks is disabled, skipping.');
    });

    it('should handle successful scan with no findings', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: true } });

      const gitRootCommitMock = {
        exitCode: 0,
        stdout: 'rootcommit123\n',
        stderr: '',
      };

      const gitleaksMock = {
        exitCode: 0,
        stdout: '',
        stderr: 'No leaks found',
      };

      vi.mocked(spawn)
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitRootCommitMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitRootCommitMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitRootCommitMock.stderr) },
        })
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitleaksMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitleaksMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitleaksMock.stderr) },
        });

      const result = await exec(req, action);

      expect(result.error).toBe(false);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(false);
      expect(result.steps[0].logs[1]).toContain('gitleaks - Succeeded.');
      expect(result.steps[0].logs[2]).toContain('gitleaks - Gitleaks output: No leaks found');
    });

    it('should pass --log-opts as one argument, unquoted and without a shell', async () => {
      // With shell:true, Node joins command and args into a single command line
      // for the platform shell. cmd.exe does not treat ' as a quote and does
      // treat ^ as an escape, so the POSIX-quoted form arrived as
      //   ["--log-opts='--first-parent", "abc123..def456'"]
      // on Windows: split in two, and the ^ silently dropped.
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: true } });

      const mockChild = (exitCode: number, stdout: string, stderr: string) => ({
        on: (event: string, cb: (exitCode: number) => void) => {
          if (event === 'close') cb(exitCode);
          return { stdout: { on: () => {} }, stderr: { on: () => {} } };
        },
        stdout: { on: (_: string, cb: (out: string) => void) => cb(stdout) },
        stderr: { on: (_: string, cb: (err: string) => void) => cb(stderr) },
      });

      vi.mocked(spawn)
        .mockReturnValueOnce(mockChild(0, 'rootcommit123', ''))
        .mockReturnValueOnce(mockChild(0, '', 'No leaks found'));

      await exec(req, action);

      // call 0 is `git log`, call 1 is `gitleaks`
      const [command, args, opts] = vi.mocked(spawn).mock.calls[1];

      expect(command).toBe('gitleaks');
      expect(args).toContain('--log-opts=--diff-merges=first-parent def456 --not --branches');
      expect((args as string[]).some((arg) => arg.includes("'"))).toBe(false);
      expect((opts as { shell?: boolean })?.shell).not.toBe(true);
    });

    it('should handle scan with findings', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: true } });

      const gitRootCommitMock = {
        exitCode: 0,
        stdout: 'rootcommit123\n',
        stderr: '',
      };

      const gitleaksMock = {
        exitCode: 99,
        stdout: 'Found secret in file.txt\n',
        stderr: 'Warning: potential leak',
      };

      vi.mocked(spawn)
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitRootCommitMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitRootCommitMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitRootCommitMock.stderr) },
        })
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitleaksMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitleaksMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitleaksMock.stderr) },
        });

      const result = await exec(req, action);

      expect(result.error).toBe(true);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(true);
      expect(stepSpy).toHaveBeenCalledWith('\nFound secret in file.txt\nWarning: potential leak');
    });

    it('should handle gitleaks execution failure', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: true } });

      const gitRootCommitMock = {
        exitCode: 0,
        stdout: 'rootcommit123\n',
        stderr: '',
      };

      const gitleaksMock = {
        exitCode: 1,
        stdout: '',
        stderr: 'Command failed',
      };

      vi.mocked(spawn)
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitRootCommitMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitRootCommitMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitRootCommitMock.stderr) },
        })
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitleaksMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitleaksMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitleaksMock.stderr) },
        });

      const result = await exec(req, action);

      expect(result.error).toBe(true);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(true);
      expect(result.steps[0].logs[1]).toContain(
        'gitleaks - Failed to run gitleaks, please contact an administrator.',
      );
    });

    it('should block when git is older than 2.31', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: true } });
      const { checkGitVersion } =
        await import('../../src/proxy/processors/push-action/git-operations');
      vi.mocked(checkGitVersion).mockRejectedValueOnce(
        new Error('Gitleaks needs git 2.31 or later, found: git version 2.30.2'),
      );

      const result = await exec(req, action);

      expect(result.error).toBe(true);
      expect(result.steps[0].logs[0]).toContain(
        'gitleaks - Gitleaks needs git 2.31 or later, found: git version 2.30.2',
      );
      expect(spawn).not.toHaveBeenCalled();
    });

    it('should handle gitleaks spawn failure', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: { enabled: true } });
      vi.mocked(spawn).mockImplementationOnce(() => {
        throw new Error('Spawn error');
      });

      const result = await exec(req, action);

      expect(result.error).toBe(true);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(true);
      expect(result.steps[0].logs[1]).toContain('gitleaks - Failed to spawn gitleaks');
    });

    it('should handle empty gitleaks entry in proxy.config.json', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: {} });
      const result = await exec(req, action);
      expect(result.error).toBe(false);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(false);
    });

    it('should handle invalid gitleaks entry in proxy.config.json', async () => {
      vi.mocked(getAPIs).mockReturnValue({ gitleaks: 'invalid config' } as any);
      vi.mocked(spawn).mockReturnValueOnce({
        on: (event: string, cb: (exitCode: number) => void) => {
          if (event === 'close') cb(0);
          return { stdout: { on: () => {} }, stderr: { on: () => {} } };
        },
        stdout: { on: (_: string, cb: (stdout: string) => void) => cb('') },
        stderr: { on: (_: string, cb: (stderr: string) => void) => cb('') },
      });

      const result = await exec(req, action);

      expect(result.error).toBe(false);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(false);
    });

    it('should handle custom config path', async () => {
      vi.mocked(getAPIs).mockReturnValue({
        gitleaks: {
          enabled: true,
          configPath: `../fixtures/gitleaks-config.toml`,
        },
      });

      vi.mocked(fsModule.stat).mockResolvedValue({ isFile: () => true } as any);
      vi.mocked(fsModule.access).mockResolvedValue(undefined);

      const gitRootCommitMock = {
        exitCode: 0,
        stdout: 'rootcommit123\n',
        stderr: '',
      };

      const gitleaksMock = {
        exitCode: 0,
        stdout: '',
        stderr: 'No leaks found',
      };

      vi.mocked(spawn)
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitRootCommitMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitRootCommitMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitRootCommitMock.stderr) },
        })
        .mockReturnValueOnce({
          on: (event: string, cb: (exitCode: number) => void) => {
            if (event === 'close') cb(gitleaksMock.exitCode);
            return { stdout: { on: () => {} }, stderr: { on: () => {} } };
          },
          stdout: { on: (_: string, cb: (stdout: string) => void) => cb(gitleaksMock.stdout) },
          stderr: { on: (_: string, cb: (stderr: string) => void) => cb(gitleaksMock.stderr) },
        });

      const result = await exec(req, action);

      expect(result.error).toBe(false);
      expect(result.steps[0].error).toBe(false);
      expect(vi.mocked(spawn).mock.calls[1][1]).toContain(
        '--config=../fixtures/gitleaks-config.toml',
      );
    });

    it('should handle invalid custom config path', async () => {
      vi.mocked(getAPIs).mockReturnValue({
        gitleaks: {
          enabled: true,
          configPath: '/invalid/path.toml',
        },
      });

      vi.mocked(fsModule.stat).mockRejectedValue(new Error('File not found'));

      const result = await exec(req, action);

      expect(result.error).toBe(true);
      expect(result.steps).toHaveLength(1);
      expect(result.steps[0].error).toBe(true);
      expect(result.steps[0].logs[0]).toContain(
        'gitleaks - Failed to get gitleaks config: Unable to read file at the provided config path: /invalid/path.toml',
      );
    });
  });
});
