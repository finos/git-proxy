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

import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { Server, utils } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Action, Step } from '../../src/proxy/actions';
import { PullRemoteSSH } from '../../src/proxy/processors/push-action/PullRemoteSSH';
import type { RemoteAccess } from '../../src/proxy/processors/push-action/PullRemoteBase';
import {
  ForwardedAgentHarness,
  listAgentKeys,
  startForwardedAgentHarness,
} from '../ssh/forwardedAgentHarness';

const knownHosts = vi.hoisted(() => ({ content: '' }));

// The real one runs ssh-keyscan against the remote host
vi.mock('../../src/proxy/ssh/sshHelpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/proxy/ssh/sshHelpers')>()),
  createKnownHostsFile: vi.fn(async (dir: string) => {
    const file = path.join(dir, 'known_hosts');
    await fs.promises.writeFile(file, knownHosts.content);
    return file;
  }),
}));

/**
 * A remote that only lets the given key in.
 */
async function startRemote(allowed: ReturnType<typeof utils.parseKey> & object) {
  const hostKey = utils.generateKeyPairSync('ed25519');
  const accepted: string[] = [];
  const server = new Server({ hostKeys: [hostKey.private] }, (conn) => {
    conn.on('authentication', (ctx) => {
      const key = allowed as any;
      if (ctx.method !== 'publickey' || !ctx.key.data.equals(key.getPublicSSH())) {
        return ctx.reject(['publickey']);
      }
      if (!ctx.signature) return ctx.accept();
      if (!key.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.reject();
      accepted.push(ctx.key.algo);
      ctx.accept();
    });
    conn.on('session', (accept) =>
      accept().on('exec', (acceptExec) => {
        const stream = acceptExec();
        stream.exit(0);
        stream.end();
      }),
    );
    conn.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    accepted,
    knownHostsLine: `[127.0.0.1]:${port} ${hostKey.public.trim()}\n`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const HOST_AGENT = '/tmp/gitproxy-host-agent.sock';

const hasSsh = (() => {
  try {
    execFileSync('ssh', ['-V'], { stdio: 'ignore' });
    return true;
  } catch (err: any) {
    return err?.code !== 'ENOENT';
  }
})();

describe.skipIf(process.platform === 'win32')('PullRemoteSSH with a forwarded agent', () => {
  let harness: ForwardedAgentHarness;
  let access: RemoteAccess | undefined;

  const prepare = (client = harness.client) =>
    (new PullRemoteSSH() as any).prepareRemoteAccess(
      { sshClient: client },
      new Action('1', 'push', 'POST', Date.now(), 'https://github.com/finos/git-proxy.git'),
      new Step('pullRemote'),
    ) as Promise<RemoteAccess>;

  const sshConfigOf = (remoteAccess: RemoteAccess) => {
    const configPath = remoteAccess.env!.GIT_SSH_COMMAND!.match(/-F "(.+)"/)![1];
    return fs.readFileSync(configPath, 'utf8');
  };

  beforeEach(async () => {
    vi.stubEnv('SSH_AUTH_SOCK', HOST_AGENT);
    harness = await startForwardedAgentHarness();
  });

  afterEach(async () => {
    await access?.cleanup?.();
    access = undefined;
    await harness.close();
    vi.unstubAllEnvs();
  });

  it("points git at the pushing user's agent, not the host's", async () => {
    access = await prepare();
    const agentSocket = sshConfigOf(access).match(/IdentityAgent (.+)/)![1];

    expect(agentSocket).not.toBe(HOST_AGENT);
    const keys = await listAgentKeys(agentSocket);
    expect(keys.map((key) => key.getPublicSSH().toString('base64'))).toEqual([
      harness.userKey.getPublicSSH().toString('base64'),
    ]);
  });

  it("never lets ssh fall back to the host's own key files", async () => {
    access = await prepare();

    expect(sshConfigOf(access)).toMatch(/^\s*IdentityFile none$/m);
  });

  it.skipIf(!hasSsh).each(['ed25519', 'rsa', 'ecdsa'] as const)(
    "lets system ssh log in to the remote with the pushing user's %s key",
    async (keyType) => {
      const user = await startForwardedAgentHarness(keyType);
      const remote = await startRemote(user.userKey);
      knownHosts.content = remote.knownHostsLine;
      try {
        access = await prepare(user.client);
        const configPath = access.env!.GIT_SSH_COMMAND!.match(/-F "(.+)"/)![1];

        await new Promise<void>((resolve, reject) =>
          execFile(
            'ssh',
            [
              '-F',
              configPath,
              '-p',
              String(remote.port),
              '-o',
              'BatchMode=yes',
              'git@127.0.0.1',
              'true',
            ],
            (err, _stdout, stderr) => (err ? reject(new Error(stderr)) : resolve()),
          ),
        );

        expect(remote.accepted).toHaveLength(1);
      } finally {
        knownHosts.content = '';
        await access?.cleanup?.();
        access = undefined;
        await remote.close();
        await user.close();
      }
    },
  );
});
