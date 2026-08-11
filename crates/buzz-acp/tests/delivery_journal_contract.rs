//! Compile-isolated RED contract for `DeliveryJournal`.
//!
//! Preparation packet #125 must not edit `lib.rs` or production source while
//! the prompt/session amplification track owns those files. Run the RED suite
//! explicitly with:
//!
//! `RUSTFLAGS='--cfg delivery_journal_contract' cargo test -p buzz-acp --test delivery_journal_contract`

#![allow(unexpected_cfgs)]
#![cfg(delivery_journal_contract)]

use std::fs;
use std::path::PathBuf;

use buzz_acp::delivery_journal::{
    AttemptKind, DeliveryJournal, Disposition, StageReceipt, SuccessKind, TargetedEvent,
};
use nostr::{EventBuilder, Keys, Kind};
use uuid::Uuid;

struct JournalFixture {
    root: PathBuf,
    state_file: PathBuf,
}

impl JournalFixture {
    fn new(test_name: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "buzz-acp-delivery-journal-{test_name}-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        ));
        fs::create_dir(&root).expect("create isolated journal fixture");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700))
                .expect("make journal fixture owner-only");
        }
        Self {
            state_file: root.join("identity.journal"),
            root,
        }
    }

    fn event(&self, channel_id: Uuid) -> TargetedEvent {
        let keys = Keys::generate();
        let event = EventBuilder::new(Kind::Custom(9), "")
            .sign_with_keys(&keys)
            .expect("sign body-free fixture event");
        TargetedEvent::new(channel_id, event, "contract-test")
    }
}

impl Drop for JournalFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn ids(events: &[TargetedEvent]) -> Vec<String> {
    events
        .iter()
        .map(|event| event.event_id().to_owned())
        .collect()
}

#[test]
fn crash_before_prompt_replays_the_pending_event_once() {
    let fixture = JournalFixture::new("crash-before-prompt");
    let channel_id = Uuid::new_v4();
    let event = fixture.event(channel_id);
    let event_id = event.event_id().to_owned();

    let (mut journal, initial_recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("open fresh journal");
    assert!(initial_recovery.pending().is_empty());
    assert!(initial_recovery.uncertain().is_empty());
    let receipt = journal.stage(event).expect("durably stage event");
    assert!(receipt.is_new());
    assert_eq!(receipt.disposition(), Disposition::Pending);
    drop(journal); // process dies before the prompt boundary

    let (mut recovered, recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("reopen after crash");
    assert_eq!(ids(recovery.pending()), vec![event_id.clone()]);
    assert!(recovery.uncertain().is_empty());

    // A reconnect replay after startup is a durable duplicate, not a second
    // queue candidate. The startup RecoveryPlan already owns the one replay.
    let duplicate = recovered
        .stage(recovery.pending()[0].clone())
        .expect("dedupe replayed relay event");
    assert!(!duplicate.is_new());
    assert_eq!(duplicate.disposition(), Disposition::Pending);

    recovered
        .begin(std::slice::from_ref(&event_id), AttemptKind::Prompt)
        .expect("persist prompt boundary");
    recovered
        .succeed(std::slice::from_ref(&event_id), SuccessKind::PromptOk)
        .expect("persist successful prompt outcome");
    drop(recovered);

    let (_finished, final_recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("reopen processed journal");
    assert!(final_recovery.pending().is_empty());
    assert!(final_recovery.uncertain().is_empty());
}

#[test]
fn crash_during_prompt_becomes_uncertain_and_never_auto_replays() {
    let fixture = JournalFixture::new("crash-during-prompt");
    let event = fixture.event(Uuid::new_v4());
    let event_id = event.event_id().to_owned();

    let (mut journal, _) = DeliveryJournal::open(&fixture.state_file).expect("open fresh journal");
    journal.stage(event).expect("durably stage event");
    journal
        .begin(std::slice::from_ref(&event_id), AttemptKind::Prompt)
        .expect("persist paid prompt boundary");
    drop(journal); // response is unknown

    let (recovered, recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("reconcile in-flight crash");
    assert!(recovery.pending().is_empty());
    assert_eq!(recovery.uncertain(), &[event_id.clone()]);
    assert_eq!(
        recovered.disposition(&event_id),
        Some(Disposition::Uncertain)
    );
    drop(recovered);

    let (reopened, second_recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("reopen paused journal");
    assert!(second_recovery.pending().is_empty());
    assert_eq!(second_recovery.uncertain(), &[event_id.clone()]);
    assert_eq!(
        reopened.disposition(&event_id),
        Some(Disposition::Uncertain)
    );
}

#[test]
fn duplicate_relay_delivery_has_one_entry_and_one_replay_candidate() {
    let fixture = JournalFixture::new("duplicate-relay-delivery");
    let event = fixture.event(Uuid::new_v4());
    let event_id = event.event_id().to_owned();

    let (mut journal, _) = DeliveryJournal::open(&fixture.state_file).expect("open fresh journal");
    let first = journal.stage(event.clone()).expect("first delivery");
    let duplicate = journal.stage(event).expect("duplicate delivery");
    assert!(first.is_new());
    assert!(!duplicate.is_new());
    assert_eq!(first.event_id(), duplicate.event_id());
    drop(journal);

    let (_recovered, recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("reopen journal");
    assert_eq!(ids(recovery.pending()), vec![event_id]);
}

#[test]
fn membership_removal_is_terminal_revoked() {
    let fixture = JournalFixture::new("membership-revoked");
    let channel_id = Uuid::new_v4();
    let event = fixture.event(channel_id);
    let event_id = event.event_id().to_owned();

    let (mut journal, _) = DeliveryJournal::open(&fixture.state_file).expect("open fresh journal");
    journal.stage(event.clone()).expect("stage member event");
    let revoked = journal
        .revoke_channel(channel_id, "membership-removal-contract-event")
        .expect("durably revoke channel before draining memory");
    assert_eq!(revoked, vec![event_id.clone()]);
    assert_eq!(journal.disposition(&event_id), Some(Disposition::Revoked));

    let duplicate = journal
        .stage(event)
        .expect("dedupe relay replay after revocation");
    assert!(!duplicate.is_new());
    assert_eq!(duplicate.disposition(), Disposition::Revoked);
    drop(journal);

    let (_recovered, recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("reopen revoked journal");
    assert!(recovery.pending().is_empty());
    assert!(recovery.uncertain().is_empty());
}

#[derive(Default)]
struct FakeRelayCheckpoint {
    advanced: Vec<String>,
}

impl FakeRelayCheckpoint {
    fn advance(&mut self, durable_stage: &StageReceipt) {
        self.advanced.push(durable_stage.event_id().to_owned());
    }
}

#[test]
fn relay_checkpoint_advances_only_after_durable_stage() {
    let fixture = JournalFixture::new("checkpoint-after-stage");
    let event = fixture.event(Uuid::new_v4());
    let event_id = event.event_id().to_owned();
    let mut checkpoint = FakeRelayCheckpoint::default();

    let (mut journal, _) = DeliveryJournal::open(&fixture.state_file).expect("open fresh journal");
    let durable_stage = journal.stage(event).expect("stage and sync event");
    drop(journal);

    // Reopening before handing the receipt to the relay adapter independently
    // proves the stage survived process loss. A checkpoint adapter accepts the
    // receipt, never an unjournaled event or bare timestamp.
    let (_recovered, recovery) =
        DeliveryJournal::open(&fixture.state_file).expect("prove stage is durable");
    assert_eq!(ids(recovery.pending()), vec![event_id.clone()]);
    assert!(checkpoint.advanced.is_empty());
    checkpoint.advance(&durable_stage);
    assert_eq!(checkpoint.advanced, vec![event_id]);
}

#[cfg(unix)]
#[test]
fn journal_paths_are_owner_only() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = JournalFixture::new("owner-only");
    let (journal, _) = DeliveryJournal::open(&fixture.state_file).expect("create journal securely");
    drop(journal);

    let parent_mode = fs::metadata(
        fixture
            .state_file
            .parent()
            .expect("journal path has parent"),
    )
    .expect("stat journal parent")
    .permissions()
    .mode()
        & 0o777;
    let file_mode = fs::metadata(&fixture.state_file)
        .expect("stat journal")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(parent_mode, 0o700);
    assert_eq!(file_mode, 0o600);
}
