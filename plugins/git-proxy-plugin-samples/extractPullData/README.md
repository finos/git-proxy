# extractPullData

`ExtractPullData` is a pull **data plugin**. It parses `git fetch` requests, fetches the wanted commits into a temporary bare repository and resolves them to commit hashes and ref names. It doesn't enforce any policies by itself, but may reject the pull if it fails to extract the data.

## Scanning pulls

GitProxy doesn't parse or fetch pulls by default, it merely checks that an admin has enabled to pull from that repo. Pull plugins only see basic `Action` fields (`action.url`, `action.repo`, etc.). In order to inspect actual content being fetched, you need two types of plugins (both of these available in `@finos/git-proxy-plugin-samples`):

- A **data plugin** that parses the raw git request and stores information about the pull into the `Action`. `extractPullData` is the sample data plugin.
- A **policy plugin** that reads the data and decides whether the pull is allowed. [`pullSecretScanner`](../pullSecretScanner/README.md) is a sample policy plugin.

These two sample plugins can be used as follows:

```json
{
  "plugins": [
    "@finos/git-proxy-plugin-samples/extractPullData",
    "@finos/git-proxy-plugin-samples/pullSecretScanner"
  ]
}
```

If you look at the plugin code, you'll notice that they don't import each other. They work by sharing the `Action` fields described below. Their order in `plugins` doesn't matter either, since they run in their defined `Phase`: `extractPullData` runs in `AFTER_AUTHORISATION`, policy plugins in `AFTER_CHECKOUT`.

## Data provided by `extractPullData`

- `action.pullData`: The parsed upload-pack request object which includes: `command`, `wants`, `haves`, `wantRefs`, `refPrefixes`, `shallow`, `capabilities`, etc. `action.actionType` is set to `fetch` or `ls-refs`.
- `action.proxyGitPath`: A _temporary_ bare repository containing a shallow, blobless fetch of the wanted commits (`pullData.fetchedWants`). It gets deleted once the chain has finished.
- `pullData.base` / `action.commitFrom` and `action.commitTo`: The pull's diff range. The base is the first of the client's `haves` that exists upstream (all zeros if none, meaning a full-tree scan). `commitTo` is the first want.
- `pullData.wantedRefs`, `action.branch` and `action.tags`: The ref names the wanted commits resolve to.

The plugin runs `git` through `simple-git`. For HTTPS upstreams with self-signed certificates, configure git with the right CA.

## Components

- [`index.ts`](./index.ts): the plugin, running the steps below in order. Wants are only remembered once the whole chain succeeds, so rejected pulls are scanned again.
- [`parsePull.ts`](./parsePull.ts): parses the upload-pack request body into `action.pullData`.
- [`fetchWanted.ts`](./fetchWanted.ts): fetches the wanted commits into the temporary bare repository.
- [`resolveWants.ts`](./resolveWants.ts): resolves the diff range and the refs the wanted commits point to.
