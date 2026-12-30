# ci-workflows

Shared GitHub Actions reusable workflows for the Synchain-oss and DLsnows repositories.
Each repository keeps only thin caller files; models, limits, timeouts, pinned versions
and the review prompt skeleton live here, so a fix lands everywhere at once.

| Workflow | What it does | Trigger in callers |
|---|---|---|
| `workflow-lint.yml` | Static checks for the caller's workflows: [actionlint](https://github.com/rhysd/actionlint) (with shellcheck) and [zizmor](https://docs.zizmor.sh/) (security), pinned binaries, offline. | `pull_request` / `push` on `.github/**` |
| `pr-agent.yml` | [pr-agent](https://github.com/The-PR-Agent/pr-agent) describe / review. Provider `opencode-go` (DeepSeek V4.1 Flash via OpenCode Go), `deepseek-api` (DeepSeek's own API) or `anthropic` (Claude Haiku 5.5 on API credit). | `pull_request` |
| `claude-review.yml` | Claude Code review on the owner's Claude subscription, no shell, inline comments + one tracking comment. | `pull_request` |
| `deepseek-review.yml` | The same review on a DeepSeek model, without inline comments. On PR events it keeps one comment per PR up to date; started by hand (e.g. when the Claude quota is used up) it posts a new one. | `pull_request` and / or `workflow_dispatch` |
| `issue-triage.yml` | Suggests labels for new issues with fixed rules plus Claude Haiku 5.5, and can set them once a repository allows it. Off by default; see [Issue triage](#issue-triage). | `issues` / `schedule` / `workflow_dispatch` |
| `bump-pr-agent.yml` | Weekly: when a new pr-agent image is released and its provenance verifies, opens an issue naming the `pr-agent.yml` line to change (the maintainer opens the PR by hand); opens or updates a `bump-pr-agent failed` issue when a run fails. | this repo only |

## Policy (defaults)

- **PR into `dev`**: pr-agent (`opencode-go`) + claude-review.
- **Any other PR** (feature branches, aggregation PRs, ...): claude-review.
- deepseek-review runs by hand, or on every PR in a repository that opts in with a `pull_request` trigger.
- **Promotion PRs** (`dev`/`stage`/`staging` into `stage`/`staging`/`prod`/`main`): no AI review.
- Repos that also run the Claude-credit pr-agent (`provider: anthropic`, all bases) mark
  `dev` as `secondary_on_bases`: there it skips `/describe` and posts its review as
  a new comment, because two pr-agents on one PR share one comment identity and would
  overwrite each other's description and persistent comments. Their `opencode-go`
  pr-agent sets `persistent_comments: false`: in persistent mode it edits the newest
  comment carrying pr-agent's marker, which may be the Claude-credit run's.
- Draft, fork, bot-authored PRs and bot pushes are skipped.

pr-agent cost guards (do not loosen without reading the comments in `pr-agent.yml`):
one model and no fallback (`fallback_models: []`), `ai_timeout` 900 s with no retry on
timeout, explicit `max_output_tokens`, image pinned by digest. The input budget
`max_model_tokens` is counted with pr-agent's own (OpenAI) tokenizer, which undercounts
Claude tokens, so `provider: anthropic` defaults to 500000 and the others to 800000.

## Caller examples

`.github/workflows/pr-agent.yml`

```yaml
name: PR Agent Code Review
on:
  pull_request:
    branches: [dev]
    types: [opened, reopened, ready_for_review, synchronize]
permissions: {}
jobs:
  pr-agent:
    permissions: { contents: read, issues: write, pull-requests: write }
    uses: Synchain-oss/ci-workflows/.github/workflows/pr-agent.yml@v2
    with:
      provider: opencode-go
      ignore_globs: '["package-lock.json", "**/package-lock.json"]'
      review_labels: false
    secrets:
      api_key: ${{ secrets.OPENCODE_GO_API_KEY_FOR_REVIEW }}
```

`.github/workflows/claude-review.yml`

```yaml
name: Claude PR Review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions: {}
jobs:
  claude-pr-review:
    permissions: { contents: read, pull-requests: write, issues: write, actions: read }
    uses: Synchain-oss/ci-workflows/.github/workflows/claude-review.yml@v2
    with:
      focus: |
        - 正确性与回归风险
        - 安全问题(鉴权、密钥、注入、数据处理)
    secrets:
      claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

`.github/workflows/deepseek-review.yml` (leave out `pull_request` for a manual-only caller)

```yaml
name: DeepSeek PR Review
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:
    inputs:
      pr_number: { description: PR number, required: true, type: string }
permissions: {}
jobs:
  deepseek-pr-review:
    permissions: { contents: read, pull-requests: write, issues: write }
    uses: Synchain-oss/ci-workflows/.github/workflows/deepseek-review.yml@v2
    with:
      pr_number: ${{ inputs.pr_number }}   # by hand only; PR events use the event's PR
      provider: opencode-go
      focus: |
        - 正确性与回归风险
    secrets:
      api_key: ${{ secrets.OPENCODE_GO_API_KEY_FOR_REVIEW }}
```

How `deepseek-review.yml` behaves on PR events (added after `v2.3.0`; until the next release a
caller has to pin the commit SHA to get it):

- It skips drafts, forks, promotions, bot-authored PRs and bot pushes.
- One comment per PR, edited on every push. It is found by the hidden mark
  `<!-- deepseek-review:automatic -->` on its first line and its author `github-actions[bot]`.
  The comment names the reviewed commit; the run summary of each push keeps that push's review.
  A push whose review fails leaves the older review in place, and the check is red.
- The files and the diff are always the same commit. Re-running a run of an older push is therefore
  red ("the head of the PR is ..."): re-run the newest one.
- The review step stops after 15 minutes (40 by hand). Earlier automatic runs took up to 6.
- The last line of the comment, also in the summary, shows turns and tokens: input that was not
  cached, cached input, output. For `deepseek-v4.1-flash` on `opencode-go` it adds an estimate of
  the plan usage at $0.15 / $0.003 / $0.60 per million tokens, doubled Mon-Fri 01:00-04:00 and
  06:00-10:00 UTC. The line is left out when a number is missing.

### What the colour of a review check means (from `v2.3.0`)

| Check | Meaning |
|---|---|
| green | This run's review is on the PR; the run summary links it. |
| green, with a "Not reviewed" PR comment and notice | pr-agent found nothing to review: empty diff, deletions only, or every file is in `ignore_globs`. |
| grey (skipped) | Not reviewed on purpose: draft, fork, bot, promotion, other base, or no local runner with `fallback: skip` (the `route` job says so). |
| grey (cancelled) | Replaced by a newer push, or cancelled by hand. |
| red | No review was delivered: model timeout, empty answer, missing key, GitHub error. The error annotation names the cause. |

- A red review is meant to be seen, not to block: do not make the review checks required. A
  provider outage would stop every merge. `gh pr checks` does exit non-zero on it.
- Nothing is retried automatically, because every attempt is billed. Use "Re-run all jobs".
- A failed `/describe` with a delivered review is only a warning.
- Inline comments that GitHub refuses (line not in the diff) are posted together as one PR comment.
- Up to `v2.2.0` a failed pr-agent review left a green check and no comment.

Notes for callers:

- The caller job must grant the permissions shown; a called workflow cannot exceed them.
- Pass secrets explicitly. `secrets: inherit` does not cross owners (DLsnows -> Synchain-oss).
- Check names become `<caller job> / <called job>` (e.g. `claude-pr-review / review`).
  Update required status checks when switching a repo over.
- Repos whose Actions policy is "selected actions" must allow
  `Synchain-oss/ci-workflows/.github/workflows/*@*` and `anthropics/claude-code-action@*`.
  pr-agent runs via the docker CLI (create / cp / start), so no image needs allowing.
- A repo `.pr_agent.toml` is still read by pr-agent and can override these settings.
  Keep `[config]` model / fallback / token keys out of it.
- `extra_prompt` is the last part of the claude-review / deepseek-review prompt, so a
  repo can end it with its untrusted-data declaration.
- pr-agent `describe: false` never rewrites the PR body (for repos whose rules fix the
  body, e.g. a sign-off as its last line).
- pr-agent adds no "Review effort x/5" / "Possible security concern" labels unless the
  caller sets `review_labels: true`. Up to `v2.1.0` (and in `v1`) the default was `true`,
  so a caller pinned to one of those versions needs an explicit `review_labels: false`.

## Workflow lint

`workflow-lint.yml` runs on the caller's checkout:

- **actionlint** with shellcheck on every `run:` script. Self-hosted runner labels come from
  the caller's `.github/actionlint.yaml` if it has one, otherwise from `self_hosted_labels`
  (default `synchain-local`).
- **zizmor** `--offline`, failing at `min_severity` (default `high`) and above. Lower it
  step by step once a repo is clean. Exceptions go in the caller's `.github/zizmor.yml`,
  one entry per finding, each with a comment saying why it is intended.
- Optionally shellcheck on extra script files (`shellcheck_paths`, git pathspecs).

actionlint, zizmor and shellcheck are release binaries pinned by version and sha256 inside
the workflow, so callers with a "selected actions" policy need nothing beyond GitHub's own
actions (`actions/checkout`, and `actions/upload-artifact` with `sarif: true`).

`.github/workflows/workflow-lint.yml`

```yaml
name: workflow lint
on:
  pull_request:
    paths: ['.github/**']
  push:
    branches: [main]
    paths: ['.github/**']
permissions: {}
jobs:
  workflow-lint:
    permissions: { contents: read }
    uses: Synchain-oss/ci-workflows/.github/workflows/workflow-lint.yml@v2
    # with:
    #   min_severity: high
    #   self_hosted_labels: synchain-local
    #   shellcheck_paths: 'scripts/*.sh'
```

- The check is `workflow-lint / lint`. With a `paths` filter it is not reported on PRs that
  do not touch `.github/**`, so do not make it a required check as is: drop the filter
  (the job takes well under a minute) or fold it into the repo's aggregate gate job.
- zizmor's `unpinned-uses` reports `@v2` refs as high. A caller on `@v2` allows it in its
  `.github/zizmor.yml` (the pattern is matched case-sensitively against the `uses:` line):

  ```yaml
  rules:
    unpinned-uses:
      config:
        policies:
          # Our own reusable workflows: tags v* are admin-only (ruleset); see Versioning.
          Synchain-oss/ci-workflows/*: ref-pin
  ```

- Private repositories leave `sarif` off: they have no code scanning, so findings only
  fail the job. Public repositories can send them to code scanning: pass `sarif: true`
  and upload the `zizmor-sarif` artifact from a job of your own that alone holds
  `security-events: write` (run it when the `sarif_uploaded` output is `'true'`). The called job never asks for it, because a called workflow
  cannot exceed what the caller grants. This repo's `workflow-lint-self.yml` is the
  example (`actions/download-artifact`, then `github/codeql-action/upload-sarif`, category `zizmor`).

This repo runs it on itself through `workflow-lint-self.yml` (every PR and push to `main`,
plus `node --check` on the skills' scripts); its exceptions are in `.github/zizmor.yml`
and its runner labels in `.github/actionlint.yaml`.

## Issue triage

`issue-triage.yml` judges one issue (or, with `sweep: true`, up to 50 open ones still waiting for
triage) and logs suggested labels from the repository's own `.github/labels.json`. The code and
its safety rules are in [`labels/triage/`](labels/triage/). Pull requests are never touched.

`.github/workflows/issue-triage.yml` (must be on the default branch)

```yaml
name: Issue triage
on:
  issues:
    types: [opened, edited]
  schedule:
    - cron: '17 6 3 * *'
  workflow_dispatch:
    inputs:
      issue_number: { description: Issue number, required: true, type: string }
permissions: {}
jobs:
  issue-triage:
    permissions: { contents: read, issues: write }
    uses: synchain-oss/ci-workflows/.github/workflows/issue-triage.yml@<40-hex sha> # vX.Y.Z
    with:
      issue_number: ${{ inputs.issue_number }}
      sweep: ${{ github.event_name == 'schedule' }}
      # keep_needs_triage: true          # a person checks what the tool sets
      # private_reporting: true          # private vulnerability reporting is on
      # private_content_to_model: true   # private repositories: otherwise rules only
    secrets:
      anthropic_api_key: ${{ secrets.ISSUE_TRIAGE_ANTHROPIC_API_KEY }}
```

- **Switch**: nothing runs unless the variable `ISSUE_TRIAGE_ON` is `true`. Without the key only
  the fixed rules run.
- **Modes**: `mode: suggest` (default) writes no label. `mode: auto` writes only the labels listed
  in `auto_labels`, one at a time as each proves accurate enough.
- **Checked by a person**: with `keep_needs_triage: true` the tool never removes `status/needs-triage`. In auto
  mode it also adds it, listed in `auto_labels` or not, when it sets a type or priority or the issue is still
  unsorted; not when the issue has a status or a person changed one before. The sweep then leaves issues alone
  that have a type and priority or that the tool has labelled, apart from a first reminder.
- **Never set automatically**, even when listed in `auto_labels`: `prio/P0`, `prio/P1`, `type/security`,
  every `flag/*` label, `good first issue`, `help wanted`, and every `status/*` label except
  `status/needs-triage`. At most the log suggests them; for the three in the next point it says only that a person should look.
- **A person is asked**: for `prio/P0`, `flag/release-blocker` and `type/security`. When one is
  suggested (or the model refuses), the log says only that a person should look, and one fixed
  comment asks the maintainer to do so, in both modes: once per issue, at most five a day (a few more
  when many issues arrive at the same moment). Of these five, outsiders' issues get at most four, and at most
  two per author. From then on that issue is left to people. These three are looked for even when `labels.json` does not list them.
- **No usable answer**: when the model fails, times out or is cut off, `status/needs-triage` stays or is
  added, and an outsider's title or template does not set a type. Only type and priority decide whether an
  issue counts as triaged; doubt about an area, platform or format does not. Failed calls are logged as a
  warning with their HTTP status, if any, and unusable answers with a fixed reason. When every call
  of a run failed, the run ends red, after the result of the fixed rules has been applied.
- **Daily limits**: the model judges at most 3 new issues per outside author and 20 from all outsiders within
  24 hours. Past that only the title rules run: `security: ...` still asks for a person, everything else waits
  for the sweep or a manual run. The log says so.
- **People win**: it only adds labels, never brings back one that a person removed, and leaves a
  type, priority or status group alone once a person has changed it. The only label it takes away
  is `status/needs-triage`, or its own when it collided with someone else's.
- **Outsiders once**: after an automatic label on an outsider's issue, no later run adds a type, priority or
  other label, not even a manual one, except `source/external` and `status/needs-triage`.
  Add what is missing by hand.
- Issue titles and bodies are sent to the model as data, comments are not. The model has no tools,
  the job that calls it has a read-only token, and the job that writes has no model key.
- **Measuring**: [`evaluate.mjs`](labels/triage/evaluate.mjs) compares suggestions with known labels offline
  (accuracy with its lower 95% bound, missed high-impact labels, token use and cost under a cap). Test
  issues from private repositories stay out of this repository.
- **Known limits**, for the next version of the model's instructions: a priority inside text that a maintainer
  only quotes may count as the maintainer's own, and feature requests get two different rules for
  `status/needs-decision`. That status is never written, only suggested.

## Local runner (private repos)

The AI review jobs mostly wait on a model API, so on private repositories (where Actions
minutes cost money) they can run on the owner's own machine: a self-hosted runner in Docker,
managed by [`skills/local-runner`](skills/local-runner/SKILL.md) (a Claude Code skill plus
`local-runner.mjs`; setup steps are in its SKILL.md). Self-hosted minutes are not billed.

With `runner: auto` a short `route` job (ubuntu-slim, a few seconds) asks GitHub whether a
runner with the label `synchain-local` is online for the repository:

| | local runner online | no local runner online | status unknown (token missing or expired, or the runners API call failed) |
|---|---|---|---|
| `pr-agent.yml` | local runner | `fallback: github` → ubuntu-latest; `fallback: skip` → no review | ubuntu-latest, error annotation |
| `claude-review.yml` | local runner | `fallback: github` → ubuntu-slim; `fallback: skip` → no review | ubuntu-slim, error annotation |
| `deepseek-review.yml` | local runner | `fallback: github` → ubuntu-latest; `fallback: skip` → no review (started by hand: ubuntu-latest) | ubuntu-latest, error annotation |

- The default stays `runner: github`, so callers that do not opt in skip the `route` job
  (PRs show a skipped `<caller> / route` check; the main job's check name is unchanged).
  A public repository always runs on GitHub-hosted runners (free), regardless of `runner`
  and `fallback`.
- `runner: local` skips the online check (no token needed): the review always goes to the
  local runner and waits for one, up to GitHub's 24-hour queue limit.
- Listing a repository's runners needs the Administration permission, which `GITHUB_TOKEN`
  cannot have. Pass a fine-grained token with **Administration: read-only** on the repository
  as `runner_status_token`. Without it, when it has expired, or when the runners API call
  fails, route cannot check: the review runs on a GitHub-hosted runner, also with
  `fallback: skip`, and the run gets an error annotation with the cause. `fallback: skip`
  skips only when route checked and saw no local runner online.
- Route decides once. A review it sends to the local runner waits for that runner: if the
  machine sleeps or shuts down after route ran, the review waits (at most 24 hours) and runs
  when the machine is back, unless a newer push cancels it. After a failure on the local
  runner use "Re-run all jobs" (`gh run rerun <id>` without `--failed`), so route decides
  again; "Re-run failed jobs" reuses route's old answer.
- Each route job has its own concurrency group (`cancel-in-progress`), so a newer push's
  route cancels an older one still running and the older run's review is skipped. Without
  it the review of whichever route finished last would cancel the other.
- The local runner refuses every job that is not from the private repository it is
  registered to, and every pull request from a fork (`job-started.sh`, a runner job-started
  hook). The hook fails the job and kills its worker process (`Runner.Worker`): a failed hook
  alone does not stop `if: always()` steps or actions' `pre:` steps. This is a backstop for a
  repository that turns public with its runner still registered; the skill's procedure
  removes the runner first. GitHub shows a refused job only as failed, with no log, since the
  worker dies before uploading anything; the hook also writes the reason to
  `/var/log/synchain-runner/refused.log` in the container, and `local-runner.mjs status` /
  `ensure` list recent refusals as warnings.
- The local image copies the ubuntu-latest layout (`/home/runner/actions-runner`,
  `/home/runner/work`), which claude-review's Read deny rules rely on.

Caller additions (the rest of the caller stays as above):

```yaml
    with:
      runner: auto
      fallback: skip          # DeepSeek: skip when the machine is off; omit for Haiku / Opus
    secrets:
      runner_status_token: ${{ secrets.RUNNER_STATUS_TOKEN }}
```

When a repository goes from private to public, follow [`skills/go-public`](skills/go-public/SKILL.md):
it removes the local runner before the switch, and its read-only `check-public.mjs` lists what is left.

## Versioning

Callers use `@v2`, or, where repo rules forbid movable refs, `@<40-hex sha> # v2.N.M`.
Every release gets an immutable `v2.N.M` tag (lets Dependabot propose SHA bumps), and
`v2` moves to it after the change has been checked on a pilot PR:

```sh
git tag -a v2.N.M -m v2.N.M <commit> && git push origin v2.N.M
git tag -f -a v2 -m v2 <commit> && git push -f origin v2
```

`v2` added the local runner (`runner`, `fallback`, `local_label`, `runner_status_token`) and
the `route` job. After `v2.1.0` the default of pr-agent's `review_labels` changed from `true` to
`false`. Everything else is unchanged, so moving a caller from `@v1` to `@v2` needs no other edit
(unless it wants those labels: set `review_labels: true`); the caller gains one `route` check,
which shows as skipped unless it opts in.
`v1` stays at `v1.3.4` and receives no further changes.

Tags `v*` can only be created, moved or deleted by organization admins (ruleset).

The step summaries of the three review workflows record `job.workflow_sha`, so a caller on
`@v2` can tell which version ran. For a ref that is an annotated tag (`@v2`, `@v2.N.M`)
GitHub reports the tag object's SHA, not the commit; `git rev-parse <sha>^{commit}` in a
clone (or `gh api repos/Synchain-oss/ci-workflows/git/tags/<sha> --jq .object.sha`) gives
the commit. A caller pinned to a commit SHA sees that commit.

## Issue labels

Issues and PRs share an organization-wide label standard. See the [label rules and migration guide](labels/README.md) for repository profiles and synchronization.
This repository uses the `tool` profile; its own vocabulary is [`.github/labels.json`](.github/labels.json).

## Agent rules

[`agents/`](agents/README.md) has templates for a repository's `AGENTS.md` and `CLAUDE.md`: the rules
all repositories share (branches first), and blanks for what differs. Copying them is manual; a
change here does not reach the repositories by itself.

## Pinning rule

Every third-party reference in this repo must be immutable, because a moved tag would
reach every caller at once: `uses:` refs are `owner/repo@<40-hex commit SHA> # vX.Y.Z`
(local `./` paths are fine), and container images are pinned by `@sha256:<digest>`.
`pin-check.yml` runs `.github/scripts/check-pins.sh` on every PR (and on pushes to `main`
touching `.github/**`) and fails otherwise; a SHA pin without a trailing `# vX` comment only warns. It also
runs the checker against `.github/pin-check-fixtures/` (bad refs must fail, good refs
must pass), so removing the guard turns the check red. Run it locally with
`bash .github/scripts/check-pins.sh`.
