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
