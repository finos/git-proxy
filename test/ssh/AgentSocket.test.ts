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
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenSSHAgent } from 'ssh2';
import type { ParsedKey } from 'ssh2';
import { LazySSHAgent } from '../../src/proxy/ssh/AgentForwarding';
import { serveForwardedAgent } from '../../src/proxy/ssh/AgentSocket';
import { getChannelManager } from '../../src/proxy/ssh/sshInternals';
import {
  ForwardedAgentHarness,
  listAgentKeys,
  startForwardedAgentHarness,
} from './forwardedAgentHarness';

const hasSshAdd = (() => {
  try {
    execFileSync('ssh-add', ['-h'], { stdio: 'ignore' });
    return true;
  } catch (err: any) {
    // ssh-add exits non-zero on -h but exists
    return err?.code !== 'ENOENT';
  }
})();

const signThrough = (socketPath: string, key: ParsedKey, data: Buffer, hash?: string) =>
  new Promise<Buffer>((resolve, reject) =>
    new OpenSSHAgent(socketPath).sign(key, data, { hash } as any, (err, sig) =>
      err ? reject(err) : resolve(sig!),
    ),
  );

const rawRequest = (socketPath: string, message: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    const socket = net.connect(socketPath);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(message.length);
    socket.once('data', (data) => {
      socket.destroy();
      resolve(data);
    });
    socket.once('error', reject);
    socket.write(Buffer.concat([length, message]));
  });

const rawExchange = (socketPath: string, messages: Buffer[]) =>
  new Promise<Buffer[]>((resolve, reject) => {
    const socket = net.connect(socketPath);
    let received = Buffer.alloc(0);
    const replies: Buffer[] = [];
    socket.on('data', (data) => {
      received = Buffer.concat([received, data]);
      while (received.length >= 4 && received.length >= 4 + received.readUInt32BE(0)) {
        replies.push(received.subarray(4, 4 + received.readUInt32BE(0)));
        received = received.subarray(4 + replies.at(-1)!.length);
      }
      if (replies.length === messages.length) {
        socket.destroy();
        resolve(replies);
      }
    });
    socket.once('error', reject);
    socket.write(
      Buffer.concat(
        messages.flatMap((message) => {
          const length = Buffer.alloc(4);
          length.writeUInt32BE(message.length);
          return [length, message];
        }),
      ),
    );
  });

const sshString = (value: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
};

const signRequestFor = (key: ParsedKey, data: Buffer, flags: number) => {
  const flagBytes = Buffer.alloc(4);
  flagBytes.writeUInt32BE(flags);
  return Buffer.concat([
    Buffer.from([13]),
    sshString(key.getPublicSSH()),
    sshString(data),
    flagBytes,
  ]);
};

/** The format name an SSH_AGENT_SIGN_RESPONSE carries in front of the signature */
const signatureFormat = (reply: Buffer) => reply.subarray(9, 9 + reply.readUInt32BE(5)).toString();

describe.skipIf(process.platform === 'win32')('serveForwardedAgent', () => {
  let harness: ForwardedAgentHarness;
  let dir: string | undefined;
  let stop: (() => Promise<void>) | undefined;

  const serve = async (keyType?: 'ed25519' | 'rsa' | 'ecdsa') => {
    harness = await startForwardedAgentHarness(keyType);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-sock-'));
    const socketPath = path.join(dir, 'agent.sock');
    stop = await serveForwardedAgent(harness.client, socketPath);
    return socketPath;
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    await stop?.();
    stop = undefined;
    await harness?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("offers the keys of the client's agent", async () => {
    const socketPath = await serve();

    const keys = await listAgentKeys(socketPath);

    expect(keys.map((key) => key.getPublicSSH().toString('base64'))).toEqual([
      harness.userKey.getPublicSSH().toString('base64'),
    ]);
  });

  it("signs with the client's key", async () => {
    const socketPath = await serve();
    const data = Buffer.from('session data to sign');

    const signature = await signThrough(socketPath, harness.userKey, data);

    expect(harness.userKey.verify(data, signature)).toBe(true);
  });

  it.each(['sha256', 'sha512'])('signs RSA keys with %s when ssh asks for it', async (hash) => {
    const socketPath = await serve('rsa');
    const data = Buffer.from('session data to sign');

    const signature = await signThrough(socketPath, harness.userKey, data, hash);

    expect(harness.userKey.verify(data, signature, hash)).toBe(true);
  });

  it.each([
    ['ed25519', 0, 'ssh-ed25519'],
    ['rsa', 2, 'rsa-sha2-256'],
    ['rsa', 4, 'rsa-sha2-512'],
  ] as const)(
    "relays the client's agent replies unchanged (%s, flags %i)",
    async (keyType, flags, format) => {
      const socketPath = await serve(keyType);
      const requests = [
        Buffer.from([11]),
        signRequestFor(harness.userKey, Buffer.from('session data to sign'), flags),
      ];

      const fromSocket = await rawExchange(socketPath, requests);
      const fromAgent = await rawExchange(harness.userAgentPath, requests);

      expect(fromSocket).toEqual(fromAgent);
      expect(signatureFormat(fromSocket[1])).toBe(format);
    },
  );

  it('refuses every request other than listing keys and signing', async () => {
    const socketPath = await serve();
    const SSH_AGENTC_REMOVE_ALL_IDENTITIES = 19;
    const SSH_AGENT_FAILURE = 5;

    const reply = await rawRequest(socketPath, Buffer.from([SSH_AGENTC_REMOVE_ALL_IDENTITIES]));

    expect(reply.readUInt32BE(0)).toBe(1);
    expect(reply[4]).toBe(SSH_AGENT_FAILURE);
  });

  it('still answers after an extension request, as OpenSSH sends before listing keys', async () => {
    const socketPath = await serve();
    const SSH_AGENTC_EXTENSION = 27;
    const name = Buffer.from('session-bind@openssh.com');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(name.length);
    const extension = Buffer.concat([
      Buffer.from([SSH_AGENTC_EXTENSION]),
      length,
      name,
      Buffer.alloc(64, 1),
    ]);

    const [extensionReply, keysReply] = await rawExchange(socketPath, [
      extension,
      Buffer.from([11]),
    ]);

    expect(extensionReply[0]).toBe(5);
    expect(keysReply[0]).toBe(12);
    expect(keysReply.readUInt32BE(1)).toBe(1);
  });

  it('drops connections that announce a message larger than OpenSSH allows', async () => {
    const socketPath = await serve();
    const tooLong = Buffer.alloc(4);
    tooLong.writeUInt32BE(256 * 1024 + 1);

    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.connect(socketPath, () => socket.write(tooLong));
      socket.on('data', () => resolve(false));
      socket.on('close', () => resolve(true));
      socket.on('error', () => {});
    });

    expect(closed).toBe(true);
  });

  it('stops listening when the socket permissions cannot be set', async () => {
    harness = await startForwardedAgentHarness();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-sock-'));
    const socketPath = path.join(dir, 'agent.sock');
    const chmod = vi.spyOn(fs.promises, 'chmod').mockRejectedValueOnce(new Error('EPERM'));

    try {
      await expect(serveForwardedAgent(harness.client, socketPath)).rejects.toThrow('EPERM');
    } finally {
      chmod.mockRestore();
    }
    await expect(listAgentKeys(socketPath)).rejects.toThrow();
  });

  it("logs why the client's agent could not be reached", async () => {
    const socketPath = await serve();
    vi.spyOn(LazySSHAgent.prototype, 'relay').mockRejectedValueOnce(
      new Error('Agent request timeout'),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(listAgentKeys(socketPath)).rejects.toThrow();

    expect(error).toHaveBeenCalledWith(expect.stringContaining('Agent request timeout'));
  });

  it("suggests ssh-add when the client's agent has no keys", async () => {
    const socketPath = await serve();
    vi.spyOn(LazySSHAgent.prototype, 'relay').mockResolvedValueOnce(Buffer.from([12, 0, 0, 0, 0]));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(listAgentKeys(socketPath)).resolves.toEqual([]);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ssh-add'));
  });

  it('is only accessible to the GitProxy user', async () => {
    const socketPath = await serve();

    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
  });

  it('stops accepting connections once stopped', async () => {
    const socketPath = await serve();

    await stop!();
    stop = undefined;

    await expect(listAgentKeys(socketPath)).rejects.toThrow();
  });

  it('leaves no agent channel open on the connection', async () => {
    const socketPath = await serve();
    const before = getChannelManager(harness.client)._count;

    await listAgentKeys(socketPath);
    await signThrough(socketPath, harness.userKey, Buffer.from('data'));

    await expect.poll(() => getChannelManager(harness.client)._count).toBe(before);
  });

  it.skipIf(!hasSshAdd)('works with the OpenSSH tools', async () => {
    const socketPath = await serve();

    const output = await new Promise<string>((resolve, reject) =>
      execFile(
        'ssh-add',
        ['-L'],
        { env: { ...process.env, SSH_AUTH_SOCK: socketPath } },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      ),
    );

    expect(output).toContain(harness.userKey.getPublicSSH().toString('base64'));
  });
});
