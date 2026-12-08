#!/usr/bin/env bash
# Starts as root, gives the runner user access to the docker socket, registers the runner on
# first start, then runs it as `runner`. Registration state (.runner, .credentials*) stays in
# the container, so a restarted container (Docker Desktop restart, reboot) reconnects without
# a new token; a removed container has to be registered again (local-runner.mjs up does that).
set -euo pipefail

sock=/var/run/docker.sock
if [ -S "$sock" ]; then
  gid=$(stat -c %g "$sock")
  if [ "$gid" = 0 ]; then
    # Docker Desktop shows the socket as root:root inside containers.
    chgrp docker "$sock"
    chmod g+rw "$sock"
  else
    groupmod -o -g "$gid" docker
  fi
fi

cd /home/runner/actions-runner
if [ ! -f .runner ]; then
  : "${RUNNER_URL:?RUNNER_URL is required for the first start}"
  : "${RUNNER_TOKEN:?RUNNER_TOKEN is required for the first start}"
  : "${RUNNER_NAME:?RUNNER_NAME is required for the first start}"
  runuser -u runner -- ./config.sh --unattended --replace \
    --url "$RUNNER_URL" --token "$RUNNER_TOKEN" --name "$RUNNER_NAME" \
    --labels "${RUNNER_LABELS:-synchain-local}" --work /home/runner/work
fi
unset RUNNER_TOKEN

# run.sh must be PID 1; RUNNER_MANUALLY_TRAP_SIG makes it forward SIGTERM to Runner.Listener.
export RUNNER_MANUALLY_TRAP_SIG=1
exec setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner USER=runner LOGNAME=runner ./run.sh
