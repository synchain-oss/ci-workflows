#!/usr/bin/env bash
# Starts as root, gives the runner user access to the docker socket, records the repository
# for the job-started hook, registers the runner on first start, then runs it as `runner`.
# Registration state (.runner, .credentials*) stays in the container, so a restarted container
# (Docker Desktop restart, reboot) reconnects without a new token; a removed container has to
# be registered again (local-runner.mjs up does that).
set -euo pipefail

sock=/var/run/docker.sock
if [ -S "$sock" ]; then
  # The socket is one inode shared with the host and every other container, so it is never
  # chgrp'd or chmod'ed. The image's docker group (the runner user's supplementary group) takes
  # the socket's gid instead; on Docker Desktop that is 0, as the socket shows as root:root.
  groupmod -o -g "$(stat -c %g "$sock")" docker
fi

# The repository this runner serves, for job-started.sh (ACTIONS_RUNNER_HOOK_JOB_STARTED).
# Root-owned and read-only, written on every start from the container's RUNNER_URL, so a
# job cannot change what the hook expects.
: "${RUNNER_URL:?RUNNER_URL is required}"
repo=${RUNNER_URL#https://github.com/}
repo=${repo%/}
if ! [[ $repo =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]]; then
  echo "entrypoint: RUNNER_URL must be https://github.com/<owner>/<repo>, got '$RUNNER_URL'" >&2
  exit 1
fi
install -d -o root -g root -m 0755 /etc/synchain-runner
rm -f /etc/synchain-runner/repo
printf '%s\n' "$repo" > /etc/synchain-runner/repo
chmod 0444 /etc/synchain-runner/repo

# Where job-started.sh notes the jobs it refused: GitHub shows such a job only as failed, without
# a log, and the hook (running as runner) cannot write to the container's root-owned log pipe.
# Kept across restarts; local-runner.mjs status / ensure read it back.
install -d -o root -g root -m 0755 /var/log/synchain-runner
touch /var/log/synchain-runner/refused.log
chown runner:runner /var/log/synchain-runner/refused.log
chmod 0644 /var/log/synchain-runner/refused.log

# The registration token never sits in the container's config (docker inspect): local-runner.mjs
# writes it with `docker exec -u root` into this root-only file right after the container starts.
tokfile=/run/synchain-reg-token
cd /home/runner/actions-runner
if [ ! -f .runner ]; then
  : "${RUNNER_NAME:?RUNNER_NAME is required for the first start}"
  for _ in $(seq 120); do
    [ -f "$tokfile" ] && break
    sleep 1
  done
  if [ ! -f "$tokfile" ]; then
    echo "entrypoint: no registration token arrived within 120 s; remove this container and run local-runner.mjs up" >&2
    exit 1
  fi
  token=$(cat "$tokfile")
  rm -f "$tokfile"
  if [ -z "$token" ]; then
    echo "entrypoint: the registration token file was empty" >&2
    exit 1
  fi
  # config.sh reads ACTIONS_RUNNER_INPUT_TOKEN as --token and drops it from its environment;
  # unlike an argument it does not show in the process list (docker top, ps).
  ACTIONS_RUNNER_INPUT_TOKEN=$token runuser -u runner -- ./config.sh --unattended --replace \
    --url "$RUNNER_URL" --name "$RUNNER_NAME" \
    --labels "${RUNNER_LABELS:-synchain-local}" --work /home/runner/work
  unset token
else
  # Registered already: a token handed over now is not needed.
  rm -f "$tokfile"
fi

# run.sh must be PID 1; RUNNER_MANUALLY_TRAP_SIG makes it forward SIGTERM to Runner.Listener.
export RUNNER_MANUALLY_TRAP_SIG=1
exec setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner USER=runner LOGNAME=runner ./run.sh
