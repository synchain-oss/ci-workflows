# Local self-hosted runner for the AI review jobs (pr-agent, claude-review) of PRIVATE repos.
# See ../SKILL.md. Never register it to a public repository.
#
# The layout copies GitHub's ubuntu-latest image on purpose: claude-review's Read deny rules
# name /home/runner/actions-runner (runner credentials), /home/runner/work/_temp (checkout's
# credential file) and the dotfiles in /home/runner. Keep the runner in those paths.
#
# The base image (by digest) and runner tarball (by SHA-256) are pinned; apt packages are
# not version-pinned. To update the runner: take the version and the linux-x64 SHA from
# the release notes of https://github.com/actions/runner/releases and change the two ARGs.
# The runner also updates itself in place when GitHub requires a newer version.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

ARG RUNNER_VERSION=2.338.2
ARG RUNNER_SHA256=baebf204307bac6193480852732f0aba2ae97b6c5597c244f4d5558390147c40
ARG DEBIAN_FRONTEND=noninteractive

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Tools the review jobs call: git (checkout), gh (claude-review writes the PR diff with it),
# jq + docker CLI (pr-agent resolves settings with jq and runs its image via the docker CLI (create / cp / start)),
# openssl (stop-commands token), unzip (setup-bun), sudo (actions that expect hosted-runner sudo).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg jq openssl sudo unzip util-linux tar gzip \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" \
      > /etc/apt/sources.list.d/docker.list \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli gh \
 && rm -rf /var/lib/apt/lists/*

# Same user name and uid as the hosted image; passwordless sudo like the hosted image.
RUN (userdel -r ubuntu 2>/dev/null || true) \
 && groupadd -g 1001 runner \
 && useradd -m -u 1001 -g runner -s /bin/bash runner \
 && groupadd docker \
 && usermod -aG docker runner \
 && echo 'runner ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/runner \
 && chmod 0440 /etc/sudoers.d/runner

WORKDIR /home/runner/actions-runner
RUN curl -fsSL -o /tmp/runner.tgz \
      "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
 && echo "${RUNNER_SHA256}  /tmp/runner.tgz" | sha256sum -c - \
 && tar xzf /tmp/runner.tgz \
 && rm /tmp/runner.tgz \
 && ./bin/installdependencies.sh \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /home/runner/work \
 && chown -R runner:runner /home/runner

# Both scripts are root-owned (COPY's default) and not writable by the runner user.
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --chmod=0755 job-started.sh /usr/local/bin/job-started.sh

# Runs before every job. A job that is not from this runner's own private repository, or that
# comes from a fork PR, fails and its worker process is killed, so even its `if: always()` and
# `pre:` steps do not run (see job-started.sh).
ENV ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/bin/job-started.sh

# The entrypoint starts as root only to give the runner user the docker socket's group, record
# the repository for the hook and take the registration token, then drops to `runner` for good.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
