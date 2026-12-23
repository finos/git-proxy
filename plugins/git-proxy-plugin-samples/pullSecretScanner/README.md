# pullSecretScanner

`PullSecretScanner` is a pull **policy plugin**: it scans the commits being fetched for secrets and blocks the fetch if any are found, or if git fails (it fails closed).

It doesn't parse or fetch pulls itself. It runs in the `AFTER_CHECKOUT` phase and relies on the [`extractPullData`](../extractPullData/README.md) data plugin to populate `action.pullData` and check out the wanted commits into `action.proxyGitPath`. If `extractPullData` isn't configured, every pull is rejected with an error asking an administrator to enable it.

```json
{
  "plugins": [
    "@finos/git-proxy-plugin-samples/extractPullData",
    "@finos/git-proxy-plugin-samples/pullSecretScanner"
  ]
}
```

The scanner diffs each of `pullData.fetchedWants` against `pullData.base` (or the empty tree for a full clone), so it scans the _net_ change being fetched rather than each commit. Want-sets that were already scanned in a recent negotiation round are skipped.

See [`index.ts`](./index.ts) for the source.
