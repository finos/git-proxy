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
import os from 'os';
import path from 'path';
import { AgentProtocol, Client, OpenSSHAgent, Server, utils } from 'ssh2';
import type { ParsedKey } from 'ssh2';
import type { ClientWithUser } from '../../src/proxy/ssh/types';

export type ForwardedAgentHarness = {
  /** The server-side connection, as GitProxy receives it in `req.sshClient` */
  client: ClientWithUser;
  userKey: ParsedKey;
  userAgentPath: string;
  close: () => Promise<void>;
};

// key.sign() returns ECDSA signatures in DER, while agents reply in SSH wire format
const { convertSignature } = require('ssh2/lib/protocol/utils.js');

const listen = (server: net.Server | Server, ...args: unknown[]) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    (server.listen as (...a: unknown[]) => void)(...args, () => resolve());
  });

/**
 * Generate a key pair that ssh2 can parse.
 *
 * @param keyType Type of the key
 * @return The generated key pair
 */
export function generateKeyPair(keyType: 'ed25519' | 'rsa' | 'ecdsa') {
  // ssh2 1.17.0 generates an unusable ed25519 key about once in 256 (fixed in mscdex/ssh2@64a54861)
  for (;;) {
    const pair =
      keyType === 'rsa'
        ? utils.generateKeyPairSync('rsa', { bits: 2048 })
        : keyType === 'ecdsa'
          ? utils.generateKeyPairSync('ecdsa', { bits: 256 })
          : utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
}

/**
 * The pushing user's ssh-agent: a unix socket that holds one key.
 */
async function startUserAgent(socketPath: string, key: ParsedKey): Promise<net.Server> {
  const server = net.createServer((socket) => {
    const protocol = new AgentProtocol(false);
    socket.pipe(protocol).pipe(socket);
    protocol.on('identities', (req) => protocol.getIdentitiesReply(req, [key]));
    protocol.on('sign', (req, _pubKey, data, flags) =>
      protocol.signReply(req, convertSignature(key.sign(data, flags.hash), key.type)),
    );
    socket.on('error', () => socket.destroy());
  });
  await listen(server, socketPath);
  return server;
}

/**
 * Start an ssh2 server and an ssh2 client on localhost, with the client forwarding
 * an agent that holds a freshly generated key, like `ssh -A`.
 *
 * @param keyType Type of the key held by the user's agent
 * @return The server-side connection with agent forwarding enabled
 */
export async function startForwardedAgentHarness(
  keyType: 'ed25519' | 'rsa' | 'ecdsa' = 'ed25519',
): Promise<ForwardedAgentHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-agent-'));
  const userKey = utils.parseKey(generateKeyPair(keyType).private) as ParsedKey;
  const userAgentPath = path.join(dir, 'user-agent.sock');
  const userAgent = await startUserAgent(userAgentPath, userKey);

  let resolveClient: (client: ClientWithUser) => void;
  const serverSide = new Promise<ClientWithUser>((resolve) => {
    resolveClient = resolve;
  });

  const server = new Server({ hostKeys: [generateKeyPair('ed25519').private] }, (connection) => {
    const conn = connection as ClientWithUser;
    conn.on('authentication', (ctx) => ctx.accept());
    conn.on('session', (accept) => {
      const session = accept();
      session.on('auth-agent', (acceptAgent) => {
        if (typeof acceptAgent === 'function') acceptAgent();
        conn.agentForwardingEnabled = true;
      });
      // The client asks for agent forwarding before exec, so it is enabled by now
      session.on('exec', (acceptExec) => {
        acceptExec();
        resolveClient(conn);
      });
    });
    conn.on('error', () => {});
  });
  await listen(server, 0, '127.0.0.1');
  const { port } = server.address() as net.AddressInfo;

  const sshClient = new Client();
  sshClient.on('error', () => {});
  sshClient.on('ready', () => sshClient.exec('git-receive-pack', { agentForward: true }, () => {}));
  sshClient.connect({
    host: '127.0.0.1',
    port,
    username: 'git',
    agent: userAgentPath,
    agentForward: true,
  });

  const client = await serverSide;

  return {
    client,
    userKey,
    userAgentPath,
    close: async () => {
      sshClient.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => userAgent.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function listAgentKeys(socketPath: string): Promise<ParsedKey[]> {
  const agent = new OpenSSHAgent(socketPath);
  return new Promise((resolve, reject) =>
    agent.getIdentities((err, keys) => (err ? reject(err) : resolve(keys as ParsedKey[]))),
  );
}
