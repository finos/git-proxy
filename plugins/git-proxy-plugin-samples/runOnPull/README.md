# runOnPull

`RunOnPullPlugin` is a minimal pull plugin written as an ES module. It logs the URL of every `git fetch`/`git clone` request that passes through GitProxy and adds a `RunOnPullPlugin` step to the action.

It is the package's default export, so it can be enabled with either specifier:

```json
{
  "plugins": ["@finos/git-proxy-plugin-samples"]
}
```

```json
{
  "plugins": ["@finos/git-proxy-plugin-samples/runOnPull"]
}
```

See [`index.js`](./index.js) for the source.
