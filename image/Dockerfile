# The service's base image (P3.1 D1). Build it once per provider, name it agentbase-<tag>, and set AGENTBASE_IMAGE_TAG to
# <tag>; E2B sized variants are named agentbase-<tag>-<cpu>x<memory_gib>. InstaBox has no Dockerfile build: the worker makes
# its snapshot from this file's RUN steps (src/sandbox/instabox-bake.ts), so keep the steps plain shell.
# Harness versions are pinned because headless
# flags change between releases (P3.2 B-10): bump them here and cut a new tag.
FROM node:22-bookworm-slim

ARG CLAUDE_CODE_VERSION=2.1.334
ARG CODEX_VERSION=0.173.0
ARG GH_VERSION=2.83.1

# procps (ps), util-linux (setsid), coreutils (tail, base64) and bash are what src/sandbox/adapter.ts runs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash coreutils util-linux procps git ca-certificates curl jq ripgrep \
 && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.deb" -o /tmp/gh.deb \
 && apt-get install -y /tmp/gh.deb \
 && rm -rf /tmp/gh.deb /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}"
