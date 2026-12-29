# TaloTrace GitHub Action (`talotrace/action`)

Official `node24` GitHub Action for **TaloTrace V1 (Brief-Only)** — run brief-driven AI QA sessions against pull request deploy previews, local CI stacks via isolated auto-tunnels, and post-deploy staging gates.

## Features

- **Brief-only V1 workflow:** Focus sessions on your PR git diff (`change.md`), a custom inline `brief`, or a versioned `brief-file`.
- **Protected Deploy Previews (UC-1):** Pass `header-env: Header-Name=ENV_VAR` to mask and seal bypass secrets (such as Vercel Deployment Protection) client-side before upload.
- **Local CI Stacks (UC-2):** Point `target-url` at `http://localhost:<port>` with optional extra `ports` for an isolated per-job Connect auto-tunnel that tears down cleanly in `post:`.
- **Fork-PR safe:** Automatically skips with exit `0` + notice when `api-key` is absent on a fork PR (and fails with exit `3` when missing on a same-repo PR or push).
- **Sanitized sticky PR report + Job Summary:** Upserts a keyed marker-tracked comment (`<!-- talotrace:pr-report:v1:<key> -->`) per job, matrix leg, or step with `skip_unchanged`, a "Copy for your coding agent" block, secret redaction, and automatic `$GITHUB_STEP_SUMMARY` output (downgrading `403` comment failures to a warning).

---

## Examples

### 1. Protected Deploy Preview on Pull Requests (UC-1)

Triggered by Vercel / Netlify `deployment_status` (automatically resolves the open PR from the deployment commit SHA):

```yaml
name: TaloTrace Preview QA

on:
  deployment_status:

permissions:
  contents: read
  pull-requests: write

jobs:
  qa-preview:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Run TaloTrace on protected preview
        uses: talotrace/action@v1
        env:
          VERCEL_BYPASS: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
        with:
          api-key: ${{ secrets.TALOTRACE_API_KEY }}
          target-url: ${{ github.event.deployment_status.environment_url }}
          header-env: x-vercel-protection-bypass=VERCEL_BYPASS
          effort: medium
          fail-on: P1 # v1.0.0: high
          timeout: 20m
```

### 2. Local CI Full-Stack App with Isolated Auto-Tunnel (UC-2)

Boot your app inside the GitHub Actions runner and let TaloTrace open an isolated tunnel for both frontend and backend ports:

```yaml
name: TaloTrace Local CI PR Gate

on:
  pull_request:

permissions:
  contents: read
  pull-requests: write

jobs:
  qa-local:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Boot local web + API stack
        run: docker compose up -d --wait

      - name: Run TaloTrace against localhost
        uses: talotrace/action@v1
        with:
          api-key: ${{ secrets.TALOTRACE_API_KEY }}
          target-url: http://localhost:3000
          ports: '8080'
          brief-file: .talotrace/pr-brief.md
          effort: medium
          fail-on: P1 # v1.0.0: high
          junit: reports/talotrace-junit.xml
```

### 3. Non-PR Staging / Post-Deploy Brief Rerun

Run the same brief on pushes to `main` or manual `workflow_dispatch` (no pull request diff required):

```yaml
name: TaloTrace Staging Brief Gate

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  staging-smoke:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with:
          persist-credentials: false

      - name: Run staging brief
        uses: talotrace/action@v1
        with:
          api-key: ${{ secrets.TALOTRACE_API_KEY }}
          target-url: https://staging.example.com
          brief: |
            Verify sign-in, workspace switching, and checkout confirmation end to end.
          effort: medium
          fail-on: P1 # v1.0.0: high
          comment: 'false'
          timeout: 15m
```

---

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-key` | No | — | TaloTrace project API key (`ttk_...`). Missing on fork PR -> exit `0` + notice; missing on same-repo PR/push -> exit `3`. |
| `target-url` | Yes | — | URL to test (deploy preview, staging URL, or `http://localhost:<port>`). |
| `brief` | No | — | Inline brief text. Mutually exclusive with `brief-file`. |
| `brief-file` | No | — | Path to a brief file. Mutually exclusive with `brief`. |
| `ports` | No | — | Comma-separated extra localhost ports (only valid with a loopback `http://` `target-url`). |
| `header-env` | No | — | Newline- or comma-separated `Header-Name=ENV_VAR` entries masked and sealed client-side. |
| `env-file` | No | — | Path to an env file whose secret values are masked and passed to the CLI via `--secrets-file` for client-side sealing. |
| `effort` | No | `medium` | Session effort: `low`, `medium`, or `high`. |
| `fail-on` | No | `P1` | Least severe confirmed bug that fails the job: `P0` (most severe), `P1`, `P2`, `P3`, `P4`, or `none`. Needs v1.1.0 or later; v1.0.0 takes `critical`, `high`, `medium`, `low` or `none`. |
| `timeout` | No | — | Max wait duration (e.g. `15m`, `1h`). |
| `comment` | No | `true` | Post/update a sticky PR comment (`true` or `false`). |
| `comment-key` | No | *(job + matrix leg)* | Unique key separating sticky PR comments across multiple jobs, matrix legs, or steps on one PR. Pass a semantic label (e.g. `${{ matrix.name }}`) if your matrix legs can be reordered. |
| `junit` | No | `talotrace-junit.xml` | Destination path for JUnit XML output. |
| `channel` | No | `prod` | TaloTrace CLI channel: `prod` (`@talotrace/connect`), `stg` (`@talotrace/connect-stg`), or `dev` (`@talotrace/connect-dev`). |
| `cli-version` | No | `latest` | TaloTrace CLI version. Leave it out: `latest` is the version that matches the TaloTrace API. An exact version (`1.2.3`) stops working when the API no longer accepts it. |
| `cli-bin` | No | — | Optional local binary path override for testing. |
| `api-url` | No | — | Optional TaloTrace API origin override (`TALOTRACE_API_URL` / `TALOTRACE_URL`). |
| `github-token` | No | `${{ github.token }}` | GitHub token for `deployment_status` PR lookup and PR comments. |

## Outputs

| Output | Description |
| --- | --- |
| `session-id` | TaloTrace session ID (if a session started). |
| `web-url` | TaloTrace web URL for the session. |
| `verdict` | Final verdict: `passed`, `failed`, `skipped`, or `error`. |
| `bug-count` | Number of confirmed open bugs reported. |
| `junit-path` | Path to the generated JUnit XML report (if written). |
| `exit-code` | Final exit code (`0` pass/skip, `1` confirmed bug/failure, `2` usage/config, `3` auth/key). |

## Exit Codes

- `0`: Passed (no blocking confirmed bugs), skipped on fork PR without key, or no user-facing changes.
- `1`: Confirmed bug at or above `fail-on`, or session failure.
- `2`: Invalid action/CLI configuration or usage error (e.g. unset `header-env` variable, invalid `ports`).
- `3`: Missing or rejected `api-key` on a same-repository run.

## Release & Multi-Environment Channels

This single public repository serves `dev`, `stg`, and `prod` via signed immutable tags and channel promotion (mirroring `talotrace-connect`):

1. **Tag `vX.Y.Z` (or `vX.Y.Z-rc.N`) on `main`** -> `release-action.yml` verifies green CI, tests, and `dist/` determinism, writes a SHA-256 `release-manifest.json`, signs it with pinned Cosign keyless OIDC, publishes a GitHub Release, and advances the floating `@dev` tag (`dev-receipt.json`).
2. **Promote to staging** -> Run **Promote Action** (`promote-action.yml`) with `version: vX.Y.Z`, `channel: stg`. Verifies the Cosign signature and file hashes, requires `dev-receipt.json`, advances `@stg`, and uploads `stg-receipt.json`.
3. **Promote to production** -> Run **Promote Action** (`promote-action.yml`) with `version: vX.Y.Z`, `channel: prod`. Refuses `-rc.` tags, verifies `stg-receipt.json`, advances floating `@v1` and `@v1.x`, and marks the GitHub Release as latest.

| Environment | Workflow ref | `channel` input | Target backend |
| --- | --- | --- | --- |
| Internal dev | `uses: talotrace/action@dev` | `channel: dev` | `https://dev.api.talotrace.ai` |
| Internal staging | `uses: talotrace/action@stg` | `channel: stg` | `https://stg.api.talotrace.ai` |
| Production (customers) | `uses: talotrace/action@v1` | *(default: `prod`)* | `https://api.talotrace.ai` |
