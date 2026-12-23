# Stream metadata updates: versioning and event fields (#2594)

`update_stream_metadata` (`src/streaming.rs`) lets a stream's creator change the
metadata before the recipient's first claim. This document covers the metadata
version that each update commits and the event schema indexers should consume.

## Metadata version

Every successful metadata update commits a monotonic version for that stream:

- `0` — the stream's metadata has never been updated (the value supplied at
  creation, including `None`). A stream created *with* metadata is still `0`.
- `n` — the stream has been updated `n` times.

Clearing the metadata (`None`) and setting an empty string are both updates and
both bump the version; they remain distinguishable through `has_metadata`
(`false` vs. `true`) and `metadata_len` (`0` in both cases).

The counter is stored under `DataKey::StreamMetadataVersion(stream_id)` and
**not** as a field on `StreamInfo`. Stream records written by an earlier
deployment therefore keep deserializing unchanged: a missing entry reads as `0`,
so no migration is required. The increment uses checked arithmetic and returns
`Error::ArithmeticError` on overflow, before anything is written.

Read the current value with the read-only view (no auth, no storage writes, no
events):

```
get_stream_metadata_version(stream_id: u64) -> Result<u32, Error>  // StreamNotFound
```

## Events

Both events are published on every successful update, on the same stream, in
this order:

### `vlt_md_v1` (unchanged)

| | |
|---|---|
| Topics | `("vlt_md_v1", stream_id)` |
| Payload | `(updater: Address, has_metadata: bool)` |

Schema is byte-for-byte identical to before this change, so indexers built
against it keep working.

### `strm_md2` (new — explicit fields)

| | |
|---|---|
| Topics | `("strm_md2", stream_id)` |
| Payload | `(updater: Address, metadata_version: u32, has_metadata: bool, metadata_len: u32)` |

`metadata_version` is the value committed by this update (`1` for the first
update), which is what lets an indexer order updates to the same stream without
replaying the whole event history.

`metadata_len` is the byte length of the newly stored metadata (`0` when
cleared). The metadata string itself is deliberately **not** published: payloads
stay fixed-size and cannot leak user-supplied content through the event stream.

The metadata string is still readable from the stream record via `get_stream`.

## Compatibility

- **Storage**: additive key only; existing `StreamInfo` records need no migration.
- **Errors**: no new variants — overflow surfaces as the existing
  `Error::ArithmeticError`; the existing `Unauthorized`, `StreamNotFound`,
  `StreamCancelled` and `StreamMetadataLocked` checks and their order are
  unchanged.
- **Authorization**: unchanged (creator only, contract not paused, no claim yet).
- **Events**: v1 is still emitted; v2 is additive. Once indexers have moved to
  `strm_md2`, the v1 emission can be dropped in a future version.

## Tests

Regression coverage lives in `src/streaming.rs` (`mod tests`):

- `update_metadata_emits_explicit_versioned_fields` — success path, both events,
  and the explicit payload fields.
- `metadata_version_increments_on_every_update` — `1`/`2`/`3` across set, clear,
  and empty-string updates; `0` for a stream created with metadata.
- `rejected_metadata_updates_do_not_bump_version` — unauthorized, unknown stream,
  and locked-after-claim paths commit nothing and emit no v2 event.
- `cancelled_stream_update_does_not_bump_version` — `StreamCancelled` path.
- `metadata_version_overflow_is_checked_not_wrapped` — `u32::MAX` returns
  `ArithmeticError` and leaves metadata and version untouched.
- `get_stream_metadata_version_rejects_unknown_stream` — view error path.
