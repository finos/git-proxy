# Real-git integration suite

These tests push and fetch with the real `git` client, through the real GitProxy, to a real git server. Nothing is
mocked, and the suite does not need Docker.

```
          git clone / push / fetch                      git http-backend (HTTPS, self-signed CA)
  test ──────────────────────────────▶ GitProxy ───────────▶ upstream  + GET /api/v1/user (token → login)
  (vitest)                            (child process,          (in the test process, per file)
     │                                 own cwd + config,
     └── REST: users, grants, approve ─▶ fs database)
```

Each test file builds one or more **worlds** with `createWorld()` (`harness/world.ts`). A world is:

- **an upstream** (`harness/upstream.ts`): an HTTPS server that answers git traffic with `git http-backend`, so every
  clone, fetch and push is handled by git itself. It also fakes the one Forgejo API endpoint the proxy uses to resolve
  a token to a login. It can make repos private (`setPrivate`), inject failures (`failNext`) and break the identity
  API (`setIdentityBehaviour`).
- **a GitProxy process** (`harness/proxy.ts`): `index.ts` started with `tsx` in its own temporary working directory,
  with its own config file and fs database. Running it out of process means one file's config and database
  singletons can't leak into the next. It also keeps the test process's event loop free to serve the upstream.
- **users**: `pusher` (can push), `approver` (can authorise) and any `extraUsers`. Each one has an upstream token that
  the identity API resolves to a linked GitProxy account.

The assertions check what really happened: the upstream ref (`upstream.refSha`), whether objects exist upstream, how
many receive-pack requests reached the upstream, the git client's output, and the push record in the proxy's database.

## Running

```
npm run test:git-integration                                            # whole suite
npx vitest run --config test/git-integration/vitest.config.ts adversarial # one file
GIT_INTEGRATION_WORKERS=4 npx vitest run --config test/git-integration/vitest.config.ts
KEEP_PROXY_DIRS=1 ...   # keep each proxy's cwd (.remote, .data, config) for debugging
```

You need `git` (2.38 or later) and `openssl` on `PATH`. The secret-scanning tests that need the real scanner run only
when `gitleaks` is on `PATH` or `GITLEAKS_BIN` is set; otherwise they are skipped. The suite is separate from
`npm test`: `test/vitest.config.ts` excludes `**/git-integration/**`, and `npm run test:git-integration` runs it.

Example CI job:

```yaml
git-integration:
  runs-on: ubuntu-latest
  strategy:
    matrix:
      node: [22, 24]
  steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
      with: { node-version: '${{ matrix.node }}', cache: npm }
    - run: npm ci
    - run: npm run test:git-integration
```

## Writing tests

- **Every git command must be async** (`ws.git`, `ws.run`, `runGit`). The upstream lives in the test process, so a
  synchronous `execFileSync('git', ...)` that talks to the proxy deadlocks it.
- The harness is hermetic: git runs with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, and proxy env vars
  are dropped. Machine settings such as `push.negotiate`, commit signing or a credential helper can't change results.
- Start one world per distinct config, in `beforeAll` (a world takes about 3 s to start). Use a fresh clone or branch
  per test, and remember that approved pushes really do move the upstream.
- Raw receive-pack requests (`rawReceivePack` + `receivePackBody` + `ws.packObjects`) are for packs a normal client
  would never send. They carry `User-Agent: git/...`, because the proxy only treats git clients' requests as git.
- The push list API leaves out `steps`; fetch the full record with `w.getPush(id)`.
- When HEAD behaves wrongly, the test asserts the **correct** behaviour and is marked `it.fails`, with a `BUG` comment
  above it saying what is expected, what actually happens, and to remove `.fails` once it's fixed. Security-relevant
  ones say `SECURITY`. Once a fix lands, the `.fails` test starts failing, which is the reminder to flip it.

## Files

| File                                 | Area                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `push-lifecycle.test.ts`             | the approval gate, the audit record, self-approval, rejection reasons                     |
| `chain-and-feedback.test.ts`         | collected failures, live progress over side-band, upstream failures after approval        |
| `refs-tags-and-repush.test.ts`       | branch and tag update shapes, client protocol variants, re-push recognition, large pushes |
| `pack-parsing-coverage.test.ts`      | whether every commit in a real pack is parsed and checked                                 |
| `adversarial-pushes.test.ts`         | hand-built requests, 20k-commit hidden commits, decompression bombs, pack limits          |
| `identity-and-commit-policy.test.ts` | token identity, email spoofing, message rules, identity API outages                       |
| `pre-receive-hooks.test.ts`          | external hooks and auto-approval                                                          |
| `diff-and-secret-scanning.test.ts`   | the reviewed diff, scanDiff and gitleaks                                                  |
| `routing-and-access.test.ts`         | URL mapping, unknown repos, private repos, permissions                                    |
| `remote-clones-and-cache.test.ts`    | the proxy's own checkout and the hybrid cache                                             |
| `plugins-and-events.test.ts`         | plugins, event handlers, logging                                                          |
