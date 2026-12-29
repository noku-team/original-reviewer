# Original Reviewer

[![CI](https://github.com/noku-team/original-reviewer/actions/workflows/ci.yml/badge.svg)](https://github.com/noku-team/original-reviewer/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/Bun-1.3+-000?logo=bun&logoColor=fff)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=fff)](https://www.typescriptlang.org/)
[![ESLint](https://img.shields.io/badge/ESLint-Airbnb-4B32C3?logo=eslint&logoColor=fff)](https://eslint.org/)
[![Vitest](https://img.shields.io/badge/tested%20with-Vitest-6E9F18?logo=vitest&logoColor=fff)](https://vitest.dev/)

Original Reviewer posts advisory reviews on open, non-draft pull requests into the exact branch `beta`. The source branch must belong to the same repository. The service is **disabled by default**. One GitHub App installation can serve multiple explicitly authorized repositories.

## Operating the beta reviewer

Keep the service disabled until deployment and activation are separately approved. The GitHub App installation may span more repositories than this service is authorized to review. A signed webhook must match the configured installation, the repository's exact full name and numeric ID, both branch repository IDs, and the live PR on GitHub.

1. Run the tests with disposable Redis. Deploy a verified release with `REVIEWER_ENABLED=false`, an empty allowlist and no admin subject. Remove the old pilot fields `REVIEWER_REPOSITORY`, `REVIEWER_REPOSITORY_ID` and `REVIEWER_HEAD` from Helm overrides. Do not reuse the pilot base branch value. Confirm that all old pods stopped.
2. Before activation, verify that the check is optional on each destination. Obtain the numeric ID with `gh api repos/OWNER/REPO --jq .id`. Set `REVIEWER_REPOSITORIES` in the deployment values file as a comma-separated string such as `example/api:101,example/web:102`. No wildcard, partial name or implicit access is supported. A malformed entry, repeated ID or repeated name disables the entire scope. Use the approved operator's Original subject for `REVIEWER_ADMIN_SUB`. Repository files cannot expand this scope.
3. When authorized, enable the service, confirm the expected repository count and worker limit, and connect Original once for the installation using a public PKCE client with rotating refresh tokens. With the service off, Connect is unavailable and no consumer or token renewal runs. Always verify the webhook response, since the health probe alone stays green when disabled.
4. Only `opened`, `synchronize`, `reopened`, `ready_for_review` and base-branch edits into `beta` can start work. Existing PRs need an eligible event. There is no backlog scan. A push to a branch without a qualifying PR event, a mention or a check re-run cannot trigger a review.
5. For an emergency stop, set the Redis key `original-reviewer:v2:stop:<installation-id>` to `1` without an expiry. In-flight workers recheck it before further model requests and publication. Already submitted requests can still complete. Disable the deployment setting and wait for the worker to stop. Do not roll back to an unscoped worker with valid credentials.

The beta queue is separate from the single-PR pilot. Each pod runs two consumers by default. Keep one replica for a predictable concurrency limit and size CPU and memory for simultaneous clones and Graphify processes. Redis leases serialize revisions of each PR across pods. Each lease lasts 60 seconds with a heartbeat every 15 seconds. Other PRs continue independently. A crashed worker's unconfirmed job becomes eligible again. The worker reconciles GitHub publications on recovery and deduplicates completed heads for 30 days.

Workers check the live head, target, repository and lease before model calls and publication. A changed head or target discards the old analysis. If another PR advances the base while the head is unchanged, the worker retries once against the new base. A second base change ends that attempt neutrally until another eligible event. Conversation history and encrypted publication plans are separate per installation, repository and PR. The encrypted graph cache additionally includes the base SHA and expires after a day. No graph reference is pushed to the repository.

Monitor worker logs for `review running longer than five minutes` and `reviewer alert consecutive failures`. The latter starts at three failures in one process and resets on a completed review. Connect these log events to the deployment's alerting system. Track `queuedMs`, inference latency, accepted inline counts and summary fallbacks separately. A stopped worker may leave a check open if publication is disabled in flight. Inspect those checks before restarting.

## Install

### 1. Bun 1.3+

```bash
curl -fsSL https://bun.sh/install | bash
# reopen the shell, then:
bun --version   # >= 1.3.0
```

Also needed: **Git**, and a **GitHub App**. **Redis** is required for the scoped service. Install **graphify** on `PATH` for the AST graph.

### 2. Clone and install

```bash
git clone git@github.com:noku-team/original-reviewer.git
cd original-reviewer
bun install
```

Lockfile is `bun.lock`. Do not use npm/pnpm.

### 3. Environment

```bash
cp .env.example .env
```

Bun loads `.env` automatically. Fill the values:

| Variable | Required | Notes |
| --- | --- | --- |
| `GITHUB_APP_ID` | yes | GitHub App id |
| `GITHUB_PRIVATE_KEY` | yes | PEM for the App (newlines allowed) |
| `GITHUB_WEBHOOK_SECRET` | yes | verifies `X-Hub-Signature-256` |
| `GITHUB_APP_SLUG` | no | mention slug, default `original-reviewer` |
| `ORIGINAL_API_BASE` | yes | e.g. `https://ai-api.original.land` |
| `ORIGINAL_BOT_ID` | yes | public reviewer bot id |
| `ORIGINAL_CONNECT_CLIENT_ID` | hosted | public client with rotating refresh tokens |
| `ORIGINAL_CONNECT_REDIRECT_URI` | hosted | registered HTTPS callback ending in `/connect/callback` |
| `ORIGINAL_CONNECT_AUTHORIZE_URL` | hosted | OAuth authorize |
| `ORIGINAL_CONNECT_TOKEN_URL` | hosted | OAuth token exchange |
| `ORIGINAL_CONNECT_SCOPE` | hosted | default `openid agent.chat:<bot id>` |
| `PORT` | no | default `3000` |
| `REDIS_URL` | yes | queue, encrypted credentials, encrypted publication plans and graph cache |
| `REVIEWER_ENABLED` | yes | only literal `true` enables processing |
| `REVIEWER_INSTALLATION` | yes | numeric GitHub App installation ID |
| `REVIEWER_REPOSITORIES` | yes | comma-separated allowlist of exact `owner/name:id` pairs, empty by default |
| `REVIEWER_CONCURRENCY` | no | maximum parallel reviews per pod, integer 1–4, default 2 |
| `REVIEWER_BASE` | no | only `beta` is supported, including when omitted |
| `REVIEWER_ADMIN_SUB` | yes | designated operator's Original subject for this installation |
| `REVIEWER_INLINE` | no | leave false, the hosted service always uses summaries |
| `REVIEWER_STORAGE_KEY` | recommended | persistent random secret, otherwise derived from the GitHub App private key. Changing it invalidates cached data and requires reconnection |

Never set `GEMINI_API_KEY` or `GOOGLE_API_KEY` on the worker. Graphify must stay AST-only.

### 4. GitHub App

Create the App under the organization or an authorized user account.

- Org: [github.com/organizations/noku-team/settings/apps/new](https://github.com/organizations/noku-team/settings/apps/new)
- User: [github.com/settings/apps/new](https://github.com/settings/apps/new)

The **GitHub App name** must be unique on GitHub. Prefer `Original Reviewer` so the mention handle is `@original-reviewer`. If that name is taken, use something like `Original Reviewer Noku` and set `GITHUB_APP_SLUG` to the slug in the App URL (`github.com/apps/<slug>`).

Paste this into the form:

| Field | Value |
| --- | --- |
| **GitHub App name** | `Original Reviewer` |
| **Homepage URL** | `https://github.com/noku-team/original-reviewer` |
| **Callback URL** | leave empty (this slice uses installation tokens, not user OAuth) |
| **Expire user authorization tokens** | default |
| **Request user authorization (OAuth) during installation** | **off** |
| **Setup URL** (hosted) | `https://<your-host>/connect/original` |
| **Redirect on update** | on, if you set a Setup URL |
| **Webhook** | **Active** |
| **Webhook URL** | `https://<your-host>/github/webhooks` |
| **Webhook secret** | `openssl rand -hex 32` → same value as `GITHUB_WEBHOOK_SECRET` |
| **SSL verification** | Enable |
| **Where can this GitHub App be installed?** | hosted: **Any account**. self-host/dev: **Only on this account** |

**Logo:** upload [`docs/brand/logo.png`](docs/brand/logo.png) as the App avatar (GitHub’s logo field, not the description).

**Description:** paste [docs/github-app-description.md](docs/github-app-description.md). GitHub renders it as Markdown on the public App page.

**Repository permissions**

| Permission | Access | Why |
| --- | --- | --- |
| Metadata | Read-only | Required by GitHub |
| Contents | Read | Clone HEAD |
| Pull requests | Read and write | Advisory pull request reviews |
| Checks | Read and write | Check run `original-reviewer` |
| Issues | Read and write | Update the status and marker comments |

Leave **Account** and **Organization** permissions at No access. Do not grant Workflows, Actions, or Merge queues.

Subscribe to Pull request events. Other events are ignored by the scoped worker.

Do **not** tick **Installation target** — that fires when an account/org is renamed. `installation` and `installation_repositories` are [sent to every GitHub App by default](https://docs.github.com/webhooks/webhook-events-and-payloads#installation) and do not appear here.

Local webhook (dev): expose `http://localhost:3000` with Cloudflare Tunnel or ngrok, then put that origin in Webhook URL and Setup URL.

```bash
cloudflared tunnel --url http://localhost:3000
# Webhook URL: https://<tunnel>/github/webhooks
```

After **Create GitHub App**:

1. Copy **App ID** → `GITHUB_APP_ID`.
2. Copy the slug from the URL → `GITHUB_APP_SLUG` (default `original-reviewer`).
3. **Generate a private key**, download the `.pem`, paste the full PEM into `GITHUB_PRIVATE_KEY` (quoted, multiline is fine in `.env`).
4. Confirm the webhook secret matches `.env`.
5. **Install** the App on a test repository (Repository permissions → Install).
6. Hosted: GitHub sends you to the Setup URL with `installation_id`; or open `/connect/original?installation_id=<id>`.

### 5. Run

```bash
bun run dev
```

Listens on `PORT` (default 3000).

Leave `ORIGINAL_API_KEY` empty on the shared service. Open `/connect/original?installation_id=<id>` after installing the App.

Health copy is at `GET /`.

### Container

Image is Bun + git + graphify. Inject the same env as `.env.example` (k8s Secret / ConfigMap). Do not bake secrets. Probe `GET /` on `PORT`. Provide Redis even with a single replica. The HTTP probe alone does not confirm that reviews are enabled.

```bash
docker build -t original-reviewer .
docker run --rm -p 3000:3000 --env-file .env original-reviewer
```

### 6. Repo under review

Optional `.original-reviewer.yaml` at the **feature branch** root:

```yaml
language: en-US
reviews:
  request_changes_workflow: false
  auto_review:
    enabled: true
    drafts: false
  path_filters: []
  path_instructions: []
```

Missing file → those defaults. Invalid YAML → failed check, no review.

Guideline files loaded when present: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `docs/reviewer/SKILL.md`.

---

## Advisory mode

The service posts `COMMENT` with file and line links in the summary, even for blocking findings or when repository YAML requests changes. It never submits approvals, change requests or inline threads. A completed check is successful for a complete analysis or neutral for incomplete coverage, a superseded revision or a technical failure. Technical failures still count towards alerts. The PR body can opt out with `@original-reviewer ignore`.

After a successful review, the next diff starts at its SHA if ancestry and base still match. Large diffs are filtered before reading content and bounded by file count and byte size. Oversized files and incomplete coverage are reported. The default prompt prioritizes reproducible defects and accounts for template escaping.

Graph context covers nodes from changed files and their direct neighbors. The review reports omitted guidelines or graph data when the message budget is exhausted. An HTTP 413 triggers one retry with a smaller message size and no optional context.

## Develop

```bash
bun install
bun run lint      # ESLint Airbnb + tsc --noEmit
bun run test      # Vitest, simulated GitHub and Original
# Set REDIS_URL to a disposable local instance to include integration tests.
bun run dev
```

CI is GitHub Actions (`.github/workflows/ci.yml`): `bun install --frozen-lockfile`, lint, test. The graphify opt-in test is skipped when the CLI is not installed.

**Default review skill:** [docs/reviewer/SKILL.md](docs/reviewer/SKILL.md)  
**Design spec:** [docs/superpowers/specs/2026-10-06-original-reviewer-design.md](docs/superpowers/specs/2026-10-06-original-reviewer-design.md)  
**Implementation plan:** [docs/superpowers/plans/2026-10-06-original-reviewer-core.md](docs/superpowers/plans/2026-10-06-original-reviewer-core.md)
