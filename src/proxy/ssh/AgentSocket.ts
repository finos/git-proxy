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
import { AgentMessageType } from './AgentProxy';
import { ClientWithUser } from './types';

const RELAYED: number[] = [
  AgentMessageType.SSH_AGENTC_REQUEST_IDENTITIES,
  AgentMessageType.SSH_AGENTC_SIGN_REQUEST,
];

const FAILURE = Buffer.from([AgentMessageType.SSH_AGENT_FAILURE]);

// Same limit as OpenSSH's agent
const MAX_MESSAGE_LENGTH = 256 * 1024;

const frame = (message: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(message.length);
  return Buffer.concat([length, message]);
};

async function reply(agent: LazySSHAgent, request: Buffer): Promise<Buffer> {
  if (!RELAYED.includes(request[0])) return FAILURE;
  try {
    return await agent.relay(request);
  } catch {
    return FAILURE;
  }
}

/**
 * Serve the client's forwarded agent on a unix socket, so that system ssh can use it.
 *
 * Key listing and sign requests are relayed unchanged to the client's agent, under the
 * same per-connection lock as the upstream push, and its replies are returned as they
 * are. Anything else is refused. The socket must live in a folder that only GitProxy
 * can access.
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
      while (pending.length >= 4) {
        const length = pending.readUInt32BE(0);
        if (length > MAX_MESSAGE_LENGTH) {
          socket.destroy();
          return;
        }
        if (pending.length < 4 + length) break;
        const request = pending.subarray(4, 4 + length);
        pending = pending.subarray(4 + length);
        queue = queue.then(async () => {
          const response = await reply(agent, request);
          if (!socket.destroyed) socket.write(frame(response));
        });
      }
    });
  });

  const stop = () =>
    new Promise<void>((resolve) => {
      sockets.forEach((socket) => socket.destroy());
      server.close(() => resolve());
    });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  try {
    await fs.promises.chmod(socketPath, 0o600);
  } catch (error) {
    await stop();
    throw error;
  }

  return stop;
}
