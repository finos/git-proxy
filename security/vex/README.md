# VEX (Vulnerability Exploitability eXchange)

This directory contains [OpenVEX](https://openvex.dev/) statements for GitProxy dependency vulnerabilities that have been assessed as **not affecting** GitProxy, or that require a project-specific status explanation.

## Policy

- GitProxy tracks dependency and code-scanning vulnerabilities through GitHub Security advisories/code scanning, dependency review, Grype, and CodeQL.
- When a reported vulnerability is **not applicable** to GitProxy (for example, the vulnerable code path is not used, the dependency is not shipped in the affected way, or the issue is a false positive), maintainers record the assessment as a VEX statement in this directory.
- VEX statements are reviewed when the affected dependency/version or GitProxy usage changes.
- If there are no current not-affected assessments to publish, this directory still serves as the canonical location for future VEX statements.

## Files

- `not-affected.openvex.json` — OpenVEX document containing current `not_affected` / status statements maintained by the project.

## Creating a statement

Use the OpenVEX format. A statement should include:

- the vulnerability identifier (for example a CVE),
- the affected product/package as shipped by GitProxy,
- the status (`not_affected`, `affected`, `fixed`, or `under_investigation`),
- a justification for `not_affected` where applicable, and
- an impact/assessment note explaining why the status applies to GitProxy.

References:

- OpenVEX spec: https://github.com/openvex/spec
- OSPS Baseline: https://baseline.openssf.org/versions/2026-02-19
