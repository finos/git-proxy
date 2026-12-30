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
 * One "world" per test file: an upstream, a proxy configured for it, and a set of users whose
 * upstream tokens resolve (via the fake identity API) to GitProxy accounts with the right rights.
 */
import fs from 'node:fs';
import { Api, type PushRecord } from './api';
import { Workspace, type GitResult } from './git';
import { startProxy, type ProxyHandle } from './proxy';
import { startUpstream, type Upstream } from './upstream';

export interface TestUser {
  username: string;
  password: string;
  email: string;
  token: string;
}

export interface WorldOptions {
  /** Repos created on the upstream and put on the authorised list. Default: [['acme','widgets']]. */
  repos?: Array<[string, string]>;
  /** Repos created on the upstream but NOT authorised in the proxy. */
  unlistedRepos?: Array<[string, string]>;
  config?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  /** Write files into the proxy's working directory before it starts (hooks/, plugin modules...). */
  prepareCwd?: (cwd: string) => void | Promise<void>;
  /** Skip creating the pusher/approver accounts and grants (for identity tests that do it by hand). */
  noDefaultGrants?: boolean;
  /** Extra users with no rights at all (e.g. for permission tests). */
  extraUsers?: string[];
}

export interface World {
  upstream: Upstream;
  proxy: ProxyHandle;
  api: Api;
  adminCookie: string;
  users: { pusher: TestUser; approver: TestUser; [name: string]: TestUser };
  /** Proxy URL for a repo, with credentials for `user` embedded. */
  remote(
    owner: string,
    name: string,
    user?: TestUser | null,
    opts?: { withGitSuffix?: boolean },
  ): string;
  clone(
    owner: string,
    name: string,
    user?: TestUser | null,
    opts?: { email?: string; args?: string[] },
  ): Promise<Workspace>;
  /** Direct (proxy-bypassing) URL to the upstream with an upstream admin credential. */
  directRemote(owner: string, name: string): string;
  /** Env that lets git talk to the upstream directly over TLS. */
  gitEnv: NodeJS.ProcessEnv;
  /** Push and require the proxy to hold it for review; returns the push id. */
  pushPending(ws: Workspace, ...args: string[]): Promise<{ id: string; result: GitResult }>;
  /** Approve as the approver, re-push, and require success. */
  approveAndRepush(ws: Workspace, id: string, ...args: string[]): Promise<GitResult>;
  getPush(id: string): Promise<PushRecord>;
  approverCookie(): Promise<string>;
  stop(): Promise<void>;
}

let tokenCounter = 0;

export function extractPushId(out: string): string | null {
  const m = out.match(/dashboard\/push\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

export async function createWorld(opts: WorldOptions = {}): Promise<World> {
  const repos = opts.repos ?? [['acme', 'widgets']];
  const upstream = await startUpstream();
  for (const [o, n] of repos) upstream.createRepo(o, n);
  for (const [o, n] of opts.unlistedRepos ?? []) upstream.createRepo(o, n);

  // An upstream "site admin" used for direct seeding/verification, unknown to GitProxy.
  upstream.addToken('upstream-admin-token', {
    login: 'upstream-admin',
    id: 1,
    email: 'upadmin@example.com',
  });

  let proxy: ProxyHandle;
  try {
    proxy = await startProxy(upstream, {
      repos,
      config: opts.config,
      env: opts.env,
      prepareCwd: opts.prepareCwd,
    });
  } catch (e) {
    await upstream.close();
    throw e;
  }
  const api = new Api(proxy.uiBase);
  const adminCookie = await api.login('admin', 'admin');

  const mk = (username: string): TestUser => {
    const token = `tok-${username}-${++tokenCounter}-${Math.random().toString(36).slice(2, 8)}`;
    const u = {
      username,
      password: `${username}-pw-123!`,
      email: `${username}@example.com`,
      token,
    };
    upstream.addToken(token, { login: username, id: 100 + tokenCounter, email: u.email });
    return u;
  };
  const users: World['users'] = { pusher: mk('pusher'), approver: mk('approver') };
  for (const name of opts.extraUsers ?? []) users[name] = mk(name);

  for (const u of Object.values(users)) {
    await api.createUser(adminCookie, {
      username: u.username,
      password: u.password,
      email: u.email,
    });
  }
  for (const [o, n] of opts.noDefaultGrants ? [] : repos) {
    const id = await api.repoId(adminCookie, upstream.repoUrl(o, n));
    await api.addCanPush(adminCookie, id, users.pusher.username);
    await api.addCanAuthorise(adminCookie, id, users.approver.username);
  }

  const gitEnv: NodeJS.ProcessEnv = { GIT_SSL_CAINFO: upstream.caFile };

  const remote: World['remote'] = (owner, name, user = users.pusher, o) => {
    const u = new URL(proxy.remoteFor(owner, name, o));
    if (user) {
      u.username = user.username;
      u.password = user.token;
    }
    return u.href;
  };

  let approverCookieCache: string | null = null;
  const approverCookie = async () =>
    (approverCookieCache ??= await api.login(users.approver.username, users.approver.password));

  const world: World = {
    upstream,
    proxy,
    api,
    adminCookie,
    users,
    remote,
    gitEnv,
    async clone(owner, name, user = users.pusher, o = {}) {
      const { ws, result } = await Workspace.clone(remote(owner, name, user), {
        env: gitEnv,
        email: o.email ?? user?.email,
        name: user?.username,
        args: o.args,
      });
      if (result.code !== 0)
        throw new Error(
          `clone through proxy failed:\n${result.out}\n--- proxy logs ---\n${proxy.logs().slice(-3000)}`,
        );
      return ws;
    },
    directRemote(owner, name) {
      const u = new URL(upstream.repoUrl(owner, name));
      u.username = 'upstream-admin';
      u.password = 'upstream-admin-token';
      return u.href;
    },
    async pushPending(ws, ...args) {
      const result = await ws.push(...args);
      const id = extractPushId(result.out);
      if (!id) {
        throw new Error(
          `expected push to be held for review, got exit ${result.code}:\n${result.out}`,
        );
      }
      return { id, result };
    },
    async approveAndRepush(ws, id, ...args) {
      const res = await api.approve(await approverCookie(), id);
      if (!res.ok) throw new Error(`approve failed: ${res.status} ${await res.text()}`);
      const result = await ws.push(...args);
      if (result.code !== 0) throw new Error(`re-push after approval failed:\n${result.out}`);
      return result;
    },
    getPush: (id) => api.push(adminCookie, id),
    approverCookie,
    async stop() {
      await proxy.stop();
      await upstream.close();
    },
  };
  return world;
}

/** Read a file the proxy wrote, relative to its working directory. */
export function proxyPath(world: World, ...p: string[]): string {
  return [world.proxy.cwd, ...p].join('/');
}

export function listRemoteDir(world: World): string[] {
  const d = proxyPath(world, '.remote');
  if (!fs.existsSync(d)) return [];
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      out.push(p.slice(d.length + 1));
      if (e.isDirectory() && depth < 2) walk(p, depth + 1);
    }
  };
  walk(d, 0);
  return out;
}
