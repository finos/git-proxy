---
title: Push identity
description: How GitProxy decides who is pushing, and how to configure the SCM providers it asks
---

# Push identity

Every decision GitProxy makes about a push starts with the same question: who is pushing? Whether the pusher is on the repository's contributor list, whether they may cancel the push later, and whether a reviewer is trying to approve their own change all depend on the answer.

The answer is taken from the credential that accompanied the push, never from the pushed objects. The `author`, `committer` and `tagger` lines inside a commit or tag are text the client wrote and can say anything. A push whose identity cannot be established from a credential is blocked.

## Where the identity comes from

| How the push arrives                          | Identity source                                                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| HTTPS with a token in the Basic-auth password | The upstream SCM is asked which account the token belongs to, and that account is looked up on GitProxy's user records. |
| SSH                                           | The SSH key was already matched to a GitProxy user during authentication.                                               |
| Dashboard session                             | The logged-in user.                                                                                                     |

For HTTPS pushes the Basic-auth username half is ignored: git sends whatever the user typed or their credential helper stored, and nothing verifies it. Only the token is used.

The step that does this is [`resolveUserFromToken`](../architecture/processors.md#resolveuserfromtoken). It runs first in both the branch and the tag chains.

## Configuring SCM providers

GitProxy needs to know how to ask each git host about a token. That is the `scmProviders` list in `proxy.config.json`:

```json
"scmProviders": [
  { "name": "github", "type": "github", "host": "github.com" },
  { "name": "gitlab", "type": "gitlab", "host": "gitlab.com" },
  { "name": "codeberg", "type": "forgejo", "host": "codeberg.org" },
  { "name": "gitea", "type": "forgejo", "host": "gitea.com" }
]
```

Those four entries are the built-in defaults. Setting `scmProviders` in your own configuration replaces the list, so include the defaults you still want.

| Field    | Meaning                                                                                                                                                        |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`   | Identifier for this provider. It is the key under which users link their account, so changing it unlinks everyone.                                             |
| `type`   | Which API the host speaks: `github`, `gitlab` or `forgejo`. Gitea and Codeberg speak the Forgejo API.                                                          |
| `host`   | Hostname of the git remote, exactly as it appears in the repository URL. Matched case-insensitively, without a port.                                           |
| `apiUrl` | Optional base URL of the REST API. Derived from `host` and `type` when omitted; set it when the API is fronted from elsewhere or served on a non-default port. |

### How the API location is derived

| `type`    | `host`                        | Endpoint asked                      | Credential sent           | Field read |
| --------- | ----------------------------- | ----------------------------------- | ------------------------- | ---------- |
| `github`  | `github.com`                  | `https://api.github.com/user`       | `Authorization: token …`  | `login`    |
| `github`  | `<tenant>.ghe.com`            | `https://api.<tenant>.ghe.com/user` | `Authorization: token …`  | `login`    |
| `github`  | any other (Enterprise Server) | `https://<host>/api/v3/user`        | `Authorization: token …`  | `login`    |
| `gitlab`  | any                           | `https://<host>/api/v4/user`        | `Authorization: Bearer …` | `username` |
| `forgejo` | any                           | `https://<host>/api/v1/user`        | `Authorization: token …`  | `login`    |

The token needs whatever scope the host requires to read its own owner: `read:user` on GitHub and Forgejo-family hosts, `read_user` or `api` on GitLab. Fine-grained GitHub tokens can read the token owner without any extra permission.

Examples for self-hosted instances:

```json
"scmProviders": [
  { "name": "github", "type": "github", "host": "github.com" },
  { "name": "ghes", "type": "github", "host": "github.corp.example.com" },
  { "name": "gitlab", "type": "gitlab", "host": "gitlab.corp.example.com" },
  { "name": "forge", "type": "forgejo", "host": "forge.corp.example.com" }
]
```

A push to a host with no matching provider is blocked with a message naming the host.

### Well-known hosts are pinned to their type

GitProxy refuses to start if `github.com` (or a `*.ghe.com` tenant), `gitlab.com`, `codeberg.org` or `gitea.com` is configured with any type other than its own. Configuring `github.com` as `forgejo`, for example, would send GitHub tokens to an API path that does not exist there and block every push to it, while a typo the other way would send Forgejo tokens to GitHub. Self-hosted hosts cannot be checked this way and are taken as configured, so review those entries with the same care as the rest of the authentication configuration. Duplicate names and duplicate hosts are also rejected.

### Caching

A token that resolved successfully is remembered for seven days, keyed by a SHA-512 hash of the provider name and the token. The cache stores which SCM account the token belongs to, not which GitProxy user; the account-to-user lookup runs on every push, so linking or unlinking an account takes effect immediately. Rejected tokens are not cached. The cache is in memory and empties on restart.

## Linking accounts to users

A user record carries a map of provider name to the list of logins linked on that provider, in the order they were linked:

```json
{
  "username": "jdoe",
  "email": "jdoe@example.com",
  "scmIdentities": { "github": ["jdoe-gh"], "gitlab": ["jdoe"] }
}
```

Logins are stored lower-cased and matched case-insensitively. A login on a provider can belong to one GitProxy user only. Linking a login that another user already holds is refused with `409`.

### One account or several per provider

By default a user has one account per provider, and linking a new login replaces the old one. To let users link several accounts on the same provider, turn on `linkedAccounts.multiplePerProvider` in `proxy.config.json`:

```json
"linkedAccounts": { "multiplePerProvider": true }
```

With the switch on, linking adds the login to the list. A push is attributed to the user when its token belongs to any of the logins.

This covers someone who pushes with a personal and a work account on `github.com`: both logins go under the `github` provider. A GitHub Enterprise Server host is a separate entry in `scmProviders` with its own name, so its account is linked under that name and does not need the switch.

### Linking from your profile

The **Linked accounts** section of your profile shows one entry per configured provider with the logins linked there. You can link an account in two ways:

- **Link with a token**: paste a personal access token for the host. GitProxy uses it once to look up which account it belongs to and links that account to you. The token is not stored. This is only offered on your own profile.
- **Type the login**: enter the account name. Admins can do this on another user's profile.

Each linked login has a Remove action.

### Linking through the API

All routes need a logged-in session.

```bash
# link your own account by typing the login
curl -X POST http://localhost:8080/api/auth/scm-identity \
  -H 'Content-Type: application/json' -b cookies \
  -d '{"provider":"github","login":"jdoe-gh"}'

# an admin linking someone else's
curl -X POST http://localhost:8080/api/auth/scm-identity \
  -H 'Content-Type: application/json' -b cookies \
  -d '{"username":"jdoe","provider":"gitlab","login":"jdoe"}'

# unlink one login
curl -X DELETE http://localhost:8080/api/auth/scm-identity \
  -H 'Content-Type: application/json' -b cookies \
  -d '{"provider":"github","login":"jdoe-gh"}'

# unlink every login on a provider
curl -X POST http://localhost:8080/api/auth/scm-identity \
  -H 'Content-Type: application/json' -b cookies \
  -d '{"provider":"gitlab","login":null}'

# prove ownership with a token and link the account it belongs to
curl -X POST http://localhost:8080/api/auth/scm-identity/verify \
  -H 'Content-Type: application/json' -b cookies \
  -d "{\"provider\":\"github\",\"token\":\"$GITHUB_TOKEN\"}"
```

`POST /api/auth/scm-identity` replaces the provider's login when `linkedAccounts.multiplePerProvider` is off and adds to the list when it is on. `DELETE` returns `404` when the user does not hold that login.

`POST /api/auth/scm-identity/verify` always links to the logged-in user, never to another one, and refuses a `username` field with `400`. Admins link another user's account with `POST /api/auth/scm-identity`. It answers `200` with `{ "provider": "github", "login": "jdoe-gh" }` on success, `400` for a missing field or an unknown provider, `401` when not logged in, `422` when the provider rejects the token, and `409` when the account is linked to another user. The token is not stored.

Admins can also pass `scmIdentities` when creating a user through `POST /api/auth/create-user`. Each provider takes one login as a string, or a list of logins. While `linkedAccounts.multiplePerProvider` is off, a list with more than one login is refused with `400`.

## What a pusher sees

A push that cannot be attributed is rejected before any other check runs, with one of:

```
Push blocked: no credentials were presented, so the pusher cannot be identified.
Push blocked: github did not accept the credential presented with this push (invalid token, or missing the scope to read the token owner).
Push blocked: github account 'jdoe-gh' is not linked to a git-proxy user. Link it from your profile or ask an administrator.
Push blocked: no SCM provider is configured for host 'git.example.com', so the pusher cannot be identified. Add the host to 'scmProviders' in the proxy configuration.
```

Once attributed, `checkUserPushPermission` checks the resolved user against the repository's `canPush` list, and the dashboard's four-eyes rule compares the reviewer against the resolved user.

## Upgrading an existing deployment

This is a breaking change. Previously, when a token could not be resolved or the resolved account was not linked, GitProxy fell back to the last commit's `committer` line as the pusher. That fallback is gone.

What changes for an existing deployment:

- **Pushes to github.com** keep working once each user's account is linked. The `gitAccount` field on existing users is carried over as their `github` identity by a migration on startup, so users who had set it correctly need to do nothing. Users whose `gitAccount` was blank, or the seed value `none`, have to link. A handle that more than one user had set, or that another user has already linked, identifies nobody: the migration links none of them and logs a warning, and an administrator has to decide who owns it.
- **Pushes held for approval before the upgrade** cannot be approved. Their pusher was recorded from the pushed objects, so the four-eyes rule cannot be applied to them; the dashboard refuses with a message asking for a fresh push, and an approval already granted to such a push is not reused. Pushing again records the pusher from the credential and creates a reviewable record in its place.
- **Pushes to any other host** are blocked until that host is listed under `scmProviders`.
- **Tag pushes** now go through identity resolution too. Previously they were attributed to the tagger line.
- **`POST /api/auth/gitAccount`** is replaced by `POST /api/auth/scm-identity`. `POST /api/auth/create-user` no longer requires `gitAccount`.
- **`git-proxy-cli create-user`** no longer takes `--gitAccount`.
- **The repository `canPush` and `canAuthorise` lists** are unchanged. They still hold GitProxy usernames.
