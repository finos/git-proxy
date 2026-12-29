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

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

export interface PushFixture {
  /** The developer's repository, where pushed commits are made */
  client: string;
  proxyGitPath: string;
  repoName: string;
  /** The proxy's clone */
  repo: string;
  git: (cwd: string, ...args: string[]) => string;
  commit: (message: string) => string;
  /** Make `count` empty commits at once and return the last one */
  commits: (count: number) => string;
  cleanup: () => void;
}

/** A client that pushed `history` commits to an upstream, and the proxy's shallow clone of it */
export const createPushFixture = (history = 1): PushFixture => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'git-proxy-push-'));
  const upstream = path.join(root, 'upstream.git');
  const client = path.join(root, 'client');
  const proxyGitPath = path.join(root, 'proxy');
  const repoName = 'repo';
  const repo = path.join(proxyGitPath, repoName);

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  const commit = (message: string) => {
    git(client, 'commit', '-q', '--allow-empty', '-m', message);
    return git(client, 'rev-parse', 'HEAD');
  };
  const commits = (count: number) => {
    const branch = git(client, 'symbolic-ref', 'HEAD');
    let stream = '';
    for (let i = 1; i <= count; i++) {
      const message = `commit ${i}\n`;
      stream +=
        `commit ${branch}\nmark :${i}\n` +
        `committer Test <test@example.com> ${1700000000 + i} +0000\n` +
        `data ${message.length}\n${message}` +
        `from ${i === 1 ? git(client, 'rev-parse', 'HEAD') : `:${i - 1}`}\n\n`;
    }
    execFileSync('git', ['fast-import', '--quiet'], { cwd: client, input: stream });
    return git(client, 'rev-parse', 'HEAD');
  };

  git(root, 'init', '-q', '--bare', '-b', 'main', upstream);
  git(root, 'init', '-q', '-b', 'main', client);
  git(client, 'config', 'user.name', 'Test');
  git(client, 'config', 'user.email', 'test@example.com');
  git(client, 'config', 'commit.gpgsign', 'false');
  git(client, 'config', 'tag.gpgsign', 'false');
  for (let i = 1; i <= history; i++) {
    commit(`history ${i}`);
  }
  git(client, 'push', '-q', upstream, 'main');
  fs.mkdirSync(proxyGitPath);
  git(root, 'clone', '-q', '--depth=1', pathToFileURL(upstream).href, repo);

  return {
    client,
    proxyGitPath,
    repoName,
    repo,
    git,
    commit,
    commits,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
};

export const pktLine = (payload: string | Buffer): Buffer => {
  const data = Buffer.from(payload);
  return Buffer.concat([Buffer.from((data.length + 4).toString(16).padStart(4, '0')), data]);
};

export const FLUSH = Buffer.from('0000');

/** A receive-pack request updating one ref, with a pack of the objects `revs` selects */
export const pushRequest = (
  fixture: PushFixture,
  options: {
    ref: string;
    from: string;
    to: string;
    revs: string[];
    sideband?: boolean;
    reportStatus?: boolean;
  },
): Buffer => {
  const { ref, from, to, revs, sideband = true, reportStatus = true } = options;
  const capabilities = [reportStatus && 'report-status', sideband && 'side-band-64k']
    .filter(Boolean)
    .join(' ');
  const pack = execFileSync('git', ['pack-objects', '-q', '--revs', '--thin', '--stdout'], {
    cwd: fixture.client,
    input: `${revs.join('\n')}\n`,
    maxBuffer: 256 * 1024 * 1024,
  });
  return Buffer.concat([pktLine(`${from} ${to} ${ref}\0${capabilities}\n`), FLUSH, pack]);
};
