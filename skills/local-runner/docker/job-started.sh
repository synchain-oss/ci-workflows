#!/bin/bash
# Job-started hook (ACTIONS_RUNNER_HOOK_JOB_STARTED in the Dockerfile). The runner runs it in
# this container before the first step of every job, container jobs included.
#
# It accepts only jobs of the private repository this runner is registered to, and no pull
# request from a fork. It is a backstop for a repository that turns public before its runner
# is removed: a fork PR's workflow can ask for this runner's labels, but its job stops here.
#
# A failing hook alone does not stop a job: the runner marks the job failed but still runs the
# steps whose condition allows it, such as `if: always()` steps and actions' `pre:` steps
# (pre-if defaults to always()). So a rejected job's worker process (Runner.Worker, the hook's
# parent) is killed as well; the listener then reports the job as failed and waits for the
# next one. Verified live (2026-12-08): the job fails within seconds, no later step runs, and
# the runner is idle again. GitHub then shows no log and no annotation for the job, because
# the worker dies before it uploads anything; the reason goes to
# /var/log/synchain-runner/refused.log instead, which local-runner.mjs status / ensure read
# back as a warning.
#
# Nothing the job's workflow can set is trusted. The expected repository comes from
# /etc/synchain-runner/repo, which entrypoint.sh writes as root at container start; the facts
# come from the event payload GitHub sends ($GITHUB_EVENT_PATH, written by the runner); tools
# are called by absolute path. (The runner starts the hook with its own environment plus the
# github / runner contexts, not with the job's `env:`.)
set -u

reject() {
  echo "::error::synchain local runner refused this job: $1"
  # GitHub never shows this job's log (see above), so the reason also goes to a file that
  # local-runner.mjs status / ensure read back. The prefix is what they look for.
  printf '%s synchain local runner refused a job: %s (run %s)\n' "$(/usr/bin/date -u +%FT%TZ)" "$1" \
    "$(name "${GITHUB_RUN_ID:-?}")" >> /var/log/synchain-runner/refused.log 2>/dev/null || true
  if [ "$(/usr/bin/cat "/proc/$PPID/comm" 2>/dev/null)" = Runner.Worker ]; then
    builtin kill -KILL "$PPID"
  fi
  exit 1
}
# Repository names from the payload, reduced to the characters a name can have, for messages.
name() { printf '%s' "$1" | /usr/bin/tr -cd 'A-Za-z0-9._/-'; }

expected=$(/usr/bin/cat /etc/synchain-runner/repo 2>/dev/null) \
  || reject "cannot read /etc/synchain-runner/repo (entrypoint.sh writes it at container start)"
[[ $expected =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] \
  || reject "/etc/synchain-runner/repo does not hold an owner/repo name"

event=${GITHUB_EVENT_PATH:-}
{ [ -n "$event" ] && [ -f "$event" ] && [ -r "$event" ]; } \
  || reject "no readable event payload (GITHUB_EVENT_PATH)"
# Each query prints one line; jq fails on a payload that is not JSON or has an odd shape.
field() { /usr/bin/jq -r "$1" "$event" 2>/dev/null; }
repo=$(field '.repository.full_name // ""') || reject "cannot read the event payload"
[ -n "$repo" ] || reject "the event payload names no repository"
private=$(field '.repository.private == true') || reject "cannot read the event payload"
pr=$(field '.pull_request != null') || reject "cannot read the event payload"
head=$(field '.pull_request.head.repo.full_name // ""') || reject "cannot read the event payload"

if [ "${repo,,}" != "${expected,,}" ]; then
  reject "the job belongs to $(name "$repo"), but this runner serves only $expected"
fi
if [ "$private" != true ]; then
  reject "$(name "$repo") is not private; local runners serve private repositories only (remove them before a repository goes public)"
fi
if [ "$pr" = true ] && [ "${head,,}" != "${repo,,}" ]; then
  from=${head:+$(name "$head")}
  reject "pull request from another repository (${from:-a deleted fork}); local runners do not run fork PRs"
fi
echo "synchain local runner: job of $expected accepted"
