//! Server-side validation for live-interaction messages (2.1.0 phases 2+3:
//! quiz / vote / prediction, word cloud / Q&A / raffle transport support).
//!
//! The relay is a transport + latest-snapshot cache only. Activity rules,
//! answer judging, scoring and tally visibility belong to the host's
//! local core; this module enforces the *structural* bounds from
//! `fi-protocol` so a buggy or hostile peer cannot make the relay cache
//! or fan out unbounded state. As defense in depth the relay also
//! re-applies the audience-view filter (`sanitize_snapshot`) before
//! caching or forwarding: host-only quiz configuration and
//! not-yet-revealed answers/tallies are stripped even if a host
//! mistakenly publishes the full view, and broadcast snapshots never
//! carry per-participant `viewer` state. Every forwarded frame is
//! re-serialized from the typed protocol structs, which also drops
//! unknown fields.

use fi_protocol::{
    InteractionAction, InteractionActivityKind, InteractionActivityStatus,
    InteractionClientMessage, InteractionHostMessage, InteractionSnapshot, QaQuestionStatus,
    INTERACTION_ACCEPTED_ANSWERS_MAX, INTERACTION_ACTIVITY_ID_MAX_CHARS,
    INTERACTION_DURATION_SECS_MAX, INTERACTION_DURATION_SECS_MIN, INTERACTION_ENTRY_ID_MAX_CHARS,
    INTERACTION_GOAL_MAX_STEP, INTERACTION_NICKNAME_MAX_CHARS, INTERACTION_OPTIONS_MAX,
    INTERACTION_OPTION_ID_MAX_CHARS, INTERACTION_OPTION_LABEL_MAX_CHARS,
    INTERACTION_PARTICIPANTS_MAX, INTERACTION_PROMPT_MAX_CHARS, INTERACTION_PROTOCOL_VERSION,
    INTERACTION_QUEUE_MAX,
    INTERACTION_QA_AUDIENCE_QUESTIONS_MAX, INTERACTION_QA_QUESTIONS_MAX,
    INTERACTION_QA_TEXT_MAX_CHARS, INTERACTION_QUIZ_QUESTIONS_MAX, INTERACTION_RAFFLE_EXCLUDED_MAX,
    INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX, INTERACTION_RAFFLE_WINNERS_TOTAL_MAX,
    INTERACTION_REQUEST_ID_MAX_CHARS, INTERACTION_TEXT_MAX_CHARS, INTERACTION_TITLE_MAX_CHARS,
    INTERACTION_WORD_CLOUD_AUDIENCE_ENTRIES_MAX, INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX,
    INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS,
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

/// Entry ids (Q&A question ids, word-cloud submission ids) mirror the
/// host core's `validate_entry_id`: trimmed, non-empty, within
/// `INTERACTION_ENTRY_ID_MAX_CHARS`, no whitespace or control chars.
fn bounded_entry_id(s: &str) -> bool {
    let id = s.trim();
    !id.is_empty()
        && chars(id) <= INTERACTION_ENTRY_ID_MAX_CHARS
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Audience free text (word cloud / Q&A) mirrors the host core's
/// `validate_audience_text` structural rules: non-empty after trim,
/// within the module limit, no non-whitespace control characters.
fn bounded_audience_text(s: &str, max: usize) -> bool {
    !s.trim().is_empty()
        && chars(s) <= max
        && !s.chars().any(|c| c.is_control() && !c.is_whitespace())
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
                InteractionAction::MultiChoice { option_ids } => {
                    !option_ids.is_empty()
                        && option_ids.len() <= INTERACTION_OPTIONS_MAX
                        && option_ids
                            .iter()
                            .all(|id| bounded_id(id, INTERACTION_OPTION_ID_MAX_CHARS))
                        && option_ids.iter().collect::<HashSet<_>>().len() == option_ids.len()
                }
                InteractionAction::Text { text } => {
                    !text.trim().is_empty() && bounded_text(text, INTERACTION_TEXT_MAX_CHARS)
                }
                // Phase 3: word cloud / Q&A text uses the module limits
                // from fi-protocol (not the generic text limit); like /
                // report carry an entry id with the core's id rules.
                // Whether the activity is open, the question is public,
                // or the participant is blocked is the host core's call.
                InteractionAction::WordCloudSubmit { text } => {
                    bounded_audience_text(text, INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS)
                }
                InteractionAction::QaAsk { text } => {
                    bounded_audience_text(text, INTERACTION_QA_TEXT_MAX_CHARS)
                }
                InteractionAction::QaLike { question_id }
                | InteractionAction::QaReport { question_id } => bounded_entry_id(question_id),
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
    if snapshot
        .goal
        .title
        .as_deref()
        .map(|t| !bounded_text(t, INTERACTION_TITLE_MAX_CHARS))
        .unwrap_or(false)
        || snapshot
            .goal
            .description
            .as_deref()
            .map(|d| !bounded_text(d, INTERACTION_PROMPT_MAX_CHARS))
            .unwrap_or(false)
    {
        return false;
    }
    // The host queue is planning state the relay never forwards
    // (`sanitize_snapshot` clears it); bound it structurally so a
    // hostile host cannot smuggle an unbounded list into validation.
    if snapshot.queued_activities.len() > INTERACTION_QUEUE_MAX
        || snapshot.queued_activities.iter().any(|a| {
            !bounded_id(&a.id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
                || !bounded_text(&a.title, INTERACTION_TITLE_MAX_CHARS)
        })
    {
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
    if snapshot.blocked_participant_ids.len() > INTERACTION_PARTICIPANTS_MAX
        || snapshot
            .blocked_participant_ids
            .iter()
            .any(|id| !bounded_id(id, INTERACTION_ACTIVITY_ID_MAX_CHARS))
    {
        return false;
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
        if activity.questions.len() > INTERACTION_QUIZ_QUESTIONS_MAX
            || activity.accepted_answers.len() > INTERACTION_ACCEPTED_ANSWERS_MAX
            || activity
                .accepted_answers
                .iter()
                .any(|a| !bounded_text(a, INTERACTION_TEXT_MAX_CHARS))
            || (activity.duration_secs != 0
                && !(INTERACTION_DURATION_SECS_MIN..=INTERACTION_DURATION_SECS_MAX)
                    .contains(&activity.duration_secs))
            || activity.submitted_count > INTERACTION_PARTICIPANTS_MAX as u64
            || activity
                .correct_count
                .map(|c| c > INTERACTION_PARTICIPANTS_MAX as u64)
                .unwrap_or(false)
        {
            return false;
        }
        if let Some(correct) = &activity.correct_option_id {
            if !bounded_id(correct, INTERACTION_OPTION_ID_MAX_CHARS) {
                return false;
            }
        }
        if activity
            .correct_text
            .as_deref()
            .map(|t| !bounded_text(t, INTERACTION_PROMPT_MAX_CHARS))
            .unwrap_or(false)
            || activity
                .singer
                .as_deref()
                .map(|t| !bounded_text(t, INTERACTION_OPTION_LABEL_MAX_CHARS))
                .unwrap_or(false)
            || activity
                .song_title
                .as_deref()
                .map(|t| !bounded_text(t, INTERACTION_TITLE_MAX_CHARS))
                .unwrap_or(false)
        {
            return false;
        }
        match (activity.question_index, activity.total_questions) {
            (Some(index), Some(total)) => {
                if total == 0 || total > INTERACTION_QUIZ_QUESTIONS_MAX || index >= total {
                    return false;
                }
            }
            (None, None) => {}
            _ => return false,
        }
        // Tallies must reference real options exactly once. Visibility
        // (hidden vote results, pre-reveal quiz/prediction tallies) is
        // stripped by `sanitize_snapshot`, mirroring the host core's
        // audience filter.
        let mut tally_ids = HashSet::new();
        for tally in &activity.tallies {
            if !option_ids.contains(tally.option_id.as_str())
                || !tally_ids.insert(tally.option_id.as_str())
            {
                return false;
            }
        }
        // Phase 3 structural bounds. The honest host sends the audience
        // view (entries capped at 50, approved Q&A capped at 20,
        // entrants/excluded already cleared), so these maxima are the
        // host-side structural limits; `sanitize_snapshot` then applies
        // the audience caps exactly like the core filter. Anything
        // beyond them is rejected whole and never replaces the cached
        // valid snapshot.
        if activity.word_cloud_entries.len() > INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX
            || activity.word_cloud_submissions.len() > INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX
            || activity.qa_questions.len() > INTERACTION_QA_QUESTIONS_MAX
            || activity.raffle_entrants.len() > INTERACTION_PARTICIPANTS_MAX
            || activity.excluded_participant_ids.len() > INTERACTION_RAFFLE_EXCLUDED_MAX
            || activity.winners.len() > INTERACTION_RAFFLE_WINNERS_TOTAL_MAX
            || activity.winner_count > INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX
            || activity.entrant_count > INTERACTION_PARTICIPANTS_MAX as u64
        {
            return false;
        }
        for entry in &activity.word_cloud_entries {
            if entry.text.trim().is_empty()
                || !bounded_text(&entry.text, INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS)
                || entry.count == 0
                || entry.count > INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX as u64
            {
                return false;
            }
        }
        for sub in &activity.word_cloud_submissions {
            if !bounded_entry_id(&sub.id)
                || sub.text.trim().is_empty()
                || !bounded_text(&sub.text, INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS)
                || !bounded_id(&sub.participant_id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
                || sub
                    .nickname
                    .as_deref()
                    .map(|n| !bounded_text(n, INTERACTION_NICKNAME_MAX_CHARS))
                    .unwrap_or(false)
            {
                return false;
            }
        }
        let mut qa_ids = HashSet::new();
        for q in &activity.qa_questions {
            if !bounded_entry_id(&q.id)
                || !qa_ids.insert(q.id.as_str())
                || q.text.trim().is_empty()
                || !bounded_text(&q.text, INTERACTION_QA_TEXT_MAX_CHARS)
                || q.participant_id
                    .as_deref()
                    .map(|p| !bounded_id(p, INTERACTION_ACTIVITY_ID_MAX_CHARS))
                    .unwrap_or(false)
                || q.nickname
                    .as_deref()
                    .map(|n| !bounded_text(n, INTERACTION_NICKNAME_MAX_CHARS))
                    .unwrap_or(false)
                || q.like_count > INTERACTION_PARTICIPANTS_MAX as u64
                || q.report_count > INTERACTION_PARTICIPANTS_MAX as u64
                || q.reports.len() > INTERACTION_PARTICIPANTS_MAX
                || q.reports
                    .iter()
                    .any(|r| !bounded_id(&r.participant_id, INTERACTION_ACTIVITY_ID_MAX_CHARS))
            {
                return false;
            }
        }
        for winner in &activity.winners {
            if winner.display_name.trim().is_empty()
                || !bounded_text(&winner.display_name, INTERACTION_NICKNAME_MAX_CHARS)
                || winner
                    .participant_id
                    .as_deref()
                    .map(|p| !bounded_id(p, INTERACTION_ACTIVITY_ID_MAX_CHARS))
                    .unwrap_or(false)
            {
                return false;
            }
        }
        for entrant in &activity.raffle_entrants {
            if !bounded_id(&entrant.participant_id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
                || entrant
                    .nickname
                    .as_deref()
                    .map(|n| !bounded_text(n, INTERACTION_NICKNAME_MAX_CHARS))
                    .unwrap_or(false)
            {
                return false;
            }
        }
        if activity
            .excluded_participant_ids
            .iter()
            .any(|id| !bounded_id(id, INTERACTION_ACTIVITY_ID_MAX_CHARS))
        {
            return false;
        }
        if let Some(ended_at) = activity.ended_at {
            if ended_at < activity.created_at {
                return false;
            }
        }
    }
    if let Some(viewer) = &snapshot.viewer {
        if !bounded_id(&viewer.participant_id, INTERACTION_ACTIVITY_ID_MAX_CHARS)
            || viewer.option_ids.len() > INTERACTION_OPTIONS_MAX
            || viewer
                .option_ids
                .iter()
                .any(|id| !bounded_id(id, INTERACTION_OPTION_ID_MAX_CHARS))
            || viewer
                .option_id
                .as_deref()
                .map(|id| !bounded_id(id, INTERACTION_OPTION_ID_MAX_CHARS))
                .unwrap_or(false)
            || viewer.asked_question_ids.len() > INTERACTION_QA_QUESTIONS_MAX
            || viewer.liked_question_ids.len() > INTERACTION_QA_QUESTIONS_MAX
            || viewer.reported_question_ids.len() > INTERACTION_QA_QUESTIONS_MAX
            || viewer
                .asked_question_ids
                .iter()
                .chain(viewer.liked_question_ids.iter())
                .chain(viewer.reported_question_ids.iter())
                .any(|id| !bounded_entry_id(id))
            || viewer.text_submission_count > INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX as u64
        {
            return false;
        }
    }
    true
}

/// Re-apply the audience-view filter before a snapshot is cached,
/// broadcast, synced to a peer, or delivered targeted. Mirrors
/// `audience_filter` in the host core: quiz configuration and
/// not-yet-revealed answers/tallies never leave through the relay,
/// hidden vote results stay hidden, broadcast snapshots carry no
/// per-participant state, blocked ids are always cleared, and phase-3
/// host-only data (raw word submissions, unapproved Q&A, report data,
/// raffle entrants/excluded ids, winner participant ids) never leaves.
/// `target_participant` is the addressed client for targeted frames;
/// a `viewer` naming anyone else is stripped rather than delivered to
/// the wrong participant, while the target's own viewer (including its
/// `blocked` flag) is preserved.
pub fn sanitize_snapshot(snapshot: &mut InteractionSnapshot, target_participant: Option<&str>) {
    match target_participant {
        None => snapshot.viewer = None,
        Some(target) => {
            if snapshot
                .viewer
                .as_ref()
                .map(|v| v.participant_id != target)
                .unwrap_or(false)
            {
                snapshot.viewer = None;
            }
        }
    }
    // Blocked ids are host-only moderation state in every view
    // (mirrors `audience_snapshot` in the core, which targeted
    // snapshots inherit before their own viewer is attached).
    snapshot.blocked_participant_ids.clear();
    // The pre-built next-question queue (incl. queued answers) is
    // host-only planning state and never leaves through the relay.
    snapshot.queued_activities.clear();
    if let Some(activity) = &mut snapshot.primary_activity {
        // Full quiz configuration is host-only in every view the relay
        // may carry.
        activity.questions.clear();
        // Phase-3 host-only fields are cleared unconditionally so a
        // buggy/mistaken host publishing the full view (or a hostile
        // host smuggling them onto another activity kind) cannot leak
        // them through cache, broadcast, peer sync or targeted frames.
        activity.word_cloud_submissions.clear();
        activity.raffle_entrants.clear();
        activity.excluded_participant_ids.clear();
        for winner in activity.winners.iter_mut() {
            winner.participant_id = None;
        }
        let revealed = activity.revealed_at.is_some();
        match activity.kind {
            InteractionActivityKind::Quiz => {
                activity.qa_questions.clear();
                activity.word_cloud_entries.clear();
                activity.winners.clear();
                if !revealed {
                    activity.tallies.clear();
                    activity.correct_count = None;
                    activity.correct_option_id = None;
                    activity.correct_text = None;
                    activity.accepted_answers.clear();
                    activity.song_title = None;
                }
            }
            InteractionActivityKind::Vote => {
                activity.qa_questions.clear();
                activity.word_cloud_entries.clear();
                activity.winners.clear();
                activity.accepted_answers.clear();
                activity.correct_option_id = None;
                activity.correct_text = None;
                activity.song_title = None;
                if !(activity.show_live_results
                    || activity.status == InteractionActivityStatus::Ended)
                {
                    activity.tallies.clear();
                    activity.submitted_count = 0;
                }
            }
            InteractionActivityKind::Prediction => {
                activity.qa_questions.clear();
                activity.word_cloud_entries.clear();
                activity.winners.clear();
                activity.accepted_answers.clear();
                activity.correct_text = None;
                activity.song_title = None;
                if !revealed {
                    activity.tallies.clear();
                    activity.correct_count = None;
                    activity.correct_option_id = None;
                }
            }
            InteractionActivityKind::WordCloud => {
                activity.qa_questions.clear();
                activity.winners.clear();
                activity.accepted_answers.clear();
                activity.correct_option_id = None;
                activity.correct_text = None;
                activity.song_title = None;
                // Mirror the core: public submitted count is the
                // approved total, entries capped for the audience.
                activity.submitted_count = activity
                    .word_cloud_entries
                    .iter()
                    .map(|e| e.count)
                    .sum::<u64>();
                activity
                    .word_cloud_entries
                    .truncate(INTERACTION_WORD_CLOUD_AUDIENCE_ENTRIES_MAX);
            }
            InteractionActivityKind::Qa => {
                activity.word_cloud_entries.clear();
                activity.winners.clear();
                activity.accepted_answers.clear();
                activity.correct_option_id = None;
                activity.correct_text = None;
                activity.song_title = None;
                // Mirror the core: only approved questions, stripped of
                // author/report data, pinned first then newest first.
                let approved_total = activity
                    .qa_questions
                    .iter()
                    .filter(|q| q.status == QaQuestionStatus::Approved)
                    .count() as u64;
                activity.submitted_count = approved_total;
                let mut approved: Vec<_> = activity
                    .qa_questions
                    .drain(..)
                    .filter(|q| q.status == QaQuestionStatus::Approved)
                    .map(|mut q| {
                        q.participant_id = None;
                        q.nickname = None;
                        q.reports.clear();
                        q.report_count = 0;
                        q
                    })
                    .collect();
                approved.sort_by(|a, b| {
                    b.pinned
                        .cmp(&a.pinned)
                        .then_with(|| b.created_at.cmp(&a.created_at))
                        .then_with(|| a.id.cmp(&b.id))
                });
                approved.truncate(INTERACTION_QA_AUDIENCE_QUESTIONS_MAX);
                activity.qa_questions = approved;
            }
            InteractionActivityKind::Raffle => {
                activity.qa_questions.clear();
                activity.word_cloud_entries.clear();
                activity.accepted_answers.clear();
                activity.correct_option_id = None;
                activity.correct_text = None;
                activity.song_title = None;
                // Entrants/excluded already cleared above; winners keep
                // only their public display name (participantId stripped).
            }
            _ => {
                activity.qa_questions.clear();
                activity.word_cloud_entries.clear();
                activity.winners.clear();
                activity.accepted_answers.clear();
                activity.correct_option_id = None;
                activity.correct_text = None;
                activity.song_title = None;
            }
        }
    }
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
    use fi_protocol::{InteractionActivityKind, InteractionOption};

    fn quiz_snapshot() -> InteractionSnapshot {
        serde_json::from_value(serde_json::json!({
            "protocolVersion": 1,
            "revision": 3,
            "updatedAt": 1760000000000u64,
            "primaryActivity": {
                "id": "act-1",
                "kind": "quiz",
                "status": "open",
                "title": "猜歌",
                "prompt": "這是哪一首？",
                "options": [
                    {"id": "a", "label": "A"},
                    {"id": "b", "label": "B"}
                ],
                "allowChange": false,
                "createdAt": 1760000000000u64,
                "updatedAt": 1760000000100u64,
                "testCount": 0,
                "tallies": [{"optionId": "a", "count": 2}],
                "submittedCount": 2
            },
            "participantCount": 2
        }))
        .unwrap()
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
    fn host_only_fields_are_sanitized_before_forwarding() {
        // If a host mistakenly publishes the full view, the relay
        // strips unrevealed answers / host-only configuration and any
        // per-participant state before caching or forwarding; unknown
        // fields drop out via typed re-serialization.
        let wire = r#"{"protocolVersion":1,"revision":1,"updatedAt":1,
            "primaryActivity":{"id":"act-1","kind":"quiz","status":"open",
            "title":"t","options":[{"id":"a","label":"A"}],
            "allowChange":false,"createdAt":1,"updatedAt":1,"testCount":0,
            "tallies":[{"optionId":"a","count":3}],"correctOptionId":"a",
            "acceptedAnswers":["a"],"songTitle":"secret",
            "questions":[{"questionType":"single","prompt":"q",
              "options":[{"id":"a","label":"A"}],"correctOptionId":"a"}]},
            "participantCount":1,"hostSecret":"nope",
            "viewer":{"participantId":"p1","submitted":true}}"#;
        let mut snapshot: InteractionSnapshot = serde_json::from_str(wire).unwrap();
        assert!(validate_snapshot(&snapshot));
        sanitize_snapshot(&mut snapshot, None);
        let forwarded = serde_json::to_string(&snapshot).unwrap();
        assert!(!forwarded.contains("correctOptionId"), "{forwarded}");
        assert!(forwarded.contains(r#""acceptedAnswers":[]"#), "{forwarded}");
        assert!(!forwarded.contains("songTitle"), "{forwarded}");
        assert!(!forwarded.contains("questions"), "{forwarded}");
        assert!(!forwarded.contains("viewer"), "{forwarded}");
        assert!(!forwarded.contains("hostSecret"), "{forwarded}");
        assert!(
            snapshot.primary_activity.unwrap().tallies.is_empty(),
            "pre-reveal tallies stripped"
        );
    }

    #[test]
    fn hidden_vote_results_are_sanitized_until_ended() {
        let mut snap = quiz_snapshot();
        let activity = snap.primary_activity.as_mut().unwrap();
        activity.kind = InteractionActivityKind::Vote;
        activity.show_live_results = false;
        sanitize_snapshot(&mut snap, None);
        let activity = snap.primary_activity.as_ref().unwrap();
        assert!(activity.tallies.is_empty());
        assert_eq!(activity.submitted_count, 0);

        let mut snap = quiz_snapshot();
        let activity = snap.primary_activity.as_mut().unwrap();
        activity.kind = InteractionActivityKind::Vote;
        activity.status = fi_protocol::InteractionActivityStatus::Ended;
        sanitize_snapshot(&mut snap, None);
        assert_eq!(snap.primary_activity.unwrap().tallies.len(), 1);
    }

    #[test]
    fn multi_choice_bounds_are_enforced() {
        let ok = InteractionClientMessage::Action {
            activity_id: "vote-1".into(),
            request_id: "r".into(),
            action: InteractionAction::MultiChoice {
                option_ids: vec!["a".into(), "b".into()],
            },
        };
        assert!(validate_client_message(&ok));
        let dup = InteractionClientMessage::Action {
            activity_id: "vote-1".into(),
            request_id: "r".into(),
            action: InteractionAction::MultiChoice {
                option_ids: vec!["a".into(), "a".into()],
            },
        };
        assert!(!validate_client_message(&dup));
    }

    fn phase3_snap(kind: InteractionActivityKind) -> InteractionSnapshot {
        let mut snap = quiz_snapshot();
        snap.primary_activity.as_mut().unwrap().kind = kind;
        snap
    }

    fn action(msg_action: InteractionAction) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: "act-1".into(),
            request_id: "r-1".into(),
            action: msg_action,
        }
    }

    #[test]
    fn phase3_client_actions_are_validated() {
        assert!(validate_client_message(&action(
            InteractionAction::WordCloudSubmit {
                text: "喜歡".into()
            }
        )));
        assert!(validate_client_message(&action(InteractionAction::QaAsk {
            text: "x".repeat(INTERACTION_QA_TEXT_MAX_CHARS),
        })));
        assert!(validate_client_message(&action(
            InteractionAction::QaLike {
                question_id: "q12".into(),
            }
        )));
        assert!(validate_client_message(&action(
            InteractionAction::QaReport {
                question_id: "q12".into(),
            }
        )));
        assert!(validate_client_message(&action(
            InteractionAction::RaffleEnter
        )));

        // Empty / whitespace-only / oversized / control text rejected.
        for bad in [
            InteractionAction::WordCloudSubmit { text: "   ".into() },
            InteractionAction::WordCloudSubmit {
                text: "x".repeat(INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS + 1),
            },
            InteractionAction::WordCloudSubmit {
                text: "a\u{0001}b".into(),
            },
            InteractionAction::QaAsk {
                text: String::new(),
            },
            InteractionAction::QaAsk {
                text: "x".repeat(INTERACTION_QA_TEXT_MAX_CHARS + 1),
            },
        ] {
            assert!(
                !validate_client_message(&action(bad)),
                "must reject invalid text action"
            );
        }
        // Entry ids: empty, whitespace, control and oversized rejected.
        for bad_id in [
            "",
            "a b",
            "a\u{0001}b",
            &"x".repeat(INTERACTION_ENTRY_ID_MAX_CHARS + 1),
        ] {
            assert!(!validate_client_message(&action(
                InteractionAction::QaLike {
                    question_id: bad_id.into(),
                }
            )));
            assert!(!validate_client_message(&action(
                InteractionAction::QaReport {
                    question_id: bad_id.into(),
                }
            )));
        }
    }

    #[test]
    fn phase3_snapshot_bounds_are_enforced() {
        // Word-cloud entry text too long / zero count.
        let mut snap = phase3_snap(InteractionActivityKind::WordCloud);
        snap.primary_activity.as_mut().unwrap().word_cloud_entries =
            vec![fi_protocol::WordCloudEntryView {
                text: "x".repeat(INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS + 1),
                count: 1,
            }];
        assert!(!validate_snapshot(&snap), "oversized word entry");
        snap.primary_activity.as_mut().unwrap().word_cloud_entries[0].text = "ok".into();
        snap.primary_activity.as_mut().unwrap().word_cloud_entries[0].count = 0;
        assert!(!validate_snapshot(&snap), "zero-count word entry");

        // Duplicate Q&A id.
        let qa = |id: &str| fi_protocol::QaQuestionView {
            id: id.into(),
            text: "問題".into(),
            participant_id: None,
            nickname: None,
            status: fi_protocol::QaQuestionStatus::Approved,
            pinned: false,
            answered: false,
            like_count: 0,
            report_count: 0,
            reports: Vec::new(),
            created_at: 1,
        };
        let mut snap = phase3_snap(InteractionActivityKind::Qa);
        snap.primary_activity.as_mut().unwrap().qa_questions = vec![qa("q1"), qa("q1")];
        assert!(!validate_snapshot(&snap), "duplicate qa id");
        snap.primary_activity.as_mut().unwrap().qa_questions.pop();
        snap.primary_activity.as_mut().unwrap().qa_questions[0].text =
            "x".repeat(INTERACTION_QA_TEXT_MAX_CHARS + 1);
        assert!(!validate_snapshot(&snap), "oversized qa text");

        // Raffle winners / excluded over the protocol maxima.
        let mut snap = phase3_snap(InteractionActivityKind::Raffle);
        snap.primary_activity.as_mut().unwrap().winners = (0..INTERACTION_RAFFLE_WINNERS_TOTAL_MAX
            + 1)
            .map(|_| fi_protocol::RaffleWinnerView {
                participant_id: None,
                display_name: "W".into(),
            })
            .collect();
        assert!(!validate_snapshot(&snap), "too many winners");
        let mut snap = phase3_snap(InteractionActivityKind::Raffle);
        snap.primary_activity
            .as_mut()
            .unwrap()
            .excluded_participant_ids = (0..INTERACTION_RAFFLE_EXCLUDED_MAX + 1)
            .map(|i| format!("p{i}"))
            .collect();
        assert!(!validate_snapshot(&snap), "too many excluded");

        // Blocked ids and viewer entry ids are bounded too.
        let mut snap = phase3_snap(InteractionActivityKind::WordCloud);
        snap.blocked_participant_ids = vec!["x".repeat(INTERACTION_ACTIVITY_ID_MAX_CHARS + 1)];
        assert!(!validate_snapshot(&snap), "oversized blocked id");
        let mut snap = quiz_snapshot();
        snap.viewer = Some(fi_protocol::InteractionViewerState {
            participant_id: "p1".into(),
            submitted: false,
            option_id: None,
            option_ids: Vec::new(),
            text_submitted: false,
            correct: None,
            points_earned: 0,
            text_submission_count: 0,
            asked_question_ids: vec!["a b".into()],
            liked_question_ids: Vec::new(),
            reported_question_ids: Vec::new(),
            raffle_entered: false,
            raffle_won: false,
            blocked: false,
        });
        assert!(!validate_snapshot(&snap), "invalid viewer asked id");
    }

    #[test]
    fn sanitize_word_cloud_strips_pending_and_recomputes_count() {
        let mut snap = phase3_snap(InteractionActivityKind::WordCloud);
        snap.blocked_participant_ids = vec!["p-blocked-secret".into()];
        let activity = snap.primary_activity.as_mut().unwrap();
        activity.word_cloud_entries = vec![
            fi_protocol::WordCloudEntryView {
                text: "喜歡".into(),
                count: 2,
            },
            fi_protocol::WordCloudEntryView {
                text: "開心".into(),
                count: 1,
            },
        ];
        activity.word_cloud_submissions = vec![
            fi_protocol::WordCloudSubmissionView {
                id: "w1".into(),
                text: "PENDINGSECRET".into(),
                participant_id: "p-author-secret".into(),
                nickname: Some("作者暱稱".into()),
                status: fi_protocol::WordCloudSubmissionStatus::Pending,
                created_at: 1,
            },
            fi_protocol::WordCloudSubmissionView {
                id: "w2".into(),
                text: "HIDDENSECRET".into(),
                participant_id: "p-author-secret".into(),
                nickname: None,
                status: fi_protocol::WordCloudSubmissionStatus::Hidden,
                created_at: 2,
            },
        ];
        activity.submitted_count = 99;
        assert!(validate_snapshot(&snap));
        sanitize_snapshot(&mut snap, None);
        let forwarded = serde_json::to_string(&snap).unwrap();
        for secret in [
            "PENDINGSECRET",
            "HIDDENSECRET",
            "p-author-secret",
            "p-blocked-secret",
        ] {
            assert!(!forwarded.contains(secret), "leaked {secret}: {forwarded}");
        }
        assert!(forwarded.contains("喜歡"), "{forwarded}");
        assert!(snap.blocked_participant_ids.is_empty());
        let activity = snap.primary_activity.as_ref().unwrap();
        assert!(activity.word_cloud_submissions.is_empty());
        assert_eq!(activity.word_cloud_entries.len(), 2);
        assert_eq!(activity.submitted_count, 3, "approved total, not raw total");

        // Audience cap: 60 approved entries validate structurally but
        // sanitize truncates to the audience maximum while keeping the
        // approved total as the public count (mirrors the core).
        snap.primary_activity.as_mut().unwrap().word_cloud_entries = (0..60)
            .map(|i| fi_protocol::WordCloudEntryView {
                text: format!("w{i}"),
                count: 1,
            })
            .collect();
        sanitize_snapshot(&mut snap, None);
        let activity = snap.primary_activity.as_ref().unwrap();
        assert_eq!(
            activity.word_cloud_entries.len(),
            INTERACTION_WORD_CLOUD_AUDIENCE_ENTRIES_MAX
        );
        assert_eq!(activity.submitted_count, 60);
    }

    #[test]
    fn sanitize_qa_keeps_only_approved_stripped() {
        let mut snap = phase3_snap(InteractionActivityKind::Qa);
        let qa = |id: &str,
                  text: &str,
                  status: fi_protocol::QaQuestionStatus,
                  pinned: bool,
                  created_at: u64| fi_protocol::QaQuestionView {
            id: id.into(),
            text: text.into(),
            participant_id: Some("p-author-secret".into()),
            nickname: Some("作者暱稱secret".into()),
            status,
            pinned,
            answered: false,
            like_count: 2,
            report_count: 1,
            reports: vec![fi_protocol::QaReportView {
                participant_id: "p-reporter-secret".into(),
                created_at: 3,
            }],
            created_at,
        };
        snap.primary_activity.as_mut().unwrap().qa_questions = vec![
            qa(
                "q1",
                "公開問題",
                fi_protocol::QaQuestionStatus::Approved,
                false,
                100,
            ),
            qa(
                "q2",
                "PENDINGSECRET",
                fi_protocol::QaQuestionStatus::Pending,
                false,
                200,
            ),
            qa(
                "q3",
                "HIDDENSECRET",
                fi_protocol::QaQuestionStatus::Hidden,
                false,
                300,
            ),
            qa(
                "q4",
                "置頂問題",
                fi_protocol::QaQuestionStatus::Approved,
                true,
                50,
            ),
        ];
        assert!(validate_snapshot(&snap));
        sanitize_snapshot(&mut snap, None);
        let forwarded = serde_json::to_string(&snap).unwrap();
        for secret in [
            "PENDINGSECRET",
            "HIDDENSECRET",
            "p-author-secret",
            "作者暱稱secret",
            "p-reporter-secret",
            "reportCount",
        ] {
            assert!(!forwarded.contains(secret), "leaked {secret}: {forwarded}");
        }
        assert!(forwarded.contains("公開問題"), "{forwarded}");
        assert!(forwarded.contains("置頂問題"), "{forwarded}");
        let activity = snap.primary_activity.as_ref().unwrap();
        assert_eq!(activity.submitted_count, 2);
        assert_eq!(activity.qa_questions.len(), 2);
        assert_eq!(activity.qa_questions[0].id, "q4", "pinned first");
        assert_eq!(activity.qa_questions[1].id, "q1");
        for q in &activity.qa_questions {
            assert!(q.participant_id.is_none() && q.nickname.is_none());
            assert!(q.reports.is_empty() && q.report_count == 0);
            assert_eq!(q.like_count, 2, "public like count preserved");
        }
    }

    #[test]
    fn sanitize_raffle_strips_entrants_excluded_and_winner_ids() {
        let mut snap = phase3_snap(InteractionActivityKind::Raffle);
        snap.blocked_participant_ids = vec!["p-blocked-secret".into()];
        let activity = snap.primary_activity.as_mut().unwrap();
        activity.raffle_entrants = vec![fi_protocol::RaffleEntrantView {
            participant_id: "p-entrant-secret".into(),
            nickname: Some("參加者暱稱".into()),
            excluded: false,
        }];
        activity.excluded_participant_ids = vec!["p-excluded-secret".into()];
        activity.winners = vec![fi_protocol::RaffleWinnerView {
            participant_id: Some("p-winner-secret".into()),
            display_name: "WinnerName".into(),
        }];
        activity.winner_count = 1;
        activity.entrant_count = 5;
        assert!(validate_snapshot(&snap));
        sanitize_snapshot(&mut snap, None);
        let forwarded = serde_json::to_string(&snap).unwrap();
        for secret in [
            "p-entrant-secret",
            "參加者暱稱",
            "p-excluded-secret",
            "p-winner-secret",
            "p-blocked-secret",
        ] {
            assert!(!forwarded.contains(secret), "leaked {secret}: {forwarded}");
        }
        assert!(forwarded.contains("WinnerName"), "{forwarded}");
        let activity = snap.primary_activity.as_ref().unwrap();
        assert!(activity.raffle_entrants.is_empty());
        assert!(activity.excluded_participant_ids.is_empty());
        assert_eq!(activity.winners.len(), 1);
        assert!(activity.winners[0].participant_id.is_none());
        assert_eq!(activity.winners[0].display_name, "WinnerName");
        assert_eq!(activity.entrant_count, 5, "public entrant count preserved");
    }

    #[test]
    fn sanitize_targeted_keeps_only_own_viewer() {
        let make = || {
            let mut snap = phase3_snap(InteractionActivityKind::Qa);
            snap.blocked_participant_ids = vec!["p-other".into()];
            snap.viewer = Some(fi_protocol::InteractionViewerState {
                participant_id: "p1".into(),
                submitted: true,
                option_id: None,
                option_ids: Vec::new(),
                text_submitted: true,
                correct: None,
                points_earned: 0,
                text_submission_count: 1,
                asked_question_ids: vec!["q1".into()],
                liked_question_ids: vec!["q2".into()],
                reported_question_ids: Vec::new(),
                raffle_entered: false,
                raffle_won: false,
                blocked: true,
            });
            snap
        };
        // Own targeted frame: viewer (incl. own blocked flag) preserved,
        // host blocked list still cleared.
        let mut snap = make();
        sanitize_snapshot(&mut snap, Some("p1"));
        let viewer = snap.viewer.as_ref().expect("own viewer preserved");
        assert_eq!(viewer.asked_question_ids, ["q1"]);
        assert!(viewer.blocked, "own blocked flag preserved");
        assert!(snap.blocked_participant_ids.is_empty());

        // Another participant's frame and broadcast: viewer stripped.
        let mut snap = make();
        sanitize_snapshot(&mut snap, Some("p2"));
        assert!(snap.viewer.is_none());
        let mut snap = make();
        sanitize_snapshot(&mut snap, None);
        assert!(snap.viewer.is_none());
        assert!(snap.blocked_participant_ids.is_empty());
    }

    #[test]
    fn sanitize_cross_kind_host_fields_do_not_leak() {
        // A hostile/buggy host smuggling phase-3 host fields onto a quiz
        // activity must not leak them either.
        let mut snap = phase3_snap(InteractionActivityKind::Quiz);
        let activity = snap.primary_activity.as_mut().unwrap();
        activity.word_cloud_submissions = vec![fi_protocol::WordCloudSubmissionView {
            id: "w1".into(),
            text: "SMUGGLEDWORD".into(),
            participant_id: "p-secret".into(),
            nickname: None,
            status: fi_protocol::WordCloudSubmissionStatus::Pending,
            created_at: 1,
        }];
        activity.qa_questions = vec![fi_protocol::QaQuestionView {
            id: "q1".into(),
            text: "SMUGGLEDQA".into(),
            participant_id: Some("p-secret".into()),
            nickname: None,
            status: fi_protocol::QaQuestionStatus::Pending,
            pinned: false,
            answered: false,
            like_count: 0,
            report_count: 0,
            reports: Vec::new(),
            created_at: 1,
        }];
        activity.raffle_entrants = vec![fi_protocol::RaffleEntrantView {
            participant_id: "p-secret".into(),
            nickname: None,
            excluded: false,
        }];
        activity.winners = vec![fi_protocol::RaffleWinnerView {
            participant_id: Some("p-secret".into()),
            display_name: "SMUGGLEDWINNER".into(),
        }];
        assert!(validate_snapshot(&snap));
        sanitize_snapshot(&mut snap, None);
        let forwarded = serde_json::to_string(&snap).unwrap();
        for secret in ["SMUGGLEDWORD", "SMUGGLEDQA", "SMUGGLEDWINNER", "p-secret"] {
            assert!(!forwarded.contains(secret), "leaked {secret}: {forwarded}");
        }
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
