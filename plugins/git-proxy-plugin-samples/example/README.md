# example

CommonJS sample showing two ways of writing push plugins in a single module:

- `hello`: an inline `PushActionPlugin` instance that prints "Hello world" on every push.
- `logRequest`: a `PushActionPlugin` subclass (`LogRequestPlugin`) that logs the request URL, user agent and action of every push.

Every exported plugin instance is loaded; other exported values (such as `someOtherValue`) are ignored by the plugin loader.

```json
{
  "plugins": ["@finos/git-proxy-plugin-samples/example.cjs"]
}
```

`@finos/git-proxy-plugin-samples/example` works too. Since the package is `"type": "module"`, the source file keeps the `.cjs` extension so Node loads it as CommonJS.

See [`index.cjs`](./index.cjs) for the source.
