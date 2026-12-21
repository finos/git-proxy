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
import { Action } from '../../src/proxy/actions/Action';
import { PullRemoteBase } from '../../src/proxy/processors/push-action/PullRemoteBase';

// Mock stubs that will be configured in beforeEach - use vi.hoisted to ensure they're available in mock factories
const { fsStub, gitCloneStub, simpleGitCloneStub, simpleGitStub, childProcessStub } = vi.hoisted(
  () => {
    return {
      fsStub: {
        promises: {
          mkdtemp: vi.fn(),
          writeFile: vi.fn(),
          rm: vi.fn(),
          rmdir: vi.fn(),
          mkdir: vi.fn(),
        },
      },
      gitCloneStub: vi.fn(),
      simpleGitCloneStub: vi.fn(),
      simpleGitStub: vi.fn(),
      childProcessStub: {
        execSync: vi.fn(),
        execFile: vi.fn(),
        spawn: vi.fn(),
      },
    };
  },
);

// Mock modules at top level with factory functions
// Use spy instead of full mock to preserve real fs for other tests
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  const mockFs = {
    ...actual,
    promises: {
      ...actual.promises,
      mkdtemp: fsStub.promises.mkdtemp,
      writeFile: fsStub.promises.writeFile,
      rm: fsStub.promises.rm,
      rmdir: fsStub.promises.rmdir,
      mkdir: fsStub.promises.mkdir,
    },
  };
  return {
    ...mockFs,
    default: mockFs,
  };
});

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execSync: childProcessStub.execSync,
    execFile: childProcessStub.execFile,
    spawn: childProcessStub.spawn,
  };
});

vi.mock('isomorphic-git', () => ({
  clone: gitCloneStub,
}));

vi.mock('simple-git', () => ({
  simpleGit: simpleGitStub,
}));

vi.mock('isomorphic-git/http/node', () => ({}));

const stopAgentStub = vi.fn();
vi.mock('../../src/proxy/ssh/AgentSocket', () => ({
  serveForwardedAgent: vi.fn(async () => stopAgentStub),
}));

// Import after mocking
import { exec as pullRemote } from '../../src/proxy/processors/push-action/pullRemote';
import { serveForwardedAgent } from '../../src/proxy/ssh/AgentSocket';

describe('pullRemote processor', () => {
  // SSH clones need a unix socket for the forwarded agent
  const itUnlessWindows = it.skipIf(process.platform === 'win32');

  beforeEach(() => {
    // Reset all mocks
    vi.clearAllMocks();

    // Configure fs mock
    fsStub.promises.mkdtemp.mockResolvedValue('/tmp/test-clone-dir');
    fsStub.promises.writeFile.mockResolvedValue(undefined);
    fsStub.promises.rm.mockResolvedValue(undefined);
    fsStub.promises.rmdir.mockResolvedValue(undefined);
    fsStub.promises.mkdir.mockResolvedValue(undefined);

    // Configure child_process mock
    // Mock ssh-keyscan to return GitHub's ed25519 key
    childProcessStub.execFile.mockImplementation((_file, _args, _options, callback) =>
      callback(
        null,
        'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n',
        '',
      ),
    );

    // Mock spawn to return a fake process that emits 'close' with code 0
    const mockProcess = {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, callback: any) => {
        if (event === 'close') {
          // Call callback asynchronously to simulate process completion
          setImmediate(() => callback(0));
        }
        return mockProcess;
      }),
    };
    childProcessStub.spawn.mockReturnValue(mockProcess);

    // Configure git mock
    gitCloneStub.mockResolvedValue(undefined);

    // Configure simple-git mock
    simpleGitCloneStub.mockResolvedValue(undefined);
    simpleGitStub.mockReturnValue({
      clone: simpleGitCloneStub,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('throws error when SSH protocol requested without agent forwarding', async () => {
    const action = new Action(
      '999',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';

    const req = {
      sshClient: {
        agentForwardingEnabled: false, // Agent forwarding disabled
      },
    };

    try {
      await pullRemote(req, action);
      expect.fail('Expected pullRemote to throw');
    } catch (error: any) {
      expect(error.message).toContain('SSH clone requires agent forwarding to be enabled');
      expect(error.message).toContain('ssh -A');
    }
  });

  it('throws error when SSH protocol requested without sshClient', async () => {
    const action = new Action(
      '998',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';

    const req = {
      // No sshClient
    };

    try {
      await pullRemote(req, action);
      expect.fail('Expected pullRemote to throw');
    } catch (error: any) {
      expect(error.message).toContain('SSH clone requires agent forwarding to be enabled');
    }
  });

  itUnlessWindows('uses SSH agent forwarding when cloning SSH repository', async () => {
    const action = new Action(
      '123',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';

    const req = {
      headers: {},
      authContext: {
        cloneServiceToken: {
          username: 'svc-user',
          password: 'svc-token',
        },
      },
      sshClient: {
        agentForwardingEnabled: true,
      },
    };

    await pullRemote(req, action);

    // For SSH protocol, should use spawn (system git), not isomorphic-git
    expect(childProcessStub.spawn).toHaveBeenCalled();
    const spawnCall = childProcessStub.spawn.mock.calls[0];
    expect(spawnCall[0]).toBe('git');
    expect(spawnCall[1]).toContain('clone');
    expect(action.pullAuthStrategy).toBe('ssh-agent-forwarding');
  });

  it('throws descriptive error when HTTPS authorization header is missing', async () => {
    const action = new Action(
      '456',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'https';

    const req = {
      headers: {},
    };

    try {
      await pullRemote(req, action);
      expect.fail('Expected pullRemote to throw');
    } catch (error: any) {
      expect(error.message).toBe('Missing Authorization header for HTTPS clone');
    }
  });

  it('throws error when HTTPS authorization header has invalid format', async () => {
    const action = new Action(
      '457',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'https';

    const req = {
      headers: {
        authorization: 'Bearer invalid-token', // Not Basic auth
      },
    };

    try {
      await pullRemote(req, action);
      expect.fail('Expected pullRemote to throw');
    } catch (error: any) {
      expect(error.message).toBe('Invalid Authorization header format');
    }
  });

  it('throws error when HTTPS authorization credentials missing colon separator', async () => {
    const action = new Action(
      '458',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'https';

    // Create invalid base64 encoded credentials (without ':' separator)
    const invalidCredentials = Buffer.from('usernamepassword').toString('base64');
    const req = {
      headers: {
        authorization: `Basic ${invalidCredentials}`,
      },
    };

    try {
      await pullRemote(req, action);
      expect.fail('Expected pullRemote to throw');
    } catch (error: any) {
      expect(error.message).toBe('Invalid Authorization header credentials');
    }
  });

  itUnlessWindows('should create SSH config file with correct settings', async () => {
    const action = new Action(
      '789',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';
    action.repoName = 'repo';

    const req = {
      sshClient: {
        agentForwardingEnabled: true,
      },
    };

    await pullRemote(req, action);

    // Verify SSH config file was written
    expect(fsStub.promises.writeFile).toHaveBeenCalled();
    const writeFileCall = fsStub.promises.writeFile.mock.calls.find((call: any) =>
      call[0].includes('ssh_config'),
    );
    expect(writeFileCall).toBeDefined();
    if (!writeFileCall) throw new Error('SSH config file not written');

    const sshConfig = writeFileCall[1];
    expect(sshConfig).toContain('StrictHostKeyChecking yes');
    expect(sshConfig).toContain('IdentityAgent /tmp/test-clone-dir/agent.sock');
    expect(sshConfig).toContain('IdentityFile none');
    expect(sshConfig).toContain('PasswordAuthentication no');
    expect(sshConfig).toContain('PubkeyAuthentication yes');
  });

  itUnlessWindows('should pass correct arguments to git clone', async () => {
    const action = new Action(
      '101',
      'push',
      'POST',
      Date.now(),
      'https://github.com/org/myrepo.git',
    );
    action.protocol = 'ssh';
    action.repoName = 'myrepo';

    const req = {
      sshClient: {
        agentForwardingEnabled: true,
      },
    };

    await pullRemote(req, action);

    // Verify spawn was called with correct git arguments
    expect(childProcessStub.spawn).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['clone', '--depth', '1', '--single-branch']),
      expect.objectContaining({
        cwd: `./.remote/${PullRemoteBase.checkoutDirName(action.id)}`,
        env: expect.objectContaining({
          GIT_SSH_COMMAND: expect.stringContaining('ssh -F'),
        }),
      }),
    );
  });

  itUnlessWindows('should throw error when git clone fails with non-zero exit code', async () => {
    const action = new Action(
      '202',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';
    action.repoName = 'repo';

    const mockProcess = {
      stdout: { on: vi.fn() },
      stderr: {
        on: vi.fn((event: string, callback: any) => {
          if (event === 'data') {
            callback(Buffer.from('Permission denied (publickey)'));
          }
        }),
      },
      on: vi.fn((event: string, callback: any) => {
        if (event === 'close') {
          setImmediate(() => callback(1)); // Exit code 1 = failure
        }
        return mockProcess;
      }),
    };
    childProcessStub.spawn.mockReturnValue(mockProcess);

    const req = {
      sshClient: {
        agentForwardingEnabled: true,
      },
    };

    await expect(pullRemote(req, action)).rejects.toThrow('SSH clone failed');
  });

  itUnlessWindows('should throw error when git spawn fails', async () => {
    const action = new Action(
      '303',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';
    action.repoName = 'repo';

    const mockProcess = {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, callback: any) => {
        if (event === 'error') {
          setImmediate(() => callback(new Error('ENOENT: git command not found')));
        }
        return mockProcess;
      }),
    };
    childProcessStub.spawn.mockReturnValue(mockProcess);

    const req = {
      sshClient: {
        agentForwardingEnabled: true,
      },
    };

    await expect(pullRemote(req, action)).rejects.toThrow('SSH clone failed');
  });

  itUnlessWindows('should cleanup temp directory even when clone fails', async () => {
    const action = new Action(
      '404',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';
    action.repoName = 'repo';

    const mockProcess = {
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
      on: vi.fn((event: string, callback: any) => {
        if (event === 'close') {
          setImmediate(() => callback(1)); // Failure
        }
        return mockProcess;
      }),
    };
    childProcessStub.spawn.mockReturnValue(mockProcess);

    const req = {
      sshClient: {
        agentForwardingEnabled: true,
      },
    };

    await expect(pullRemote(req, action)).rejects.toThrow();

    // Verify cleanup was called
    expect(stopAgentStub).toHaveBeenCalled();
    expect(fsStub.promises.rm).toHaveBeenCalledWith(
      expect.stringContaining('/tmp/test-clone-dir'),
      { recursive: true, force: true },
    );
  });

  itUnlessWindows(
    "should serve the client's forwarded agent and ignore the host's SSH_AUTH_SOCK",
    async () => {
      vi.stubEnv('SSH_AUTH_SOCK', '/var/run/ssh-agent.sock');

      const action = new Action(
        '505',
        'push',
        'POST',
        Date.now(),
        'https://github.com/example/repo.git',
      );
      action.protocol = 'ssh';
      action.repoName = 'repo';

      const req = {
        sshClient: {
          agentForwardingEnabled: true,
        },
      };

      await pullRemote(req, action);

      expect(serveForwardedAgent).toHaveBeenCalledWith(
        req.sshClient,
        '/tmp/test-clone-dir/agent.sock',
      );
      const writeFileCall = fsStub.promises.writeFile.mock.calls.find((call: any) =>
        call[0].includes('ssh_config'),
      );
      expect(writeFileCall).toBeDefined();
      if (!writeFileCall) throw new Error('SSH config file not written');
      expect(writeFileCall[1]).toContain('IdentityAgent /tmp/test-clone-dir/agent.sock');
      expect(writeFileCall[1]).not.toContain('/var/run/ssh-agent.sock');

      vi.unstubAllEnvs();
    },
  );

  it('should refuse SSH clones on Windows hosts', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const action = new Action(
        '707',
        'push',
        'POST',
        Date.now(),
        'https://github.com/example/repo.git',
      );
      action.protocol = 'ssh';
      action.repoName = 'repo';

      const req = { sshClient: { agentForwardingEnabled: true } };

      await expect(pullRemote(req, action)).rejects.toThrow(
        'Cloning over SSH is not supported on Windows hosts',
      );
      expect(fsStub.promises.mkdtemp).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  itUnlessWindows.each([
    ['/tmp/with space/git-proxy-ssh-abc', "can't be used for SSH clones"],
    [`/tmp/${'a'.repeat(100)}/git-proxy-ssh-abc`, 'is too long for SSH clones'],
  ])('should explain an unusable TMPDIR (%s)', async (tempDir, message) => {
    fsStub.promises.mkdtemp.mockResolvedValue(tempDir);
    const action = new Action(
      '808',
      'push',
      'POST',
      Date.now(),
      'https://github.com/example/repo.git',
    );
    action.protocol = 'ssh';
    action.repoName = 'repo';

    const req = { sshClient: { agentForwardingEnabled: true } };

    await expect(pullRemote(req, action)).rejects.toThrow(message);
    expect(fsStub.promises.rm).toHaveBeenCalledWith(tempDir, { recursive: true, force: true });
  });

  itUnlessWindows(
    'should verify known_hosts file is created with correct permissions',
    async () => {
      const action = new Action(
        '606',
        'push',
        'POST',
        Date.now(),
        'https://github.com/example/repo.git',
      );
      action.protocol = 'ssh';
      action.repoName = 'repo';

      const req = {
        sshClient: {
          agentForwardingEnabled: true,
        },
      };

      await pullRemote(req, action);

      // Verify known_hosts file was created with mode 0o600
      const knownHostsCall = fsStub.promises.writeFile.mock.calls.find((call: any) =>
        call[0].includes('known_hosts'),
      );
      expect(knownHostsCall).toBeDefined();
      if (!knownHostsCall) throw new Error('known_hosts file not written');
      expect(knownHostsCall[2]).toEqual({ mode: 0o600 });
    },
  );
});
