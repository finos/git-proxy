# Processors

**Processors** (also known as push/pull actions) represent operations that each push or pull must go through in order to get approved or rejected.

Processors do not necessarily represent policies. Some processors are just operations that help fetch or process data: For example, [`pullRemote`](#pullremote) simply clones the remote repository from the Git host.

## `parseAction`

A pre-processor that classifies the request into a pull, a push or "default" if it fails to match these. This allows GitProxy to run the correct chain (`pushActionChain`, `pullActionChain` or `defaultActionChain`). Then, it creates an Action object which is used by the selected chain.

This action also handles fallbacks for v1 legacy proxy URLs.

## `checkRepoInAuthorisedList`

Checks if the URL of the repo being pushed to is present in the GitProxy repo database. If no repo URL in the database matches, the push is blocked.

Source: [/src/proxy/processors/push-action/checkRepoInAuthorisedList.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkRepoInAuthorisedList.ts)

## `parsePush`

Parses the push request data which comes from the Git client as a buffer that contains packet line data. If anything unexpected happens during parsing, such as malformed pack data, the push will get rejected.

A push must update only one ref (branch or annotated tag). Pushes to multiple refs (such as `git push --tags`, `git push origin v1.0.0 v1.0.1` or `git push --follow-tags`) are rejected and must be split into multiple pushes.

Also extracts the push contents: the ref being updated and the individual commits or the annotated tag contained in the pack, including their `author`, `committer` and `tagger` lines.

Those lines are recorded for display and for the [`checkAuthorEmails`](#checkauthoremails) policy only. They are not used to decide who is pushing: they are text the client wrote. If the request arrived over an authenticated session (SSH or the dashboard), `parsePush` records that session's user as the pusher; otherwise the pusher is established by [`resolveUserFromToken`](#resolveuserfromtoken).

Source: [/src/proxy/processors/push-action/parsePush.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/parsePush.ts)

## `resolveUserFromToken`

Establishes who is pushing from the credential that accompanied the push. The first processor in both the branch and tag chains.

For an HTTPS push the token in the Basic-auth password is sent to the upstream SCM's "current user" endpoint. The account the SCM reports is looked up in the GitProxy user records (`scmIdentities`), and the matching user is recorded on the push as `user` and `userEmail`. The Basic-auth username half is ignored. Which hosts can be asked, and how, is set by [`scmProviders`](../configuration/push-identity.md) in the configuration.

The push is blocked when:

- no credential was presented, or it is not HTTP Basic
- no provider is configured for the repository's host
- the provider rejects the token or is unreachable
- the account the token belongs to is not linked to any GitProxy user

Successful lookups are cached for seven days by a hash of the token; rejections are not cached.

Requests that already carry a session user (SSH, dashboard) skip this step.

Source: [/src/proxy/processors/push-action/resolveUserFromToken.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/resolveUserFromToken.ts)

## `checkEmptyBranch`

Checks if the push contains any commit data, or is just an empty branch push (pushing a new branch without any additional commits). Empty branch pushes are blocked because subsequent processors require commit data to work correctly.

Source: [/src/proxy/processors/push-action/checkEmptyBranch.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkEmptyBranch.ts)

## `checkCommitMessages`

A **configurable** processor that blocks pushes containing commit messages that match the provided literals or patterns. These patterns can be configured in the `commitConfig.message` entry in `proxy.config.json` or the active configuration file:

```json
"commitConfig": {
  "author": {
    "email": {
      "local": {
        "block": ""
      },
      "domain": {
        "allow": ".*"
      }
    }
  },
  "message": {
    "block": {
      "literals": [],
      "patterns": []
    }
  },
  "diff": {
    "block": {
      "literals": [],
      "patterns": [],
      "providers": {}
    }
  }
},
```

If the arrays are empty, the checks will pass and chain execution will continue.

Note that invalid regex patterns will throw an error during proxy startup. These must be fixed in order to initialize GitProxy.

Source: [/src/proxy/processors/push-action/checkCommitMessages.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkCommitMessages.ts)

## `checkAuthorEmails`

Similar to [`checkCommitMessages`](#checkcommitmessages), allows configuring allowed domains or blocked "locals" (the part before "@domain.com"). If any commit(s) author email(s) match the `local.block` regex, the push gets blocked. Likewise, if any of the emails' domains does not match the `domain.allow` regex, the push gets blocked.

If neither of these are configured (set to empty strings), then the checks will pass and chain execution will continue.

Note that invalid regex patterns will throw an error during proxy startup. These must be fixed in order to initialize GitProxy.

Source: [/src/proxy/processors/push-action/checkAuthorEmails.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkAuthorEmails.ts)

## `checkUserPushPermission`

Checks that the pusher recorded on the push by [`resolveUserFromToken`](#resolveuserfromtoken) (or by the SSH or dashboard session) is allowed to push to that specific repo.

This step will fail when:

- No pusher was recorded on the push
- The recorded username no longer exists
- The user isn't in the repo's contributor list (`canPush`), and the list doesn't contain the `*` wildcard

### Allowing every user to push

An admin can add `*` to a repo's contributor list to let every known GitProxy user push to it, for example when a plugin decides who may push. Send `{"username": "*"}` in a `PATCH` request to `/api/v1/repo/:id/user/push`, or a `DELETE` request to `/api/v1/repo/:id/user/push/*` to revoke it. The dashboard shows and removes the wildcard, but can't add it.

Before using the wildcard, note that:

- A "known" user is anyone with a GitProxy account. With OpenID Connect or Active Directory, accounts are created on first login, so this can mean everyone your identity provider lets in.
- It only applies to contributors. Pushes still need approval, and reviewers must still be listed by name.
- If a plugin is meant to restrict pushes, make sure that it loaded and that it runs for both branch and tag pushes. GitProxy still starts when a plugin fails to load, and the wildcard then lets every known user through this check.

Note: The _pusher_ can potentially be a different user from the _commit author(s)_. In order to filter the commit authors, you must use the `commitConfig.author` config entry. See [`checkAuthorEmails`](#checkauthoremails) for more details.

Source: [/src/proxy/processors/push-action/checkUserPushPermission.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkUserPushPermission.ts)

## `pullRemote`

Clones the repository and temporarily stores it locally in a subdirectory of the _.remote_ folder in the deployment. Each clone is named using the push ID (a hash of the repository, ref and commit range), ensuring a unique clone for each different push. The path to the subdirectory is set in the action as the `proxyGitPath` property and is used in subsequent steps.

For private repos, `pullRemote` uses the authorization headers from the push and uses them to authenticate the `git clone` operation.

In the event that the clone fails, pullRemote will automatically delete the _.remote/\*_ directory that it created - unless that failure was caused by a concurrent request for the same push (so that the earlier request can complete if it is going to).

If the clone succeeds then the chain will schedule deletion of the clone by [`clearBareClone`](#clearbareclone) after processing of the chain completes. This ensures that disk space used is recovered, subsequent pushes with the same ID don't conflict and that user credentials cached in the `git clone` are removed.

When the [repository cache](./repository-cache) is enabled, `pullRemote` keeps a bare mirror of each repository in `cache.cacheDir`, cloned on the first push and then only updated with the new commits, and clones the working copy in _.remote_ locally from the mirror. The mirror is updated with the pushing user's own credentials even when the repository is already cached, so a push fails if its user cannot read the repository. `clearBareClone` removes the working copy but keeps the mirror.

Source: [/src/proxy/processors/push-action/pullRemote.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/pullRemote.ts)

## `writePack`

Executes `git receive-pack` with the incoming pack data from the request body in order to receive the pushed data. It also identifies new `.idx` files in `.git/objects/pack` for other processors (such as [`checkHiddenCommits`](#checkhiddencommits)) to scan more efficiently.

Note that `writePack` sets Git's `receive.unpackLimit` to `0`, which forces Git to always create pack files instead of unpacking objects individually. It also turns off `receive.autogc`, so that Git's automatic maintenance doesn't repack the new pack files before they are checked. Git runs without the GitProxy host's Git configuration (`/etc/gitconfig`, `~/.gitconfig`, `~/.config/git/config`), here and in [`checkHiddenCommits`](#checkhiddencommits), so settings made there, such as `receive.maxInputSize` or `core.hooksPath`, don't apply.

If `git receive-pack` fails, reports that it could not unpack the pushed objects (for example because the pack data is corrupt), or doesn't report whether it unpacked them, the push is blocked. A ref that Git declines to move in the working copy, such as its checked-out branch, is not an error: only the objects are needed.

Source: [/src/proxy/processors/push-action/writePack.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/writePack.ts)

## `checkHiddenCommits`

Detects "hidden" commits in a push, which is possible if the pack file in the push was tampered in some way.

It lists the commits in each of the new `.idx` files found in [`writePack`](#writepack). If any of them is outside the pushed range (`commitFrom..commitTo`), apart from `commitFrom` itself, the push is blocked. A tag push, or a branch whose first commit has no parent, has no base to stop at, so the check first compares the pack with the commits the remote doesn't have yet, and only looks through the whole history of `commitTo` when the pack holds other commits. The push is also blocked if Git cannot run these checks.

Source: [/src/proxy/processors/push-action/checkHiddenCommits.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkHiddenCommits.ts)

## `checkIfWaitingAuth`

Checks if the action has been authorised (approved by a reviewer). If so, allows the push to continue to the remote. It simply continues chain execution if the push hasn't been approved.

An approval is only honoured on a record whose pusher was verified from a session or a push credential (`pusherVerified`). A record written before pusher verification existed carries whatever the pushed objects said, so an approval on it is ignored and the push is held for review again.

Source: [/src/proxy/processors/push-action/checkIfWaitingAuth.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/checkIfWaitingAuth.ts)

## `preReceive`

Allows executing pre-receive hooks from `.sh` scripts located in the `./hooks` directory. **Also allows automating the approval process.** This enables admins to reuse GitHub enterprise commit policies and provide a seamless experience for contributors who no longer need to wait for manual approval or be aware of GitProxy intercepting their pushes.

Pre-receive hooks are a feature that allows blocking or automatically approving commits based on rules described in `.sh` scripts. GitHub provides a set of [sample rules](https://github.com/github/platform-samples/blob/master/pre-receive-hooks) to get started.

**Important**: The pre-receive hook does not bypass the other processors in the chain. All processors continue to execute normally, and any of them can still block the push. The pre-receive hook only determines whether the push will be auto-approved, auto-rejected, or require manual review after all processors have completed.

This processor will block the push depending on the exit status of the pre-receive hook:

- Exit status `0`: Sets the push to `autoApproved`. If no other processors block the push, the contributor can immediately push again to the upstream repository without waiting for manual approval.
- Exit status `1`: Sets the push to `autoRejected`, automatically rejecting the push after the chain completes, regardless of whether the other processors would have allowed it.
- Exit status `2`: Requires subsequent manual approval as any regular push, even if all processors succeed.

For detailed setup instructions and examples, see the [Pre-Receive Hook configuration guide](../configuration/pre-receive/).

Source: [/src/proxy/processors/push-action/preReceive.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/preReceive.ts)

## `getDiff`

Executes `git diff` to obtain the diff for the given revision range. If there are no commits (possibly due to a malformed push), the push is blocked.

The full diff is stored once in `action.diff` for review and later used in [`scanDiff`](#scandiff). The processors log the diff's byte count and scan findings without logging another copy of the full diff. Historical records with the diff in the step's `content` remain readable.

Source: [/src/proxy/processors/push-action/getDiff.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/getDiff.ts)

## `gitleaks`

Runs [Gitleaks](https://github.com/gitleaks/gitleaks) to detect sensitive information such as API keys and passwords in the commits being pushed to prevent credentials from leaking.

The following parameters can be configured:

- `enabled`: Whether scanning is active. `false` by default
- `ignoreGitleaksAllow`: Forces scanning even if developers added `gitleaks:allow` comments
- `noColor`: Controls color output formatting
- `configPath`: Sets a custom Gitleaks rules file

This processor scans every commit that the push adds to the remote, including the commits of merged side branches. If Gitleaks finds a secret, exits with an error or cannot spawn, or if Git cannot determine which commits to scan, the push will be blocked. Requires Git 2.31 or later on the GitProxy host.

Source: [/src/proxy/processors/push-action/gitleaks.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/gitleaks.ts)

## `scanDiff`

A **configurable** processor that blocks pushes containing diff (changes) that match the provided literals or patterns. These patterns can be configured in the `commitConfig.diff` entry in `proxy.config.json` or the active configuration file:

```json
"commitConfig": {
  "author": {
    "email": {
      "local": {
        "block": ""
      },
      "domain": {
        "allow": ".*"
      }
    }
  },
  "message": {
    "block": {
      "literals": [],
      "patterns": []
    }
  },
  "diff": {
    "block": {
      "literals": [],
      "patterns": [],
      "providers": {}
    }
  }
},
```

This will scan every file changed and try to match the configured literals, patterns or providers. If any diff violations are found, the push is blocked.

Note that invalid regex patterns will throw an error during proxy startup. These must be fixed in order to initialize GitProxy.

Source: [/src/proxy/processors/push-action/scanDiff.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/scanDiff.ts)

## `blockForAuth`

This action appends a message to be displayed after all the processors have finished on a pre-approval push.

Note that this message will show again even if the push had been previously rejected by a reviewer or cancelled and resubmitted by the committer. After a manual rejection, pushing again creates a new `action` object so that the push can be re-reviewed and approved.

![blockForAuth output](../../static/img/blockForAuth_output.png)

Source: [/src/proxy/processors/push-action/blockForAuth.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/push-action/blockForAuth.ts)

## `audit`

This action runs after a chain has been executed. It stores in the database the entire `Action` object along with the list of `steps` that the action has gone through and their associated logs or error messages that occurred during processing of the chain.

Push list and profile activity responses return metadata without processor steps, `lastStep`, or diff content. Use `GET /api/v1/push/:id` to retrieve the full audit record and diff for review. When `lastStep` exactly matches the final entry in `steps`, the database stores a reference and restores `lastStep` on detail reads. A distinct `lastStep` is preserved. Historical diff content and logs remain readable and are not truncated.

Note: **`audit` writes all actions** (push, pull, default/unclassified) to the DB.

An action object (or entry in the pushes table) might look like this:

```json
{
  "steps": [
    {
      "logs": [
        "checkRepoInAuthorisedList - repo https://github.com/finos/git-proxy.git is in the authorisedList"
      ],
      "id": "73d47899-b1f8-45f0-9fd5-ef2535a07bbd",
      "stepName": "checkRepoInAuthorisedList",
      "content": null,
      "error": false,
      "errorMessage": null,
      "blocked": false,
      "blockedMessage": null
    }
  ],
  "error": false,
  "blocked": false,
  "allowPush": false,
  "authorised": false,
  "canceled": false,
  "rejected": false,
  "autoApproved": false,
  "autoRejected": false,
  "commitData": [],
  "id": "1763522405484",
  "type": "default",
  "method": "GET",
  "timestamp": 1763522405484,
  "url": "https://github.com/finos/git-proxy.git",
  "repo": "https://github.com/finos/git-proxy.git",
  "project": "finos",
  "repoName": "git-proxy.git",
  "lastStep": {
    "logs": [
      "checkRepoInAuthorisedList - repo https://github.com/finos/git-proxy.git is in the authorisedList"
    ],
    "id": "73d47899-b1f8-45f0-9fd5-ef2535a07bbd",
    "stepName": "checkRepoInAuthorisedList",
    "content": null,
    "error": false,
    "errorMessage": null,
    "blocked": false,
    "blockedMessage": null
  },
  "_id": "h69TOxN1AMsxd0xr"
}
```

## `clearBareClone`

Recursively removes the contents of the (modified) repository clone stored in `./.remote` by [`pullRemote`](#pullremote) and indivated by the `proxyGitPath` property of the `Action`. This clean-up is necessary for:

- Security (cached credentials):
  - Since repositories require a git username and password or personal access token (PAT) on clone and these are cached in the clone, they must be removed to prevent leakage.
- Managing disk space:
  - Without deletion, `./.remote` would grow indefinitely as new repository clones are added for each push (rather than each repository!)
  - Each action gets a unique directory for isolation in [`pullRemote`](#pullremote), which allows pushes to the same repository for multiple users to be processed concurrently without conflicts or confusion over credentials.

`clearBareClone` runs whenever `proxyGitPath` is set at the end of the chain. This can happen after a successful `pullRemote` or when a plugin (such as [`extractPullData`](../development/plugins#scanning-pulls)) checked out the repo during a pull.

Source: [/src/proxy/processors/post-processor/clearBareClone.ts](https://github.com/finos/git-proxy/blob/main/src/proxy/processors/post-processor/clearBareClone.ts)
