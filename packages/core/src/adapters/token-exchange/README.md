# `packages/core/src/adapters/token-exchange`

Implements AES-256-GCM compact JWE user ticket encryption/decryption, unified ticket intake verification, and OAuth token exchange caching, refresh, and two-stage exchange (`ticket.ts`, `ticketIntake.ts`, `tokenExchangeService.ts`); may depend only on `domain/*`, `usecases/ports`, and `node:crypto`.
