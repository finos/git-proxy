# Security Policy

GitProxy supports responsible disclosure of security vulnerabilities and adheres to the [FINOS Security Vulnerabilities Policy](https://community.finos.org/docs/governance/Software-Projects/cve-responsible-disclosure). If you find something you believe to be a security issue in GitProxy, we encourage and appreciate your report. Please report the issue privately to the project maintainers using one of the following methods:

## Reporting a Vulnerability

- **GitHub Security Reports:** In order for the vulnerability reports to reach maintainers as soon as possible, the preferred way is to use the ["Report a vulnerability"](https://github.com/finos/git-proxy/security/advisories) button under the "Security" tab of the associated GitHub project. This creates a private communication channel between the reporter and the maintainers.
- **Email:** If you are unable to or have strong reasons not to use the GitHub Security vulnerability reporting feature, please email the maintainers and cc: [security@finos.org](mailto:security@finos.org) with a description of the vulnerability.

## Vulnerability Process

1. **Report the vulnerability privately** using one of the methods above. Do not create a public GitHub Issue or make any public reference to the vulnerability.
2. The project team will acknowledge receipt of your report and triage the issue. If a vulnerability is confirmed, the team will work with you to investigate and resolve it.
3. Once a fix is available, a release will be made and the vulnerability will be publicly disclosed in accordance with the [FINOS policy](https://community.finos.org/docs/governance/Software-Projects/cve-responsible-disclosure).

## Supported Versions and Security Updates

GitProxy provides security fixes for supported release lines. A release line corresponds to a `release/X.Y` branch.

| Version / line                                                           | Security updates                                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Latest released minor line (current `release/X.Y`)                       | Yes                                                                    |
| Previous minor/major release lines still listed as active by maintainers | Best effort for critical/high security fixes, at maintainer discretion |
| Older release lines, unmaintained branches, and forks                    | No                                                                     |

**End of security support:** a release line stops receiving guaranteed security updates when a newer minor or major release line is published. Maintainers may announce an earlier or later end-of-support date in GitHub release notes or Discussions for a specific line.

For the current release process and branch model, see [Releases](https://git-proxy.finos.org/docs/development/releases).

## Vulnerability Remediation Policy

GitProxy uses automated security scanning in CI (CodeQL for SAST, dependency review and Grype for SCA/CVE scanning, and OpenSSF Scorecard). Findings are triaged by maintainers through GitHub Security/code scanning alerts and pull requests.

### SCA remediation threshold (OSPS-VM-05)

- **Threshold:** dependency vulnerabilities with **High** or **Critical** severity (or equivalent scanner severity) must be triaged promptly. CI dependency review and Grype scanning are configured to fail on **high** severity findings.
- **Before release:** known High/Critical SCA findings that affect the shipped release must be remediated (upgrade, patch, replace, or otherwise mitigate) before publishing a GitHub/NPM release. If a finding is determined to be a false positive or not applicable to GitProxy's shipped/used surface, maintainers must document the rationale (for example in the advisory/issue/PR discussion and, when appropriate, a VEX statement) before release.
- **Lower severity:** Medium/Low findings are tracked and remediated based on risk, exploitability, and maintenance capacity.

### SAST remediation threshold (OSPS-VM-06)

- **Threshold:** SAST findings (CodeQL or equivalent) with **High** or **Critical** security impact must be triaged promptly.
- **Before release:** confirmed High/Critical SAST findings in code paths shipped by the release must be fixed or mitigated before publishing. False positives/not-applicable findings must be documented with rationale in the corresponding code scanning alert or tracking issue.

### VEX (Vulnerability Exploitability eXchange)

When a reported dependency vulnerability does not affect GitProxy, maintainers may publish a VEX statement documenting the assessment. VEX documents are stored in [`security/vex/`](security/vex/) and follow the OpenVEX format where practical. See [`security/vex/README.md`](security/vex/README.md).

## Threat Model

A lightweight threat model and attack-surface analysis is maintained in [`docs/security/threat-model.md`](docs/security/threat-model.md). Review it when proposing changes that affect trust boundaries, authentication, approval flows, plugins, or release/supply-chain controls.

## Verifying Releases

Release verification instructions are documented in [Releases - Verifying a Release](https://git-proxy.finos.org/docs/development/releases#verifying-a-release). They cover:

- verifying the GitHub release tag and source archive against the repository;
- verifying the published npm package version and contents;
- verifying the release publication identity (GitHub Actions workflow / maintainer release publication); and
- locating the release SBOM attached to the GitHub release.

## CRA Escalation (For Maintainers)

CRA stewardship: This project is supported under the Linux Foundation CRA stewardship framework. Security vulnerabilities should be reported through the mechanisms described in this file, which we will coordinate with our CRA steward. For actively exploited vulnerabilities and severe incidents that may require CRA escalation, please use the project's emergency security reporting mechanisms as appropriate. Read more at https://www.linuxfoundation.org/security .

**Project maintainers MUST escalate** the issue to the LF steward at [steward@linuxfoundation.org](mailto:steward@linuxfoundation.org) if the project experiences either of the following:

- **Actively exploited vulnerabilities:** a security vulnerability where the project has reliable evidence that a malicious actor has exploited it.
- **Severe incident:** a security compromise of the project’s own IT infrastructure.

Ordinary vulnerabilities with no evidence of exploitation are not CRA escalation events. Escalate those that are actively exploited.
