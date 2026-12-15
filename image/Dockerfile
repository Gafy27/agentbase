# The service's base image (P3.1 D1, P6.1). Its name is agentbase-<first 12 hex of sha256 of the RUN steps below, ARGs filled in>, so a
# changed step is a new image. InstaBox and Freestyle build it from these RUN steps the first time a connection needs it; E2B and
# Daytona need it built from this file and published under that name (npm run release-check prints it). The image must hold no
# sign-in (P6.1 D2). Harness versions are pinned because headless flags change between releases (P3.2 B-10): bump them here.
# Grok Build is installed by its official script, which is not version-pinned: pin it once its script takes a version. Its binary must end up on
# PATH for the image's tool check (src/sandbox/provision.ts runSteps), so a build that misses it fails loudly.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.334
ARG CODEX_VERSION=0.173.0
ARG GH_VERSION=2.83.1

# procps (ps), util-linux (setsid), coreutils (tail, base64) and bash are what src/sandbox/adapter.ts runs. tmux keeps an interactive
# Claude Code session running when its ssh connection drops (src/session/interactive.ts). InstaBox runs these steps as a user with
# passwordless sudo, not as root, so the root steps go through SUDO: empty when the build is already root (Docker), else sudo.
RUN SUDO=$(test "$(id -u)" = 0 || echo sudo) \
 && $SUDO apt-get update \
 && $SUDO apt-get install -y --no-install-recommends bash coreutils util-linux procps git ca-certificates curl jq ripgrep tmux \
 && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.deb" -o /tmp/gh.deb \
 && $SUDO apt-get install -y --allow-downgrades /tmp/gh.deb \
 && $SUDO rm -rf /tmp/gh.deb /var/lib/apt/lists/* \
 && $SUDO npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && curl -fsSL https://x.ai/cli/unified/install.sh | $SUDO bash
