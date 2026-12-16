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

import fs from 'fs';
import net from 'net';
import { createLazyAgent, LazySSHAgent } from './AgentForwarding';
import { ClientWithUser } from './types';

const SSH_AGENT_FAILURE = 5;
const SSH_AGENTC_REQUEST_IDENTITIES = 11;
const SSH_AGENT_IDENTITIES_ANSWER = 12;
const SSH_AGENTC_SIGN_REQUEST = 13;
const SSH_AGENT_SIGN_RESPONSE = 14;
const SSH_AGENT_RSA_SHA2_256 = 2;
const SSH_AGENT_RSA_SHA2_512 = 4;

const uint32 = (value: number) => {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(value);
  return buf;
};

const sshString = (value: Buffer | string) => {
  const buf = Buffer.from(value);
  return Buffer.concat([uint32(buf.length), buf]);
};

const readString = (buf: Buffer, offset: number): [Buffer, number] | undefined => {
  if (offset + 4 > buf.length) return undefined;
  const end = offset + 4 + buf.readUInt32BE(offset);
  return end > buf.length ? undefined : [buf.subarray(offset + 4, end), end];
};

const FAILURE = Buffer.from([SSH_AGENT_FAILURE]);

async function listKeys(agent: LazySSHAgent): Promise<Buffer> {
  const keys = await new Promise<Buffer[]>((resolve, reject) =>
    agent.getIdentities((err: Error | null, found?: Buffer[]) =>
      err ? reject(err) : resolve(found ?? []),
    ),
  );
  return Buffer.concat([
    Buffer.from([SSH_AGENT_IDENTITIES_ANSWER]),
    uint32(keys.length),
    ...keys.flatMap((key) => [sshString(key), sshString('')]),
  ]);
}

async function sign(agent: LazySSHAgent, request: Buffer): Promise<Buffer> {
  const key = readString(request, 1);
  const data = key && readString(request, key[1]);
  if (!key || !data || data[1] + 4 > request.length) return FAILURE;
  const flags = request.readUInt32BE(data[1]);

  const keyType = readString(key[0], 0)?.[0].toString();
  if (!keyType) return FAILURE;
  let hash: string | undefined;
  if (flags & SSH_AGENT_RSA_SHA2_256) hash = 'sha256';
  else if (flags & SSH_AGENT_RSA_SHA2_512) hash = 'sha512';

  const signature = await new Promise<Buffer>((resolve, reject) =>
    agent.sign(key[0], data[0], { hash }, (err: Error | null, sig?: Buffer) =>
      err || !sig ? reject(err ?? new Error('Empty signature')) : resolve(sig),
    ),
  );

  // The agent returns the raw signature; ssh expects it wrapped with its format
  const baseType = keyType.replace('-cert-v01@openssh.com', '');
  const format = baseType === 'ssh-rsa' && hash ? `rsa-sha2-${hash.slice(3)}` : baseType;
  return Buffer.concat([
    Buffer.from([SSH_AGENT_SIGN_RESPONSE]),
    sshString(Buffer.concat([sshString(format), sshString(signature)])),
  ]);
}

async function reply(agent: LazySSHAgent, request: Buffer): Promise<Buffer> {
  try {
    switch (request[0]) {
      case SSH_AGENTC_REQUEST_IDENTITIES:
        return await listKeys(agent);
      case SSH_AGENTC_SIGN_REQUEST:
        return await sign(agent, request);
      default:
        return FAILURE;
    }
  } catch {
    return FAILURE;
  }
}

/**
 * Serve the client's forwarded agent on a unix socket, so that system ssh can use it.
 *
 * Requests go through the same channel-based agent used to reach the remote. Only
 * identity and sign requests are answered; anything else is refused. The socket must
 * live in a folder that only GitProxy can access.
 *
 * @param client SSH connection with agent forwarding enabled
 * @param socketPath Where to listen
 * @return A function that stops serving the agent
 */
export async function serveForwardedAgent(
  client: ClientWithUser,
  socketPath: string,
): Promise<() => Promise<void>> {
  const agent = createLazyAgent(client);
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());

    let pending = Buffer.alloc(0);
    // Requests on one connection are answered in order
    let queue = Promise.resolve();
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
        const request = pending.subarray(4, 4 + pending.readUInt32BE(0));
        pending = pending.subarray(4 + request.length);
        queue = queue.then(async () => {
          const response = await reply(agent, request);
          if (!socket.destroyed) socket.write(Buffer.concat([uint32(response.length), response]));
        });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  await fs.promises.chmod(socketPath, 0o600);

  return () =>
    new Promise<void>((resolve) => {
      sockets.forEach((socket) => socket.destroy());
      server.close(() => resolve());
    });
}
