FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/sandbox-sts/package.json packages/sandbox-sts/tsconfig.json ./packages/sandbox-sts/
COPY packages/grant-backstage/package.json packages/grant-backstage/tsconfig.json ./packages/grant-backstage/
COPY packages/auth-keycloak/package.json packages/auth-keycloak/tsconfig.json ./packages/auth-keycloak/
RUN npm ci --no-audit --no-fund
COPY packages ./packages
COPY entrypoint.mjs ./
RUN npm run build && npm prune --omit=dev

# Only the files both images run.
FROM scratch AS app
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/package.json /app/entrypoint.mjs /app/
COPY --from=build /app/packages/core/package.json /app/packages/core/
COPY --from=build /app/packages/core/dist /app/packages/core/dist
COPY --from=build /app/packages/sandbox-sts/package.json /app/packages/sandbox-sts/
COPY --from=build /app/packages/sandbox-sts/dist /app/packages/sandbox-sts/dist
COPY --from=build /app/packages/grant-backstage/package.json /app/packages/grant-backstage/
COPY --from=build /app/packages/grant-backstage/dist /app/packages/grant-backstage/dist
COPY --from=build /app/packages/auth-keycloak/package.json /app/packages/auth-keycloak/
COPY --from=build /app/packages/auth-keycloak/dist /app/packages/auth-keycloak/dist

# The sandbox connects only to the orchestrator, so it gets no Temporal client or worker.
FROM build AS sandbox-build
RUN cd node_modules/@temporalio && rm -rf activity client core-bridge nexus worker workflow

FROM scratch AS sandbox-app
COPY --from=sandbox-build /app/node_modules /app/node_modules
COPY --from=sandbox-build /app/package.json /app/entrypoint.mjs /app/
COPY --from=sandbox-build /app/packages/core/package.json /app/packages/core/
COPY --from=sandbox-build /app/packages/core/dist /app/packages/core/dist
COPY --from=sandbox-build /app/packages/sandbox-sts/package.json /app/packages/sandbox-sts/
COPY --from=sandbox-build /app/packages/sandbox-sts/dist /app/packages/sandbox-sts/dist
COPY --from=sandbox-build /app/packages/sandbox-sts/assets /app/packages/sandbox-sts/assets

# Holds the LLM key and git credentials; pushes branches and opens PRs/MRs.
FROM node:24-bookworm-slim AS orchestrator
# The Temporal Rust core needs the system CA bundle.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssh-client \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=app /app ./
ENV WORKER_ROLE=orchestrator
USER node
CMD ["node", "entrypoint.mjs"]

# No keys. Runs the agent on a workspace volume and reaches a model only through the orchestrator.
FROM node:24-bookworm-slim AS sandbox
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --no-audit --no-fund opencode-ai@1.19.6 \
  && mkdir -p /workspace /run/sandbox-auth && chown node:node /workspace /run/sandbox-auth
ENV OPENCODE_DISABLE_AUTOUPDATE=1 WORKER_ROLE=sandbox
WORKDIR /app
COPY --from=sandbox-app /app ./
USER node
CMD ["node", "entrypoint.mjs"]
