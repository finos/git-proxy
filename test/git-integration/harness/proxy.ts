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
 * Starts the real GitProxy (index.ts: proxy + service) as a child process, the way it runs in
 * production, with its own working directory, config file and fs database. Running it out of
 * process keeps the config/db singletons of one test file from leaking into the next, and keeps
 * the test process's event loop free to serve the in-process upstream.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Upstream } from './upstream';
import { hermeticEnv } from './git';

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const UPSTREAM_PROVIDER = 'upstream';

export interface ProxyHandle {
  /** Base for git remotes: `${gitBase}/127.0.0.1:<port>/<owner>/<repo>.git` */
  gitBase: string;
  uiBase: string;
  /** Working directory of the proxy process (holds .remote, .data, the config). */
  cwd: string;
  config: Record<string, unknown>;
  /** Everything the proxy process wrote to stdout/stderr. */
  logs(): string;
  /** Proxy remote URL for a repo on the upstream. */
  remoteFor(owner: string, name: string, opts?: { withGitSuffix?: boolean }): string;
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** Deep merge for config overrides: objects merge, arrays and scalars replace. */
export function merge<T>(base: T, over: unknown): T {
  if (over === undefined) return base;
  if (Array.isArray(over) || typeof over !== 'object' || over === null) return over as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    const b = out[k];
    out[k] =
      b &&
      typeof b === 'object' &&
      !Array.isArray(b) &&
      v &&
      typeof v === 'object' &&
      !Array.isArray(v)
        ? merge(b, v)
        : v;
  }
  return out as T;
}

export interface StartProxyOptions {
  /** Repos to put on the authorised list, as [owner, name]. */
  repos: Array<[string, string]>;
  /** Merged over the base config (objects merge, arrays replace). */
  config?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  /** Called with the proxy's working directory before it starts (write hooks/, plugins, fixtures). */
  prepareCwd?: (cwd: string) => void | Promise<void>;
}

export function baseConfig(
  upstream: Upstream,
  repos: Array<[string, string]>,
): Record<string, unknown> {
  return {
    cookieSecret: 'git-integration-cookie-secret',
    csrfProtection: false,
    sessionMaxAgeHours: 12,
    rateLimit: { windowMs: 60000, limit: 100000 },
    tempPassword: { sendEmail: false, emailConfig: {} },
    authorisedList: repos.map(([owner, name]) => ({
      project: owner,
      name,
      url: upstream.repoUrl(owner, name),
    })),
    scmProviders: [
      {
        name: UPSTREAM_PROVIDER,
        type: 'forgejo',
        host: upstream.host,
        apiUrl: `${upstream.baseUrl}/api/v1`,
      },
    ],
    sink: [{ type: 'fs', enabled: true }],
    authentication: [{ type: 'local', enabled: true }],
    attestationConfig: {
      questions: [
        {
          label: 'I am happy for this to be pushed to the upstream repository',
          tooltip: { text: 'ok', links: [] },
        },
      ],
    },
  };
}

export async function startProxy(
  upstream: Upstream,
  opts: StartProxyOptions,
): Promise<ProxyHandle> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-proxy-'));
  await opts.prepareCwd?.(cwd);
  const config = merge(baseConfig(upstream, opts.repos), opts.config);
  const configFile = path.join(cwd, 'proxy.config.json');
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2));

  const [proxyPort, uiPort] = [await freePort(), await freePort()];
  const tsx = path.join(
    REPO_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
  );
  let output = '';
  const child: ChildProcess = spawn(
    tsx,
    [path.join(REPO_ROOT, 'index.ts'), '--config', configFile],
    {
      cwd,
      env: {
        ...hermeticEnv(),
        NODE_ENV: 'test',
        GIT_PROXY_SERVER_PORT: String(proxyPort),
        GIT_PROXY_UI_PORT: String(uiPort),
        GIT_PROXY_UI_HOST: `http://127.0.0.1`,
        // Real TLS verification against the upstream's self-signed cert, not REJECT_UNAUTHORIZED=0.
        NODE_EXTRA_CA_CERTS: upstream.caFile,
        GIT_SSL_CAINFO: upstream.caFile,
        TSX_TSCONFIG_PATH: path.join(REPO_ROOT, 'tsconfig.json'),
        ALLOWED_ORIGINS: '',
        // CONFIG_FILE would override --config (src/config/file.ts); never inherit it.
        CONFIG_FILE: configFile,
        ...opts.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout!.on('data', (c) => (output += c.toString()));
  child.stderr!.on('data', (c) => (output += c.toString()));

  const uiBase = `http://127.0.0.1:${uiPort}`;
  const gitBase = `http://127.0.0.1:${proxyPort}`;
  const deadline = Date.now() + (opts.startupTimeoutMs ?? 60_000);
  let exited = false;
  child.on('exit', () => (exited = true));
  for (;;) {
    if (exited) throw new Error(`proxy exited during startup:\n${output.slice(-4000)}`);
    try {
      const r = await fetch(`${uiBase}/api/v1/healthcheck`, { signal: AbortSignal.timeout(1000) });
      const p = await fetch(`${gitBase}/healthcheck`, { signal: AbortSignal.timeout(1000) });
      if (r.ok && p.status < 500) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`proxy did not become healthy:\n${output.slice(-4000)}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    gitBase,
    uiBase,
    cwd,
    config,
    logs: () => output,
    remoteFor: (owner, name, o = {}) =>
      `${gitBase}/${upstream.host}:${upstream.port}/${owner}/${name}${o.withGitSuffix === false ? '' : '.git'}`,
    stop: async () => {
      if (!exited) {
        const done = new Promise<void>((r) => child.once('exit', () => r()));
        child.kill('SIGTERM');
        const t = setTimeout(() => child.kill('SIGKILL'), 5000);
        await done;
        clearTimeout(t);
      }
      if (!process.env.KEEP_PROXY_DIRS) fs.rmSync(cwd, { recursive: true, force: true });
    },
  };
}
