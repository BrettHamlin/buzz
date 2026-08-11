# DeliveryJournal design contract

Status: implementation-ready design and RED-test contract for issue #125.
This document deliberately does not change the running harness. The production
implementation starts only after the prompt/session amplification changes in
#123 and #124 have merged.

## Problem and seam

The current relay background task records an event as seen and advances its
per-channel `last_seen` timestamp before the harness has durably accepted the
event. The foreground then owns the event only in memory. A crash, queue
displacement, membership removal, or retry/dead-letter path can therefore lose
work after the reconnect cursor has already advanced.

`DeliveryJournal` is a deep module at the seam between a targeted relay event
and every in-memory delivery mechanism. Its interface owns the facts callers
must not reproduce:

- durable staging and event-ID deduplication;
- legal disposition transitions;
- restart reconciliation;
- atomic multi-event batch transitions;
- owner-only persistence and corruption handling; and
- the receipt that authorizes a relay checkpoint advance.

The queue, prompt/session code, and relay transport remain adapters. They must
not maintain parallel delivery truth.

## Identity and storage

Each persistent Buzz identity must configure one absolute
`BUZZ_ACP_DELIVERY_STATE_FILE`. Reusing a path between identities is a startup
error. The journal obtains an exclusive advisory lock for its lifetime; lock
failure is terminal rather than a reason to open a second writer.

The parent directory is owner-only mode `0700`. The journal file and any
temporary/snapshot files are mode `0600`. Creation rejects symlinks and
non-regular files and synchronizes the new file and its parent directory before
reporting success. A mode or ownership mismatch fails closed.

The journal is an append-only, versioned sequence of length-delimited,
checksummed frames. Each frame is one transaction and contains either one event
transition or one atomic batch transition. Under the journal's single writer
mutex, a transition is:

1. Validate the requested transition against the current in-memory revision.
2. Serialize one canonical frame with a monotonically increasing revision.
3. Append the complete frame.
4. Call `sync_all` on the journal file.
5. Update the in-memory view.
6. Return the transition result or `StageReceipt`.

No caller-visible success occurs before step 4. A short write or sync failure
leaves the prior state authoritative and returns an error. On open, a truncated
final frame is discarded back to the last checksummed boundary and that
truncation is synchronized. A checksum/revision failure before the tail is
corruption: startup pauses and alerts; it must not guess or replay.

Compaction writes a complete checksummed snapshot to a new mode-`0600` file,
synchronizes it, atomically renames it over the old file, then synchronizes the
parent directory. The old journal remains authoritative until the rename.

The runtime journal necessarily contains each targeted signed event so a
`Pending` event can be replayed. This payload is never copied into operational
evidence. Logs, alerts, and evidence contain only sanitized event/channel IDs,
dispositions, revisions, reason codes, sizes, and hashes—never event content,
prompts, credentials, or transcript bodies.

## Entry and interface contract

A journal entry is keyed by the signed Nostr event ID and contains:

- identity binding and journal format version;
- event ID, channel ID, signed event, and matched prompt tag;
- current `Disposition` and monotonic revision;
- attempt kind (`Prompt` or `Steer`) when applicable;
- sanitized reason code and retry eligibility when applicable; and
- the source event timestamp needed for the relay checkpoint.

The intended public interface is small:

```rust,ignore
pub enum Disposition {
    Pending,
    InFlight,
    Uncertain,
    Processed,
    Deferred,
    DeadLetter,
    Revoked,
}

pub enum AttemptKind { Prompt, Steer }
pub enum SuccessKind { PromptOk, SteerOk }

impl DeliveryJournal {
    pub fn open(path: impl AsRef<Path>)
        -> Result<(Self, RecoveryPlan), DeliveryJournalError>;
    pub fn stage(&mut self, event: TargetedEvent)
        -> Result<StageReceipt, DeliveryJournalError>;
    pub fn begin(&mut self, event_ids: &[String], kind: AttemptKind)
        -> Result<(), DeliveryJournalError>;
    pub fn succeed(&mut self, event_ids: &[String], kind: SuccessKind)
        -> Result<(), DeliveryJournalError>;
    pub fn mark_uncertain(&mut self, event_ids: &[String], reason: FailureCode)
        -> Result<(), DeliveryJournalError>;
    pub fn defer(&mut self, event_ids: &[String], reason: DeferredReason)
        -> Result<(), DeliveryJournalError>;
    pub fn dead_letter(&mut self, event_ids: &[String], reason: FailureCode)
        -> Result<(), DeliveryJournalError>;
    pub fn revoke_channel(&mut self, channel_id: Uuid, membership_event_id: &str)
        -> Result<Vec<String>, DeliveryJournalError>;
    pub fn disposition(&self, event_id: &str) -> Option<Disposition>;
}
```

`stage` always returns a `StageReceipt` only after a matching durable entry is
known to exist. The receipt reports the event ID, current disposition, and
whether this call inserted the entry. A duplicate event ID never creates a
second entry and never becomes a second queue candidate. If the same ID arrives
with different signed bytes or channel identity, the journal is corrupt or the
caller is invalid; fail closed.

`begin` and `succeed` accept event-ID slices because one ACP prompt can contain
several journal entries. The entire slice changes in one journal frame or none
does. The prompt adapter must durably `begin(..., Prompt)` immediately before
the first `session/prompt` write. The steer adapter does the same immediately
before its steer write. There is no state in which the adapter is allowed to
write a paid request while the journal still says `Pending`.

## Disposition state machine

| Disposition | Meaning | Automatic restart behavior |
| --- | --- | --- |
| `Pending` | Targeted signed event is durable and no prompt/steer attempt began. | Replay into the in-memory queue exactly once during startup. |
| `InFlight` | The event was durably marked at the paid-request boundary. | Atomically change to `Uncertain`, pause it, and alert. |
| `Uncertain` | A paid prompt/steer may have begun, but success is not proven. | Never replay automatically. Keep paused across restarts. |
| `Processed` | `PromptOutcome::Ok` or a successful steer was durably recorded. | Terminal; dedupe relay re-delivery. |
| `Deferred` | Work is preserved but not currently eligible (for example, known pre-execution capacity pressure). | Do not replay automatically until an explicit eligibility decision promotes it to `Pending`. |
| `DeadLetter` | Malformed or permanently failed work with a durable sanitized reason. | Terminal; visible to the operator/orchestrator. |
| `Revoked` | Membership removal made work for the channel terminal. | Terminal; never prompt or replay. |

Legal transitions are:

```text
new event -> Pending
Pending   -> InFlight | Deferred | DeadLetter | Revoked
Deferred  -> Pending | DeadLetter | Revoked
InFlight  -> Processed | Deferred* | DeadLetter* | Revoked
InFlight  -> Uncertain                     (restart reconciliation)
Uncertain -> Processed | DeadLetter | Revoked
Uncertain -> Pending                       (explicit operator reconciliation only)
Processed | DeadLetter | Revoked -> terminal
```

`*` is legal only when the ACP result proves the request was rejected before
execution. A timeout, lost response, transport error, process death, or
ambiguous application error is `Uncertain`, not `Deferred` or `DeadLetter`.
Unknown or invalid transitions fail closed and preserve the prior state.

On membership removal, every non-terminal entry for the channel becomes
`Revoked` in one durable frame before the in-memory queue and ACP session are
drained. A later result cannot move a revoked entry to `Processed`, and relay
re-delivery remains deduplicated as `Revoked`.

## Restart rules

`DeliveryJournal::open` performs reconciliation before returning:

1. Validate ownership, permissions, framing, checksums, and revisions.
2. Convert every recovered `InFlight` entry to `Uncertain` in one synchronized
   frame.
3. Return one `RecoveryPlan` containing each `Pending` event once and the IDs
   of paused `Uncertain` events.
4. Return neither terminal nor `Deferred` entries as replay candidates.

The harness consumes the one startup `RecoveryPlan`; it does not periodically
rescan the journal as a second scheduler. Relay/query duplicates that arrive
after startup pass through `stage`, which returns `is_new = false`, and are not
queued again.

## Relay checkpoint and delivery acknowledgement

The relay checkpoint and delivery acknowledgement are deliberately distinct:

- **Checkpoint:** `StageReceipt` is an unforgeable ordering token proving the
  event already exists durably. Only after `stage` returns that receipt may the
  relay adapter advance its per-channel reconnect checkpoint/`last_seen`.
  Failure before the receipt leaves the checkpoint unchanged, so relay replay
  can recover the event. Failure after staging but before checkpointing causes
  a harmless duplicate, which the journal deduplicates.
- **Delivery acknowledgement:** an event is acknowledged as successfully
  executed only after the journal synchronizes `Processed`, and `Processed`
  is reachable only from `PromptOutcome::Ok` or a successful steer. Merely
  queueing, writing a prompt, receiving an ambiguous response, or logging an
  error is not acknowledgement.

The relay transport therefore needs a receipt-bearing foreground command rather
than updating `BgState::last_seen` in `record_event`. WebSocket and query/replay
deliveries use the same `stage` call and event ID, so they converge on one
journal entry.

## Queue pressure and errors

The in-memory queue is a scheduling cache, not the delivery record. Capacity
pressure and queue displacement must persist `Deferred` before removing an
event from memory. If that transition fails, the queue must retain the event or
stop; logging and discarding is forbidden.

Recognized terminal quota/account limits become `DeadLetter` with a terminal
quota reason and trigger lane containment under the separate cost guard. Recoverable
capacity errors become `Deferred` only when the response proves no paid
execution began. Malformed/permanently failed inputs become `DeadLetter` with
sanitized evidence. Unknown delivery outcomes become `Uncertain`.

## Acceptance scenarios

The compile-isolated RED contract in `tests/delivery_journal_contract.rs`
defines the first implementation slices:

1. A crash after durable staging but before `begin` replays one `Pending` event.
2. A crash after `begin` changes the event to `Uncertain` and never auto-replays it.
3. Duplicate relay delivery produces one durable entry and one replay candidate.
4. Membership removal persists terminal `Revoked` and blocks later replay.
5. A relay checkpoint receives a `StageReceipt` only after reopening proves the
   staged event is durable.

The RED target is intentionally gated until implementation work starts:

```bash
RUSTFLAGS='--cfg delivery_journal_contract' \
  cargo test -p buzz-acp --test delivery_journal_contract
```

Without that explicit cfg, the preparation branch remains buildable and the
target runs zero tests. The implementation packet should keep the explicit
contract command in its gates and may remove the cfg gate once the new module
is wired into `lib.rs`.

## Post-#124 integration inventory

These existing files overlap the amplification track and must not be edited by
this preparation packet:

- `src/pool.rs`: call `begin` at the final prompt/steer write seam and call
  `succeed` only for `PromptOutcome::Ok`/successful steer; map ambiguous
  outcomes to `Uncertain`.
- `src/lib.rs`: open the per-identity journal, consume `RecoveryPlan`, stage
  matched events before `EventQueue::push`, suppress duplicate queueing, settle
  prompt results, and durably revoke before membership cleanup.
- `src/relay.rs`: replace receive-time `last_seen` advancement with a
  foreground checkpoint command requiring `StageReceipt`; unify WebSocket and
  query/replay dedupe by event ID.
- `src/queue.rs`: make queue displacement/capacity return explicit event IDs so
  the coordinator can durably `Deferred` them; remove log-and-discard behavior.
- `src/config.rs`: require and validate the unique absolute
  `BUZZ_ACP_DELIVERY_STATE_FILE`.
- `src/acp.rs`: no journal policy belongs here; only adapt if the merged
  prompt/steer transport lacks a precise pre-write seam exposed to `pool.rs`.
- `src/lib.rs` plus a new `src/delivery_journal.rs`: register/export the new
  module after #123/#124 merge.
- `Cargo.toml`/`Cargo.lock`: no new dependency is expected because the crate
  already has serialization and SHA-256 support; change only if implementation
  evidence proves otherwise.
