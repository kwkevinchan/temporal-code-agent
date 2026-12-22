# `packages/auth-keycloak/src`

Implements the Keycloak OAuth 2.0 refresh, RFC 8693 token exchange, Backstage `keycloak-bearer` secondary exchange, and token revocation adapter (`index.ts`, `keycloakAdapter.ts`); depends only on `@temporal-code-agent/core/{tokenExchange,ticket}`.
