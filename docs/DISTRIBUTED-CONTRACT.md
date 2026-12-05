# BlackBird DB Cluster — SQLite sync contract

**Status:** authoritative for the local/remote persistence boundary.

This document replaces the former external-database design. Both sides of the
boundary are BlackBird SQLite stores. The remote side is exposed through the
small HTTP API implemented by `src/core/sync.ts`; there is no required vendor
database, SQL protocol client, or gateway database credential.

## Invariants

1. The existing SQLite records, FTS5 projection, migrations, and five MCP
   memory tools retain their existing signatures and result semantics.
2. Sync migrations are additive. Existing records and indexes are never
   rebuilt by normal synchronization.
3. A local mutation and its change-log event are committed by one SQLite
   transaction. An event is acknowledged only after the remote transaction
   commits.
4. Events are identified by `event_id`, authenticated by `payload_hash`, and
   safe to deliver more than once. Imported events are recorded but are not
   re-emitted as new local-origin events.
5. Deletes are represented by durable tombstones. A missing record is not
   sufficient evidence that a delete has been observed.
6. Revisions are logical counters. Concurrent equal-revision events are
   retained in `bb_sync_conflicts`; a deterministic `(revision, origin_node,
   event_id)` ordering chooses the same visible winner on every node. Wall
   clock time is never the conflict resolver.
7. Cursors are opaque non-negative integers at the HTTP boundary. Clients
   advance a cursor only after successfully applying the returned batch or
   receiving a committed push response.

## Local sync tables

- `bb_node_identity` — stable node identity.
- `bb_change_log` — append-only local and imported events, with monotonic local
  `log_seq` and unique `event_id`.
- `bb_tombstones` — delete state and its originating event.
- `bb_sync_conflicts` — concurrent or otherwise losing events retained for
  inspection.
- `central_sync_state` — compatibility state row containing remote and local
  cursors. Implementations with more than one peer must scope these cursors per
  peer rather than sharing them.

## HTTP API

All JSON requests are bounded and must use `Authorization: Bearer <token>`
when the server is configured with a token. HTTPS termination is deployment
responsibility; non-loopback deployments must place this API behind TLS and a
network policy.

- `GET /health` → `{ "ok": true }`
- `GET /v1/node` → stable node identity
- `GET /v1/sync/state` → current remote-visible cursor
- `POST /v1/sync/pull` with `{ after, limit }` → `{ events, cursor }`
- `POST /v1/sync/push` with `{ events }` → commit/apply counts and cursor
- `POST /v1/snapshot` → authenticated manifest for a consistent SQLite image
- `GET /v1/snapshot?id=<id>&offset=<n>&length=<n>` → authenticated bounded chunk

Malformed JSON, invalid cursors, invalid hashes, oversized bodies, and
unauthorized requests are rejected. Clients use timeouts and retain local
state when the network is unavailable. Push validates the complete batch before
opening one transaction and commits it atomically; a failed validation or apply
rolls back every event and emits no success ACK. Retrying a committed batch is
safe by event identity.

## Compatibility and recovery

The migration chain is append-only. A snapshot is an ordinary SQLite backup
made before explicit migration or recovery. Snapshot bootstrap is implemented
by `downloadSnapshot` and `bootstrapFromRemoteSnapshot`; its checkpoint is the
source-local `bb_change_log.log_seq` read from the copied image. A production
deployment must configure a token, TLS, request/body limits, connection/rate
limits at the proxy, and secret-safe access logging. The client supports HTTPS
with certificate validation and an explicit CA, but TLS integration, restart
recovery and convergence tests remain required before production deployment.

The per-peer cursor table is directional and decimal-text/BigInt safe. Events
carry a metadata projection for record meta, provenance and links, with
validation and deterministic conflict retention. Runtime worker lifecycle and
complete rate-limit coverage remain separate application work and are not
claimed by this module.

The five MCP operations remain the memory API contract: search, get, save,
snapshot, and lifecycle. The local-only codebase_map tool is a separate source
index and is not part of distributed synchronization. Synchronization is
transport/storage plumbing and does not change the memory operations' payloads.
