# Original Reviewer

[![CI](https://github.com/noku-team/original-reviewer/actions/workflows/ci.yml/badge.svg)](https://github.com/noku-team/original-reviewer/actions/workflows/ci.yml)
[![Bun](https://img.shields.io/badge/Bun-1.3+-000?logo=bun&logoColor=fff)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=fff)](https://www.typescriptlang.org/)
[![ESLint](https://img.shields.io/badge/ESLint-Airbnb-4B32C3?logo=eslint&logoColor=fff)](https://eslint.org/)
[![Vitest](https://img.shields.io/badge/tested%20with-Vitest-6E9F18?logo=vitest&logoColor=fff)](https://vitest.dev/)

Original Reviewer is a GitHub App that posts advisory PR reviews. It runs only for an explicitly enabled installation, repository and pair of branches. It binds the first eligible open event to one PR in Redis and rejects events for other PRs. No configuration means no worker, no OAuth connection and no outgoing reviews.

## Pilot operation

1. Verify the installation administrator and repository permissions. Check that the reviewer check is optional. Leave inline comments off if repository rules require resolving review threads.
2. Run the tests with isolated Redis. Deploy with `REVIEWER_ENABLED=false`. Confirm that all old replicas have stopped and the new image is active before connecting Original. Keep old jobs and grants isolated. The new service uses `original-reviewer:v2:` keys.
3. Set the exact scope below through the deployment configuration. Use the Original subject ID of the verified installation administrator for `REVIEWER_ADMIN_SUB`. A repository contributor cannot set this mapping through PR configuration. If the mapping cannot be verified, keep the service off.
4. Enable refresh grants for the public PKCE client. Enable the scoped worker, connect once, and open a ready PR from the configured head branch into the configured base. A draft cannot claim the pilot. Verify a review after an hour and a restart. Confirm the credential was renewed in service logs.
5. For an emergency stop, set the Redis key `original-reviewer:v2:stop:<installation-id>` to `1` without an expiry. In-flight workers recheck it before further model requests and publication. Already submitted requests can still complete. Disable the deployment setting and wait for the worker to stop. Do not roll back to an unscoped worker with valid credentials.
6. Close the test PR without merging. Check branch tips before removing temporary branches. Keep other repositories disabled pending a separate rollout decision.

The PR binding lasts 30 days. Use fresh branch names for a new pilot. The check identifies the PR and commit through its external ID. On recovery the worker reconciles threads and reviews authored by the App before posting. The graph cache is encrypted, scoped to the installation, repository, PR and base revision and expires after a day. No graph reference is pushed to the repository.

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
| `REVIEWER_REPOSITORY_ID` | yes | numeric repository ID for both branches |
| `REVIEWER_REPOSITORY` | yes | exact owner/name |
| `REVIEWER_HEAD`, `REVIEWER_BASE` | yes | exact branch names in the same repository |
| `REVIEWER_ADMIN_SUB` | yes | designated installation administrator's Original subject |
| `REVIEWER_INLINE` | no | defaults to summary with links. Enable only if conversations are optional |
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
| Pull requests | Read and write | Reviews and inline comments |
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

Reviews use `COMMENT` and the check reports the technical outcome. Repository settings cannot turn on approval or change requests. Only signed PR events in scope can enqueue reviews. Mentions, check reruns and standalone pushes are disabled during the pilot. The PR body can still opt out with `@original-reviewer ignore`.

GitHub inline rejections appear in the summary and only accepted threads count. After a successful review, the next diff starts at its SHA if ancestry and base still match. Large diffs are filtered before reading content and bounded by file count and byte size. Oversized files and incomplete coverage are reported. The default prompt prioritizes reproducible defects and accounts for template escaping.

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
