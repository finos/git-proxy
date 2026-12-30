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

/** Thin client for the GitProxy service REST API, used to set up users/permissions and to review pushes. */
import { UPSTREAM_PROVIDER } from './proxy';

export interface PushRecord {
  id: string;
  authorised: boolean;
  rejected: boolean;
  blocked: boolean;
  canceled: boolean;
  error: boolean;
  errorMessage?: string | null;
  branch?: string;
  type?: string;
  commitFrom?: string;
  commitTo?: string;
  user?: string;
  userEmail?: string;
  steps?: Array<{
    stepName: string;
    error: boolean;
    errorMessage?: string | null;
    blocked?: boolean;
    blockedMessage?: string | null;
    logs?: string[];
    content?: unknown;
  }>;
  commitData?: Array<{
    message: string;
    authorEmail: string;
    author: string;
    parent: string;
    commitTimestamp?: string;
    tree?: string;
  }>;
  diff?: unknown;
  [k: string]: unknown;
}

export class Api {
  constructor(readonly base: string) {}

  async login(username: string, password: string): Promise<string> {
    const res = await fetch(`${this.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (!res.ok) throw new Error(`login ${username} failed: ${res.status} ${await res.text()}`);
    const cookie = res.headers.get('set-cookie');
    if (!cookie) throw new Error('no session cookie');
    return cookie.split(';')[0];
  }

  async req(cookie: string, method: string, p: string, body?: unknown): Promise<Response> {
    return fetch(`${this.base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async json<T = any>(cookie: string, method: string, p: string, body?: unknown): Promise<T> {
    const res = await this.req(cookie, method, p, body);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  createUser(
    admin: string,
    u: { username: string; password: string; email: string; admin?: boolean; scmLogin?: string },
  ) {
    return this.json(admin, 'POST', '/api/auth/create-user', {
      username: u.username,
      password: u.password,
      email: u.email,
      admin: !!u.admin,
      scmIdentities: { [UPSTREAM_PROVIDER]: u.scmLogin ?? u.username },
    });
  }

  repos(cookie: string): Promise<
    Array<{
      _id: string;
      url: string;
      name: string;
      project: string;
      users: { canPush: string[]; canAuthorise: string[] };
    }>
  > {
    return this.json(cookie, 'GET', '/api/v1/repo');
  }

  async repoId(cookie: string, url: string): Promise<string> {
    const r = (await this.repos(cookie)).find((x) => x.url === url);
    if (!r) throw new Error(`repo ${url} not in proxy DB`);
    return r._id;
  }

  addCanPush(cookie: string, repoId: string, username: string) {
    return this.json(cookie, 'PATCH', `/api/v1/repo/${repoId}/user/push`, { username });
  }

  addCanAuthorise(cookie: string, repoId: string, username: string) {
    return this.json(cookie, 'PATCH', `/api/v1/repo/${repoId}/user/authorise`, { username });
  }

  push(cookie: string, id: string): Promise<PushRecord> {
    return this.json(cookie, 'GET', `/api/v1/push/${id}`);
  }

  pushes(cookie: string, query = ''): Promise<PushRecord[]> {
    return this.json(cookie, 'GET', `/api/v1/push${query}`);
  }

  approve(cookie: string, id: string, questions?: unknown[]) {
    const attestation = questions ?? [
      {
        label: 'I am happy for this to be pushed to the upstream repository',
        tooltip: { text: 'ok' },
        checked: 'true',
      },
    ];
    return this.req(cookie, 'POST', `/api/v1/push/${id}/authorise`, { params: { attestation } });
  }

  reject(cookie: string, id: string, reason?: string) {
    return this.req(
      cookie,
      'POST',
      `/api/v1/push/${id}/reject`,
      reason === undefined ? {} : { reason },
    );
  }

  cancel(cookie: string, id: string) {
    return this.req(cookie, 'POST', `/api/v1/push/${id}/cancel`, {});
  }
}
