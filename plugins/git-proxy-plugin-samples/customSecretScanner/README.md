# customSecretScanner

`CustomSecretScanner` is a TypeScript push plugin that scans the lines added in a branch push for secrets (AWS access keys, private key blocks and hard-coded API keys, tokens or passwords). If any are found, the push is blocked with a report of each finding's file and line.

It runs in the `AFTER_DIFF` phase of the `branch` push chain, so it can read the diff computed by GitProxy. It is collectible, meaning the rest of the chain keeps running even if it reports an error.

```json
{
  "plugins": ["@finos/git-proxy-plugin-samples/customSecretScanner"]
}
```

The source is compiled to `dist/customSecretScanner/index.js` by `npm run build`. [`index.ts`](./index.ts) can also be copied and loaded as a standalone TypeScript file by recent Node versions.
