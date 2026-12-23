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
 * A real upstream git host for integration tests: an HTTPS server that serves bare repositories
 * through `git http-backend` (the same CGI that backs most self-hosted forges), plus the one
 * Forgejo API endpoint the proxy calls to find out who a token belongs to (`GET /api/v1/user`).
 *
 * Nothing about git is faked: clones, fetches and pushes are answered by git itself, so a test that
 * passes here has had its bytes accepted by a real `receive-pack`.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HTTP_BACKEND = (() => {
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  return path.join(execPath, 'git-http-backend');
})();

export interface UpstreamIdentity {
  login: string;
  id: number;
  email: string;
}

export interface UpstreamRequest {
  method: string;
  path: string;
  service: string | null;
  user: string | null;
  status: number;
  at: number;
}

export interface Upstream {
  /** e.g. https://127.0.0.1:41234 */
  baseUrl: string;
  host: string; // 127.0.0.1
  port: number;
  /** Directory that holds `<owner>/<repo>.git` bare repositories. */
  root: string;
  /** PEM of the self-signed certificate, for NODE_EXTRA_CA_CERTS / GIT_SSL_CAINFO. */
  caFile: string;
  /** Every request the upstream saw, oldest first. */
  requests: UpstreamRequest[];
  /** Register a personal access token and the identity the API reports for it. */
  addToken(token: string, identity: UpstreamIdentity): void;
  /** Make `GET /api/v1/user` misbehave for the next calls (for #1907-style tests). */
  setIdentityBehaviour(b: 'ok' | 'error500' | 'hang'): void;
  /** Create an empty bare repo, or one seeded with an initial commit on `main`. */
  createRepo(
    owner: string,
    name: string,
    opts?: { seed?: boolean; defaultBranch?: string },
  ): string;
  /** URL of a repo on the upstream, e.g. https://127.0.0.1:41234/owner/repo.git */
  repoUrl(owner: string, name: string): string;
  /** Path of a bare repo on disk. */
  repoPath(owner: string, name: string): string;
  /** `git rev-parse` inside the bare repo; returns null when the ref doesn't exist. */
  refSha(owner: string, name: string, ref: string): string | null;
  /** True if the object exists in the upstream's object store (reachable or not). */
  hasObject(owner: string, name: string, sha: string): boolean;
  /** Require valid credentials for reads (info/refs + upload-pack) on this repo, like a private repo. */
  setPrivate(owner: string, name: string, isPrivate?: boolean): void;
  /**
   * Make the next `count` git requests for `service` on any repo answer with `status` instead of
   * reaching git (e.g. 500 on upload-pack to break the proxy's clone).
   */
  failNext(
    service: 'git-upload-pack' | 'git-receive-pack',
    status: number,
    count?: number,
    method?: 'GET' | 'POST',
  ): void;
  /** Count receive-pack POSTs that reached the upstream for a repo. */
  receivePackCount(owner: string, name: string): number;
  close(): Promise<void>;
}

function makeCert(dir: string): { key: string; cert: string } {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '2',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
  return { key, cert };
}

function basicUser(req: IncomingMessage): { user: string; pass: string } | null {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Basic ')) return null;
  const [user, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return { user, pass: rest.join(':') };
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startUpstream(): Promise<Upstream> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-upstream-'));
  const root = path.join(dir, 'repos');
  fs.mkdirSync(root);
  const { key, cert } = makeCert(dir);

  const tokens = new Map<string, UpstreamIdentity>();
  const requests: UpstreamRequest[] = [];
  let identityBehaviour: 'ok' | 'error500' | 'hang' = 'ok';
  const privateRepos = new Set<string>();
  const failures: Array<{ service: string; status: number; remaining: number; method?: string }> =
    [];
  const repoKey = (p: string) => {
    const m = p.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/);
    return m ? `${m[1]}/${m[2]}` : '';
  };

  const handleApi = (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (url.pathname !== '/api/v1/user') {
      res.writeHead(404).end();
      return;
    }
    if (identityBehaviour === 'hang') return; // never answer
    if (identityBehaviour === 'error500') {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end('{"message":"boom"}');
      return;
    }
    const auth = req.headers.authorization ?? '';
    const token = auth.replace(/^(token|Bearer)\s+/i, '');
    const id = tokens.get(token);
    if (!id) {
      res
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end('{"message":"token is required"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(id));
  };

  const handleGit = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const creds = basicUser(req);
    const service =
      url.searchParams.get('service') ??
      (url.pathname.endsWith('/git-receive-pack')
        ? 'git-receive-pack'
        : url.pathname.endsWith('/git-upload-pack')
          ? 'git-upload-pack'
          : null);
    const entry: UpstreamRequest = {
      method: req.method ?? 'GET',
      path: url.pathname,
      service,
      user: creds?.user ?? null,
      status: 0,
      at: Date.now(),
    };
    requests.push(entry);

    const failure = failures.find(
      (f) => f.service === service && f.remaining > 0 && (!f.method || f.method === req.method),
    );
    if (failure) {
      failure.remaining--;
      entry.status = failure.status;
      res.writeHead(failure.status, { 'Content-Type': 'text/plain' }).end('injected failure');
      return;
    }

    // Pushes (and reads of private repos) need credentials, like any real forge. A registered token
    // is accepted as the password; the username must be the token's owner.
    const needsAuth = service === 'git-receive-pack' || privateRepos.has(repoKey(url.pathname));
    if (needsAuth) {
      const id = creds ? tokens.get(creds.pass) : undefined;
      const known = !!id && id.login === creds!.user;
      if (!known) {
        entry.status = 401;
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="upstream"' }).end();
        return;
      }
    }

    const body = await readBody(req);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.replace(/^\?/, ''),
      REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      CONTENT_LENGTH: String(body.length),
      REMOTE_USER: creds?.user ?? '',
      REMOTE_ADDR: '127.0.0.1',
      GIT_PROTOCOL: (req.headers['git-protocol'] as string) ?? '',
      HTTP_CONTENT_ENCODING: (req.headers['content-encoding'] as string) ?? '',
    };
    const child = spawn(HTTP_BACKEND, [], { env });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.stdin.on('error', () => {}); // backend may exit before reading (e.g. it rejected the request)
    child.stdin.end(body);
    child.on('close', () => {
      const all = Buffer.concat(out);
      const sep = all.indexOf('\r\n\r\n');
      const headEnd = sep >= 0 ? sep : all.indexOf('\n\n');
      const headLen = sep >= 0 ? 4 : 2;
      const head = all.subarray(0, Math.max(headEnd, 0)).toString('latin1');
      const payload = headEnd >= 0 ? all.subarray(headEnd + headLen) : all;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = parseInt(v, 10);
        else headers[k] = v;
      }
      entry.status = status;
      if (err.length && status >= 400)
        headers['X-Backend-Error'] = Buffer.concat(err)
          .toString()
          .slice(0, 200)
          .replace(/\s+/g, ' ');
      res.writeHead(status, headers).end(payload);
    });
  };

  const server = https.createServer(
    { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
    (req, res) => {
      const url = new URL(req.url ?? '/', 'https://127.0.0.1');
      if (url.pathname.startsWith('/api/')) handleApi(req, res, url);
      else
        handleGit(req, res, url).catch((e) => {
          res.writeHead(500).end(String(e));
        });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `https://127.0.0.1:${port}`;

  const repoPath = (owner: string, name: string) => path.join(root, owner, `${name}.git`);
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).trim();

  return {
    baseUrl,
    host: '127.0.0.1',
    port,
    root,
    caFile: cert,
    requests,
    addToken: (token, identity) => tokens.set(token, identity),
    setIdentityBehaviour: (b) => {
      identityBehaviour = b;
    },
    setPrivate: (owner, name, isPrivate = true) => {
      if (isPrivate) privateRepos.add(`${owner}/${name}`);
      else privateRepos.delete(`${owner}/${name}`);
    },
    failNext: (service, status, count = 1, method) => {
      failures.push({ service, status, remaining: count, method });
    },
    createRepo(owner, name, opts = {}) {
      const bare = repoPath(owner, name);
      const branch = opts.defaultBranch ?? 'main';
      fs.mkdirSync(path.dirname(bare), { recursive: true });
      git(root, ['init', '-q', '--bare', `--initial-branch=${branch}`, bare]);
      git(bare, ['config', 'http.receivepack', 'true']);
      if (opts.seed !== false) {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-seed-'));
        git(work, ['init', '-q', `--initial-branch=${branch}`]);
        git(work, ['config', 'user.name', 'Seed']);
        git(work, ['config', 'user.email', 'seed@example.com']);
        fs.writeFileSync(path.join(work, 'README.md'), `# ${owner}/${name}\n`);
        git(work, ['add', '.']);
        git(work, ['commit', '-q', '-m', 'Initial commit']);
        git(work, ['push', '-q', bare, `HEAD:refs/heads/${branch}`]);
        fs.rmSync(work, { recursive: true, force: true });
      }
      return bare;
    },
    repoUrl: (owner, name) => `${baseUrl}/${owner}/${name}.git`,
    repoPath,
    refSha(owner, name, ref) {
      try {
        return git(repoPath(owner, name), ['rev-parse', '--verify', '-q', ref]);
      } catch {
        return null;
      }
    },
    hasObject(owner, name, sha) {
      try {
        git(repoPath(owner, name), ['cat-file', '-e', sha]);
        return true;
      } catch {
        return false;
      }
    },
    receivePackCount: (owner, name) =>
      requests.filter(
        (r) =>
          r.method === 'POST' &&
          r.service === 'git-receive-pack' &&
          r.path.startsWith(`/${owner}/${name}`),
      ).length,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
        fs.rmSync(dir, { recursive: true, force: true });
      }),
  };
}
