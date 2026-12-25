//! Server-side validation for live-interaction messages (2.1.0 phase 2:
//! quiz / vote / prediction transport support).
//!
//! The relay is a transport + latest-snapshot cache only. Activity rules,
//! answer judging, scoring and tally visibility belong to the host's
//! local core; this module enforces the *structural* bounds from
//! `fi-protocol` so a buggy or hostile peer cannot make the relay cache
//! or fan out unbounded state, and so host-only fields that are not part
//! of the audience snapshot shape (e.g. `correctOptionId`, which exists
//! only on `InteractionActivityInput`) can never ride through: every
//! frame the relay forwards is re-serialized from the typed protocol
//! structs, which drops unknown fields.

use fi_protocol::{
    InteractionAction, InteractionClientMessage, InteractionHostMessage, InteractionSnapshot,
    INTERACTION_ACTIVITY_ID_MAX_CHARS, INTERACTION_GOAL_MAX_STEP, INTERACTION_NICKNAME_MAX_CHARS,
    INTERACTION_OPTIONS_MAX, INTERACTION_OPTION_ID_MAX_CHARS, INTERACTION_OPTION_LABEL_MAX_CHARS,
    INTERACTION_PARTICIPANTS_MAX, INTERACTION_PROMPT_MAX_CHARS, INTERACTION_PROTOCOL_VERSION,
    INTERACTION_REQUEST_ID_MAX_CHARS, INTERACTION_TEXT_MAX_CHARS, INTERACTION_TITLE_MAX_CHARS,
};
use std::collections::HashSet;

/// Host `rejected.message` is a short localized string, never a payload.
pub const INTERACTION_REJECTED_MESSAGE_MAX_CHARS: usize = 240;
/// Leaderboard in a snapshot is the public top-10 (see protocol docs).
pub const INTERACTION_LEADERBOARD_MAX: usize = 10;

fn chars(s: &str) -> usize {
    s.chars().count()
}

fn bounded_id(s: &str, max: usize) -> bool {
    !s.is_empty() && chars(s) <= max && !s.chars().any(|c| c.is_control())
}

fn bounded_text(s: &str, max: usize) -> bool {
    chars(s) <= max
}

/// Validate an audience -> host interaction message. Identity is NOT
/// taken from the message (there is no participant field in the shape);
/// the relay stamps the credential-bound `clientId` when forwarding.
pub fn validate_client_message(message: &InteractionClientMessage) -> bool {
    match message {
        InteractionClientMessage::Join { nickname } => nickname
            .as_deref()
            .map(|n| bounded_text(n, INTERACTION_NICKNAME_MAX_CHARS))
            .unwrap_or(true),
        InteractionClientMessage::Action {
            activity_id,
            request_id,
            action,
        } => {
            if !bounded_id(activity_id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
                || !bounded_id(request_id, INTERACTION_REQUEST_ID_MAX_CHARS)
            {
                return false;
            }
            match action {
                InteractionAction::Test { note } => note
                    .as_deref()
                    .map(|n| bounded_text(n, INTERACTION_TEXT_MAX_CHARS))
                    .unwrap_or(true),
                InteractionAction::Reaction { .. } | InteractionAction::RaffleEnter => true,
                InteractionAction::Goal { amount } => {
                    *amount >= 1 && *amount <= INTERACTION_GOAL_MAX_STEP
                }
                // Quiz / vote / prediction answers all travel as `choice`;
                // whether the option exists and whether the activity is
                // open is the host core's decision, not the relay's.
                InteractionAction::Choice { option_id } => {
                    bounded_id(option_id, INTERACTION_OPTION_ID_MAX_CHARS)
                }
                InteractionAction::Text { text } => bounded_text(text, INTERACTION_TEXT_MAX_CHARS),
            }
        }
    }
}

/// Validate a host-published audience snapshot before it is cached,
/// broadcast to local clients, or synced to a peer node.
pub fn validate_snapshot(snapshot: &InteractionSnapshot) -> bool {
    if snapshot.protocol_version != INTERACTION_PROTOCOL_VERSION {
        return false;
    }
    if snapshot.participant_count > INTERACTION_PARTICIPANTS_MAX {
        return false;
    }
    if snapshot.goal.target == 0 || snapshot.goal.current > snapshot.goal.target {
        return false;
    }
    if snapshot.leaderboard.len() > INTERACTION_LEADERBOARD_MAX {
        return false;
    }
    let mut leaderboard_ids = HashSet::new();
    for entry in &snapshot.leaderboard {
        if !bounded_id(&entry.participant_id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
            || !leaderboard_ids.insert(entry.participant_id.as_str())
        {
            return false;
        }
        if let Some(nickname) = &entry.nickname {
            if !bounded_text(nickname, INTERACTION_NICKNAME_MAX_CHARS) {
                return false;
            }
        }
    }
    if let Some(activity) = &snapshot.primary_activity {
        if !bounded_id(&activity.id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
            || !bounded_text(&activity.title, INTERACTION_TITLE_MAX_CHARS)
        {
            return false;
        }
        if let Some(prompt) = &activity.prompt {
            if !bounded_text(prompt, INTERACTION_PROMPT_MAX_CHARS) {
                return false;
            }
        }
        if activity.options.len() > INTERACTION_OPTIONS_MAX
            || activity.tallies.len() > INTERACTION_OPTIONS_MAX
        {
            return false;
        }
        let mut option_ids = HashSet::new();
        for option in &activity.options {
            if !bounded_id(&option.id, INTERACTION_OPTION_ID_MAX_CHARS)
                || option.label.is_empty()
                || !bounded_text(&option.label, INTERACTION_OPTION_LABEL_MAX_CHARS)
                || !option_ids.insert(option.id.as_str())
            {
                return false;
            }
        }
        // Tallies must reference real options exactly once. Whether
        // tallies may be shown yet (e.g. before a vote closes or a quiz
        // answer is revealed) is the host core's call: the v1 snapshot
        // shape has no visibility flag for the relay to enforce.
        let mut tally_ids = HashSet::new();
        for tally in &activity.tallies {
            if !option_ids.contains(tally.option_id.as_str())
                || !tally_ids.insert(tally.option_id.as_str())
            {
                return false;
            }
        }
        if let Some(ended_at) = activity.ended_at {
            if ended_at < activity.created_at {
                return false;
            }
        }
    }
    true
}

/// Validate a targeted host -> audience interaction message.
/// `target_client_id` is the credential-bound id the host addressed;
/// a `welcome` must name that same participant (the relay mints the
/// participant identity, the host may not reassign it).
pub fn validate_host_message(message: &InteractionHostMessage, target_client_id: &str) -> bool {
    match message {
        InteractionHostMessage::Welcome {
            participant_id,
            protocol_version,
            snapshot,
        } => {
            *protocol_version == INTERACTION_PROTOCOL_VERSION
                && participant_id == target_client_id
                && validate_snapshot(snapshot)
        }
        InteractionHostMessage::Snapshot { snapshot } => validate_snapshot(snapshot),
        InteractionHostMessage::Rejected {
            request_id,
            activity_id,
            message,
            ..
        } => {
            chars(request_id) <= INTERACTION_REQUEST_ID_MAX_CHARS
                && activity_id
                    .as_deref()
                    .map(|a| chars(a) <= INTERACTION_ACTIVITY_ID_MAX_CHARS)
                    .unwrap_or(true)
                && bounded_text(message, INTERACTION_REJECTED_MESSAGE_MAX_CHARS)
        }
    }
}

/// Snapshot cache acceptance: strictly newer revision wins. Callers
/// clear the cache when the session epoch advances, so a restarted
/// host session (revision counting from 0 again) is not locked out by
/// the previous epoch's higher revision.
pub fn snapshot_is_newer(
    current: Option<&InteractionSnapshot>,
    candidate: &InteractionSnapshot,
) -> bool {
    match current {
        None => true,
        Some(current) => candidate.revision > current.revision,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fi_protocol::{
        InteractionActivityKind, InteractionActivityStatus, InteractionActivityView,
        InteractionOption, InteractionTally,
    };

    fn quiz_snapshot() -> InteractionSnapshot {
        InteractionSnapshot {
            protocol_version: 1,
            revision: 3,
            updated_at: 1_760_000_000_000,
            primary_activity: Some(InteractionActivityView {
                id: "act-1".into(),
                kind: InteractionActivityKind::Quiz,
                status: InteractionActivityStatus::Open,
                title: "猜歌".into(),
                prompt: Some("這是哪一首？".into()),
                options: vec![
                    InteractionOption {
                        id: "a".into(),
                        label: "A".into(),
                    },
                    InteractionOption {
                        id: "b".into(),
                        label: "B".into(),
                    },
                ],
                allow_change: false,
                created_at: 1_760_000_000_000,
                updated_at: 1_760_000_000_100,
                ended_at: None,
                test_count: 0,
                tallies: vec![InteractionTally {
                    option_id: "a".into(),
                    count: 2,
                }],
            }),
            reactions: Default::default(),
            goal: Default::default(),
            leaderboard: Vec::new(),
            participant_count: 2,
        }
    }

    #[test]
    fn valid_quiz_vote_prediction_shapes_pass() {
        assert!(validate_snapshot(&quiz_snapshot()));
        for kind in [
            InteractionActivityKind::Vote,
            InteractionActivityKind::Prediction,
        ] {
            let mut snap = quiz_snapshot();
            snap.primary_activity.as_mut().unwrap().kind = kind;
            assert!(validate_snapshot(&snap));
        }
        let choice = InteractionClientMessage::Action {
            activity_id: "act-1".into(),
            request_id: "r-1".into(),
            action: InteractionAction::Choice {
                option_id: "a".into(),
            },
        };
        assert!(validate_client_message(&choice));
    }

    #[test]
    fn snapshot_bounds_are_enforced() {
        let mut snap = quiz_snapshot();
        snap.protocol_version = 2;
        assert!(!validate_snapshot(&snap));

        let mut snap = quiz_snapshot();
        snap.primary_activity.as_mut().unwrap().options = (0..13)
            .map(|i| InteractionOption {
                id: format!("o{i}"),
                label: "x".into(),
            })
            .collect();
        assert!(!validate_snapshot(&snap), "too many options");

        let mut snap = quiz_snapshot();
        snap.primary_activity.as_mut().unwrap().options[1].id = "a".into();
        assert!(!validate_snapshot(&snap), "duplicate option id");

        let mut snap = quiz_snapshot();
        snap.primary_activity.as_mut().unwrap().tallies[0].option_id = "nope".into();
        assert!(!validate_snapshot(&snap), "tally for unknown option");

        let mut snap = quiz_snapshot();
        snap.participant_count = INTERACTION_PARTICIPANTS_MAX + 1;
        assert!(!validate_snapshot(&snap));

        let mut snap = quiz_snapshot();
        snap.goal.current = snap.goal.target + 1;
        assert!(!validate_snapshot(&snap));
    }

    #[test]
    fn client_message_bounds_are_enforced() {
        let goal_zero = InteractionClientMessage::Action {
            activity_id: "global".into(),
            request_id: "r".into(),
            action: InteractionAction::Goal { amount: 0 },
        };
        assert!(!validate_client_message(&goal_zero));
        let long_text = InteractionClientMessage::Action {
            activity_id: "act-1".into(),
            request_id: "r".into(),
            action: InteractionAction::Text {
                text: "x".repeat(INTERACTION_TEXT_MAX_CHARS + 1),
            },
        };
        assert!(!validate_client_message(&long_text));
        let forged = InteractionClientMessage::Join {
            nickname: Some("n".repeat(INTERACTION_NICKNAME_MAX_CHARS + 1)),
        };
        assert!(!validate_client_message(&forged));
    }

    #[test]
    fn host_only_fields_never_survive_typed_reserialization() {
        // If a host mistakenly puts the correct answer (or any other
        // host-only field) into a snapshot, the typed shape drops it
        // before the relay caches or forwards anything.
        let wire = r#"{"protocolVersion":1,"revision":1,"updatedAt":1,
            "primaryActivity":{"id":"act-1","kind":"quiz","status":"open",
            "title":"t","options":[{"id":"a","label":"A"}],
            "allowChange":false,"createdAt":1,"updatedAt":1,"testCount":0,
            "tallies":[],"correctOptionId":"a"},
            "participantCount":1,"hostSecret":"nope"}"#;
        let snapshot: InteractionSnapshot = serde_json::from_str(wire).unwrap();
        assert!(validate_snapshot(&snapshot));
        let forwarded = serde_json::to_string(&snapshot).unwrap();
        assert!(!forwarded.contains("correctOptionId"));
        assert!(!forwarded.contains("hostSecret"));
    }

    #[test]
    fn welcome_must_name_the_addressed_participant() {
        let welcome = InteractionHostMessage::Welcome {
            participant_id: "someone-else".into(),
            protocol_version: 1,
            snapshot: InteractionSnapshot::empty(),
        };
        assert!(!validate_host_message(&welcome, "client-1"));
        let welcome = InteractionHostMessage::Welcome {
            participant_id: "client-1".into(),
            protocol_version: 1,
            snapshot: InteractionSnapshot::empty(),
        };
        assert!(validate_host_message(&welcome, "client-1"));
    }
}
