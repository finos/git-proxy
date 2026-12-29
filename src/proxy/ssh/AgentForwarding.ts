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

/**
 * SSH Agent Forwarding Implementation
 *
 * This module handles SSH agent forwarding, allowing the Git Proxy to use
 * the client's SSH agent to authenticate to remote Git servers without
 * ever receiving the private key.
 */

import { SSHAgentProxy } from './AgentProxy';
import { ClientWithUser } from './types';
import {
  getProtocol,
  getChannelManager,
  findAvailableChannelId,
  getChannelModule,
} from './sshInternals';

// Import BaseAgent from ssh2 for custom agent implementation.
// Like the other accesses in ./sshInternals, this path is not in ssh2's
// package.json "exports". Verified working on ssh2 ~1.17.0.
const { BaseAgent } = require('ssh2/lib/agent.js');

// SSH_AGENT_RSA_SHA2_256 / SSH_AGENT_RSA_SHA2_512 sign request flags
const SIGN_FLAGS: Record<string, number> = { sha256: 2, sha512: 4 };

// Keyed by connection, so every agent instance on one connection shares the lock
const operationChains = new WeakMap<ClientWithUser, Promise<void>>();

/**
 * Lazy SSH Agent implementation that extends ssh2's BaseAgent.
 * Opens temporary agent channels on-demand when GitHub requests signatures.
 *
 * IMPORTANT: Agent operations are serialized per connection to prevent channel ID conflicts.
 * Only one agent operation (getIdentities or sign) can be active at a time.
 */
export class LazySSHAgent extends BaseAgent {
  private openChannelFn: (client: ClientWithUser) => Promise<SSHAgentProxy | null>;
  private client: ClientWithUser;

  constructor(
    openChannelFn: (client: ClientWithUser) => Promise<SSHAgentProxy | null>,
    client: ClientWithUser,
  ) {
    super();
    this.openChannelFn = openChannelFn;
    this.client = client;
  }

  /**
   * Execute an operation with exclusive lock using Promise chain.
   */
  private async executeWithLock<T>(operation: () => Promise<T>): Promise<T> {
    const chain = operationChains.get(this.client) ?? Promise.resolve();
    const result = chain.then(
      () => operation(),
      () => operation(),
    );

    // Update chain to wait for this operation (but ignore result)
    operationChains.set(
      this.client,
      result.then(
        () => {},
        () => {},
      ),
    );

    return result;
  }

  /**
   * Get list of identities from the client's forwarded agent
   */
  getIdentities(callback: (err: Error | null, keys?: any[]) => void): void {
    console.log('[LazyAgent] getIdentities called');

    // Wrap the operation in a lock to prevent concurrent channel usage
    this.executeWithLock(async () => {
      console.log('[LazyAgent] Lock acquired, opening temporary channel');
      let agentProxy: SSHAgentProxy | null = null;

      try {
        agentProxy = await this.openChannelFn(this.client);
        if (!agentProxy) {
          throw new Error('Could not open agent channel');
        }

        const identities = await agentProxy.getIdentities();
        console.log('[LazyAgent] Identities:', identities);
        console.log('--------------------------------');
        console.log('[LazyAgent] AgentProxy client details: ', {
          agentChannel: this.client.agentChannel,
          agentProxy: this.client.agentProxy,
          agentForwardingEnabled: this.client.agentForwardingEnabled,
          clientIp: this.client.clientIp,
          authenticatedUser: this.client.authenticatedUser,
        });

        // ssh2's AgentContext.init() calls parseKey() on every key we return.
        // We need to return the raw pubKeyBlob Buffer, which parseKey() can parse
        // into a proper ParsedKey object.
        const keys = identities.map((identity) => identity.publicKeyBlob);

        console.log(`[LazyAgent] Returning ${keys.length} identities`);
        if (keys.length === 0) {
          throw new Error(
            'No identities found. Run ssh-add <key> on this terminal to add your SSH key.',
          );
        }

        // Close the temporary agent channel
        if (agentProxy) {
          agentProxy.close();
          console.log('[LazyAgent] Closed temporary agent channel after getIdentities');
        }

        callback(null, keys);
      } catch (err: any) {
        console.error('[LazyAgent] Error getting identities:', err);
        if (agentProxy) {
          agentProxy.close();
        }
        callback(err);
      }
    }).catch((err) => {
      console.error('[LazyAgent] Unexpected error in executeWithLock:', err);
      callback(err);
    });
  }

  /**
   * Sign data with a specific key using the client's forwarded agent
   */
  sign(
    pubKey: any,
    data: Buffer,
    options: any,
    callback?: (err: Error | null, signature?: Buffer) => void,
  ): void {
    if (typeof options === 'function') {
      callback = options;
    }

    if (!callback) {
      callback = () => {};
    }

    console.log('[LazyAgent] sign called');

    // Wrap the operation in a lock to prevent concurrent channel usage
    this.executeWithLock(async () => {
      console.log('[LazyAgent] Lock acquired, opening temporary channel for signing');
      let agentProxy: SSHAgentProxy | null = null;

      try {
        agentProxy = await this.openChannelFn(this.client);
        if (!agentProxy) {
          throw new Error('Could not open agent channel');
        }
        let pubKeyBlob: Buffer;

        if (typeof pubKey.getPublicSSH === 'function') {
          pubKeyBlob = pubKey.getPublicSSH();
        } else if (Buffer.isBuffer(pubKey)) {
          pubKeyBlob = pubKey;
        } else {
          console.error('[LazyAgent] Unknown pubKey format:', Object.keys(pubKey || {}));
          throw new Error('Invalid pubKey format - cannot extract SSH wire format');
        }

        const flags = typeof options === 'object' ? (SIGN_FLAGS[options?.hash] ?? 0) : 0;
        const signature = await agentProxy.sign(pubKeyBlob, data, flags);
        console.log(`[LazyAgent] Signature received (${signature.length} bytes)`);

        if (agentProxy) {
          agentProxy.close();
          console.log('[LazyAgent] Closed temporary agent channel after sign');
        }

        callback!(null, signature);
      } catch (err: any) {
        console.error('[LazyAgent] Error signing data:', err);
        if (agentProxy) {
          agentProxy.close();
        }
        callback!(err);
      }
    }).catch((err) => {
      console.error('[LazyAgent] Unexpected error in executeWithLock:', err);
      callback!(err);
    });
  }

  /**
   * Send a raw agent request to the client's forwarded agent and return its raw reply
   */
  relay(message: Buffer): Promise<Buffer> {
    return this.executeWithLock(async () => {
      const agentProxy = await this.openChannelFn(this.client);
      if (!agentProxy) {
        throw new Error('Could not open agent channel');
      }
      try {
        return await agentProxy.sendMessage(message);
      } finally {
        agentProxy.close();
      }
    });
  }
}

/**
 * Open a temporary agent channel to communicate with the client's forwarded agent
 * This channel is used for a single request and then closed
 *
 * IMPORTANT: This function manipulates ssh2 internals (_protocol, _chanMgr, _handlers)
 * because ssh2 does not expose a public API for opening agent channels from server side.
 *
 * @param client - The SSH client connection with agent forwarding enabled
 * @returns Promise resolving to an SSHAgentProxy or null if failed
 */
export async function openTemporaryAgentChannel(
  client: ClientWithUser,
): Promise<SSHAgentProxy | null> {
  // All ssh2 internals access goes through ./sshInternals, which throws a
  // clear version-aware error if the internal API has changed.
  let proto;
  let chanMgr;
  let channelModule;
  try {
    proto = getProtocol(client);
    chanMgr = getChannelManager(client);
    channelModule = getChannelModule();
  } catch (err) {
    console.error('[SSH]', err instanceof Error ? err.message : String(err));
    return null;
  }

  // 0 is typically the main session, start scanning from 1
  const localChan = findAvailableChannelId(chanMgr, 1);

  console.log(`[SSH] Opening agent channel with ID ${localChan}`);

  return new Promise((resolve) => {
    const originalHandler = proto._handlers.CHANNEL_OPEN_CONFIRMATION;

    const restoreHandler = () => {
      if (originalHandler) {
        proto._handlers.CHANNEL_OPEN_CONFIRMATION = originalHandler;
      } else {
        delete proto._handlers.CHANNEL_OPEN_CONFIRMATION;
      }
    };

    const handlerWrapper = (...args: unknown[]) => {
      if (originalHandler) {
        originalHandler(...args);
      }

      const info = args[1] as {
        recipient?: number;
        sender: number;
        window: number;
        packetSize: number;
      };
      if (info?.recipient === localChan) {
        clearTimeout(timeout);
        restoreHandler();

        try {
          const channelInfo = {
            type: 'auth-agent@openssh.com',
            incoming: {
              id: localChan,
              window: info.window,
              packetSize: info.packetSize,
              state: 'open',
            },
            outgoing: {
              id: info.sender,
              window: 2 * 1024 * 1024, // 2MB default
              packetSize: 32 * 1024, // 32KB default
              state: 'open',
            },
          };

          const channel = new channelModule.Channel(client, channelInfo, { server: true });

          // Register channel with ChannelManager
          chanMgr._channels[localChan] = channel;
          chanMgr._count++;

          const agentProxy = new SSHAgentProxy(
            channel as ConstructorParameters<typeof SSHAgentProxy>[0],
          );
          resolve(agentProxy);
        } catch (err) {
          console.error('[SSH] Failed to create Channel/AgentProxy:', err);
          resolve(null);
        }
      }
    };

    proto._handlers.CHANNEL_OPEN_CONFIRMATION = handlerWrapper;

    const timeout = setTimeout(() => {
      console.error('[SSH] Timeout waiting for channel confirmation');
      restoreHandler();
      resolve(null);
    }, 5000);

    proto.openssh_authAgent(localChan, channelModule.MAX_WINDOW, channelModule.PACKET_SIZE);
  });
}

/**
 * Create a "lazy" agent that opens channels on-demand when GitHub requests signatures
 *
 * @param client - The SSH client connection with agent forwarding enabled
 * @returns A LazySSHAgent instance
 */
export function createLazyAgent(client: ClientWithUser): LazySSHAgent {
  return new LazySSHAgent(openTemporaryAgentChannel, client);
}
