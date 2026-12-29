# Security Policy

## Supported versions

Security fixes target the latest published release and `main`.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's private
vulnerability reporting:

https://github.com/stawan15/kern/security/advisories/new

Private vulnerability reporting is enabled on this repository. If GitHub is
unavailable, open a minimal GitLab issue asking for a private channel without
including vulnerability details.

Include the affected version or commit, a minimal reproduction, the impact you
observed, and whether any sensitive data could be exposed. Do not include real
API keys or private workspace contents in a report.

## Security boundaries

Kern is designed with the following boundaries; reports that bypass them are
in scope:

- **Workspace confinement:** `read`, `write`, `edit`, `grep`, `glob` and
  `/export` must reject paths outside the workspace, including traversal and
  symlink/ancestor escapes.
- **Sensitive paths:** credential-like paths (`.env`, `.env.*` except
  `.env.example`/`.env.sample`/`.env.template` outside sensitive dirs, `.envrc`,
  private keys such as `*.pem`/`*.p8`/`*.jks`, `.ssh`, `.aws`, `.gnupg`,
  `.docker`, `.kube`, `.azure`, `.gcloud`, `.git-credentials`, `.pgpass`, and
  similar) are blocked by default unless explicitly allowed
  (`--allow-sensitive`, `KERN_ALLOW_SENSITIVE=1`, or `/allow-sensitive`).
- **Secret handling:** provider keys and configured secret values are redacted
  from session files and exports, stripped from bash environments by default,
  and never written to Kern config or logs; opt-in `--keychain` persists
  menu-entered keys only in the OS keychain.
- **Plan mode:** read-only enforcement happens at tool execution, not only in
  prompts.
- **Bash sandbox:** `--bash-sandbox` restricts filesystem writes to the
  workspace and temporary directories on supported platforms; unsandboxed
  bash remains the default and can access what the user account can.
- **Network:** no telemetry or hidden calls; outbound requests are the
  configured provider, the opt-out OpenCode Go quota lookup, explicit
  model-list requests, explicit or opt-in updates (`--update`, `/update`, or
  startup checks only after `--auto-update`; update requests go only to GitHub
  releases for `stawan15/kern` and verify SHA-256 before replacing the
  binary), and — only when explicitly enabled — the opt-in Second Brain API
  (loopback HTTP by default; remote requires `KERN_BRAIN_ALLOW_REMOTE=1` with
  HTTPS; redirects rejected; PIN never logged, written by Kern, or exposed to
  bash/sessions).
- **Terminal safety:** untrusted file/model content is sanitized before ANSI
  styling; terminal escape injection is treated as a bug.

## Out of scope

- Vulnerabilities requiring an attacker to already control the local user
  account or to cause a model to take an action the user explicitly requested;
  sanitization, redaction and workspace-boundary failures on untrusted
  provider/model/file content remain in scope.
- Missing features that are documented as opt-in (such as bash sandboxing
  being opt-in rather than the default).
- Denial of service from deliberately huge local files beyond the documented
  output/size caps.
