# Contract Upgrade Compatibility

Checklist and process for verifying that a new contract version is compatible with the frontend ABI registry, backend event decoders, and projection schemas before promotion.

---

## When to Run This

Run before every contract promotion — including hotfixes. A contract that passes unit tests can still silently break the frontend or backend indexer if method names or event topics change.

---

## Automated Check

```bash
./scripts/check-upgrade-compatibility.sh <new_contract_id> [testnet|mainnet]
```

This script verifies:

1. Contract is reachable and responds to `get_state`
2. Every method in `frontend/src/contracts/factoryAbi.ts` exists on-chain
3. Critical backend routes return expected HTTP status codes
4. Every event topic emitted by `contracts/token-factory/src/events.rs` is registered in `backend/src/services/eventVersioning/decoderRegistry.ts`
5. Frontend builds successfully with the new contract ID

**Exit 0 = safe to promote. Exit 1 = do not promote.**

---

## Manual Checklist

### Frontend ABI (`frontend/src/contracts/factoryAbi.ts`)

- [ ] Every `FACTORY_METHODS` value matches an exported function in `contracts/token-factory/src/lib.rs`
- [ ] Any renamed or removed method is removed from `FACTORY_METHODS` and all call sites updated
- [ ] New methods are added to `FACTORY_METHODS` with correct parameter interfaces
- [ ] ABI drift regression tests pass: `cd frontend && npm test -- factoryAbi`

### Backend Event Decoder (`backend/src/services/eventVersioning/decoderRegistry.ts`)

- [ ] Every `symbol!(...)` topic in `contracts/token-factory/src/events.rs` has an entry in `TOPIC_KIND`
- [ ] Every new topic has a corresponding decoder in `DECODERS`
- [ ] Old topic aliases are kept (not removed) to handle events from the previous contract version still in the ledger
- Topics missing from `TOPIC_KIND` are skipped by the listener (no projection write, cursor still advances). Each one emits a `Unsupported event version routed to recovery path` warning (topic, event id, ledger only — no payload) and increments `events_processed_total{event_type="unknown",status="unsupported"}`. Alert on a sustained rise of that series after a contract upgrade; it means the registry needs a new alias.
- [ ] Versioning tests pass: `cd backend && npm test -- eventVersioning`

### Projection Schemas

- [ ] Prisma schema fields match the normalized event shapes in `decoderRegistry.ts`
- [ ] Any new event fields have a corresponding migration: `npx prisma migrate dev --name <description>`
- [ ] Schema evolution tests pass: `cd backend && npm test -- schemaEvolution`

### Webhook Delivery Signatures

- [ ] Outbound deliveries still carry `X-Webhook-Signature: v1.<timestamp>.<hex>` and a matching `signature` body field
- [ ] The signed payload remains the canonical `{event,timestamp,data}` JSON with `signature` excluded (also after gzip decompression)
- [ ] Inbound verification accepts genuine Nova deliveries and rejects tampered, replayed, malformed, or truncated signatures with `401` (not `500`)
- [ ] Signature docs and vectors are current: `docs/WEBHOOK_SIGNATURE_VERIFICATION.md`, `docs/webhooks/signature-test-vectors.json`
- [ ] Regression tests pass: `cd backend && npx vitest run src/__tests__/integration/webhookDeliverySignatures.integration.test.ts src/__tests__/webhookSignatureVectors.test.ts`

### Network Configuration (Testnet)

- [ ] Run the compatibility check with `testnet` as the network (the default) and confirm the configured Soroban RPC endpoint and wallet are both for testnet
- [ ] Confirm `VITE_NETWORK` and backend `STELLAR_NETWORK` identify the same network, and that the RPC endpoint used by each participating service belongs to that network
- [ ] Use a disposable testnet wallet funded only with testnet assets; do not print or include its secret key in logs or reports
- [ ] Confirm the check fails when the configured network, RPC endpoint, or wallet does not match testnet

### Contract-to-Projection Totals

- [ ] On testnet, read each fixture token's on-chain `total_supply` and `total_burned` values using the candidate factory contract's `get_token_info` method
- [ ] Compare those values with the backend `Token.totalSupply` and `Token.totalBurned` projection fields for the same token address and `network = "testnet"`
- [ ] Confirm the comparison passes when both totals match and reports a mismatch when either total differs; compare integer values without converting through JavaScript `Number`
- [ ] Use isolated testnet fixtures and report token addresses and differing totals only; do not include wallet secrets or signed payloads

### Smoke Tests

- [ ] `./scripts/smoke-test.sh` passes against the new contract on testnet
- [ ] `./scripts/fullstack-smoke-test.sh` passes with backend running

---

## Rollback

If a promoted contract breaks compatibility:

```bash
./scripts/rollback-upgrade.sh backups/<timestamp> <network>
./scripts/update-frontend-env.sh <network>
```

Then re-run `./scripts/check-upgrade-compatibility.sh` against the restored contract to confirm it passes before re-opening traffic.

---

## Adding a New Contract Method

1. Add the function to `contracts/token-factory/src/lib.rs`
2. Add the method name to `FACTORY_METHODS` in `frontend/src/contracts/factoryAbi.ts`
3. Add parameter interface if needed
4. Update call sites in `frontend/src/services/stellar.service.ts`
5. Run `./scripts/check-upgrade-compatibility.sh <new_contract_id>`

## Adding a New Event Topic

1. Emit the event in `contracts/token-factory/src/events.rs`
2. Add the topic alias to `TOPIC_KIND` in `decoderRegistry.ts`
3. Add a decoder to `DECODERS`
4. Add the normalized shape to the `NormalizedEvent` union type
5. Add a Prisma migration if the event needs to be persisted
6. Run `./scripts/check-upgrade-compatibility.sh <new_contract_id>`

---

## Shared Contract Event Fixtures

Canonical event fixtures live in `fixtures/contract-events/`. Rust tests load them with `include_str!("../../../fixtures/contract-events/stream_lifecycle.json")`; TypeScript tests import the same JSON. When an event topic or payload changes, update the fixture first so both sides fail together. Fixtures must contain testnet/isolated values only.

## Replay-Safe Stream Lifecycle Coverage

Stream lifecycle events (create → claim → cancel) must be idempotent when replayed. Integration coverage must ingest `stream_lifecycle.json` twice and assert projections are unchanged after the second pass; events are deduplicated by `(txHash, topic)`. Out-of-order replays must be rejected or reordered by `ledger`, never double-applied.

## Testnet Smoke Path: Metadata Upload → Token Deployment

1. Upload token metadata via the backend metadata endpoint using a disposable testnet account.
2. Deploy a token through the factory with the returned metadata URI.
3. Assert the `tok_reg` event is decoded by the backend and the token appears with the same metadata URI.

Any step failing is a promotion blocker. Never use production credentials.

## Combined ABI + Event Decoder Check

`./scripts/check-upgrade-compatibility.sh` checks frontend ABI methods (step 2) and backend event decoders (step 4) in a single run; both must pass for exit 0. Run it after editing either `frontend/src/contracts/factoryAbi.ts` or `backend/src/services/eventVersioning/decoderRegistry.ts`.

---

## Failure-Injection Test: Database Outage During Event Catch-Up

Verifies that the backend indexer handles a database outage mid-catch-up without data loss or silent corruption. The indexer must surface the error to its caller and resume correctly once the database recovers.

### What to test

| Scenario | Expected behaviour |
|---|---|
| DB goes down after the first batch of events is fetched | Indexer stops processing, logs the error, and does not mark those events as applied |
| DB recovers while the indexer is in its retry loop | Catch-up resumes from the last committed cursor position |
| DB is unavailable at start-up | Indexer refuses to start and exits with a non-zero code |

### Test location

Add tests under `backend/src/services/eventCatchUp/__tests__/dbOutage.test.ts` using an isolated in-process SQLite fixture (or a Docker-based Postgres fixture if one already exists in the test suite). Do **not** use production or shared-testnet credentials.

### Fixture pattern

```typescript
// backend/src/services/eventCatchUp/__tests__/dbOutage.test.ts
import { simulateDbOutage, restoreDb } from '../testHelpers/dbFaultInjector';

describe('event catch-up: database outage', () => {
  it('stops processing and surfaces error when DB goes down mid-batch', async () => {
    simulateDbOutage();
    await expect(runCatchUp({ fromLedger: 1, toLedger: 100 })).rejects.toThrow(/database/i);
  });

  it('resumes from last committed cursor after DB recovers', async () => {
    simulateDbOutage();
    // partial run fails
    await runCatchUp({ fromLedger: 1, toLedger: 50 }).catch(() => {});
    restoreDb();
    // second run should complete without re-processing already-committed events
    const result = await runCatchUp({ fromLedger: 1, toLedger: 50 });
    expect(result.duplicatesSkipped).toBe(0);
  });
});
```

Do not log the raw database error object if it may contain connection strings or credentials — log only the error message and a sanitised connection identifier.

---

## Integration Fixture: Schema-Versioned Event Replay

Verifies that the event decoder correctly replays historical events whose schema version differs from the current decoder. Each schema version must decode into the same canonical `NormalizedEvent` shape.

### What to test

| Scenario | Expected behaviour |
|---|---|
| Replay a v1 event through the current decoder | Decoded fields match the v1→current migration mapping |
| Replay an event with an unknown schema version | Decoder returns `{ ok: false, reason: 'unknown-version' }` |
| Replay a v_current event | Decoded fields are identical to direct decoding |

### Test location

Add fixture files under `backend/src/services/eventVersioning/__tests__/fixtures/` and the test at `backend/src/services/eventVersioning/__tests__/schemaVersionedReplay.test.ts`.

### Fixture pattern

```typescript
// backend/src/services/eventVersioning/__tests__/schemaVersionedReplay.test.ts
import v1TokenMintedRaw from './fixtures/v1_token_minted.json';
import { decodeEvent } from '../decoderRegistry';

describe('schema-versioned event replay', () => {
  it('decodes a v1 TokenMinted event into the current NormalizedEvent shape', () => {
    const result = decodeEvent(v1TokenMintedRaw);
    expect(result.ok).toBe(true);
    expect(result.event).toMatchSnapshot();
  });

  it('returns an error for an unknown schema version', () => {
    const result = decodeEvent({ ...v1TokenMintedRaw, schemaVersion: 9999 });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unknown-version');
  });
});
```

Fixture JSON files must use isolated, non-production ledger data. Snapshot files are committed alongside the test so regressions are caught in CI.

---

## Operational Diagnostics: IPFS Gateway Fallback

When the primary IPFS gateway is unreachable, the system falls back to one or more secondary gateways. This section documents the observable behaviour, the diagnostic signals operators should monitor, and the regression tests that protect the fallback path.

### Observable behaviour

| Event | Log level | Log field | Value |
|---|---|---|---|
| Primary gateway timeout | `warn` | `event` | `ipfs.gateway.timeout` |
| Fallback gateway selected | `info` | `event` | `ipfs.gateway.fallback` |
| All gateways exhausted | `error` | `event` | `ipfs.gateway.exhausted` |
| Successful fetch via fallback | `info` | `event` | `ipfs.gateway.fallback.success` |

### Configuration

```env
# .env (testnet or local only — do not commit production gateway credentials)
IPFS_GATEWAY_PRIMARY=https://ipfs.example-primary.io/ipfs
IPFS_GATEWAY_FALLBACKS=https://ipfs.example-fallback-1.io/ipfs,https://ipfs.example-fallback-2.io/ipfs
IPFS_GATEWAY_TIMEOUT_MS=5000
```

These variables must be documented in `.env.example` (or equivalent). Never log the full gateway URL if it contains an API key — log only the hostname.

### Test location

Add tests under `backend/src/services/ipfs/__tests__/gatewayFallback.test.ts` using `nock` (or the existing HTTP-mocking library in the test suite) to simulate gateway failures without hitting real endpoints.

### Fixture pattern

```typescript
// backend/src/services/ipfs/__tests__/gatewayFallback.test.ts
import nock from 'nock';
import { fetchFromIpfs } from '../ipfsClient';

describe('IPFS gateway fallback', () => {
  it('falls back to the secondary gateway when the primary times out', async () => {
    nock('https://ipfs.example-primary.io').get(/.*/).replyWithError('connect ETIMEDOUT');
    nock('https://ipfs.example-fallback-1.io').get(/.*/).reply(200, { ok: true });

    const result = await fetchFromIpfs('bafybeigdyrzt5sfp7udm7hu76uh7y27nf3efuylqabf3oclgtqy55fbzdi');
    expect(result.ok).toBe(true);
  });

  it('throws when all gateways are exhausted', async () => {
    nock('https://ipfs.example-primary.io').get(/.*/).replyWithError('connect ETIMEDOUT');
    nock('https://ipfs.example-fallback-1.io').get(/.*/).replyWithError('connect ETIMEDOUT');
    nock('https://ipfs.example-fallback-2.io').get(/.*/).replyWithError('connect ETIMEDOUT');

    await expect(
      fetchFromIpfs('bafybeigdyrzt5sfp7udm7hu76uh7y27nf3efuylqabf3oclgtqy55fbzdi')
    ).rejects.toThrow(/all gateways exhausted/i);
  });
});
```

Do not use real CIDs or real gateway URLs in tests. Use `nock` intercepts with example hostnames only.
