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

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runGit, stripAnsi } from './harness/git';
import { startProxy } from './harness/proxy';
import { startUpstream, type Upstream } from './harness/upstream';
import { createWorld, listRemoteDir, type World } from './harness/world';

// ---------------------------------------------------------------------------------------------
// Plugin and event-handler sources written into the proxy's cwd
// ---------------------------------------------------------------------------------------------

const LIB = String.raw`
const fs = require('fs');
const path = require('path');
const MARKERS = path.join(__dirname, '..', 'markers');
fs.mkdirSync(MARKERS, { recursive: true });
const record = (file, entry) =>
  fs.appendFileSync(path.join(MARKERS, file), JSON.stringify(entry) + '\n');
const messages = (action) => (action.commitData || []).map((c) => c.message || '').join('\n');
const step = (name, extra) => Object.assign(
  { id: name, stepName: name, content: null, error: false, errorMessage: null,
    blocked: false, blockedMessage: null, logs: [] }, extra);
const pushPlugin = (o) => Object.assign({ isGitProxyPlugin: true, isGitProxyPushActionPlugin: true }, o);
const pullPlugin = (o) => Object.assign({ isGitProxyPlugin: true, isGitProxyPullActionPlugin: true }, o);
module.exports = { fs, path, record, messages, step, pushPlugin, pullPlugin };
`;

/** One passing recorder per push phase; each adds a step so its placement shows in the audit. */
const RECORDERS = String.raw`
const { fs, path, record, step, pushPlugin } = require('./_lib.cjs');
const recorder = (name, phase) => pushPlugin({
  phase,
  displayName: name,
  exec: async (req, action) => {
    record('push.jsonl', {
      plugin: name, phase, id: action.id, commitTo: action.commitTo, type: action.type,
      user: action.user || null,
      hasCheckout: !!action.proxyGitPath && fs.existsSync(path.join(action.proxyGitPath, action.repoName)),
      hasDiff: typeof action.diff === 'string',
      diffHasProbe: typeof action.diff === 'string' && action.diff.includes('PHASE_PROBE'),
      steps: (action.steps || []).map((s) => s.stepName),
    });
    action.addStep(step(name, { logs: [name + ' - saw ' + (action.commitData || []).length + ' commit(s)'] }));
    return action;
  },
  onChainSuccess: async (req, action) => {
    record('success.jsonl', { plugin: name, commitTo: action.commitTo });
  },
});
module.exports = {
  afterPermissions: recorder('RecordAfterPermissions', 'AFTER_PERMISSIONS'),
  afterCheckout: recorder('RecordAfterCheckout', 'AFTER_CHECKOUT'),
  afterDiff: recorder('RecordAfterDiff', 'AFTER_DIFF'),
  beforeApproval: recorder('RecordBeforeApproval', 'BEFORE_APPROVAL'),
};
`;

/** Plugins that fail only when a commit message (or the diff) asks them to. */
const GATES = String.raw`
const { messages, step, pushPlugin } = require('./_lib.cjs');
module.exports = {
  gate: pushPlugin({
    phase: 'AFTER_PERMISSIONS', displayName: 'TestGate', isCollectible: false,
    exec: async (req, action) => {
      if (messages(action).includes('[plugin-block]')) {
        action.addStep(step('TestGate', { error: true,
          errorMessage: 'Push rejected by TestGate plugin: commits tagged [plugin-block] are not allowed' }));
      }
      return action;
    },
  }),
  collectGate: pushPlugin({
    phase: 'AFTER_PERMISSIONS', displayName: 'TestCollectGate', isCollectible: true,
    exec: async (req, action) => {
      if (messages(action).includes('[plugin-collect]')) {
        action.addStep(step('TestCollectGate', { error: true,
          errorMessage: 'TestCollectGate: commits tagged [plugin-collect] need a ticket' }));
      }
      return action;
    },
  }),
  thrower: pushPlugin({
    phase: 'AFTER_CHECKOUT', displayName: 'TestThrower',
    exec: async (req, action) => {
      if (messages(action).includes('[plugin-throw]')) throw new Error('boom from TestThrower');
      return action;
    },
  }),
  diffGate: pushPlugin({
    phase: 'AFTER_DIFF', displayName: 'TestDiffGate',
    exec: async (req, action) => {
      if (typeof action.diff === 'string' && action.diff.includes('PLUGIN_FORBIDDEN_CONTENT')) {
        action.addStep(step('TestDiffGate', { error: true,
          errorMessage: 'TestDiffGate: the diff adds PLUGIN_FORBIDDEN_CONTENT' }));
      }
      return action;
    },
  }),
};
`;

/** A recorder listed after gates.cjs in the config: it runs after them in the same phase. */
const LATE = String.raw`
const { record, pushPlugin } = require('./_lib.cjs');
module.exports = pushPlugin({
  phase: 'AFTER_PERMISSIONS', displayName: 'LateRecorder',
  exec: async (req, action) => {
    record('push.jsonl', { plugin: 'LateRecorder', phase: 'AFTER_PERMISSIONS', id: action.id,
      commitTo: action.commitTo, steps: (action.steps || []).map((s) => s.stepName) });
    return action;
  },
});
`;

/** Pull plugins: one reads the raw upload-pack request, one blocks fetches of acme/fetchblock. */
const PULL = String.raw`
const zlib = require('zlib');
const { fs, record, step, pullPlugin } = require('./_lib.cjs');
const parse = (req) => {
  let body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (body[0] === 0x1f && body[1] === 0x8b) body = zlib.gunzipSync(body);
  const text = body.toString('latin1');
  return {
    command: (text.match(/command=([a-z-]+)/) || [])[1] || 'v0-fetch',
    wants: [...text.matchAll(/want ([0-9a-f]{40})/g)].map((m) => m[1]),
    haves: [...text.matchAll(/have ([0-9a-f]{40})/g)].map((m) => m[1]),
  };
};
module.exports = {
  inspect: pullPlugin({
    phase: 'AFTER_AUTHORISATION', displayName: 'InspectPull',
    exec: async (req, action) => {
      record('pull.jsonl', Object.assign({
        id: action.id, type: action.type, url: action.url, project: action.project,
        repoName: action.repoName, gitProtocol: req.headers['git-protocol'] || null,
        steps: (action.steps || []).map((s) => s.stepName),
      }, parse(req)));
      return action;
    },
    onChainSuccess: async (req, action) => {
      record('pull-success.jsonl', { id: action.id, repoName: action.repoName });
    },
  }),
  gate: pullPlugin({
    phase: 'AFTER_CHECKOUT', displayName: 'TestPullGate',
    exec: async (req, action) => {
      if (action.repoName === 'fetchblock.git' && parse(req).command !== 'ls-refs') {
        action.addStep(step('TestPullGate', { error: true,
          errorMessage: 'Fetch rejected by TestPullGate: acme/fetchblock is quarantined' }));
      }
      return action;
    },
  }),
};
`;

/** Event handler that forwards every push/pull lifecycle event to a webhook in the test process. */
const WEBHOOK_HANDLER = String.raw`
const post = async function webhook(details) {
  const body = Object.assign({}, details, {
    error: details.error ? { message: details.error.message } : undefined,
  });
  await fetch(process.env.GP_TEST_EVENT_HOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
};
module.exports = {
  isGitProxyPlugin: true,
  isGitProxyEventHandlerPlugin: true,
  register(registry) {
    for (const op of ['onPush', 'onPull']) {
      registry[op]().onStarted(post).onCompleted(post).onPendingReview(post).onError(post)
        .onPermissionDenied(post);
    }
  },
};
`;

/** A second handler that always throws: it must not affect pushes or the other handler. */
const EXPLODING_HANDLER = String.raw`
module.exports = {
  isGitProxyPlugin: true,
  isGitProxyEventHandlerPlugin: true,
  register(registry) {
    registry.onPush().onStarted(function explodingHandler() {
      throw new Error('handler exploded on purpose');
    });
  },
};
`;

const PLUGIN_FILES = ['recorders.cjs', 'gates.cjs', 'late.cjs', 'pull.cjs'];

function writePlugins(cwd: string) {
  const dir = path.join(cwd, 'plugins');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(cwd, 'markers'), { recursive: true });
  fs.writeFileSync(path.join(dir, '_lib.cjs'), LIB);
  fs.writeFileSync(path.join(dir, 'recorders.cjs'), RECORDERS);
  fs.writeFileSync(path.join(dir, 'gates.cjs'), GATES);
  fs.writeFileSync(path.join(dir, 'late.cjs'), LATE);
  fs.writeFileSync(path.join(dir, 'pull.cjs'), PULL);
  fs.writeFileSync(path.join(dir, 'webhook-handler.cjs'), WEBHOOK_HANDLER);
  fs.writeFileSync(path.join(dir, 'exploding-handler.cjs'), EXPLODING_HANDLER);
}

// ---------------------------------------------------------------------------------------------
// Test-side helpers
// ---------------------------------------------------------------------------------------------

interface PushMarker {
  plugin: string;
  phase: string;
  id: string;
  commitTo: string;
  type?: string;
  user?: string | null;
  hasCheckout?: boolean;
  hasDiff?: boolean;
  diffHasProbe?: boolean;
  steps: string[];
}

interface PullMarker {
  id: string;
  type: string;
  url: string;
  project: string;
  repoName: string;
  gitProtocol: string | null;
  command: string;
  wants: string[];
  haves: string[];
  steps: string[];
}

interface LifecycleEvent {
  actionId: string;
  operation: 'push' | 'pull';
  phase: string;
  timestamp: number;
  repository: { url: string; project: string; name: string };
  user?: { username?: string; email?: string };
  error?: { message: string };
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil<T>(fn: () => T | undefined | false, what: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** A tiny webhook receiver that stands in for an external integration. */
async function startEventSink() {
  const events: LifecycleEvent[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        events.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        /* ignore malformed */
      }
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/events`,
    events,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const UNIQUE = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// ---------------------------------------------------------------------------------------------
// One proxy with every plugin and both event handlers
// ---------------------------------------------------------------------------------------------

describe('plugins and lifecycle events', () => {
  let w: World;
  let sink: Awaited<ReturnType<typeof startEventSink>>;
  const marker = (name: string) => path.join(w.proxy.cwd, 'markers', name);
  const pushMarkers = (commitTo: string) =>
    readJsonl<PushMarker>(marker('push.jsonl')).filter((m) => m.commitTo === commitTo);
  const successMarkers = (commitTo: string) =>
    readJsonl<{ plugin: string; commitTo: string }>(marker('success.jsonl')).filter(
      (m) => m.commitTo === commitTo,
    );
  const out = (r: { out: string }) => stripAnsi(r.out);
  const mainSha = () => w.upstream.refSha('acme', 'widgets', 'refs/heads/main');
  const upstreamHasTag = (t: string) =>
    w.upstream.refSha('acme', 'widgets', `refs/tags/${t}`) !== null;

  /** The audit record of a push that was blocked (blocked pushes print no dashboard link). */
  async function recordFor(commitTo: string) {
    const all = await w.api.pushes(w.adminCookie);
    const hit = all.find((p) => p.commitTo === commitTo);
    if (!hit) throw new Error(`no push record for ${commitTo}`);
    return w.getPush(hit.id);
  }

  /** Events for one action id, once `n` have arrived. */
  async function eventsFor(actionId: string, n: number) {
    await waitUntil(
      () => sink.events.filter((e) => e.actionId === actionId).length >= n,
      `${n} event(s) for ${actionId}`,
    );
    await sleep(300); // let any unexpected extra event arrive
    return sink.events.filter((e) => e.actionId === actionId);
  }

  beforeAll(async () => {
    sink = await startEventSink();
    w = await createWorld({
      repos: [
        ['acme', 'widgets'],
        ['acme', 'fetchblock'],
        ['acme', 'gadgets'],
      ],
      extraUsers: ['mallory'],
      env: { GP_TEST_EVENT_HOOK: sink.url },
      prepareCwd: writePlugins,
      config: {
        // Resolved relative to the proxy's working directory, where prepareCwd wrote them.
        plugins: PLUGIN_FILES.map((f) => `./plugins/${f}`),
        eventHandlers: ['./plugins/webhook-handler.cjs', './plugins/exploding-handler.cjs'],
        commitConfig: { message: { block: { literals: ['forbidden-word'] } } },
      },
    });
  });
  afterAll(async () => {
    await w?.stop();
    await sink?.close();
  });

  // ----- Loading -----------------------------------------------------------------------------

  it('loads duck-typed .cjs plugins and event handlers from cwd-relative config paths', () => {
    const logs = w.proxy.logs();
    expect(logs).toContain('Found 4 plugin modules');
    // 4 recorders + 4 gates + LateRecorder + 2 pull plugins; plain objects log as "Object".
    expect(logs.match(/Loaded plugin: Object/g)).toHaveLength(11);
    expect(logs).not.toContain('Failed to load plugin');
    expect(logs).toContain('Found 2 event handler module(s)');
    expect(logs.match(/Loaded event handler: /g)).toHaveLength(2);
  });

  // ----- Push plugins ------------------------------------------------------------------------

  it('passing plugins leave the push held for review and run at their documented phases', async () => {
    const ws = await w.clone('acme', 'widgets');
    const before = mainSha();
    const sha = await ws.commitFile(`probe-${UNIQUE()}.txt`, 'PHASE_PROBE\n', 'phase probe');
    const { id, result } = await w.pushPending(ws, 'origin', 'HEAD:main');
    expect(out(result)).toMatch(/\[remote rejected\] HEAD -> main \(approval required\)/);
    expect(mainSha()).toBe(before);

    const seen = pushMarkers(sha);
    expect(seen.map((m) => m.plugin)).toEqual([
      'RecordAfterPermissions',
      'LateRecorder',
      'RecordAfterCheckout',
      'RecordAfterDiff',
      'RecordBeforeApproval',
    ]);
    expect(seen.every((m) => m.id === id)).toBe(true);
    const [ap, late, ac, ad, ba] = seen;
    // AFTER_PERMISSIONS: after the authorised-list check, but before the per-user permission
    // check and before any checkout.
    expect(ap.steps).toEqual([
      'parsePackFile',
      'resolveUserFromToken',
      'checkRepoInAuthorisedList',
    ]);
    expect(ap).toMatchObject({ type: 'push', user: 'pusher', hasCheckout: false, hasDiff: false });
    expect(late.steps.at(-1)).toBe('RecordAfterPermissions');
    // AFTER_CHECKOUT: the pushed pack is in the checkout, approval not yet looked up.
    expect(ac).toMatchObject({ hasCheckout: true, hasDiff: false });
    expect(ac.steps.slice(-2)).toEqual(['pullRemote', 'writePack']);
    expect(ac.steps).not.toContain('checkIfWaitingAuth');
    // AFTER_DIFF: the diff of the push is available, secret scanning has not run.
    expect(ad).toMatchObject({ hasDiff: true, diffHasProbe: true });
    expect(ad.steps.at(-1)).toBe('diff');
    expect(ad.steps).not.toContain('scanDiff');
    // BEFORE_APPROVAL: every check has run, approval not yet requested.
    expect(ba.steps.slice(-2)).toEqual(['gitleaks', 'scanDiff']);

    const rec = await w.getPush(id);
    expect(rec.steps!.map((s) => s.stepName)).toEqual([
      'parsePackFile',
      'resolveUserFromToken',
      'checkRepoInAuthorisedList',
      'RecordAfterPermissions',
      'checkMessages',
      'checkAuthorEmails',
      'checkUserPushPermission',
      'pullRemote',
      'writePack',
      'RecordAfterCheckout',
      'checkHiddenCommits',
      'checkIfWaitingAuth',
      'executeExternalPreReceiveHook',
      'diff',
      'RecordAfterDiff',
      'gitleaks',
      'scanDiff',
      'RecordBeforeApproval',
      'authBlock',
      'clearBareClone',
    ]);
    expect(rec).toMatchObject({ blocked: true, error: false, authorised: false });
    // A plugin's own step logs are stored with the push.
    expect(rec.steps!.find((s) => s.stepName === 'RecordAfterDiff')!.logs).toEqual([
      'RecordAfterDiff - saw 1 commit(s)',
    ]);
    // onChainSuccess only runs when the chain lets the push through, not for a held push.
    expect(successMarkers(sha)).toEqual([]);
  });

  it('shows "Running <displayName>" progress for each plugin, in chain order', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile(`labels-${UNIQUE()}.txt`, 'labels\n', 'progress labels');
    const { result } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const labels = out(result)
      .split('\n')
      .map((l) => l.match(/^remote: (.+?)\.\.\.\s*$/)?.[1])
      .filter(Boolean);
    expect(labels).toEqual([
      'Resolving user from token',
      'Checking for empty branch',
      'Checking repository is authorised',
      'Running RecordAfterPermissions',
      'Running TestGate',
      'Running TestCollectGate',
      'Running LateRecorder',
      'Checking commit messages',
      'Checking author emails',
      'Checking push permissions',
      'Fetching remote repository',
      'Writing pack data',
      'Running RecordAfterCheckout',
      'Running TestThrower',
      'Checking for hidden commits',
      'Checking approval status',
      'Running pre-receive hook',
      'Computing diff',
      'Running RecordAfterDiff',
      'Running TestDiffGate',
      'Scanning for secrets',
      'Scanning diff contents',
      'Running RecordBeforeApproval',
      'Requesting approval',
    ]);
  });

  it('an approved re-push runs only the plugins before the approval check, then their onChainSuccess', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(`approved-${UNIQUE()}.txt`, 'ok\n', 'approved with plugins');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const firstRun = pushMarkers(sha).length;

    const r = await w.approveAndRepush(ws, id, 'origin', 'HEAD:main');
    expect(mainSha()).toBe(sha);
    expect(
      pushMarkers(sha)
        .slice(firstRun)
        .map((m) => m.plugin),
    ).toEqual(['RecordAfterPermissions', 'LateRecorder', 'RecordAfterCheckout']);
    expect(out(r)).toContain('Running RecordAfterCheckout...');
    expect(out(r)).not.toContain('Running RecordAfterDiff...');
    // LateRecorder has no onChainSuccess hook; the others that ran get theirs.
    expect(successMarkers(sha).map((m) => m.plugin)).toEqual([
      'RecordAfterPermissions',
      'RecordAfterCheckout',
    ]);
  });

  it('a tag push runs plugins on the tag chain, which has no AFTER_DIFF phase', async () => {
    const ws = await w.clone('acme', 'widgets');
    const tag = `v-${UNIQUE()}`;
    await ws.git('tag', '-a', tag, '-m', `release ${tag}`);
    const { id, result } = await w.pushPending(ws, 'origin', tag);
    expect(out(result)).toContain(`[remote rejected] ${tag} -> ${tag} (approval required)`);
    const seen = readJsonl<PushMarker>(marker('push.jsonl')).filter((m) => m.id === id);
    expect(seen.map((m) => m.plugin)).toEqual([
      'RecordAfterPermissions',
      'LateRecorder',
      'RecordAfterCheckout',
      'RecordBeforeApproval',
    ]);
    // On the tag chain AFTER_PERMISSIONS still precedes the permission check.
    expect(seen[0].steps).toEqual([
      'parsePackFile',
      'resolveUserFromToken',
      'checkRepoInAuthorisedList',
    ]);
    expect(seen[3].steps).not.toContain('diff');
    expect(upstreamHasTag(tag)).toBe(false);
  });

  it('a non-collectible plugin failure blocks with its message, later plugins in the phase do not run, nothing reaches upstream', async () => {
    const ws = await w.clone('acme', 'widgets');
    const before = mainSha();
    const sent = w.upstream.receivePackCount('acme', 'widgets');
    const sha = await ws.commitFile(`blocked-${UNIQUE()}.txt`, 'x\n', 'add a thing [plugin-block]');

    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain(
      'remote: \tPush rejected by TestGate plugin: commits tagged [plugin-block] are not allowed',
    );
    expect(out(r)).toMatch(/\[remote rejected\] HEAD -> main \(rejected by GitProxy\)/);
    expect(out(r)).not.toContain('GitProxy has received your push');
    expect(mainSha()).toBe(before);
    expect(w.upstream.receivePackCount('acme', 'widgets')).toBe(sent);

    // Config order: recorders.cjs, gates.cjs, late.cjs. The recorder before the gate ran; the one
    // after it did not.
    expect(pushMarkers(sha).map((m) => m.plugin)).toEqual(['RecordAfterPermissions']);
    const rec = await recordFor(sha);
    expect(rec).toMatchObject({
      error: true,
      blocked: false,
      errorMessage:
        'Push rejected by TestGate plugin: commits tagged [plugin-block] are not allowed',
    });
    expect(rec.steps!.map((s) => s.stepName)).toEqual([
      'parsePackFile',
      'resolveUserFromToken',
      'checkRepoInAuthorisedList',
      'RecordAfterPermissions',
      'TestGate',
    ]);

    // Event handlers see it as an error carrying the plugin's message.
    const ev = await eventsFor(rec.id, 2);
    expect(ev.map((e) => e.phase).sort()).toEqual(['error', 'started']);
    expect(ev.find((e) => e.phase === 'error')!.error!.message).toBe(rec.errorMessage);
  });

  it('a non-collectible plugin failure stops the chain before a core check that would also fail', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(
      `both-${UNIQUE()}.txt`,
      'x\n',
      'forbidden-word and [plugin-block]',
    );
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain('Push rejected by TestGate plugin');
    expect(out(r)).not.toContain('checks failed');
    expect(out(r)).not.toContain('The following messages are illegal');
    expect(out(r)).not.toContain('Checking commit messages...');
    const rec = await recordFor(sha);
    expect(rec.errorMessage).toBe(
      'Push rejected by TestGate plugin: commits tagged [plugin-block] are not allowed',
    );
    expect(rec.steps!.map((s) => s.stepName)).not.toContain('checkMessages');
  });

  it('a collectible plugin failure plus a core check failure are reported as one numbered message', async () => {
    const ws = await w.clone('acme', 'widgets');
    const before = mainSha();
    const sha = await ws.commitFile(
      `collect-${UNIQUE()}.txt`,
      'x\n',
      'forbidden-word and [plugin-collect]',
    );
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    const text = out(r);
    expect(text).toContain('The following 2 checks failed:');
    expect(text).toContain('1. TestCollectGate: commits tagged [plugin-collect] need a ticket');
    expect(text).toContain('2. Your push has been blocked.');
    expect(text).toContain('The following messages are illegal');
    expect(text).toMatch(/\(rejected by GitProxy\)/);
    expect(text).not.toContain('Requesting approval...');
    expect(mainSha()).toBe(before);

    const rec = await recordFor(sha);
    expect(rec.errorMessage).toMatch(
      /^The following 2 checks failed:\n\n1\. TestCollectGate: commits tagged \[plugin-collect\] need a ticket\n\n2\. Your push has been blocked\./,
    );
    const names = rec.steps!.map((s) => s.stepName);
    // The chain kept going after both failures, through to the last plugin phase...
    expect(names).toEqual(
      expect.arrayContaining(['TestCollectGate', 'checkMessages', 'pullRemote', 'scanDiff']),
    );
    expect(names).toContain('RecordBeforeApproval');
    // ...but a push that failed checks is never queued for approval.
    expect(names).not.toContain('authBlock');
    expect(pushMarkers(sha).map((m) => m.plugin)).toContain('LateRecorder');
  });

  it('a collectible plugin failing on its own keeps its own message', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(
      `solo-${UNIQUE()}.txt`,
      'x\n',
      'needs a ticket [plugin-collect]',
    );
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain(
      'remote: \tTestCollectGate: commits tagged [plugin-collect] need a ticket',
    );
    expect(out(r)).not.toContain('checks failed');
    const rec = await recordFor(sha);
    expect(rec.errorMessage).toBe('TestCollectGate: commits tagged [plugin-collect] need a ticket');
    expect(rec.steps!.map((s) => s.stepName)).not.toContain('authBlock');
  });

  it('an AFTER_DIFF plugin can block on the content of the diff', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(
      `content-${UNIQUE()}.txt`,
      'PLUGIN_FORBIDDEN_CONTENT\n',
      'innocent message',
    );
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain('remote: \tTestDiffGate: the diff adds PLUGIN_FORBIDDEN_CONTENT');
    expect(out(r)).not.toContain('Running RecordBeforeApproval...');
    const rec = await recordFor(sha);
    const names = rec.steps!.map((s) => s.stepName);
    expect(names.slice(names.indexOf('diff'))).toEqual([
      'diff',
      'RecordAfterDiff',
      'TestDiffGate',
      'clearBareClone',
    ]);
    expect(listRemoteDir(w)).toEqual([]);
  });

  it('a plugin that throws blocks the push with the error, and the push is still audited and cleaned up', async () => {
    const ws = await w.clone('acme', 'widgets');
    const before = mainSha();
    const sha = await ws.commitFile(`throw-${UNIQUE()}.txt`, 'x\n', 'make it throw [plugin-throw]');
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain(
      'An unexpected error occurred when executing the chain: boom from TestThrower',
    );
    expect(out(r)).toMatch(/\(rejected by GitProxy\)/);
    expect(mainSha()).toBe(before);
    const rec = await recordFor(sha);
    expect(rec.error).toBe(true);
    expect(rec.errorMessage).toContain('boom from TestThrower');
    // The checkout made by pullRemote was removed even though the plugin threw.
    expect(rec.steps!.map((s) => s.stepName)).toContain('clearBareClone');
    expect(listRemoteDir(w)).toEqual([]);
  });

  // ----- Pull plugins -------------------------------------------------------------------------

  it('a pull plugin sees the shas a clone and a later fetch ask for, after the authorised-list check', async () => {
    const pulls = () => readJsonl<PullMarker>(marker('pull.jsonl'));
    const successes = () => readJsonl<{ id: string }>(marker('pull-success.jsonl'));

    // Clone (protocol v2: one ls-refs POST, one fetch POST).
    let mark = pulls().length;
    const ws = await w.clone('acme', 'gadgets');
    const tip = await ws.head();
    expect(tip).toBe(w.upstream.refSha('acme', 'gadgets', 'refs/heads/main'));
    const clonePulls = pulls().slice(mark);
    expect(clonePulls.map((p) => p.command)).toEqual(['ls-refs', 'fetch']);
    const fetch = clonePulls[1];
    expect(fetch).toMatchObject({
      type: 'pull',
      url: w.upstream.repoUrl('acme', 'gadgets'),
      project: 'acme',
      repoName: 'gadgets.git',
      steps: ['checkRepoInAuthorisedList'],
      haves: [],
    });
    expect(fetch.gitProtocol).toContain('version=2');
    expect(fetch.wants).toContain(tip);
    // onChainSuccess ran once for each successful upload-pack POST.
    const okIds = successes().map((s) => s.id);
    for (const p of clonePulls) expect(okIds).toContain(p.id);

    // A new upstream commit, then `git fetch`: the plugin sees the new want and the old have.
    const other = await w.clone('acme', 'gadgets');
    const next = await other.commitFile(`up-${UNIQUE()}.txt`, 'up\n', 'upstream moves');
    await other.git('push', '-q', w.directRemote('acme', 'gadgets'), 'HEAD:refs/heads/main');
    mark = pulls().length;
    await ws.git('fetch', '-q', 'origin');
    const fetchPull = pulls()
      .slice(mark)
      .find((p) => p.command === 'fetch')!;
    expect(fetchPull.wants).toContain(next);
    expect(fetchPull.haves).toContain(tip);

    // Protocol v0: no ls-refs POST, a single upload-pack POST with no Git-Protocol header.
    mark = pulls().length;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-v0-'));
    const v0 = await runGit(
      ['-c', 'protocol.version=0', 'clone', '-q', w.remote('acme', 'gadgets'), dir],
      { env: w.gitEnv },
    );
    expect(v0.code).toBe(0);
    const v0Pulls = pulls().slice(mark);
    expect(v0Pulls).toHaveLength(1);
    expect(v0Pulls[0]).toMatchObject({ command: 'v0-fetch', gitProtocol: null });
    expect(v0Pulls[0].wants).toContain(next);
  });

  it('a pull plugin can block a fetch, and git shows its reason as a remote error', async () => {
    const mark = readJsonl<PullMarker>(marker('pull.jsonl')).length;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-blocked-clone-'));
    const r = await runGit(['clone', w.remote('acme', 'fetchblock'), dir], { env: w.gitEnv });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(
      'remote error: Fetch rejected by TestPullGate: acme/fetchblock is quarantined',
    );
    // The ref advertisement passed; the fetch was stopped and got no onChainSuccess.
    const seen = readJsonl<PullMarker>(marker('pull.jsonl')).slice(mark);
    expect(seen.map((p) => p.command)).toEqual(['ls-refs', 'fetch']);
    const okIds = readJsonl<{ id: string }>(marker('pull-success.jsonl')).map((s) => s.id);
    expect(okIds).toContain(seen[0].id);
    expect(okIds).not.toContain(seen[1].id);

    // Pull events: the blocked fetch ends in `error` with the plugin's message.
    const ev = await eventsFor(seen[1].id, 2);
    expect(ev.map((e) => `${e.operation}.${e.phase}`).sort()).toEqual([
      'pull.error',
      'pull.started',
    ]);
    expect(ev.find((e) => e.phase === 'error')!.error!.message).toBe(
      'Fetch rejected by TestPullGate: acme/fetchblock is quarantined',
    );
  });

  // ----- Lifecycle events ---------------------------------------------------------------------

  const byTime = (ev: LifecycleEvent[]) => [...ev].sort((a, b) => a.timestamp - b.timestamp);
  const phases = (ev: LifecycleEvent[]) => byTime(ev).map((e) => `${e.operation}.${e.phase}`);

  it('a held push emits started then pendingReview, with the push id, repository and resolved user', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile(`ev-${UNIQUE()}.txt`, 'ev\n', 'event pending');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const ev = byTime(await eventsFor(id, 2));
    expect(phases(ev)).toEqual(['push.started', 'push.pendingReview']);
    const repository = {
      url: w.upstream.repoUrl('acme', 'widgets'),
      project: 'acme',
      name: 'widgets.git',
    };
    expect(ev[0].repository).toEqual(repository);
    expect(ev[1].repository).toEqual(repository);
    // `started` fires before the pusher is resolved from the token.
    expect(ev[0].user).toBeUndefined();
    expect(ev[1].user).toEqual({ username: 'pusher', email: 'pusher@example.com' });
    expect(ev[1].error).toBeUndefined();
    // The handler that throws on every push.started is logged and changes nothing.
    expect(w.proxy.logs()).toContain(
      'Event handler "explodingHandler" failed for push.started: handler exploded on purpose',
    );
  });

  it('a push by a user without push rights emits permissionDenied, not error', async () => {
    const ws = await w.clone('acme', 'widgets', w.users.mallory);
    const sha = await ws.commitFile(`mallory-${UNIQUE()}.txt`, 'm\n', 'unauthorised push');
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    expect(out(r)).toContain(
      `Your push has been blocked (mallory is not allowed to push on repo ${w.upstream.repoUrl('acme', 'widgets')})`,
    );
    const rec = await recordFor(sha);
    const ev = byTime(await eventsFor(rec.id, 2));
    expect(phases(ev)).toEqual(['push.started', 'push.permissionDenied']);
    expect(ev[1].user).toEqual({ username: 'mallory', email: 'mallory@example.com' });
    // AFTER_PERMISSIONS plugins run before the per-user permission check, so they saw this push.
    expect(pushMarkers(sha).map((m) => m.plugin)).toEqual([
      'RecordAfterPermissions',
      'LateRecorder',
    ]);
  });

  it('a push blocked by a policy check emits error with the message the user saw', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(`policy-${UNIQUE()}.txt`, 'p\n', 'contains forbidden-word');
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    const rec = await recordFor(sha);
    const ev = byTime(await eventsFor(rec.id, 2));
    expect(phases(ev)).toEqual(['push.started', 'push.error']);
    expect(ev[1].error!.message).toBe(rec.errorMessage);
    expect(ev[1].error!.message).toContain('The following messages are illegal');
    expect(ev[1].user).toEqual({ username: 'pusher', email: 'pusher@example.com' });
  });

  it('approving emits nothing; the approved re-push emits started then completed', async () => {
    const ws = await w.clone('acme', 'widgets');
    const sha = await ws.commitFile(`ev-approve-${UNIQUE()}.txt`, 'a\n', 'event approve');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    await eventsFor(id, 2);
    expect((await w.api.approve(await w.approverCookie(), id)).ok).toBe(true);
    await sleep(1000);
    expect(sink.events.filter((e) => e.actionId === id)).toHaveLength(2);

    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).toBe(0);
    expect(mainSha()).toBe(sha);
    const ev = await eventsFor(id, 4);
    expect(phases(ev)).toEqual([
      'push.started',
      'push.pendingReview',
      'push.started',
      'push.completed',
    ]);
    expect(byTime(ev)[3].user).toEqual({ username: 'pusher', email: 'pusher@example.com' });
  });

  it('rejecting with a reason emits nothing, and the reason is not in any event', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile(`ev-reject-${UNIQUE()}.txt`, 'r\n', 'event reject');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    await eventsFor(id, 2);
    const reason = `No ticket reference ${UNIQUE()}`;
    expect((await w.api.reject(await w.approverCookie(), id, reason)).ok).toBe(true);
    await sleep(1000);
    expect(sink.events.filter((e) => e.actionId === id)).toHaveLength(2);
    expect(JSON.stringify(sink.events)).not.toContain(reason);

    // Pushing the rejected commits again is a new review cycle for the same id.
    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    const ev = await eventsFor(id, 4);
    expect(phases(ev)).toEqual([
      'push.started',
      'push.pendingReview',
      'push.started',
      'push.pendingReview',
    ]);
  });

  it('cancelling emits nothing; pushing again starts a new review', async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile(`ev-cancel-${UNIQUE()}.txt`, 'c\n', 'event cancel');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    await eventsFor(id, 2);
    const pusherCookie = await w.api.login('pusher', w.users.pusher.password);
    expect((await w.api.cancel(pusherCookie, id)).ok).toBe(true);
    expect((await w.getPush(id)).canceled).toBe(true);
    await sleep(1000);
    expect(sink.events.filter((e) => e.actionId === id)).toHaveLength(2);

    const r = await ws.push('origin', 'HEAD:main');
    expect(r.code).not.toBe(0);
    const ev = await eventsFor(id, 4);
    expect(phases(ev)).toEqual([
      'push.started',
      'push.pendingReview',
      'push.started',
      'push.pendingReview',
    ]);
  });

  it('a clone emits one started/completed pair per upload-pack POST and nothing for the ref advertisement GET', async () => {
    const mark = sink.events.length;
    const isGadgetsPost = (q: { method: string; path: string; service: string | null }) =>
      q.method === 'POST' && q.service === 'git-upload-pack' && q.path.includes('/acme/gadgets');
    const isGadgetsGet = (q: { method: string; path: string }) =>
      q.method === 'GET' && q.path.includes('/acme/gadgets');
    const reqMark = w.upstream.requests.length;
    await w.clone('acme', 'gadgets');
    const reqs = w.upstream.requests.slice(reqMark);
    const posts = reqs.filter(isGadgetsPost).length;
    expect(posts).toBe(2);
    expect(reqs.filter(isGadgetsGet).length).toBeGreaterThan(0);

    await waitUntil(
      () =>
        sink.events
          .slice(mark)
          .filter((e) => e.repository.name === 'gadgets.git' && e.phase === 'completed').length >=
        posts,
      'pull completed events',
    );
    await sleep(300);
    const ev = sink.events.slice(mark).filter((e) => e.repository.name === 'gadgets.git');
    expect(ev.every((e) => e.operation === 'pull')).toBe(true);
    const ids = [...new Set(ev.map((e) => e.actionId))];
    expect(ids).toHaveLength(posts);
    for (const id of ids) {
      expect(phases(ev.filter((e) => e.actionId === id))).toEqual([
        'pull.started',
        'pull.completed',
      ]);
    }
    // Pulls carry no user: the proxy does not resolve who is cloning.
    expect(ev.every((e) => e.user === undefined)).toBe(true);
  });

  // ----- What gets logged and stored ---------------------------------------------------------------------

  it('step logs on the push record carry readable messages and never the diff', async () => {
    const ws = await w.clone('acme', 'widgets');
    const line = `unique-line-${UNIQUE()}`;
    await ws.commitFile(`logs-${UNIQUE()}.txt`, `${line}\n`, 'step log message');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const rec = await w.getPush(id);
    const logsOf = (name: string) => rec.steps!.find((s) => s.stepName === name)!.logs!;
    const url = w.upstream.repoUrl('acme', 'widgets');

    expect(logsOf('checkMessages').join('\n')).toContain(
      'checkMessages - The following messages are legal: step log message',
    );
    expect(logsOf('checkAuthorEmails').join('\n')).toContain(
      'checkAuthorEmails - The following commit author e-mails are legal: pusher@example.com',
    );
    expect(logsOf('checkUserPushPermission')).toEqual(
      expect.arrayContaining([
        `checkUserPushPermission - User pusher permission on Repo ${url}: true`,
        `checkUserPushPermission - User pusher is allowed to push on repo ${url}`,
      ]),
    );
    expect(logsOf('gitleaks')).toEqual(['gitleaks - Gitleaks is disabled, skipping.']);
    expect(logsOf('scanDiff')[0]).toBe(
      `scanDiff - Scanning diff: ${rec.commitFrom}:${rec.commitTo}`,
    );
    expect(logsOf('writePack').join('\n')).toMatch(
      /writePack - new idx files: pack-[0-9a-f]{40}\.idx/,
    );

    // The diff is stored once, on the record, not copied into step logs or the proxy's output.
    expect(JSON.stringify(rec.diff)).toContain(line);
    expect(rec.steps!.flatMap((s) => s.logs ?? []).join('\n')).not.toContain(line);
    expect(w.proxy.logs()).not.toContain(line);
  });

  it("neither the proxy's logs nor the push record contain the pack bytes or the pusher's token", async () => {
    const ws = await w.clone('acme', 'widgets');
    await ws.commitFile(`pack-${UNIQUE()}.bin`, Buffer.alloc(4096, 7), 'binary payload');
    const { id } = await w.pushPending(ws, 'origin', 'HEAD:main');
    const rec = await w.getPush(id);
    const stored = JSON.stringify(rec);
    const logs = w.proxy.logs();
    const { token } = w.users.pusher;
    const basic = Buffer.from(`pusher:${token}`).toString('base64');
    // "PACK\0\0\0\2" as raw text, as base64, and as a JSON-serialised Buffer.
    const packSignatures = ['PACK\u0000\u0000\u0000', 'UEFDSwAAAA', '80,65,67,75,0,0,0'];

    for (const haystack of [stored, logs]) {
      expect(haystack).not.toContain(token);
      expect(haystack).not.toContain(basic);
      for (const sig of packSignatures) expect(haystack).not.toContain(sig);
      // receive-pack's own report from writePack is not kept either.
      expect(haystack).not.toContain('unpack ok');
    }
    const writePack = rec.steps!.find((s) => s.stepName === 'writePack')!;
    expect(writePack.content).toBeNull();
    expect(writePack.error).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Startup behaviour with broken plugin configuration
// ---------------------------------------------------------------------------------------------

describe('plugin configuration problems at startup', () => {
  let upstream: Upstream;

  beforeAll(async () => {
    upstream = await startUpstream();
    upstream.createRepo('acme', 'widgets');
  });
  afterAll(async () => {
    await upstream?.close();
  });

  it('a plugin or event handler path that does not exist is logged and skipped; the proxy starts and serves git', async () => {
    const proxy = await startProxy(upstream, {
      repos: [['acme', 'widgets']],
      config: {
        plugins: ['/nonexistent/gitproxy-plugin.cjs'],
        eventHandlers: ['/nonexistent/gitproxy-handler.cjs'],
      },
    });
    try {
      const logs = proxy.logs();
      expect(logs).toContain(
        "Failed to load plugin: Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/nonexistent/gitproxy-plugin.cjs'",
      );
      expect(logs).toContain('Found 0 plugin modules');
      expect(logs).toContain('Failed to load event handler:');
      expect(logs).toContain('Found 0 event handler module(s)');

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-noplugin-'));
      const r = await runGit(['clone', '-q', proxy.remoteFor('acme', 'widgets'), dir], {
        env: { GIT_SSL_CAINFO: upstream.caFile },
      });
      expect(r.code).toBe(0);
      expect(fs.existsSync(path.join(dir, 'README.md'))).toBe(true);
    } finally {
      await proxy.stop();
    }
  });

  it('a plugin whose phase is on no chain lets the proxy start, then fails every git request with a readable error', async () => {
    const proxy = await startProxy(upstream, {
      repos: [['acme', 'widgets']],
      prepareCwd: (cwd) => {
        fs.writeFileSync(
          path.join(cwd, 'nophase.cjs'),
          `module.exports = { isGitProxyPlugin: true, isGitProxyPushActionPlugin: true,
             displayName: 'NoPhasePlugin', exec: async (req, action) => action };`,
        );
      },
      config: { plugins: ['./nophase.cjs'] },
    });
    try {
      expect(proxy.logs()).toContain('Loaded plugin: Object');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-nophase-'));
      const r = await runGit(['clone', '-q', proxy.remoteFor('acme', 'widgets'), dir], {
        env: { GIT_SSL_CAINFO: upstream.caFile },
      });
      expect(r.code).not.toBe(0);
      const expected =
        'Loaded plugin(s) were not added to any action chain: NoPhasePlugin (phase: none, chains: branch, tag)';
      expect(r.out).toContain(
        `remote error: An unexpected error occurred when executing the chain: ${expected}`,
      );
      expect(proxy.logs()).toContain(
        `An unexpected error occurred when executing the chain: ${expected}`,
      );
    } finally {
      await proxy.stop();
    }
  });
});
