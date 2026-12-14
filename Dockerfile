FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/sandbox-sts/package.json packages/sandbox-sts/tsconfig.json ./packages/sandbox-sts/
COPY packages/grant-backstage/package.json packages/grant-backstage/tsconfig.json ./packages/grant-backstage/
RUN npm ci --no-audit --no-fund
COPY packages ./packages
COPY entrypoint.mjs ./
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
# The Temporal Rust core needs the system CA bundle.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client && rm -rf /var/lib/apt/lists/*
# One image, two roles (WORKER_ROLE). The agent runs only in the sandbox role.
RUN npm install -g --no-audit --no-fund opencode-ai@1.19.6 && mkdir -p /workspace && chown node:node /workspace
ENV OPENCODE_DISABLE_AUTOUPDATE=1
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/entrypoint.mjs ./entrypoint.mjs
COPY --from=build /app/packages/core/package.json ./packages/core/package.json
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/sandbox-sts/package.json ./packages/sandbox-sts/package.json
COPY --from=build /app/packages/sandbox-sts/dist ./packages/sandbox-sts/dist
COPY --from=build /app/packages/grant-backstage/package.json ./packages/grant-backstage/package.json
COPY --from=build /app/packages/grant-backstage/dist ./packages/grant-backstage/dist
USER node
CMD ["node", "entrypoint.mjs"]
