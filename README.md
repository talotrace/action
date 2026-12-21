# TaloTrace GitHub Action (`talotrace-ai/action`)

Official `node24` GitHub Action for **TaloTrace V1 (Brief-Only)** — run brief-driven AI QA sessions against pull request deploy previews, local CI stacks via isolated auto-tunnels, and post-deploy staging gates.

## Features

- **Brief-only V1 workflow:** Focus sessions on your PR git diff (`change.md`), a custom inline `brief`, or a versioned `brief-file`.
- **Protected Deploy Previews (UC-1):** Pass `header-env: Header-Name=ENV_VAR` to mask and seal bypass secrets (such as Vercel Deployment Protection) client-side before upload.
- **Local CI Stacks (UC-2):** Point `target-url` at `http://localhost:<port>` with optional extra `ports` for an isolated per-job Connect auto-tunnel that tears down cleanly in `post:`.
- **Fork-PR safe:** Automatically skips with exit `0` + notice when `api-key` is absent on a fork PR (and fails with exit `3` when missing on a same-repo PR or push).
- **Sanitized sticky PR report + Job Summary:** Upserts a single marker-tracked comment (`<!-- talotrace:pr-report:v1 -->`) with `skip_unchanged`, a "Copy for your coding agent" block, secret redaction, and automatic `$GITHUB_STEP_SUMMARY` output (downgrading `403` comment failures to a warning).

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
        uses: talotrace-ai/action@v1
        env:
          VERCEL_BYPASS: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
        with:
          api-key: ${{ secrets.TALOTRACE_API_KEY }}
          target-url: ${{ github.event.deployment_status.environment_url }}
          header-env: x-vercel-protection-bypass=VERCEL_BYPASS
          effort: medium
          fail-on: high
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
        uses: talotrace-ai/action@v1
        with:
          api-key: ${{ secrets.TALOTRACE_API_KEY }}
          target-url: http://localhost:3000
          ports: '8080'
          brief-file: .talotrace/pr-brief.md
          effort: medium
          fail-on: high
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
        uses: talotrace-ai/action@v1
        with:
          api-key: ${{ secrets.TALOTRACE_API_KEY }}
          target-url: https://staging.example.com
          brief: |
            Verify sign-in, workspace switching, and checkout confirmation end to end.
          effort: medium
          fail-on: high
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
| `fail-on` | No | `high` | Minimum confirmed bug severity that fails the job: `critical`, `high`, `medium`, `low`, or `none`. |
| `timeout` | No | — | Max wait duration (e.g. `15m`, `1h`). |
| `comment` | No | `true` | Post/update a single sticky PR comment (`true` or `false`). |
| `junit` | No | `talotrace-junit.xml` | Destination path for JUnit XML output. |
| `cli-version` | No | `1.1.35` | Pinned `@talotrace/connect` npm version (exact semver, never `latest`). |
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
