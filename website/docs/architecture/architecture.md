# GitProxy Architecture

This guide explains GitProxy's various components, and how they communicate with each other when performing a `git push`.

As mentioned in [the README](https://github.com/finos/git-proxy/blob/main/README.md), GitProxy is an application that intercepts pushes and applies rules/policies to ensure they're compliant. Although a number of policies are available by default, these can be extended by using plugins.

## Overview

GitProxy has several main components:

- HTTP Proxy Express app (`/src/proxy`): The actual proxy server for Git. Git operations performed by users are intercepted here, processed by various Express middleware (such as URL rewriting) and applies the relevant **chain** of actions to the payload. Customized functionality in the form of **plugins** are inserted and added to this chain as well.
  - Chain: A set of **processors** that are applied to an action (i.e. a `git push` operation) before requesting review from a user with permission to approve pushes
  - Processor: AKA `Step`. A specific step in the chain where certain rules are applied. See the [list of default processors](processors.md) for more details.`
  - Plugin: A custom processor that can be added externally to extend GitProxy's default policies. See the [plugin guide](../development/plugins) for more details.
- Backend-for-frontend (BFF) Service API, Express app (`/src/service`): Handles UI requests, user authentication to GitProxy (not to Git), database operations and some of the logic for rejection/approval. Runs by default on port `8080`, and can be configured with the `GIT_PROXY_UI_HOST` and `GIT_PROXY_UI_PORT` environment variables.
  - Passport: The [library](https://www.passportjs.org/) used to authenticate to the GitProxy API (not the proxy itself - this depends on the Git `user.email`). Supports multiple authentication methods by default ([Local](#local), [AD](#activedirectory), [OIDC](#openid-connect)).
  - Routes: All the API endpoints used by the UI and proxy to perform operations and fetch or modify GitProxy's state. Except for custom plugin and processor development, there is no need for users or GitProxy administrators to interact with the API directly.
- Configuration (`/src/config`): Loads and validates the configuration from `proxy.config.json`, or any provided config file. Allows customising several aspects of GitProxy, including databases, authentication methods, predefined allowed repositories, commit blocking rules and more. For a full list of configurable parameters, check the [config file schema reference](../configuration/reference).
- Web UI, React (`/src/ui`): Allows user-friendly interactions with the application. Shows the list of pushes requiring approval, the list of repositories that users can contribute to, and more. Also allows users to easily review the changes in a push, and approve or reject it manually according to company policy.

## Diagram

These are all the core components in the project, along with some basic user interactions:

<!-- Note: this diagram can be edited in https://diagrams.net.

Just upload the GitProxy_Architecture.drawio file available in /website/static/img, edit the diagram and then export it as PNG.

Don't forget to save and update the attached .drawio (XML)! -->

![GitProxy Architecture Diagram](../../static/img/GitProxy_Architecture.png)

### Pushing to GitProxy

1. Alice (contributor) sets the GitProxy server as their Git remote
2. Alice commits and pushes something to the proxy remote
3. The Proxy module intercepts the request, and applies the Push Action Chain to process it
4. The push goes through each step in the chain and either gets rejected, or gets added to the list of pushes pending approval
5. Bob (admin/approver) reviews the push to ensure it complies with policy (attestation), and approves/rejects it
6. If approved, Alice can push once again to update the actual remote in the Git host. If rejected, the push will be marked as "rejected", and Alice must fix the conflicting commit/changes and push again for re-approval

### Approving/Rejecting a push

1. Alice makes a push
2. Bob (approver) logs into his GitProxy account through the UI
3. Bob sees the push on the dashboard, pending review
4. Bob can review the changes made (diff), commit messages and other push info
5. Before approving/rejecting, Bob must review the attestation (list of questions about company policy) and check all the boxes
6. Bob can approve the push, allowing Alice to push again (to the actual remote), or reject the push and optionally provide a reason for rejection

### Defining Policies

Three types of policies can be applied to incoming pushes:

- Default policies: These are already present in the GitProxy pull/push chain and require modifying source code to change their behaviour.
  - For example, [`checkUserPushPermission`](processors.md#checkuserpushpermission) which checks that the pusher resolved from the push credential is marked in the "Contributors" list (`canPush`) for the repository they're trying to push to.
- Configurable policies: These are policies that can be easily configured through the GitProxy config (`proxy.config.json` or a custom file).
  - For example, [`checkCommitMessages`](processors.md#checkcommitmessages) which reads the configuration and matches the string patterns provided with the commit messages in the push in order to block it.
- Custom policies:
  - Plugins: Push/pull plugins provide more flexibility for implementing an organization's rules. For more information, see the [guide on writing your own plugins](../development/plugins).
  - Processors: Custom logic may require specific data within a push that isn't available at the end of the chain (where plugins are executed). In this case, the appropriate solution is to write a processor and add it to the correct place in the chain.

## The nitty gritty

### Pre-processors

Pre-processors run before executing the chain. Currently, only executes [`parseAction`](processors.md#parseaction), which is in charge of classifying requests as push/pull/default and creating the `Action` object used by the chain.

### Action Chains

Action chains are a list of processors that a Git operation goes through before awaiting approval. Three action chains are currently available:

#### Push action chain

Executed when a user makes a `git push` to GitProxy. These are the actions in `pushActionChain`, by order of execution:

- [`parsePush`](processors.md#parsepush)
- [`resolveUserFromToken`](processors.md#resolveuserfromtoken)
- [`checkEmptyBranch`](processors.md#checkemptybranch)
- [`checkRepoInAuthorisedList`](processors.md#checkrepoinauthorisedlist)
- [`checkCommitMessages`](processors.md#checkcommitmessages)
- [`checkAuthorEmails`](processors.md#checkauthoremails)
- [`checkUserPushPermission`](processors.md#checkuserpushpermission)
- [`pullRemote`](processors.md#pullremote)
- [`writePack`](processors.md#writepack)
- [`checkHiddenCommits`](processors.md#checkhiddencommits)
- [`checkIfWaitingAuth`](processors.md#checkifwaitingauth)
- [`preReceive`](processors.md#prereceive)
- [`getDiff`](processors.md#getdiff)
- [`gitleaks`](processors.md#gitleaks)
- [`scanDiff`](processors.md#scandiff)
- [`blockForAuth`](processors.md#blockforauth)

#### Pull action chain

Executed when a user makes a `git clone` or `git pull` to GitProxy:

- [`checkRepoInAuthorisedList`](processors.md#checkrepoinauthorisedlist)
- `AFTER_AUTHORISATION` plugins
- `AFTER_CHECKOUT` plugins

By default, the pull action chain only checks that the repository is configured in GitProxy, to ensure pull requests for unknown repositories are blocked. This behaviour can be extended via plugins.

Note that GitProxy doesn't parse or fetch the content of the pulls by default (as this slows down all git pull operations). Check out the [pull scanner plugin](../development/plugins.mdx#scanning-pulls) to learn how to enable this.

#### Default action chain

This chain is executed when making any operation other than a `git push` or `git pull`.

- [`checkRepoInAuthorisedList`](processors.md#checkrepoinauthorisedlist)

The default action chain, much like the pull chain, is only checking that the repository is configured in GitProxy. This ensures it will block all git client requests for unknown repositories.

### Post-processors

After processors in the chain are done executing, [`audit`](processors.md#audit) is called to store the action along with all of its execution steps in the database for auditing purposes.

If [`pullRemote`](processors.md#pullremote) (or a plugin, such as the `extractPullData` sample) created a clone at `action.proxyGitPath`, then [`clearBareClone`](processors.md#clearbareclone) is run to clear up that clone, freeing disk space and ensuring that the _.remote/\*_ folder created does not conflict with any future pushes with the same push ID.

Finally, if the action was auto-approved or auto-rejected as a result of running [`preReceive`](processors.md#prereceive), it will attempt to auto-approve or auto-reject it.

### Authentication

Currently, three different authentication methods are provided for interacting with the UI and adding users. This can be configured by editing the `authentication` array in `proxy.config.json`.

#### Local

Default username/password auth method. Note that this authentication method does not allow adding users directly from the UI (`/api/auth/create-user` must be used instead).

Default accounts are provided for testing:

- Admin: Username: `admin`, Password: `admin`
- User: Username: `user`, Password: `user`

#### ActiveDirectory

Allows AD authentication and user management. The following parameters must be configured in `proxy.config.json`, and `enabled` must be set to `true`:

```json
{
  "type": "ActiveDirectory",
  "enabled": false,
  "adminGroup": "",
  "userGroup": "",
  "domain": "",
  "adConfig": {
    "url": "",
    "baseDN": "",
    "searchBase": "",
    "username": "",
    "password": ""
  }
}
```

#### OpenID Connect

Allows authenticating to OIDC. The following parameters must be configured in `proxy.config.json`, and `enabled` must be set to `true`:

```json
{
  "type": "openidconnect",
  "enabled": false,
  "oidcConfig": {
    "issuer": "",
    "clientID": "",
    "clientSecret": "",
    "callbackURL": "",
    "scope": ""
  }
}
```

When logging in for the first time, this will create a GitProxy user with the same email associated to the OIDC provider. The username will be set to the local portion of the email.

For example: logging in with myusername@mymail.com will create a new user with username set to `myusername`.

#### Adding new methods

New methods can be added by:

1. Extending `/src/service/passport` with the relevant [passport.js strategy](https://www.passportjs.org/packages/).
   - The strategy file must have a `configure` method and a `type` string to match with the config method. See the pre-existing methods in [`/src/service/passport`](https://github.com/finos/git-proxy/blob/main/src/service/passport) for more details.
2. Creating a `proxy.config.json` entry with the required configuration parameters
3. Importing the new strategy and adding it to the `authStrategies` array in `/src/service/passport/index.ts`

### GitProxy Configuration

Many of the proxy, API and UI behaviours are configurable. The most important ones will be covered here. For a comprehensive list of parameters, see the [config file schema reference](../configuration/reference/).

GitProxy ships with a default configuration which can be customised in various ways. See the [configuration guide](../configuration/overview) for more details on providing custom config files and validating them.

### Config parameters

#### `cookieSecret`

This is the secret that is passed in to `express-session` for signing the session ID cookie for the **GitProxy API Express app** (not the proxy itself).

As per their documentation:

> This is the secret used to sign the session ID cookie. The secret can be any type of value that is supported by Node.js `crypto.createHmac` (like a string or a Buffer). This can be either a single secret, or an array of multiple secrets. If an array of secrets is provided, only the first element will be used to sign the session ID cookie, while all the elements will be considered when verifying the signature in requests. The secret itself should be not easily parsed by a human and would best be a random set of characters.
>
> A best practice may include:
>
> - The use of environment variables to store the secret, ensuring the secret itself does not exist in your repository.
> - Periodic updates of the secret, while ensuring the previous secret is in the array.
>
> Using a secret that cannot be guessed will reduce the ability to hijack a session to only guessing the session ID (as determined by the `genid` option).
>
> Changing the secret value will invalidate all existing sessions.
> In order to rotate the secret without invalidating sessions, provide an array of secrets, with the new secret as first element of the array, and including previous secrets as the later elements.
>
> Note HMAC-256 is used to sign the session ID. For this reason, the secret should contain at least 32 bytes of entropy.

#### `sessionMaxAgeHours`

Specifies the number of hours to use when calculating the `Expires Set-Cookie` attribute **for the GitProxy API** (not the proxy itself).

Default: `12`

#### `api`

Allows defining and configuring third-party APIs.

Currently supports the following out-of-the-box:

- ActiveDirectory auth configuration for querying via a REST API rather than LDAP
- Gitleaks configuration

#### `upstreamProxy`

Configures routing of outbound requests from the GitProxy server to upstream Git hosts (e.g. GitHub, GitLab) via an HTTP(S) proxy. Use this when the server runs in an environment where direct Internet access is not allowed and all traffic must go through a corporate web proxy ("proxying the proxy").

- **`enabled`** (boolean): When `true`, outbound connections to upstream Git hosts use the configured proxy. When `false`, the proxy is not used even if `url` or environment variables are set.
- **`url`** (string): The HTTP(S) proxy URL (e.g. `http://proxy.corp.local:8080` or `http://user:pass@proxy.corp.local:8080`). If omitted, GitProxy falls back to the `HTTPS_PROXY`, `https_proxy`, `HTTP_PROXY` or `http_proxy` environment variables (first defined wins).
- **`noProxy`** (array of strings, optional): Hostnames or domain suffixes for which the proxy should be bypassed (e.g. internal Git hosts). Combined with the `NO_PROXY` / `no_proxy` environment variable.
- **`auth`** (object, optional): Credentials presented to the upstream proxy. Preferred over embedding credentials in `url` — keeps secrets out of log lines and process listings, and is required for schemes that can't be expressed as URL userinfo (NTLM). When `auth` is set, any userinfo in `url` is ignored. See [Upstream proxy authentication](#upstream-proxy-authentication) below.

Example:

```json
"upstreamProxy": {
  "enabled": true,
  "url": "http://proxy.corp.local:8080",
  "noProxy": ["github.corp.local", "gitlab.corp.local"]
}
```

If `upstreamProxy` is not configured, setting only `HTTPS_PROXY` (or `HTTP_PROXY`) in the environment will also enable use of that proxy for outbound connections, unless `enabled` is explicitly set to `false` in config.

##### Upstream proxy authentication

The `auth` object is a discriminated union on `type`. Two schemes are supported today:

###### HTTP Basic — `type: "basic"`

Stateless scheme. GitProxy sends `Proxy-Authorization: Basic base64(username:password)` on every CONNECT request to the upstream proxy. Use when the proxy advertises `Proxy-Authenticate: Basic`.

- **`type`** (string): Must be `"basic"`.
- **`username`** (string): Proxy username.
- **`password`** (string): Proxy password.

```json
"upstreamProxy": {
  "enabled": true,
  "url": "http://proxy.corp.local:8080",
  "auth": {
    "type": "basic",
    "username": "svc-gitproxy",
    "password": "REPLACE_ME"
  }
}
```

> **Note** — Basic credentials are only base64-encoded, not encrypted. The connection to the upstream proxy must be trusted (TLS-protected, or a trusted internal network).

###### NTLM — `type: "ntlm"`

Microsoft NTLM challenge/response. GitProxy performs the full Type1 → Type2 → Type3 handshake on a single TCP socket to the proxy before tunneling each request. Use when the proxy advertises `Proxy-Authenticate: NTLM` — most commonly a Windows-based corporate proxy (Squid + winbind, Forefront TMG, Blue Coat, etc.).

- **`type`** (string): Must be `"ntlm"`.
- **`username`** (string): NTLM account username (without domain prefix).
- **`password`** (string): NTLM account password.
- **`domain`** (string, optional): Windows domain / NTLM target. Defaults to empty (the proxy decides).
- **`workstation`** (string, optional): Workstation name reported in the Type1/Type3 messages. Defaults to the host's name.

```json
"upstreamProxy": {
  "enabled": true,
  "url": "http://proxy.corp.local:8080",
  "auth": {
    "type": "ntlm",
    "username": "svc-gitproxy",
    "password": "REPLACE_ME",
    "domain": "CORP"
  }
}
```

> **Note** — NTLM is tied to the TCP connection. The handshake runs on every new socket; if the upstream proxy is load-balanced per-request rather than per-connection, NTLM will not work and you'll see repeated `407` responses.

#### `commitConfig`

Used in [`checkCommitMessages`](processors.md#checkcommitmessages), [`checkAuthorEmails`](processors.md#checkauthoremails) and [`scanDiff`](processors.md#scandiff) processors to block pushes depending on the given rules.

By default, no rules are applied.

These are some sample values for allowing commits associated to one's own company/organization, and blocking commits containing sensitive information such as AWS tokens or SSH private keys:

```json
"commitConfig": {
  "author": {
    "email": {
      "local": {
        "block": "(test|noreply|do-not-reply)"
      },
      "domain": {
        "allow": "(mycompany\\.com|myorg\\.io)$"
      }
    }
  },
  "message": {
    "block": {
      "literals": [
        "password",
        "secret",
        "TODO",
      ],
      "patterns": [
        "AKIA[0-9A-Z]{16}",
        "postgresql://[^\\s]+:[^\\s]+@",
        "mongodb://[^\\s]+:[^\\s]+@",
      ]
    }
  },
  "diff": {
    "block": {
      "literals": [
        "DEBUG_MODE=true",
        "-----BEGIN PRIVATE KEY-----",
        "-----BEGIN RSA PRIVATE KEY-----"
      ],
      "patterns": [
        "AKIA[0-9A-Z]{16}",
      ],
      "providers": {
        "AWS Access Key": "AKIA[0-9A-Z]{16}",
        "GitHub Token": "ghp_[a-zA-Z0-9]{36}",
        "Google API Key": "AIza[0-9A-Za-z\\-_]{35}",
        "JWT Token": "eyJ[a-zA-Z0-9_-]*\\.[a-zA-Z0-9_-]*\\.[a-zA-Z0-9_-]*",
        "Private Key Pattern": "-----BEGIN (RSA |EC |DSA )?PRIVATE KEY-----"
      }
    }
  }
}
```

#### `attestationConfig`

Allows configuring the attestation form displayed to reviewers. Reviewers must check each box to complete the review.

Has a list of `questions`, each of which can be configured with a `label` and a `tooltip` with various `links`:

```json
"attestationConfig": {
  "questions": [
    {
      "label": "I am happy for this to be pushed to the upstream repository",
      "tooltip": {
        "text": "Are you happy for this contribution to be pushed upstream?",
        "links": []
      }
    },
    {
      "label": "I have read and agree to the Code of Conduct",
      "tooltip": {
        "text": "Please read the Code of Conduct before approving this contribution.",
        "links": [{
          "text": "Code of Conduct",
          "url": "https://www.finos.org/code-of-conduct"
        }]
      }
    }
  ]
}
```

Given the previous configuration, the attestation prompt would look like this:

![Attestation Prompt](../../static/img/attestation_example.png)

#### `domains`

Allows setting custom URLs for GitProxy interfaces in case these cannot be determined.

This parameter is used in [`/src/service/urls.ts`](https://github.com/finos/git-proxy/blob/main/src/service/urls.ts) to override URLs for the proxy (default: http://localhost:8000) and service (default: http://localhost:8080).

Sample configuration:

```json
"domains": {
  "proxy": "https://git-proxy.mydomain.com",
  "service": "https://git-proxy-api.mydomain.com"
}
```

#### `rateLimit`

Defines the rate limiting parameters (via [express-rate-limit](https://www.npmjs.com/package/express-rate-limit)) for the GitProxy API (not the proxy).

Sample values:

```json
"rateLimit": {
  "windowMs": 60000,
  "limit": 150
}
```

This will limit the number of **requests made to the API** to 150 per minute.

Optionally, a `statusCode` and a `message` can be specified to override the default responses.

#### `privateOrganizations` (deprecated)

Formerly used to block organizations, replaced by `commitConfig.diff.block.providers`.

#### `urlShortener`

Currently unused.

#### `contactEmail`

Sets the contact email for the Open Source Program Office (or equivalent organisational contact) in the attestation form:

![Attestation Form](../../static/img/attestation_example.png)

#### `csrfProtection`

Enables [lusca](https://github.com/krakenjs/lusca) (Cross-Site Request Forgery protection) for the API. This prevents third-party services from making requests to the API without proper CSRF token handling.

For example, the Cypress UI tests need to call `getCSRFToken` before making requests:

```js
Cypress.Commands.add('getCSRFToken', () => {
  return cy.request('GET', 'http://localhost:8080/api/v1/repo').then((res) => {
    let cookies = res.headers['set-cookie'];

    if (typeof cookies === 'string') {
      cookies = [cookies];
    }

    if (!cookies) {
      throw new Error('No cookies found in response');
    }

    const csrfCookie = cookies.find((c) => c.startsWith('csrf='));
    if (!csrfCookie) {
      throw new Error('No CSRF cookie found in response headers');
    }

    const token = csrfCookie.split('=')[1].split(';')[0];
    return cy.wrap(decodeURIComponent(token));
  });
});
```

#### `plugins`

Defines a list of plugins to integrate on GitProxy's push or pull actions. Accepted values are either a file path or a module name.

See the [plugin guide](../development/plugins) for more setup details, including [scanning pulls](../development/plugins#scanning-pulls) and [external services](../development/external-services).

#### `eventHandlers`

Defines a list of event handler modules that observe GitProxy lifecycle events. Like [`plugins`](#plugins), each value is either a file path or a module name, and modules are resolved the same way.

Unlike chain plugins, event handlers are **observers only** — they cannot block, modify or reject a Git operation. They run asynchronously, fire-and-forget, off the request path: a handler that is slow or throws will never delay or fail a push/pull. Use them to react to GitProxy activity, e.g. emitting metrics, sending notifications or writing to an external audit log.

See the [event handler guide](../development/event-handlers) for the execution model, the full handler API and guidance on choosing an event handler over a plugin.

Sample values:

```json
"eventHandlers": [
  "./my-event-handler.js",
  "@my-org/gitproxy-notifier"
]
```

A handler module exports one or more `EventHandlerPlugin` instances. Each one receives a registry through which it subscribes to events for `push` and/or `pull` operations. The following lifecycle phases are emitted:

- **`started`**: the chain is about to run. User identity may not be resolved yet.
- **`completed`**: the chain finished at a resolved outcome — the operation was approved (`allowPush`) or auto-approved/auto-rejected by the system.
- **`pendingReview`**: the chain finished and the push was blocked awaiting manual approval. It now sits in the approval queue until a reviewer acts on it. This is not a denial or an error.
- **`error`**: an unhandled exception or step error aborted the chain.
- **`permissionDenied`**: the user lacks push permission for the repository.

Example handler subscribing to push events:

```js
const { EventHandlerPlugin } = require('@finos/git-proxy/eventHandlers');

module.exports.notifier = new EventHandlerPlugin((registry) => {
  registry
    .onPush()
    .onPendingReview((details) => {
      console.log(`Push ${details.actionId} on ${details.repository.url} awaits review`);
    })
    .onError((details) => {
      console.error(`Push ${details.actionId} failed: ${details.error?.message}`);
    });
});
```

#### `cache`

Enables the repository cache, which keeps a bare mirror of each repository on disk so that [`pullRemote`](processors.md#pullremote) only fetches the new commits on each push instead of cloning the repository again. It is disabled by default and recommended for production.

```json
"cache": {
  "enabled": true
}
```

See [Hybrid Cache Architecture](repository-cache.md) for how the mirror, locking and security work, and [Repository Cache](../deployment#repository-cache) for the other settings and what to plan for.

#### `authorisedList`

Defines a initial list of repositories that are allowed to be pushed to through the proxy. Note that **repositories can also be added through the UI, API or by manually editing the database**.

Sample values:

```json
"authorisedList": [
  {
    "project": "my-organization",
    "name": "my-repo",
    "url": "https://github.com/my-organization/my-repo.git",
  }
]
```

#### `sink`

List of database sources. The first source with `enabled` set to `true` will be used. GitProxy supports three sink backends:

- **`fs`** — filesystem-backed [NeDB](https://www.npmjs.com/package/@seald-io/nedb). Default. Suitable for single-process deployments.
- **`mongo`** — MongoDB via `connect-mongo` for session storage.
- **`postgres`** — PostgreSQL via [`pg`](https://node-postgres.com/) + [`connect-pg-simple`](https://github.com/voxpelli/node-connect-pg-simple) for session storage.

Each entry has its own unique configuration parameters.

##### PostgreSQL configuration

The `postgres` backend stores `users`, `repos`, `pushes`, and the `connect-pg-simple` `session` table in a single PostgreSQL database. The required tables are created and kept up to date on startup by a built-in versioned migration runner (see [Schema migrations](#schema-migrations) below), so pointing the proxy at an empty database is enough to get running.

```json
{
  "sink": [
    {
      "type": "postgres",
      "connectionString": "postgresql://user:pass@host:5432/gitproxy",
      "enabled": true
    }
  ]
}
```

The `GIT_PROXY_POSTGRES_CONNECTION_STRING` environment variable takes precedence over `connectionString` in the user config, which takes precedence over the default config.

##### Connection options

Beyond `connectionString`, the `postgres` sink accepts discrete connection fields and tuning options:

- `host`, `port`, `user`, `password`, `database` - used when `connectionString` is not set.
- `ssl` - `true` for TLS with default certificate verification, or an object of TLS options (`rejectUnauthorized`, `ca`, `cert`, `key`, ...).
- `pool` - pool tuning: `max`, `idleTimeoutMillis`, `connectionTimeoutMillis`.

Connection settings are selected in this order:

1. The `GIT_PROXY_POSTGRES_CONNECTION_STRING` environment variable.
2. The `connectionString` config field (user config, then default config).
3. The discrete `host`, `port`, `user`, `password`, and `database` config fields, when neither connection string is set.

The selected connection string overrides all discrete connection fields. When using discrete fields, the PostgreSQL client reads missing values from the standard `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` environment variables. `ssl` and `pool` are applied in all cases. If none of these resolve to a connection, GitProxy refuses to start rather than silently defaulting to `localhost`.

```json
{
  "type": "postgres",
  "host": "db.example.com",
  "port": 5432,
  "user": "gitproxy",
  "password": "...",
  "database": "gitproxy",
  "ssl": { "rejectUnauthorized": true },
  "pool": { "max": 20, "idleTimeoutMillis": 30000 },
  "enabled": true
}
```

##### AWS RDS / Aurora IAM authentication

For Amazon RDS or Aurora, GitProxy can authenticate with a short-lived IAM auth token instead of a static password. Enable `awsIamAuth` and supply the discrete `host` / `port` / `user` fields (a `connectionString` is not used in this mode):

```json
{
  "type": "postgres",
  "host": "mydb.abc123.eu-west-2.rds.amazonaws.com",
  "port": 5432,
  "user": "gitproxy_iam",
  "database": "gitproxy",
  "awsIamAuth": { "enabled": true, "region": "eu-west-2" },
  "enabled": true
}
```

- A fresh token is generated for every new pool connection from the AWS SDK default credential chain (via `@aws-sdk/rds-signer`), so no password is stored and token refresh is automatic.
- `region` falls back to the `AWS_REGION` / `AWS_DEFAULT_REGION` environment variables, then the SDK's default region resolution.
- TLS is required by RDS for IAM auth. Supply the RDS certificate authority bundle via `ssl` (for example `{ "rejectUnauthorized": true, "ca": "<contents of the RDS global-bundle.pem>" }`, downloadable from https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem): RDS server certificates chain to Amazon's own root CA, which is not in Node's default trust store, so the `ssl: true` fallback (used when `ssl` is omitted) fails certificate verification against a real RDS endpoint and logs a startup warning saying so. Do not work around a verification failure with `rejectUnauthorized: false`; that discards the transport security IAM auth depends on.
- The database user must be granted the `rds_iam` role (`GRANT rds_iam TO gitproxy_iam;`).
- IAM auth needs the optional `@aws-sdk/rds-signer` dependency, which installs by default. On a slim install (`npm install --omit=optional`) add it explicitly with `npm install @aws-sdk/rds-signer`.

##### Migrating data into PostgreSQL

To copy existing `users`, `repos` and `pushes` from a `mongo` or `fs` (NeDB) backend into PostgreSQL, first switch the active sink to `postgres` (the destination), then run:

```bash
# From MongoDB
npm run migrate:postgres -- --from mongo --mongoUrl "mongodb://user:pass@host:27017/git-proxy"

# From the filesystem (NeDB) backend
npm run migrate:postgres -- --from fs --dataDir ./.data/db
```

The importer reads the source with its own driver while writing through the active (postgres) sink, so the two connections never clash. It is idempotent: users and repos that already exist (matched by username/email and URL) are skipped, and pushes are upserted by id, so it is safe to re-run. Record `_id`s are not carried over; PostgreSQL assigns fresh UUIDs (push ids, which are text, are preserved).

##### Schema migrations

Schema changes are applied by a small built-in migration runner (`src/db/postgres/schemaMigrations.ts`). On every startup it:

- ensures a `schema_migrations` bookkeeping table exists,
- takes a transaction-scoped advisory lock so concurrently starting processes do not race, and
- applies any migrations whose version has not been recorded yet, in order, recording each as it goes.

Migrations are an ordered, append-only list of SQL statements defined in code. Version 1 is the initial schema; because it uses `CREATE TABLE IF NOT EXISTS`, databases that were bootstrapped by earlier releases adopt the runner transparently (version 1 is simply recorded). To evolve the schema, append a new entry with the next version number; never edit or reorder migrations that have already shipped.

Version 8 adds provider-scoped SCM identities and the forced password-change flag to users. Identities are stored as a JSONB map with a GIN index. Lookups reject ambiguous handles, matching the other backends. The legacy `git_account` column remains available to the shared `gitAccountToScmIdentities` migration, which runs during application startup and links only unambiguous GitHub handles. Data imports preserve both modern identity maps and legacy account values so this migration can also process users copied from older deployments.

Notes and current limitations:

- All pending migrations run inside a single transaction, so a statement that cannot run transactionally (for example `CREATE INDEX CONCURRENTLY`) is not yet supported by the runner.
- Repo permissions (`canPush` / `canAuthorise`) are normalised into a `repo_users(repo_id, username, role)` join table (`ON DELETE CASCADE` from `repos`); the adapter reconstructs the permission arrays on read.
- The `connect-pg-simple` session table is created by the migration list too (rather than by the store's own `createTableIfMissing`), so every piece of DDL flows through the same versioned, locked runner.
- If `postgres` is selected as the active sink and no connection can be resolved, GitProxy refuses to start rather than silently falling back to an in-memory session store.

###### Disabling automatic migrations (`autoMigrate: false`)

Running migrations lazily at startup means the runtime database role permanently holds DDL rights. Where that is not acceptable — regulated deployments commonly separate DDL and DML credentials — set `"autoMigrate": false` on the postgres sink entry. Startup then only verifies that the schema is current, refusing to start (and naming the pending versions) when it is not, and migrations are applied out-of-band with DDL-capable credentials:

```bash
npm run migrate:postgres:schema
```

The script connects using the configured sink (or the standard `PG*` / `GIT_PROXY_POSTGRES_CONNECTION_STRING` overrides, letting you substitute elevated credentials), applies any pending migrations under the same advisory lock as the startup path, and exits.

###### Deploy ordering

A migration can retire schema that an older, still-running GitProxy process depends on (migration 5, for instance, drops the legacy `repos.users` column that older processes read). When upgrading a multi-process deployment across such a migration, stop or fully drain the processes running the older version before the new version boots — or, with `autoMigrate` off, before running `migrate:postgres:schema`. A rolling deploy that applies migrations while old processes are still serving can break those processes mid-flight.

##### PostgreSQL design decisions

The adapter follows a few deliberate choices, made for parity with the existing backends rather than for idiomatic SQL:

- **Pushes stay documents.** A push is an audit record: written once, updated through a handful of state flips, and read back whole. The `pushes` table therefore keeps the entire action as a JSONB `data` column, with typed columns (`timestamp`, the status booleans) only for the fields that queries filter and sort on. This mirrors how the mongo and NeDB backends treat pushes and keeps the row shape stable as the `Action` type evolves.
- **JSONB over full normalisation is deliberate.** Fully normalising an action would decompose a deeply nested document (steps, commit data, attestation) across many tables on every write and reassemble it with multi-way joins on every read, to serve relational queries the application never makes: pushes are fetched whole by id and listed by timestamp, and the few filtered fields are already real columns (with expression indexes covering the JSONB lookups the profile and activity pages make). Reads are single-row fetches either way, and a write is one upsert instead of a transactional multi-table write, so for this workload the document layout is at least as fast in both directions. It also keeps all three backends operating on the same document shapes, which is what makes feature parity across sinks tractable and lets `migrate:postgres` move data between backends without lossy transformation. Where the data _is_ queried relationally — repo permissions — the schema is normalised instead (`repo_users` above): JSONB is reserved for data that is genuinely a document.
- **Users and repos are typed rows with JSONB edges.** Fields that queries touch get real columns; genuinely document-shaped parts (a user's `publicKeys`) are JSONB, while repo permissions live in the normalised `repo_users` join table.
- **Identifiers are server-generated UUIDs** (`gen_random_uuid()`), the SQL analogue of mongo's ObjectIds. No compatibility between the backends' id formats is assumed anywhere in the app.
- **Timestamps the app treats as strings stay strings.** `dateCreated` and `lastModified` are ISO-8601 `TEXT` columns so values round-trip byte-for-byte identically to the mongo and NeDB backends, with no timezone conversion on the way through.
- **Same case rules as mongo**: usernames are lowercased on permission changes, and repo name lookups are lowercase.
- **Email uniqueness is best-effort**, enforced by a partial unique index: any number of users may have no email (the ActiveDirectory `mail` attribute is optional), while a real address can only be claimed once. This matches the permissive behaviour of the other backends.
- **Sessions use `connect-pg-simple`**, the postgres counterpart of the mongo backend's `connect-mongo` session store.
- **Failures are loud.** If `postgres` is the active sink and no connection can be resolved, GitProxy refuses to start rather than silently degrading to an in-memory session store.

Extending GitProxy to support other databases requires adding the relevant handlers and setup to the [`/src/db`](https://github.com/finos/git-proxy/blob/main/src/db/) directory. Feel free to [open an issue](https://github.com/finos/git-proxy/issues) requesting support for any specific databases - or [open a PR](https://github.com/finos/git-proxy/pulls) with the desired changes!

#### `authentication`

List of authentication methods. See the [authentication](#authentication) section for more details.

#### `tempPassword`

Currently unused.

#### `apiAuthentication`

Allows defining ways to authenticate to the API. This is useful for securing custom/automated solutions that rely on the GitProxy API, as well as adding an extra layer of security for the UI.

If `apiAuthentication` is left empty, API endpoints will be publicly accesible.

Currently, only JWT auth is supported. This is implemented via the [`jwtAuthHandler` middleware](https://github.com/finos/git-proxy/blob/main/src/service/passport/jwtAuthHandler.ts). Aside of validating incoming access tokens, it can also assign roles based on the token payload.

##### Setting up JWT Authentication

When JWT authentication is enabled, all requests to the API must provide a valid JWT access token in the UI. This can be set in the settings tab.

If no token, or an invalid/expired token is sent, requests will fail with a `401` Unauthorized response.

The JWT auth configuration looks like this:

```json
{
  "type": "jwt",
  "enabled": true,
  "jwtConfig": {
    "authorityURL": "https://accounts.google.com",
    "clientID": "my-client-id.apps.googleusercontent.com",
    "expectedAudience": "https://accounts.google.com",
    "roleMapping": {
      "admin": {
        "name": "John Doe"
      }
    }
  }
}
```

`authorityURL` must point to an OIDC issuer. This URL is used to fetch signing keys and to verify the token’s issuer. If this value is missing, the server will return a 500 error.

`clientID` is required and used for token validation. If not configured, requests will fail with a server error.

`expectedAudience` defines which audience (aud claim) the token must contain. When not explicitly set, the middleware falls back to using the `clientID` as expected audience. Tokens issued for a different audience will be rejected, even if they are otherwise valid.

If the JWT cannot be verified, is expired, or doesn't match the expected issuer or audience, the API responds with `401 Unauthorized`.

##### Role Mapping

After a token is successfully validated, role assignment is done based on `roleMapping`. The decoded JWT payload is matched against these rules. Roles will be assigned when **every** claim listed for it matches. For claims with array values (such as `groups`), the claim matches when the array contains the expected value. A role with an empty mapping is never assigned. Matched roles are then assigned to the `Request.user` value, and claims in the token that share a role's name (e.g. a raw `admin` claim) are ignored.

For example, to assign `req.admin` to users whose name matches "John Doe":

```json
"roleMapping": {
  "admin": {
    "name": "John Doe",
  }
}
```

##### Errors

If JWT authentication is enabled, requests may fail for various reasons, including:

- Missing JWT token (must set token in UI Settings page)
- Invalid or expired token
- Mismatched issuer or audience
- Missing required configuration in `proxy.config.json`

To solve most of these, check that GitProxy's JWT configuration is correct, and that the user has set a valid JWT in the UI Settings page.

#### `tls`

Allows configuring TLS (Transport Layer Security) **for the proxy** (not for the API):

```json
"tls": {
  "enabled": true,
  "key": "certs/key.pem",
  "cert": "certs/cert.pem"
}
```

TLS is disabled by default. For local HTTPS, generate a self-signed pair with `./scripts/create-cert.sh` (writes `certs/key.pem` and `certs/cert.pem`, which are gitignored) and set `enabled` to `true`.

#### `configurationSources`

Allows setting custom sources for configuring GitProxy. Configuration can be customised through files, HTTP or Git servers.

Furthermore, configuration can be reloaded periodically or merged from multiple sources.

Sample values:

```json
"configurationSources": {
  "enabled": true,
  "reloadIntervalSeconds": 60,
  "merge": true,
  "sources": [
    {
      "type": "file",
      "enabled": true,
      "path": "./external-config.json"
    },
    {
      "type": "http",
      "enabled": true,
      "url": "http://config-service.com/git-proxy-config",
      "headers": {},
      "auth": {
        "type": "bearer",
        "token": ""
      }
    },
    {
      "type": "git",
      "enabled": true,
      "repository": "https://git-server.com/project/git-proxy-config",
      "branch": "main",
      "path": "git-proxy/config.json",
      "auth": {
        "type": "ssh",
        "privateKeyPath": "/path/to/.ssh/id_rsa"
      }
    }
  ]
},
```

#### `uiRouteAuth`

Allows defining which UI routes require authentication to access. Rules are set through URL patterns, and can be set to require a logged-in user or an admin to access.

If the default values are set to `enabled: true`, any routes matching `/dashboard/*` will require login, and any routes matching `/admin/*` will require a logged-in admin user:

```json
"uiRouteAuth": {
  "enabled": true,
  "rules": [
    {
      "pattern": "/dashboard/*",
      "adminOnly": false,
      "loginRequired": true
    },
    {
      "pattern": "/admin/*",
      "adminOnly": true,
      "loginRequired": true
    }
  ]
}
```

When the constraints are not met, the user will be redirected to the login page or a 401 Unauthorized page will be shown.

## Suggestions?

If you have suggestions to improve this guide or fill in missing details, feel free to [raise an issue](https://github.com/finos/git-proxy/issues/new?template=feature_request.md) or open a PR with the desired changes.
