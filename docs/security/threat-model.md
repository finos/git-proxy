# GitProxy Threat Model

This document describes GitProxy's security boundaries, assets, entry points, threats, and mitigations. It is a lightweight attack-surface analysis intended to support secure deployment, review, and vulnerability triage.

## System overview

GitProxy is a Node.js/TypeScript HTTP proxy that sits between Git clients and an upstream Git hosting service (for example, GitHub). It intercepts Git HTTP operations (primarily `git push`), parses the push payload into an `Action`, executes an ordered chain of policy processors/plugins, records an audit trail, and either blocks the push, queues it for approval, or forwards/authorizes it according to policy.

Main components:

- **Proxy server** (`src/proxy`): Express-based Git HTTP proxy. Receives Git protocol requests, classifies actions, runs action chains, and enforces block/approve decisions.
- **Service/API** (`src/service`): Express API used by the UI and operators. Handles authentication, repository/user management, push review/approval/rejection, and audit access.
- **Database layer** (`src/db`): Stores users, repositories, pushes, and audit metadata. Supported backends include file-system/NeDB and MongoDB (and other configured sinks as supported by the codebase).
- **Web UI** (`src/ui`): React UI for reviewing diffs/pushes and managing configured entities.
- **Configuration** (`src/config`): Loads and validates `proxy.config.json`; controls auth, repo allowlist, commit policies, DB settings, and feature flags.
- **Plugins/processors**: Built-in and external policy steps executed by the action chain.

## Assets

- **Source code integrity** of upstream repositories (primary asset).
- **Push approval decisions** and audit records (who approved/rejected, why, when).
- **Credentials and secrets**: service authentication credentials, session/JWT secrets, OIDC/AD credentials, DB credentials, TLS/private keys, API tokens.
- **Repository contents and diffs** processed by the proxy (may include sensitive code).
- **Configuration and policy state** (`proxy.config.json`, repo/user records).
- **Availability** of the proxy/service for developer workflows.

## Trust boundaries

1. **Untrusted Git client / developer workstation -> Proxy HTTP endpoint**
   - Push requests, Git pack data, headers, URLs, and commit metadata are untrusted input.
2. **Proxy/Service -> Database**
   - Audit and authorization data must be stored and retrieved without tampering.
3. **Proxy/Service -> Upstream Git host**
   - Only policy-compliant/approved operations should reach the upstream.
4. **User browser -> Service/UI API**
   - Authenticated sessions/tokens gate access to review and admin actions.
5. **Service -> External identity providers (AD/OIDC)**
   - Authentication assertions are trusted only according to configured provider validation.
6. **Core chain -> Plugins**
   - Plugins extend policy evaluation but must not bypass core approval/audit invariants.

## Entry points and attack surface

- Git HTTP endpoints handled by the proxy (clone/fetch/push, pack upload).
- REST/UI API endpoints for login, push listing, diff review, approval/rejection, repo/user management.
- Configuration files and environment variables.
- Database connections and stored records.
- Plugin loading/configuration.
- Dependency supply chain (npm packages, GitHub Actions, container/runtime dependencies).

## Threats and mitigations

| Threat                                         | Surface                                    | Impact                                            | Mitigations / controls                                                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------ | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Malicious push payload bypasses policy         | Proxy push parsing/action chain            | Unauthorized code reaches upstream                | Ordered push action chain; repo allowlist; commit message/author checks; diff scanning; hidden-commit checks; block-for-auth/approval gating; audit logging.             |
| Policy bypass via processor ordering or plugin | Chain composition/plugins                  | Security control ineffective                      | Chain-order design; processor invariants (no bypass of `blockForAuth`/approval checks); plugin model constrained to chain extension; tests for proxy/processor behavior. |
| Unauthorized approval or admin action          | Service API/UI                             | Malicious pushes approved, policy/config tampered | Authentication (local/AD/OIDC as configured), authorization/route protection, session/token handling, audit records.                                                     |
| Credential/session compromise                  | Auth config, cookies/tokens, secrets       | Account takeover                                  | Configurable auth strategies; secret management outside source; TLS in deployment; recommend strong secrets/IdP controls.                                                |
| Audit tampering or loss                        | DB layer                                   | Loss of accountability                            | Audit writes in action flow; DB backend configuration; deployment hardening/backups; review of DB permissions.                                                           |
| Sensitive data exposure in diffs/logs          | UI/API/logging                             | Leakage of secrets/source                         | Secret scanning (gitleaks processor), access-controlled UI/API, deployment logging controls, responsible disclosure process.                                             |
| Denial of service                              | Large pushes / expensive scans / API abuse | Proxy unavailable                                 | Request handling limits/configuration, rate limiting/reverse-proxy controls (deployment), CI/runtime monitoring; operators should size resources for scanning workloads. |
| Dependency or CI supply-chain compromise       | npm deps, GitHub Actions, release pipeline | Malicious code shipped or executed                | Dependency review, CodeQL, CVE scanning, scorecard, pinned Actions SHAs where used, npm publish from reviewed releases, SBOM/VEX/remediation policy.                     |
| Misconfiguration weakens enforcement           | `proxy.config.json`                        | Policy gaps                                       | Schema-validated config, documented configuration reference, secure defaults where possible, review of deployment config.                                                |

## Assumptions

- GitProxy is deployed behind appropriate network controls (TLS termination/reverse proxy as needed) and with secrets managed securely.
- Upstream Git credentials/tokens are handled according to deployment policy; GitProxy is not a substitute for host-side access controls.
- Operators review and maintain the configured allowlist, auth provider, and plugin set.
- Database and host OS are maintained and access-controlled by the operator.

## Out of scope / operator responsibilities

- Compromise of the upstream Git hosting platform.
- Compromise of operator-managed infrastructure (host, container runtime, network, IdP, DB) outside GitProxy's code.
- Weak passwords/IdP policies or improper role assignment.
- Custom plugins that intentionally weaken policy; plugin review is an operator responsibility.

## Security review and updates

This threat model should be reviewed when major architecture, authentication, approval, plugin, or release-supply-chain changes are made. Security issues should be reported per [`SECURITY.md`](../../SECURITY.md).
