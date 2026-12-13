# The control-plane image (P7.1 D2): one image, three start commands. ECS sets the command per service:
#   api: node src/api/main.ts    worker: node src/worker/main.ts    proxy: node src/proxy/main.ts
# The sandbox base image is image/Dockerfile, a separate artifact (P7.1 D11); the worker reads it as the recipe for providers that build from it (P6.1).
# The CLI package and its installer (P13.1 D10) are built here and served by the API at /cli/agentbase.tgz and /install.sh.

FROM node:24-bookworm-slim AS cli
WORKDIR /build
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
COPY packages/cli ./packages/cli
RUN npm ci && npm run build:cli \
 && mkdir /out && cp packages/cli/install.sh /out/install.sh \
 && (cd packages/cli && npm pack --ignore-scripts --pack-destination /out >/dev/null) \
 && mv /out/agentbase-*.tgz /out/agentbase.tgz

FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY image/Dockerfile ./image/Dockerfile
COPY --from=cli /out /app/cli
ENV AGENTBASE_CLI_DIR=/app/cli
USER node
CMD ["npm", "run", "serve"]
