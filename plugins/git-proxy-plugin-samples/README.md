# GitProxy plugins & samples

GitProxy supports extensibility in the form of plugins. These plugins are specified via [configuration](https://git-proxy.finos.org/docs/category/configuration) as NPM packages or JavaScript code on disk. For each plugin configured, GitProxy will attempt to load each package or file as a standard [Node module](https://nodejs.org/api/modules.html). Plugin authors will create instances of the extension classes exposed by GitProxy and use these objects to implement custom functionality.

For detailed documentation, please refer to the [GitProxy development resources on the project's site](https://git-proxy.finos.org/docs/development/plugins)

## Included plugins

These plugins are maintained by the core GitProxy team. As a future roadmap item, organizations can choose to omit
certain features of GitProxy by simply removing the dependency from a deployed version of the application.

- `git-proxy-plugin-samples`: "hello world" examples of the GitProxy plugin system

## Installation

Install the package next to GitProxy:

```bash
npm install -g @finos/git-proxy @finos/git-proxy-plugin-samples
```

Then enable each sample by adding its specifier to the `plugins` array in `proxy.config.json`:

```json
{
  "plugins": [
    "@finos/git-proxy-plugin-samples",
    "@finos/git-proxy-plugin-samples/example.cjs",
    "@finos/git-proxy-plugin-samples/customSecretScanner"
  ]
}
```

The TypeScript samples are compiled to `dist/` by `npm run build`.

If you look at the plugin code, you'll notice that they don't import each other. They work by sharing the `Action` fields described below. Their order in `plugins` doesn't matter either, since they run in their defined `Phase`.

#### Data provided by `extractPullData`

- `action.pullData`: The parsed upload-pack request object which includes: `command`, `wants`, `haves`, `wantRefs`, `refPrefixes`, `shallow`, `capabilities`, etc. `action.actionType` is set to `fetch` or `ls-refs`.
- `action.proxyGitPath`: A _temporary_ bare repository containing a shallow, blobless fetch of the wanted commits (`pullData.fetchedWants`). It gets deleted once the chain has finished.
- `pullData.base` / `action.commitFrom` and `action.commitTo`: The pull's diff range. The base is the first of the client's `haves` that exists upstream (all zeros if none, meaning a full-tree scan). `commitTo` is the first want.
- `pullData.wantedRefs`, `action.branch` and `action.tags`: The ref names the wanted commits resolve to.

The plugin runs `git` through `simple-git`. For HTTPS upstreams with self-signed certificates, configure git with the right CA.

## How to integrate external services

This guide is also published at [External Services](https://git-proxy.finos.org/docs/development/external-services).

Our `ExternalServiceIntegration` plugin (`@finos/git-proxy-plugin-samples/externalServiceIntegration`) shows how to integrate a GitProxy plugin with an external service, and keep the `git push` connection open while waiting for the service to complete. It also demonstrates how to handle client disconnection.

In this example, we're using a mock Data Loss Prevention (DLP) service.

### Components

- `externalServiceIntegration.ts` is the actual `PushActionPlugin`. It sends the diff to the mock DLP service, waits for the verdict, and finally lets the push continue (or blocks it).
  - `submitScan` calls the mock service. Replace this with a call to your actual external service
  - `waitForResult` waits for the result to come back, and also checks for client disconnection via `isClientDisconnected`. Replace the `DlpScan` parameter with the relevant object handle (i.e. a `Job` or `Scan` object) for the actual service

- `mockDlpService.ts` is a fake DLP service. It doesn't depend on GitProxy: it takes each scan and answers it with a random verdict after a random delay. Replace this with a client for your real service.
  - The verdict is randomized and the delay is too: some scans take a few seconds (2-30 seconds) while others take much longer (1-10 minutes).
  - Since the default timeout is 5 minutes, some scans will time out. `ExternalServiceIntegration` handles this in `result.status === 'timeout'`. The push is rejected but the scan continues in the external service. The user is prompted to push again in order to reattach the scan
  - If the DLP approves the scan, the push continues through the remaining chain steps. If rejected, the push is blocked with a random reason from `REJECTION_REASONS`
  - If the client disconnects while waiting, the scan continues and it will be reattached in the next `git push`

Note that `ExternalServiceIntegration` runs in the `AFTER_DIFF` phase of the branch push chain.

### Try it out

1. Run `npm run build` in this directory and install the package next to GitProxy (see the [plugin documentation](https://git-proxy.finos.org/docs/development/plugins)).
2. Add the plugin to `proxy.config.json`:

```json
{
  "plugins": ["@finos/git-proxy-plugin-samples/externalServiceIntegration"]
}
```

## Samples

Each sample lives in its own folder, with a README describing what it does and how to use it. The [plugin catalog](https://git-proxy.finos.org/docs/development/plugin-catalog) on the project's site lists the phase, chains and description of every sample plugin, generated from the plugin code:

| Specifier                                                    | Folder                                                                  | Description                                                                             |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `@finos/git-proxy-plugin-samples`                            | [`runOnPull/`](./runOnPull/README.md)                                   | ESM pull plugin that logs each fetch request.                                           |
| `@finos/git-proxy-plugin-samples/example.cjs`                | [`example/`](./example/README.md)                                       | CommonJS push plugins that log each push request.                                       |
| `@finos/git-proxy-plugin-samples/customSecretScanner`        | [`customSecretScanner/`](./customSecretScanner/README.md)               | TypeScript push plugin that scans the diff of branch pushes for secrets.                |
| `@finos/git-proxy-plugin-samples/extractPullData`            | [`extractPullData/`](./extractPullData/README.md)                       | Pull data plugin that fetches and resolves the commits wanted by a `git fetch`.         |
| `@finos/git-proxy-plugin-samples/pullSecretScanner`          | [`pullSecretScanner/`](./pullSecretScanner/README.md)                   | Pull policy plugin that scans fetched commits for secrets (needs `extractPullData`).    |
| `@finos/git-proxy-plugin-samples/externalServiceIntegration` | [`externalServiceIntegration/`](./externalServiceIntegration/README.md) | Push plugin that waits on an external (mock DLP) service before letting a push through. |

## Contributing

Please refer to the [CONTRIBUTING.md](https://git-proxy.finos.org/docs/development/contributing) file for information on how to contribute to the GitProxy project.
