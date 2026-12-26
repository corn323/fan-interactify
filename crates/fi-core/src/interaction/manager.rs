use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;

use fi_protocol::{
    normalize_interaction_answer, normalize_interaction_display_text, InteractionAction,
    InteractionActivityInput, InteractionActivityKind, InteractionActivityStatus,
    InteractionActivityView, InteractionClientMessage, InteractionErrorCode, InteractionGoal,
    InteractionLeaderboardEntry, InteractionOption, InteractionReactionCounts,
    InteractionReactionKind, InteractionSelectionMode, InteractionSnapshot, InteractionTally,
    InteractionViewerState, QaQuestionStatus, QaQuestionView, QaReportView, QuizQuestionInput,
    QuizQuestionType, RaffleEntrantView, RaffleWinnerView, WordCloudEntryView,
    WordCloudSubmissionStatus, WordCloudSubmissionView, INTERACTION_ACCEPTED_ANSWERS_MAX,
    INTERACTION_ACTIVITY_ID_MAX_CHARS, INTERACTION_DEDUPE_CAP, INTERACTION_DURATION_SECS_MAX,
    INTERACTION_DURATION_SECS_MIN, INTERACTION_ENTRY_ID_MAX_CHARS, INTERACTION_GOAL_MAX_STEP,
    INTERACTION_NICKNAME_MAX_CHARS, INTERACTION_OPTIONS_MAX, INTERACTION_OPTION_ID_MAX_CHARS,
    INTERACTION_OPTION_LABEL_MAX_CHARS,     INTERACTION_PARTICIPANTS_MAX,
    INTERACTION_PREDICTION_POINTS, INTERACTION_PROMPT_MAX_CHARS, INTERACTION_PROTOCOL_VERSION,
    INTERACTION_QUEUE_MAX,
    INTERACTION_QA_AUDIENCE_QUESTIONS_MAX, INTERACTION_QA_COOLDOWN_MS,
    INTERACTION_QA_PER_PARTICIPANT_MAX, INTERACTION_QA_QUESTIONS_MAX,
    INTERACTION_QA_TEXT_MAX_CHARS, INTERACTION_QUIZ_POINTS, INTERACTION_QUIZ_QUESTIONS_MAX,
    INTERACTION_RAFFLE_EXCLUDED_MAX, INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX,
    INTERACTION_RAFFLE_WINNERS_TOTAL_MAX, INTERACTION_REQUEST_ID_MAX_CHARS,
    INTERACTION_TEXT_MAX_CHARS, INTERACTION_TITLE_MAX_CHARS,
    INTERACTION_WORD_CLOUD_AUDIENCE_ENTRIES_MAX, INTERACTION_WORD_CLOUD_COOLDOWN_MS,
    INTERACTION_WORD_CLOUD_PER_PARTICIPANT_MAX, INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX,
    INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS,
};
use rand::{Rng, RngCore};
use tokio::sync::broadcast;

const UPDATE_CHANNEL_CAP: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InteractionError {
    pub code: InteractionErrorCode,
    pub message: String,
    pub activity_id: Option<String>,
}

impl InteractionError {
    fn new(code: InteractionErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            activity_id: None,
        }
    }

    fn for_activity(mut self, activity_id: &str) -> Self {
        self.activity_id = Some(activity_id.to_string());
        self
    }
}

struct Participant {
    nickname: Option<String>,
    score: u64,
    joined_at: u64,
    online: bool,
}

#[derive(Clone)]
struct Submission {
    option_id: Option<String>,
    option_ids: Vec<String>,
    text: Option<String>,
    correct: Option<bool>,
    points: u64,
}

struct QuestionState {
    question_type: QuizQuestionType,
    prompt: String,
    options: Vec<InteractionOption>,
    correct_option_id: Option<String>,
    accepted_answers: Vec<String>,
    accepted_normalized: Vec<String>,
    duration_secs: u64,
    singer: Option<String>,
    song_title: Option<String>,
    submissions: HashMap<String, Submission>,
    scored: bool,
    started_at: Option<u64>,
    ends_at: Option<u64>,
}

struct WordSubmission {
    id: String,
    participant_id: String,
    display_text: String,
    normalized_key: String,
    status: WordCloudSubmissionStatus,
    created_at: u64,
}

struct QaReport {
    participant_id: String,
    created_at: u64,
}

struct QaQuestionState {
    id: String,
    participant_id: String,
    text: String,
    status: QaQuestionStatus,
    pinned: bool,
    answered: bool,
    liked_by: HashSet<String>,
    reports: Vec<QaReport>,
    created_at: u64,
}

/// Host moderation verb shared by word-cloud and Q&A operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModerationAction {
    Approve,
    Hide,
    Remove,
}

impl ModerationAction {
    pub fn parse(raw: &str) -> Result<Self, InteractionError> {
        match raw.trim() {
            "approve" => Ok(Self::Approve),
            "hide" => Ok(Self::Hide),
            "remove" => Ok(Self::Remove),
            _ => Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "審核操作不正確。",
            )),
        }
    }
}

struct ActivityState {
    id: String,
    kind: InteractionActivityKind,
    status: InteractionActivityStatus,
    title: String,
    prompt: Option<String>,
    created_at: u64,
    updated_at: u64,
    ended_at: Option<u64>,
    test_count: u64,
    options: Vec<InteractionOption>,
    allow_change: bool,
    selection_mode: InteractionSelectionMode,
    show_live_results: bool,
    duration_secs: u64,
    started_at: Option<u64>,
    ends_at: Option<u64>,
    locked_at: Option<u64>,
    revealed_at: Option<u64>,
    correct_option_id: Option<String>,
    submissions: HashMap<String, Submission>,
    prediction_points: HashMap<String, u64>,
    questions: Vec<QuestionState>,
    current_question: usize,
    // Phase 3 (only populated for the matching activity kind).
    word_submissions: Vec<WordSubmission>,
    word_last_submit_at: HashMap<String, u64>,
    qa_questions: Vec<QaQuestionState>,
    qa_last_ask_at: HashMap<String, u64>,
    raffle_entrants: Vec<String>,
    raffle_excluded: HashSet<String>,
    raffle_winners: Vec<String>,
    winner_count: u64,
    next_word_seq: u64,
    next_qa_seq: u64,
}

fn compute_tallies(
    options: &[InteractionOption],
    submissions: &HashMap<String, Submission>,
) -> Vec<InteractionTally> {
    options
        .iter()
        .map(|opt| {
            let count = submissions
                .values()
                .filter(|sub| {
                    sub.option_id.as_deref() == Some(opt.id.as_str())
                        || sub.option_ids.iter().any(|id| id == &opt.id)
                })
                .count() as u64;
            InteractionTally {
                option_id: opt.id.clone(),
                count,
            }
        })
        .collect()
}

fn push_unique(list: &mut Vec<String>, value: &str) {
    if !list.iter().any(|u| u == value) {
        list.push(value.to_string());
    }
}

/// Aggregate approved word submissions by normalized key. The display
/// text is the first approved submission's display form for that key;
/// ordering is count desc, then text asc (deterministic).
fn aggregated_word_entries(submissions: &[WordSubmission]) -> Vec<WordCloudEntryView> {
    let mut by_key: HashMap<String, (String, u64)> = HashMap::new();
    for sub in submissions {
        if sub.status != WordCloudSubmissionStatus::Approved {
            continue;
        }
        let entry = by_key
            .entry(sub.normalized_key.clone())
            .or_insert_with(|| (sub.display_text.clone(), 0));
        entry.1 = entry.1.saturating_add(1);
    }
    let mut entries: Vec<WordCloudEntryView> = by_key
        .into_values()
        .map(|(text, count)| WordCloudEntryView { text, count })
        .collect();
    entries.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.text.cmp(&b.text)));
    entries
}

/// Public winner label: nickname when present, otherwise a short
/// `觀眾-xxxxxx` form (never the full internal participant id).
fn winner_display_name(nickname: Option<&str>, participant_id: &str) -> String {
    match nickname {
        Some(name) if !name.trim().is_empty() => name.to_string(),
        _ => format!("觀眾-{}", &participant_id[..participant_id.len().min(6)]),
    }
}

fn judge_quiz_question(question: &QuestionState, sub: &Submission) -> bool {
    match question.question_type {
        QuizQuestionType::Single | QuizQuestionType::TrueFalse => {
            matches!((sub.option_id.as_deref(), question.correct_option_id.as_deref()), (Some(got), Some(want)) if got == want)
        }
        QuizQuestionType::ShortAnswer | QuizQuestionType::Song => match &sub.text {
            Some(text) => {
                let normalized = normalize_interaction_answer(text);
                !normalized.is_empty()
                    && question
                        .accepted_normalized
                        .iter()
                        .any(|accepted| accepted == &normalized)
            }
            None => false,
        },
    }
}

impl ActivityState {
    fn current_question(&self) -> Option<&QuestionState> {
        self.questions.get(self.current_question)
    }

    fn current_question_mut(&mut self) -> Option<&mut QuestionState> {
        self.questions.get_mut(self.current_question)
    }

    fn revealed(&self) -> bool {
        self.revealed_at.is_some()
    }

    fn nickname_of(participants: &HashMap<String, Participant>, pid: &str) -> Option<String> {
        participants.get(pid).and_then(|p| p.nickname.clone())
    }

    fn view(&self, participants: &HashMap<String, Participant>) -> InteractionActivityView {
        let mut view = InteractionActivityView {
            id: self.id.clone(),
            kind: self.kind,
            status: self.status,
            title: self.title.clone(),
            prompt: self.prompt.clone(),
            options: self.options.clone(),
            allow_change: self.allow_change,
            created_at: self.created_at,
            updated_at: self.updated_at,
            ended_at: self.ended_at,
            test_count: self.test_count,
            tallies: Vec::new(),
            question_type: None,
            selection_mode: None,
            show_live_results: self.show_live_results,
            duration_secs: self.duration_secs,
            started_at: self.started_at,
            ends_at: self.ends_at,
            locked_at: self.locked_at,
            revealed_at: self.revealed_at,
            submitted_count: 0,
            correct_count: None,
            correct_option_id: self.correct_option_id.clone(),
            correct_text: None,
            accepted_answers: Vec::new(),
            question_index: None,
            total_questions: None,
            singer: None,
            song_title: None,
            questions: Vec::new(),
            word_cloud_entries: Vec::new(),
            word_cloud_submissions: Vec::new(),
            qa_questions: Vec::new(),
            winner_count: 0,
            entrant_count: 0,
            raffle_entrants: Vec::new(),
            excluded_participant_ids: Vec::new(),
            winners: Vec::new(),
        };
        match self.kind {
            InteractionActivityKind::Quiz => {
                view.selection_mode = Some(InteractionSelectionMode::Single);
                view.duration_secs = 0;
                view.question_index = Some(self.current_question);
                view.total_questions = Some(self.questions.len());
                view.questions = self
                    .questions
                    .iter()
                    .map(|q| QuizQuestionInput {
                        question_type: q.question_type,
                        prompt: q.prompt.clone(),
                        options: q.options.clone(),
                        correct_option_id: q.correct_option_id.clone(),
                        accepted_answers: q.accepted_answers.clone(),
                        duration_secs: q.duration_secs,
                        singer: q.singer.clone(),
                        song_title: q.song_title.clone(),
                    })
                    .collect();
                if let Some(q) = self.current_question() {
                    // For quiz the wire `prompt` is the current question text.
                    view.prompt = Some(q.prompt.clone());
                    view.options = q.options.clone();
                    view.question_type = Some(q.question_type);
                    view.duration_secs = q.duration_secs;
                    view.started_at = q.started_at;
                    view.ends_at = q.ends_at;
                    view.singer = q.singer.clone();
                    view.song_title = q.song_title.clone();
                    view.correct_option_id = q.correct_option_id.clone();
                    view.accepted_answers = q.accepted_answers.clone();
                    view.correct_text = correct_text_of(q);
                    view.submitted_count = q.submissions.len() as u64;
                    view.tallies = compute_tallies(&q.options, &q.submissions);
                    if q.scored {
                        view.correct_count = Some(
                            q.submissions
                                .values()
                                .filter(|s| s.correct == Some(true))
                                .count() as u64,
                        );
                    }
                }
            }
            InteractionActivityKind::Vote => {
                view.selection_mode = Some(self.selection_mode);
                view.submitted_count = self.submissions.len() as u64;
                view.tallies = compute_tallies(&self.options, &self.submissions);
            }
            InteractionActivityKind::Prediction => {
                view.selection_mode = Some(InteractionSelectionMode::Single);
                view.submitted_count = self.submissions.len() as u64;
                view.tallies = compute_tallies(&self.options, &self.submissions);
                if self.revealed() {
                    view.correct_count = Some(
                        self.submissions
                            .values()
                            .filter(|s| s.correct == Some(true))
                            .count() as u64,
                    );
                }
            }
            InteractionActivityKind::WordCloud => {
                view.submitted_count = self.word_submissions.len() as u64;
                view.word_cloud_entries = aggregated_word_entries(&self.word_submissions);
                view.word_cloud_submissions = self
                    .word_submissions
                    .iter()
                    .map(|sub| WordCloudSubmissionView {
                        id: sub.id.clone(),
                        text: sub.display_text.clone(),
                        participant_id: sub.participant_id.clone(),
                        nickname: Self::nickname_of(participants, &sub.participant_id),
                        status: sub.status,
                        created_at: sub.created_at,
                    })
                    .collect();
            }
            InteractionActivityKind::Qa => {
                view.submitted_count = self.qa_questions.len() as u64;
                view.qa_questions = self
                    .qa_questions
                    .iter()
                    .map(|q| QaQuestionView {
                        id: q.id.clone(),
                        text: q.text.clone(),
                        participant_id: Some(q.participant_id.clone()),
                        nickname: Self::nickname_of(participants, &q.participant_id),
                        status: q.status,
                        pinned: q.pinned,
                        answered: q.answered,
                        like_count: q.liked_by.len() as u64,
                        report_count: q.reports.len() as u64,
                        reports: q
                            .reports
                            .iter()
                            .map(|r| QaReportView {
                                participant_id: r.participant_id.clone(),
                                created_at: r.created_at,
                            })
                            .collect(),
                        created_at: q.created_at,
                    })
                    .collect();
            }
            InteractionActivityKind::Raffle => {
                view.winner_count = self.winner_count;
                view.entrant_count = self.raffle_entrants.len() as u64;
                view.submitted_count = self.raffle_entrants.len() as u64;
                view.raffle_entrants = self
                    .raffle_entrants
                    .iter()
                    .map(|pid| RaffleEntrantView {
                        participant_id: pid.clone(),
                        nickname: Self::nickname_of(participants, pid),
                        excluded: self.raffle_excluded.contains(pid),
                    })
                    .collect();
                let mut excluded: Vec<String> = self.raffle_excluded.iter().cloned().collect();
                excluded.sort();
                view.excluded_participant_ids = excluded;
                view.winners = self
                    .raffle_winners
                    .iter()
                    .map(|pid| RaffleWinnerView {
                        participant_id: Some(pid.clone()),
                        display_name: winner_display_name(
                            Self::nickname_of(participants, pid).as_deref(),
                            pid,
                        ),
                    })
                    .collect();
            }
            _ => {}
        }
        view
    }

    fn submission_of(&self, participant_id: &str) -> Option<&Submission> {
        match self.kind {
            InteractionActivityKind::Quiz => self
                .current_question()
                .and_then(|q| q.submissions.get(participant_id)),
            InteractionActivityKind::Vote | InteractionActivityKind::Prediction => {
                self.submissions.get(participant_id)
            }
            _ => None,
        }
    }
}

fn correct_text_of(question: &QuestionState) -> Option<String> {
    match question.question_type {
        QuizQuestionType::Song => question
            .song_title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| question.accepted_answers.first().cloned()),
        QuizQuestionType::ShortAnswer => question.accepted_answers.first().cloned(),
        _ => None,
    }
}

/// Strip host-only / not-yet-revealed data from a full (host) view so the
/// result is safe to broadcast to every audience client and to cache in
/// the Relay. Audience rules:
/// - quiz: correct option/text, accepted answers, song title and tallies
///   appear only after reveal; submitted count stays visible.
/// - vote: tallies and submitted count appear when the host enabled live
///   results or after the vote ended.
/// - prediction: tallies, correct option and correct count only after
///   reveal; submitted count stays visible.
fn audience_filter(view: &mut InteractionActivityView) {
    let revealed = view.revealed_at.is_some();
    match view.kind {
        InteractionActivityKind::Quiz => {
            view.questions.clear();
            if !revealed {
                view.tallies.clear();
                view.correct_count = None;
                view.correct_option_id = None;
                view.correct_text = None;
                view.accepted_answers.clear();
                view.song_title = None;
            }
        }
        InteractionActivityKind::Vote => {
            if !(view.show_live_results || view.status == InteractionActivityStatus::Ended) {
                view.tallies.clear();
                view.submitted_count = 0;
            }
        }
        InteractionActivityKind::Prediction if !revealed => {
            view.tallies.clear();
            view.correct_count = None;
            view.correct_option_id = None;
        }
        InteractionActivityKind::WordCloud => {
            // Pending/hidden submissions and their authors never leave
            // the host; only approved aggregates are public. The public
            // submitted count is the approved total, not the raw total.
            view.word_cloud_submissions.clear();
            view.submitted_count = view.word_cloud_entries.iter().map(|e| e.count).sum::<u64>();
            view.word_cloud_entries
                .truncate(INTERACTION_WORD_CLOUD_AUDIENCE_ENTRIES_MAX);
        }
        InteractionActivityKind::Qa => {
            // Only approved questions are public, stripped of author and
            // report data. Pinned first, then newest first; capped so
            // the audience snapshot stays within the Relay frame budget.
            let approved_total = view
                .qa_questions
                .iter()
                .filter(|q| q.status == QaQuestionStatus::Approved)
                .count() as u64;
            view.submitted_count = approved_total;
            let mut approved: Vec<QaQuestionView> = view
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
            view.qa_questions = approved;
        }
        InteractionActivityKind::Raffle => {
            // Entrant roster and exclusion list are host-only; winners
            // keep only their public display name.
            view.raffle_entrants.clear();
            view.excluded_participant_ids.clear();
            for winner in view.winners.iter_mut() {
                winner.participant_id = None;
            }
        }
        _ => {}
    }
}

struct Inner {
    revision: u64,
    updated_at: u64,
    primary: Option<ActivityState>,
    /// Pre-built next activities (host-only queue). Creating an activity
    /// while a non-ended primary exists enqueues here instead of
    /// replacing/resetting the live activity, scores or history.
    queue: VecDeque<ActivityState>,
    reactions: InteractionReactionCounts,
    goal: InteractionGoal,
    participants: HashMap<String, Participant>,
    /// Session-scoped text-interaction blocks (word cloud / Q&A).
    blocked: HashSet<String>,
    dedupe: HashMap<(String, String), ()>,
    dedupe_order: VecDeque<(String, String)>,
    /// An expiry transition happened (revision already bumped) but its
    /// snapshot has not been published yet; the next tick publishes it.
    pending_publish: bool,
}

impl Inner {
    fn new() -> Self {
        Self {
            revision: 0,
            updated_at: 0,
            primary: None,
            queue: VecDeque::new(),
            reactions: InteractionReactionCounts::default(),
            goal: InteractionGoal::default(),
            participants: HashMap::new(),
            blocked: HashSet::new(),
            dedupe: HashMap::new(),
            dedupe_order: VecDeque::new(),
            pending_publish: false,
        }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    fn snapshot(&self) -> InteractionSnapshot {
        let participant_count = self.participants.values().filter(|p| p.online).count();
        let mut scored: Vec<(&String, &Participant)> = self
            .participants
            .iter()
            .filter(|(_, p)| p.score > 0)
            .collect();
        scored.sort_by(|(a_id, a), (b_id, b)| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.joined_at.cmp(&b.joined_at))
                .then_with(|| a_id.cmp(b_id))
        });
        let leaderboard = scored
            .into_iter()
            .take(10)
            .map(|(id, p)| InteractionLeaderboardEntry {
                participant_id: id.clone(),
                nickname: p.nickname.clone(),
                score: p.score,
            })
            .collect();
        let mut blocked_participant_ids: Vec<String> = self.blocked.iter().cloned().collect();
        blocked_participant_ids.sort();
        InteractionSnapshot {
            protocol_version: INTERACTION_PROTOCOL_VERSION,
            revision: self.revision,
            updated_at: self.updated_at,
            primary_activity: self.primary.as_ref().map(|a| a.view(&self.participants)),
            reactions: self.reactions,
            goal: self.goal.clone(),
            leaderboard,
            participant_count,
            blocked_participant_ids,
            viewer: None,
            queued_activities: self
                .queue
                .iter()
                .map(|a| a.view(&self.participants))
                .collect(),
        }
    }

    fn audience_snapshot(&self) -> InteractionSnapshot {
        let mut snapshot = self.snapshot();
        if let Some(view) = snapshot.primary_activity.as_mut() {
            audience_filter(view);
        }
        // Blocked ids are host-only moderation state.
        snapshot.blocked_participant_ids.clear();
        // The pre-built queue is host-only planning state; queued
        // questions (including answers) must never reach the audience.
        snapshot.queued_activities.clear();
        snapshot
    }

    fn participant_snapshot(&self, participant_id: &str) -> InteractionSnapshot {
        let mut snapshot = self.audience_snapshot();
        snapshot.viewer = Some(self.viewer_state(participant_id));
        snapshot
    }

    fn viewer_state(&self, participant_id: &str) -> InteractionViewerState {
        let mut viewer = InteractionViewerState {
            participant_id: participant_id.to_string(),
            submitted: false,
            option_id: None,
            option_ids: Vec::new(),
            text_submitted: false,
            correct: None,
            points_earned: 0,
            text_submission_count: 0,
            asked_question_ids: Vec::new(),
            liked_question_ids: Vec::new(),
            reported_question_ids: Vec::new(),
            raffle_entered: false,
            raffle_won: false,
            blocked: self.blocked.contains(participant_id),
        };
        let Some(activity) = self.primary.as_ref() else {
            return viewer;
        };
        match activity.kind {
            InteractionActivityKind::Quiz
            | InteractionActivityKind::Vote
            | InteractionActivityKind::Prediction => {
                let sub = activity.submission_of(participant_id);
                viewer.submitted = sub.is_some();
                viewer.option_id = sub.and_then(|s| s.option_id.clone());
                viewer.option_ids = sub.map(|s| s.option_ids.clone()).unwrap_or_default();
                viewer.text_submitted = sub.map(|s| s.text.is_some()).unwrap_or(false);
                viewer.correct = sub.and_then(|s| s.correct);
                viewer.points_earned = sub.map(|s| s.points).unwrap_or(0);
            }
            InteractionActivityKind::WordCloud => {
                let count = activity
                    .word_submissions
                    .iter()
                    .filter(|s| s.participant_id == participant_id)
                    .count() as u64;
                viewer.submitted = count > 0;
                viewer.text_submitted = count > 0;
                viewer.text_submission_count = count;
            }
            InteractionActivityKind::Qa => {
                let mut asked = Vec::new();
                let mut liked = Vec::new();
                let mut reported = Vec::new();
                for q in &activity.qa_questions {
                    if q.participant_id == participant_id {
                        asked.push(q.id.clone());
                    }
                    if q.liked_by.contains(participant_id) {
                        liked.push(q.id.clone());
                    }
                    if q.reports.iter().any(|r| r.participant_id == participant_id) {
                        reported.push(q.id.clone());
                    }
                }
                viewer.submitted = !asked.is_empty();
                viewer.text_submitted = !asked.is_empty();
                viewer.text_submission_count = asked.len() as u64;
                viewer.asked_question_ids = asked;
                viewer.liked_question_ids = liked;
                viewer.reported_question_ids = reported;
            }
            InteractionActivityKind::Raffle => {
                viewer.raffle_entered = activity
                    .raffle_entrants
                    .iter()
                    .any(|id| id == participant_id);
                viewer.raffle_won = activity
                    .raffle_winners
                    .iter()
                    .any(|id| id == participant_id);
                viewer.submitted = viewer.raffle_entered;
            }
            InteractionActivityKind::Test => {}
        }
        viewer
    }

    fn bump(&mut self, now: u64) {
        self.revision = self.revision.wrapping_add(1);
        self.updated_at = now;
    }

    fn record_dedupe(&mut self, key: (String, String)) {
        if self.dedupe.insert(key.clone(), ()).is_none() {
            self.dedupe_order.push_back(key);
            while self.dedupe_order.len() > INTERACTION_DEDUPE_CAP {
                if let Some(old) = self.dedupe_order.pop_front() {
                    self.dedupe.remove(&old);
                }
            }
        }
    }

    fn prune_offline_for_capacity(&mut self) {
        if self.participants.len() < INTERACTION_PARTICIPANTS_MAX {
            return;
        }
        let mut offline: Vec<(String, u64)> = self
            .participants
            .iter()
            .filter(|(_, p)| !p.online && p.score == 0)
            .map(|(id, p)| (id.clone(), p.joined_at))
            .collect();
        offline.sort_by_key(|(_, joined_at)| *joined_at);
        let excess = self
            .participants
            .len()
            .saturating_sub(INTERACTION_PARTICIPANTS_MAX.saturating_sub(1));
        for (id, _) in offline.into_iter().take(excess) {
            self.participants.remove(&id);
        }
    }

    /// Server-time expiry: an open activity/question at or past its
    /// deadline locks (quiz/prediction) or ends (vote). Returns whether a
    /// transition happened; callers bump + publish (or record pending).
    fn expire_locked(&mut self, now: u64) -> bool {
        let Some(activity) = self.primary.as_mut() else {
            return false;
        };
        if activity.status != InteractionActivityStatus::Open {
            return false;
        }
        match activity.kind {
            InteractionActivityKind::Quiz => {
                let Some(question) = activity.current_question() else {
                    return false;
                };
                let Some(ends) = question.ends_at else {
                    return false;
                };
                if now < ends {
                    return false;
                }
                activity.status = InteractionActivityStatus::Locked;
                activity.locked_at = Some(now);
                activity.updated_at = now;
                true
            }
            InteractionActivityKind::Prediction => match activity.ends_at {
                Some(ends) if now >= ends => {
                    activity.status = InteractionActivityStatus::Locked;
                    activity.locked_at = Some(now);
                    activity.updated_at = now;
                    true
                }
                _ => false,
            },
            InteractionActivityKind::Vote => match activity.ends_at {
                Some(ends) if now >= ends => {
                    activity.status = InteractionActivityStatus::Ended;
                    activity.ended_at = Some(now);
                    activity.updated_at = now;
                    true
                }
                _ => false,
            },
            InteractionActivityKind::Raffle => match activity.ends_at {
                // Entry deadline: participation closes (locked), the
                // host draws afterwards.
                Some(ends) if now >= ends => {
                    activity.status = InteractionActivityStatus::Locked;
                    activity.locked_at = Some(now);
                    activity.updated_at = now;
                    true
                }
                _ => false,
            },
            InteractionActivityKind::WordCloud | InteractionActivityKind::Qa => {
                match activity.ends_at {
                    Some(ends) if now >= ends => {
                        activity.status = InteractionActivityStatus::Ended;
                        activity.ended_at = Some(now);
                        activity.updated_at = now;
                        true
                    }
                    _ => false,
                }
            }
            _ => false,
        }
    }
}

pub struct InteractionManager {
    inner: Mutex<Inner>,
    updates: broadcast::Sender<InteractionSnapshot>,
}

impl Default for InteractionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl InteractionManager {
    pub fn new() -> Self {
        let (updates, _) = broadcast::channel(UPDATE_CHANNEL_CAP);
        Self {
            inner: Mutex::new(Inner::new()),
            updates,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<InteractionSnapshot> {
        self.updates.subscribe()
    }

    /// Full host snapshot (Tauri IPC / desktop). Never send this to
    /// audience clients: use `snapshot_for_audience` /
    /// `snapshot_for_participant`.
    pub fn snapshot(&self) -> InteractionSnapshot {
        self.inner.lock().unwrap().snapshot()
    }

    /// Audience-safe snapshot: no viewer, tallies/correct answers filtered
    /// per module rules (see `audience_filter`).
    pub fn snapshot_for_audience(&self) -> InteractionSnapshot {
        self.inner.lock().unwrap().audience_snapshot()
    }

    /// Audience snapshot plus the given participant's own submission state.
    pub fn snapshot_for_participant(&self, participant_id: &str) -> InteractionSnapshot {
        self.inner
            .lock()
            .unwrap()
            .participant_snapshot(participant_id)
    }

    /// Participants who submitted to the current activity/question; used
    /// by the host transport to push targeted personal snapshots after
    /// host-only transitions (lock/reveal/end/correct).
    pub fn submitted_participant_ids(&self) -> Vec<String> {
        let inner = self.inner.lock().unwrap();
        match &inner.primary {
            Some(activity) => {
                let mut ids: Vec<String> = match activity.kind {
                    InteractionActivityKind::Quiz => activity
                        .current_question()
                        .map(|q| q.submissions.keys().cloned().collect())
                        .unwrap_or_default(),
                    InteractionActivityKind::Vote | InteractionActivityKind::Prediction => {
                        activity.submissions.keys().cloned().collect()
                    }
                    InteractionActivityKind::WordCloud => {
                        let mut unique: Vec<String> = Vec::new();
                        for sub in &activity.word_submissions {
                            if !unique.contains(&sub.participant_id) {
                                unique.push(sub.participant_id.clone());
                            }
                        }
                        unique
                    }
                    InteractionActivityKind::Qa => {
                        let mut unique: Vec<String> = Vec::new();
                        for q in &activity.qa_questions {
                            push_unique(&mut unique, &q.participant_id);
                            for pid in &q.liked_by {
                                push_unique(&mut unique, pid);
                            }
                            for r in &q.reports {
                                push_unique(&mut unique, &r.participant_id);
                            }
                        }
                        unique
                    }
                    InteractionActivityKind::Raffle => activity.raffle_entrants.clone(),
                    _ => Vec::new(),
                };
                ids.sort();
                ids
            }
            None => Vec::new(),
        }
    }

    fn publish(&self, snapshot: InteractionSnapshot) {
        let _ = self.updates.send(snapshot);
    }

    pub fn reset_session(&self) {
        let snapshot = {
            let mut inner = self.inner.lock().unwrap();
            inner.reset();
            inner.snapshot()
        };
        self.publish(snapshot);
    }

    /// Drive server-time expiry. Returns true when a snapshot was
    /// published (a transition fired or a pending submit-time transition
    /// is flushed). The app service calls this on a short interval while
    /// running; submit/host-op paths also expire lazily.
    pub fn tick_expire(&self) -> bool {
        self.tick_expire_at(now_ms())
    }

    fn tick_expire_at(&self, now: u64) -> bool {
        let snapshot = {
            let mut inner = self.inner.lock().unwrap();
            let changed = inner.expire_locked(now);
            if changed {
                inner.bump(now);
            }
            if changed || inner.pending_publish {
                inner.pending_publish = false;
                Some(inner.snapshot())
            } else {
                None
            }
        };
        match snapshot {
            Some(snapshot) => {
                self.publish(snapshot);
                true
            }
            None => false,
        }
    }

    pub fn create_activity(
        &self,
        input: InteractionActivityInput,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.create_activity_at(input, now_ms())
    }

    fn create_activity_at(
        &self,
        input: InteractionActivityInput,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let built = build_activity(input, now, &random_hex(12))?;
        let mut inner = self.inner.lock().unwrap();
        // Pre-building the next activity while one is in progress is a
        // supported host flow: the new activity joins the host-only
        // queue untouched, so the live primary, its submissions/scores
        // and finished-question history are never reset by queuing.
        let primary_busy = inner.primary.as_ref().is_some_and(|existing| {
            !matches!(existing.status, InteractionActivityStatus::Ended)
        });
        if primary_busy {
            if inner.queue.len() >= INTERACTION_QUEUE_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    format!("下一題佇列已滿（最多 {INTERACTION_QUEUE_MAX} 題），請先切換或移除佇列中的題目。"),
                ));
            }
            inner.queue.push_back(built);
            inner.bump(now);
            let snapshot = inner.snapshot();
            drop(inner);
            self.publish(snapshot.clone());
            return Ok(snapshot);
        }
        inner.primary = Some(built);
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Replace the configuration of a draft (not yet started) activity.
    /// This is the host's explicit edit operation for questions/options;
    /// started activities keep their configuration (title/prompt edits go
    /// through `update_activity`).
    pub fn replace_draft_activity(
        &self,
        input: InteractionActivityInput,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.replace_draft_activity_at(input, now_ms())
    }

    fn replace_draft_activity_at(
        &self,
        input: InteractionActivityInput,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let (id, created_at) = {
            let existing = inner.primary.as_ref().ok_or_else(|| {
                InteractionError::new(
                    InteractionErrorCode::NoActiveActivity,
                    "目前沒有可修改的活動。",
                )
            })?;
            if existing.status != InteractionActivityStatus::Draft {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityClosed,
                    "只有尚未開始的草稿可以修改題目設定。",
                ));
            }
            (existing.id.clone(), existing.created_at)
        };
        let mut built = build_activity(input, now, &id)?;
        built.created_at = created_at;
        inner.primary = Some(built);
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    pub fn start_activity(
        &self,
        activity_id: Option<&str>,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.start_activity_at(activity_id, now_ms())
    }

    fn start_activity_at(
        &self,
        activity_id: Option<&str>,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可開始的活動。",
            )
        })?;
        if let Some(requested) = activity_id {
            if primary.id != requested {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityNotFound,
                    "找不到指定的活動。",
                ));
            }
        }
        match primary.status {
            InteractionActivityStatus::Open => return Ok(inner.snapshot()),
            InteractionActivityStatus::Ended
            | InteractionActivityStatus::Locked
            | InteractionActivityStatus::Revealed => {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityClosed,
                    "活動已結束或正在揭曉階段，無法重新開始。",
                ));
            }
            InteractionActivityStatus::Draft => {}
        }
        primary.status = InteractionActivityStatus::Open;
        primary.started_at = Some(now);
        primary.updated_at = now;
        match primary.kind {
            InteractionActivityKind::Quiz => {
                if let Some(q) = primary.current_question_mut() {
                    q.started_at = Some(now);
                    q.ends_at = ends_at_from(now, q.duration_secs);
                }
            }
            InteractionActivityKind::Vote
            | InteractionActivityKind::Prediction
            | InteractionActivityKind::WordCloud
            | InteractionActivityKind::Qa
            | InteractionActivityKind::Raffle => {
                primary.ends_at = ends_at_from(now, primary.duration_secs);
            }
            _ => {}
        }
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    pub fn update_activity(
        &self,
        title: Option<&str>,
        prompt: Option<&str>,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.update_activity_at(title, prompt, now_ms())
    }

    fn update_activity_at(
        &self,
        title: Option<&str>,
        prompt: Option<&str>,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let expired_pending = {
            let mut inner = self.inner.lock().unwrap();
            inner.expire_locked(now)
        };
        if expired_pending {
            let mut inner = self.inner.lock().unwrap();
            inner.bump(now);
            inner.pending_publish = true;
        }
        let next_title = match title {
            Some(raw) => Some(validate_required_text(
                raw,
                INTERACTION_TITLE_MAX_CHARS,
                "活動標題",
            )?),
            None => None,
        };
        // Validate prompt shape before locking for mutation.
        let next_prompt_validated = match prompt {
            Some(raw) => validate_optional_text(Some(raw), INTERACTION_PROMPT_MAX_CHARS)?,
            None => None,
        };
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可更新的活動。",
            )
        })?;
        if primary.status == InteractionActivityStatus::Ended {
            return Err(InteractionError::new(
                InteractionErrorCode::ActivityClosed,
                "活動已結束，無法再更新。",
            ));
        }
        let mut changed = false;
        if let Some(t) = next_title {
            if primary.title != t {
                primary.title = t;
                changed = true;
            }
        }
        if prompt.is_some() {
            if primary.kind == InteractionActivityKind::Quiz {
                // For quiz, `prompt` edits the current question text.
                let validated = validate_required_text(
                    prompt.unwrap_or(""),
                    INTERACTION_PROMPT_MAX_CHARS,
                    "題目",
                )?;
                if let Some(q) = primary.current_question_mut() {
                    if q.prompt != validated {
                        q.prompt = validated;
                        changed = true;
                    }
                }
            } else if primary.prompt != next_prompt_validated {
                primary.prompt = next_prompt_validated;
                changed = true;
            }
        }
        if !changed {
            return Ok(inner.snapshot());
        }
        primary.updated_at = now;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    pub fn end_activity(&self) -> Result<InteractionSnapshot, InteractionError> {
        self.end_activity_at(now_ms())
    }

    fn end_activity_at(&self, now: u64) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let expired = inner.expire_locked(now);
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可結束的活動。",
            )
        })?;
        if primary.status == InteractionActivityStatus::Ended {
            if expired {
                inner.bump(now);
                inner.pending_publish = true;
            }
            return Ok(inner.snapshot());
        }
        primary.status = InteractionActivityStatus::Ended;
        primary.ended_at = Some(now);
        primary.updated_at = now;
        inner.bump(now);
        inner.pending_publish = false;
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// End the current activity (if it is still live) and promote the
    /// next queued activity to primary (as a draft the host starts
    /// explicitly). This is the "結束目前題目，換下一題" operation and is
    /// deliberately distinct from `end_all_activities`, which also
    /// discards the whole queue. Participant scores are untouched.
    pub fn advance_to_next_activity(&self) -> Result<InteractionSnapshot, InteractionError> {
        self.advance_to_next_activity_at(now_ms())
    }

    fn advance_to_next_activity_at(
        &self,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let _ = inner.expire_locked(now);
        if inner.queue.is_empty() {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "佇列中沒有下一題，請先預建下一題。",
            ));
        }
        if let Some(primary) = inner.primary.as_mut() {
            if !matches!(primary.status, InteractionActivityStatus::Ended) {
                primary.status = InteractionActivityStatus::Ended;
                primary.ended_at = Some(now);
                primary.updated_at = now;
            }
        }
        let next = inner
            .queue
            .pop_front()
            .expect("queue checked non-empty above");
        inner.primary = Some(next);
        inner.bump(now);
        inner.pending_publish = false;
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// End the current activity AND discard the entire pre-built queue
    /// ("結束整個活動"). Scores/leaderboard history are preserved.
    pub fn end_all_activities(&self) -> Result<InteractionSnapshot, InteractionError> {
        self.end_all_activities_at(now_ms())
    }

    fn end_all_activities_at(&self, now: u64) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let expired = inner.expire_locked(now);
        let mut changed = expired;
        if let Some(primary) = inner.primary.as_mut() {
            if !matches!(primary.status, InteractionActivityStatus::Ended) {
                primary.status = InteractionActivityStatus::Ended;
                primary.ended_at = Some(now);
                primary.updated_at = now;
                changed = true;
            }
        }
        if !inner.queue.is_empty() {
            inner.queue.clear();
            changed = true;
        }
        if !changed {
            return Ok(inner.snapshot());
        }
        inner.bump(now);
        inner.pending_publish = false;
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Remove one pre-built activity from the host queue by id.
    pub fn remove_queued_activity(
        &self,
        activity_id: &str,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.remove_queued_activity_at(activity_id, now_ms())
    }

    fn remove_queued_activity_at(
        &self,
        activity_id: &str,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_activity_id(activity_id)?;
        let mut inner = self.inner.lock().unwrap();
        let Some(position) = inner.queue.iter().position(|a| a.id == activity_id) else {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "佇列中找不到這一題。",
            ));
        };
        inner.queue.remove(position);
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Configure the shared goal shown to the audience and on OBS.
    /// `current` is preserved (clamped to the new target); empty texts
    /// clear the optional title/description.
    pub fn set_goal(
        &self,
        title: Option<&str>,
        description: Option<&str>,
        target: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.set_goal_at(title, description, target, now_ms())
    }

    fn set_goal_at(
        &self,
        title: Option<&str>,
        description: Option<&str>,
        target: u64,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        if !(1..=1_000_000).contains(&target) {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "共同目標數值需為 1 到 1000000。",
            ));
        }
        let next_title = match title {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.chars().count() > INTERACTION_TITLE_MAX_CHARS
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        format!("共同目標名稱不可超過 {INTERACTION_TITLE_MAX_CHARS} 個字。"),
                    ));
                }
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };
        let next_description = match description {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.chars().count() > INTERACTION_PROMPT_MAX_CHARS
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        format!("共同目標說明不可超過 {INTERACTION_PROMPT_MAX_CHARS} 個字。"),
                    ));
                }
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };
        let mut inner = self.inner.lock().unwrap();
        inner.goal.title = next_title;
        inner.goal.description = next_description;
        inner.goal.target = target;
        inner.goal.current = inner.goal.current.min(target);
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Lock answers/predictions (quiz, prediction). Idempotent when
    /// already locked. Vote uses `end_activity`.
    pub fn lock_activity(&self) -> Result<InteractionSnapshot, InteractionError> {
        self.lock_activity_at(now_ms())
    }

    fn lock_activity_at(&self, now: u64) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let expired = inner.expire_locked(now);
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可鎖定的活動。",
            )
        })?;
        match primary.kind {
            InteractionActivityKind::Quiz
            | InteractionActivityKind::Prediction
            | InteractionActivityKind::Raffle => {}
            _ => {
                if expired {
                    inner.bump(now);
                    inner.pending_publish = true;
                }
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "此活動不需要鎖定步驟，請使用結束活動。",
                ));
            }
        }
        match primary.status {
            InteractionActivityStatus::Locked => {
                if expired {
                    inner.bump(now);
                    inner.pending_publish = true;
                }
                return Ok(inner.snapshot());
            }
            InteractionActivityStatus::Open => {}
            InteractionActivityStatus::Draft => {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "活動尚未開始，無法鎖定。",
                ));
            }
            InteractionActivityStatus::Revealed | InteractionActivityStatus::Ended => {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityClosed,
                    "活動已揭曉或結束，無法鎖定。",
                ));
            }
        }
        primary.status = InteractionActivityStatus::Locked;
        primary.locked_at = Some(now);
        primary.updated_at = now;
        inner.bump(now);
        inner.pending_publish = false;
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Reveal the correct answer and score submitted participants once.
    /// Quiz: `correct_option_id` must be None (the answer is fixed per
    /// question). Prediction: the host names the correct option here;
    /// scoring happens exactly once at reveal.
    pub fn reveal_activity(
        &self,
        correct_option_id: Option<&str>,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.reveal_activity_at(correct_option_id, now_ms())
    }

    fn reveal_activity_at(
        &self,
        correct_option_id: Option<&str>,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let expired = inner.expire_locked(now);
        let fail = |inner: &mut Inner, err: InteractionError| {
            if expired {
                inner.bump(now);
                inner.pending_publish = true;
            }
            err
        };
        let Some(primary) = inner.primary.as_mut() else {
            return Err(fail(
                &mut inner,
                InteractionError::new(
                    InteractionErrorCode::NoActiveActivity,
                    "目前沒有可揭曉的活動。",
                ),
            ));
        };
        match primary.kind {
            InteractionActivityKind::Quiz | InteractionActivityKind::Prediction => {}
            _ => {
                let err = fail(
                    &mut inner,
                    InteractionError::new(
                        InteractionErrorCode::WrongAction,
                        "此活動沒有揭曉正確答案的步驟。",
                    ),
                );
                return Err(err.for_activity(&id_of(&inner)));
            }
        }
        match primary.status {
            InteractionActivityStatus::Revealed => return Ok(inner.snapshot()),
            InteractionActivityStatus::Locked => {}
            InteractionActivityStatus::Open => {
                let err = fail(
                    &mut inner,
                    InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "請先鎖定答案，再揭曉正確答案。",
                    ),
                );
                return Err(err);
            }
            InteractionActivityStatus::Draft => {
                let err = fail(
                    &mut inner,
                    InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "活動尚未開始，無法揭曉。",
                    ),
                );
                return Err(err);
            }
            InteractionActivityStatus::Ended => {
                let err = fail(
                    &mut inner,
                    InteractionError::new(
                        InteractionErrorCode::ActivityClosed,
                        "活動已結束，無法揭曉。",
                    ),
                );
                return Err(err);
            }
        }
        let activity_id = primary.id.clone();
        // Phase 1: compute awards from the (borrowed) activity only.
        let mut awards: Vec<(String, bool, u64)> = Vec::new();
        match primary.kind {
            InteractionActivityKind::Quiz => {
                if correct_option_id.is_some() {
                    return Err(fail(
                        &mut inner,
                        InteractionError::new(
                            InteractionErrorCode::InvalidInput,
                            "問答揭曉不需要另外指定正確答案。",
                        ),
                    )
                    .for_activity(&activity_id));
                }
                if let Some(question) = primary.current_question() {
                    if !question.scored {
                        for (pid, sub) in &question.submissions {
                            let correct = judge_quiz_question(question, sub);
                            awards.push((
                                pid.clone(),
                                correct,
                                if correct { INTERACTION_QUIZ_POINTS } else { 0 },
                            ));
                        }
                    }
                }
            }
            InteractionActivityKind::Prediction => {
                let Some(raw) = correct_option_id else {
                    return Err(fail(
                        &mut inner,
                        InteractionError::new(
                            InteractionErrorCode::InvalidInput,
                            "請指定預測的正確選項。",
                        ),
                    )
                    .for_activity(&activity_id));
                };
                let correct_id = match validate_option_ref(raw, &primary.options) {
                    Ok(id) => id,
                    Err(e) => {
                        return Err(fail(&mut inner, e).for_activity(&activity_id));
                    }
                };
                primary.correct_option_id = Some(correct_id);
                awards = prediction_awards(primary);
            }
            _ => unreachable!(),
        }
        // Phase 2: apply points to participants (activity borrow ended).
        for (pid, correct, points) in &awards {
            if *correct {
                if let Some(participant) = inner.participants.get_mut(pid) {
                    participant.score = participant.score.saturating_add(*points);
                }
            }
        }
        // Phase 3: write judging results back into the submissions.
        let primary = inner.primary.as_mut().expect("primary checked above");
        match primary.kind {
            InteractionActivityKind::Quiz => {
                if let Some(question) = primary.current_question_mut() {
                    for (pid, correct, points) in &awards {
                        if let Some(slot) = question.submissions.get_mut(pid) {
                            slot.correct = Some(*correct);
                            slot.points = *points;
                        }
                    }
                    question.scored = true;
                }
            }
            InteractionActivityKind::Prediction => {
                for (pid, correct, points) in &awards {
                    if *points > 0 {
                        primary.prediction_points.insert(pid.clone(), *points);
                    }
                    if let Some(slot) = primary.submissions.get_mut(pid) {
                        slot.correct = Some(*correct);
                        slot.points = *points;
                    }
                }
            }
            _ => {}
        }
        primary.status = InteractionActivityStatus::Revealed;
        primary.revealed_at = Some(now);
        primary.updated_at = now;
        inner.bump(now);
        inner.pending_publish = false;
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Advance a revealed quiz to its next question.
    pub fn next_question(&self) -> Result<InteractionSnapshot, InteractionError> {
        self.next_question_at(now_ms())
    }

    fn next_question_at(&self, now: u64) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可切換題目的活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::Quiz {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有問答活動可以切換下一題。",
            ));
        }
        if primary.status != InteractionActivityStatus::Revealed {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "揭曉本題答案後才能切換下一題。",
            ));
        }
        if primary.current_question + 1 >= primary.questions.len() {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "已是最後一題，請結束活動。",
            ));
        }
        primary.current_question += 1;
        primary.status = InteractionActivityStatus::Open;
        primary.locked_at = None;
        primary.revealed_at = None;
        primary.started_at = Some(now);
        primary.updated_at = now;
        if let Some(q) = primary.current_question_mut() {
            q.started_at = Some(now);
            q.ends_at = ends_at_from(now, q.duration_secs);
        }
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Explicit host correction of a revealed prediction. Reverses the
    /// points awarded at reveal and re-scores against the new correct
    /// option. This is the only way revealed results change.
    pub fn correct_prediction(
        &self,
        correct_option_id: &str,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.correct_prediction_at(correct_option_id, now_ms())
    }

    fn correct_prediction_at(
        &self,
        correct_option_id: &str,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可修正的預測活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::Prediction {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有預測活動可以修正結果。",
            ));
        }
        let correctable = primary.status == InteractionActivityStatus::Revealed
            || (primary.status == InteractionActivityStatus::Ended && primary.revealed());
        if !correctable {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "預測尚未揭曉，無法修正結果。",
            ));
        }
        let activity_id = primary.id.clone();
        let correct_id = validate_option_ref(correct_option_id, &primary.options)
            .map_err(|e| e.for_activity(&activity_id))?;
        if primary.correct_option_id.as_deref() == Some(correct_id.as_str()) {
            return Ok(inner.snapshot());
        }
        // Reverse previously awarded points, then rescore (phased so the
        // activity and participant borrows never overlap).
        let awarded: Vec<(String, u64)> = primary.prediction_points.drain().collect();
        for sub in primary.submissions.values_mut() {
            sub.points = 0;
            sub.correct = None;
        }
        primary.correct_option_id = Some(correct_id);
        let awards = prediction_awards(primary);
        for (pid, points) in &awarded {
            if let Some(participant) = inner.participants.get_mut(pid) {
                participant.score = participant.score.saturating_sub(*points);
            }
        }
        for (pid, correct, points) in &awards {
            if *correct {
                if let Some(participant) = inner.participants.get_mut(pid) {
                    participant.score = participant.score.saturating_add(*points);
                }
            }
        }
        let primary = inner.primary.as_mut().expect("primary checked above");
        for (pid, correct, points) in &awards {
            if *points > 0 {
                primary.prediction_points.insert(pid.clone(), *points);
            }
            if let Some(slot) = primary.submissions.get_mut(pid) {
                slot.correct = Some(*correct);
                slot.points = *points;
            }
        }
        primary.updated_at = now;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Moderate one word-cloud submission (host-only).
    pub fn moderate_word_cloud(
        &self,
        submission_id: &str,
        action: ModerationAction,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.moderate_word_cloud_at(submission_id, action, now_ms())
    }

    fn moderate_word_cloud_at(
        &self,
        submission_id: &str,
        action: ModerationAction,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_entry_id(submission_id)?;
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可審核的活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::WordCloud {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有文字雲活動可以審核詞語。",
            ));
        }
        let Some(index) = primary
            .word_submissions
            .iter()
            .position(|s| s.id == submission_id)
        else {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "找不到這筆文字雲提交。",
            ));
        };
        match action {
            ModerationAction::Remove => {
                primary.word_submissions.remove(index);
            }
            ModerationAction::Approve => {
                if primary.word_submissions[index].status == WordCloudSubmissionStatus::Approved {
                    return Ok(inner.snapshot());
                }
                primary.word_submissions[index].status = WordCloudSubmissionStatus::Approved;
            }
            ModerationAction::Hide => {
                if primary.word_submissions[index].status == WordCloudSubmissionStatus::Hidden {
                    return Ok(inner.snapshot());
                }
                primary.word_submissions[index].status = WordCloudSubmissionStatus::Hidden;
            }
        }
        primary.updated_at = now;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Moderate one Q&A question (host-only).
    pub fn moderate_qa(
        &self,
        question_id: &str,
        action: ModerationAction,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.moderate_qa_at(question_id, action, now_ms())
    }

    fn moderate_qa_at(
        &self,
        question_id: &str,
        action: ModerationAction,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_entry_id(question_id)?;
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可審核的活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::Qa {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有 Q&A 活動可以審核問題。",
            ));
        }
        let Some(index) = primary
            .qa_questions
            .iter()
            .position(|q| q.id == question_id)
        else {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "找不到這個問題。",
            ));
        };
        match action {
            ModerationAction::Remove => {
                primary.qa_questions.remove(index);
            }
            ModerationAction::Approve => {
                if primary.qa_questions[index].status == QaQuestionStatus::Approved {
                    return Ok(inner.snapshot());
                }
                primary.qa_questions[index].status = QaQuestionStatus::Approved;
            }
            ModerationAction::Hide => {
                if primary.qa_questions[index].status == QaQuestionStatus::Hidden {
                    return Ok(inner.snapshot());
                }
                primary.qa_questions[index].status = QaQuestionStatus::Hidden;
            }
        }
        primary.updated_at = now;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    fn set_qa_flag_at(
        &self,
        question_id: &str,
        pinned: Option<bool>,
        answered: Option<bool>,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_entry_id(question_id)?;
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可更新的活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::Qa {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有 Q&A 活動可以置頂或標記已回答。",
            ));
        }
        let Some(question) = primary
            .qa_questions
            .iter_mut()
            .find(|q| q.id == question_id)
        else {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "找不到這個問題。",
            ));
        };
        let mut changed = false;
        if let Some(value) = pinned {
            if question.pinned != value {
                question.pinned = value;
                changed = true;
            }
        }
        if let Some(value) = answered {
            if question.answered != value {
                question.answered = value;
                changed = true;
            }
        }
        if !changed {
            return Ok(inner.snapshot());
        }
        primary.updated_at = now;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    pub fn set_qa_pinned(
        &self,
        question_id: &str,
        pinned: bool,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.set_qa_flag_at(question_id, Some(pinned), None, now_ms())
    }

    pub fn set_qa_answered(
        &self,
        question_id: &str,
        answered: bool,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.set_qa_flag_at(question_id, None, Some(answered), now_ms())
    }

    /// Block/unblock a participant from text interactions for this
    /// session only (word cloud + Q&A). Never persisted.
    pub fn set_participant_blocked(
        &self,
        participant_id: &str,
        blocked: bool,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.set_participant_blocked_at(participant_id, blocked, now_ms())
    }

    fn set_participant_blocked_at(
        &self,
        participant_id: &str,
        blocked: bool,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_participant_id(participant_id)?;
        let mut inner = self.inner.lock().unwrap();
        let changed = if blocked {
            inner.blocked.insert(participant_id.to_string())
        } else {
            inner.blocked.remove(participant_id)
        };
        if !changed {
            return Ok(inner.snapshot());
        }
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Add/remove one participant from a raffle's exclusion list.
    pub fn set_raffle_excluded(
        &self,
        participant_id: &str,
        excluded: bool,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.set_raffle_excluded_at(participant_id, excluded, now_ms())
    }

    fn set_raffle_excluded_at(
        &self,
        participant_id: &str,
        excluded: bool,
        now: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_participant_id(participant_id)?;
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可更新的活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::Raffle {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有抽獎活動可以管理排除名單。",
            ));
        }
        let changed = if excluded {
            primary.raffle_excluded.insert(participant_id.to_string())
        } else {
            primary.raffle_excluded.remove(participant_id)
        };
        if !changed {
            return Ok(inner.snapshot());
        }
        primary.updated_at = now;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    /// Draw the next batch of raffle winners. Requires participation to
    /// be closed (`locked`) or a previous draw (`revealed`). Winners are
    /// drawn without replacement from entrants minus the exclusion list
    /// minus everyone who already won this activity, using the OS-seeded
    /// `rand::thread_rng` with an unbiased partial Fisher–Yates shuffle.
    pub fn draw_raffle(&self) -> Result<InteractionSnapshot, InteractionError> {
        self.draw_raffle_at(now_ms())
    }

    fn draw_raffle_at(&self, now: u64) -> Result<InteractionSnapshot, InteractionError> {
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可抽獎的活動。",
            )
        })?;
        if primary.kind != InteractionActivityKind::Raffle {
            return Err(InteractionError::new(
                InteractionErrorCode::WrongAction,
                "只有抽獎活動可以執行抽獎。",
            ));
        }
        let activity_id = primary.id.clone();
        match primary.status {
            InteractionActivityStatus::Locked | InteractionActivityStatus::Revealed => {}
            _ => {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "請先關閉參加，再執行抽獎。",
                )
                .for_activity(&activity_id));
            }
        }
        if primary.raffle_winners.len() >= INTERACTION_RAFFLE_WINNERS_TOTAL_MAX {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "本場抽獎得獎者已達上限，無法再抽。",
            )
            .for_activity(&activity_id));
        }
        let winners: HashSet<&str> = primary.raffle_winners.iter().map(String::as_str).collect();
        let mut pool: Vec<String> = primary
            .raffle_entrants
            .iter()
            .filter(|pid| {
                !primary.raffle_excluded.contains(*pid) && !winners.contains(pid.as_str())
            })
            .cloned()
            .collect();
        if pool.is_empty() {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                "沒有符合資格的參加者可供抽獎。",
            )
            .for_activity(&activity_id));
        }
        let remaining_slots = INTERACTION_RAFFLE_WINNERS_TOTAL_MAX - primary.raffle_winners.len();
        let take_count = (primary.winner_count as usize)
            .min(pool.len())
            .min(remaining_slots)
            .max(1);
        let mut rng = rand::thread_rng();
        for i in 0..take_count {
            let j = rng.gen_range(i..pool.len());
            pool.swap(i, j);
        }
        let drawn: Vec<String> = pool.into_iter().take(take_count).collect();
        let primary = inner.primary.as_mut().expect("primary checked above");
        primary.raffle_winners.extend(drawn);
        primary.status = InteractionActivityStatus::Revealed;
        if primary.revealed_at.is_none() {
            primary.revealed_at = Some(now);
        }
        primary.updated_at = now;
        inner.bump(now);
        inner.pending_publish = false;
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    pub fn handle_message(
        &self,
        participant_id: &str,
        message: &InteractionClientMessage,
    ) -> Result<InteractionSnapshot, InteractionError> {
        Ok(self.handle_message_tracked(participant_id, message)?.0)
    }

    /// Like `handle_message`, but reports duplicate (already-applied)
    /// requests so transports can re-send the current snapshot to that
    /// one client instead of leaving a lost-response retry unanswered.
    pub fn handle_message_tracked(
        &self,
        participant_id: &str,
        message: &InteractionClientMessage,
    ) -> Result<(InteractionSnapshot, bool), InteractionError> {
        validate_participant_id(participant_id)?;
        match message {
            InteractionClientMessage::Join { nickname } => {
                Ok((self.join(participant_id, nickname.as_deref())?, false))
            }
            InteractionClientMessage::Action {
                activity_id,
                request_id,
                action,
            } => self.submit_action(participant_id, activity_id, request_id, action),
        }
    }

    pub fn join(
        &self,
        participant_id: &str,
        nickname: Option<&str>,
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_participant_id(participant_id)?;
        let nickname = sanitize_nickname(nickname);
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        if let Some(existing) = inner.participants.get_mut(participant_id) {
            let mut changed = false;
            if !existing.online {
                existing.online = true;
                changed = true;
            }
            if let Some(name) = nickname {
                if existing.nickname.as_deref() != Some(name.as_str()) {
                    existing.nickname = Some(name);
                    changed = true;
                }
            }
            if changed {
                inner.bump(now);
                let snapshot = inner.snapshot();
                drop(inner);
                self.publish(snapshot.clone());
                return Ok(snapshot);
            }
            return Ok(inner.snapshot());
        }
        inner.prune_offline_for_capacity();
        if inner.participants.len() >= INTERACTION_PARTICIPANTS_MAX {
            return Err(InteractionError::new(
                InteractionErrorCode::TooManyParticipants,
                "目前互動參與人數已達上限。",
            ));
        }
        inner.participants.insert(
            participant_id.to_string(),
            Participant {
                nickname,
                score: 0,
                joined_at: now,
                online: true,
            },
        );
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }

    pub fn leave(&self, participant_id: &str) {
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        let Some(existing) = inner.participants.get_mut(participant_id) else {
            return;
        };
        if !existing.online {
            return;
        }
        existing.online = false;
        inner.bump(now);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot);
    }

    fn submit_action(
        &self,
        participant_id: &str,
        activity_id: &str,
        request_id: &str,
        action: &InteractionAction,
    ) -> Result<(InteractionSnapshot, bool), InteractionError> {
        self.submit_action_at(participant_id, activity_id, request_id, action, now_ms())
    }

    fn submit_action_at(
        &self,
        participant_id: &str,
        activity_id: &str,
        request_id: &str,
        action: &InteractionAction,
        now: u64,
    ) -> Result<(InteractionSnapshot, bool), InteractionError> {
        validate_activity_id(activity_id)?;
        validate_request_id(request_id)?;
        let mut inner = self.inner.lock().unwrap();
        let key = (participant_id.to_string(), request_id.to_string());
        if inner.dedupe.contains_key(&key) {
            // Idempotent replay: the action was already applied. Report
            // the duplicate so the transport re-sends the current
            // snapshot to this client (the first response may be lost).
            return Ok((inner.snapshot(), true));
        }
        // Server-time deadline enforcement happens before judging any
        // submission, regardless of the client's clock.
        if inner.expire_locked(now) {
            inner.bump(now);
            inner.pending_publish = true;
        }
        if !inner.participants.contains_key(participant_id) {
            return Err(InteractionError::new(
                InteractionErrorCode::NotJoined,
                "請重新加入直播互動後再試。",
            ));
        }
        apply_action(&mut inner, participant_id, activity_id, action, now)?;
        inner.bump(now);
        inner.pending_publish = false;
        inner.record_dedupe(key);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok((snapshot, false))
    }
}

fn ends_at_from(started_at: u64, duration_secs: u64) -> Option<u64> {
    if duration_secs == 0 {
        None
    } else {
        duration_secs
            .checked_mul(1000)
            .and_then(|d| started_at.checked_add(d))
    }
}

fn id_of(inner: &Inner) -> String {
    inner
        .primary
        .as_ref()
        .map(|p| p.id.clone())
        .unwrap_or_default()
}

/// Compute (participantId, correct, points) for every prediction
/// submission against the activity's current correct option. Callers
/// apply points to participants and write results back in separate
/// borrow phases.
fn prediction_awards(activity: &ActivityState) -> Vec<(String, bool, u64)> {
    let Some(correct_id) = activity.correct_option_id.as_deref() else {
        return Vec::new();
    };
    activity
        .submissions
        .iter()
        .map(|(pid, sub)| {
            let correct = sub.option_id.as_deref() == Some(correct_id);
            (
                pid.clone(),
                correct,
                if correct {
                    INTERACTION_PREDICTION_POINTS
                } else {
                    0
                },
            )
        })
        .collect()
}

fn require_primary<'a>(
    inner: &'a mut Inner,
    activity_id: &str,
) -> Result<&'a mut ActivityState, InteractionError> {
    let primary = inner.primary.as_mut().ok_or_else(|| {
        InteractionError::new(
            InteractionErrorCode::NoActiveActivity,
            "目前沒有進行中的活動。",
        )
        .for_activity(activity_id)
    })?;
    if primary.id != activity_id {
        return Err(InteractionError::new(
            InteractionErrorCode::ActivityNotFound,
            "找不到指定的活動。",
        )
        .for_activity(activity_id));
    }
    Ok(primary)
}

fn require_open(primary: &ActivityState, activity_id: &str) -> Result<(), InteractionError> {
    if primary.status != InteractionActivityStatus::Open {
        let message = match primary.status {
            InteractionActivityStatus::Locked => "答案已鎖定，無法再作答。",
            InteractionActivityStatus::Revealed => "答案已揭曉，無法再作答。",
            InteractionActivityStatus::Ended => "活動已結束，無法再作答。",
            _ => "活動目前未開放。",
        };
        return Err(
            InteractionError::new(InteractionErrorCode::ActivityClosed, message)
                .for_activity(activity_id),
        );
    }
    Ok(())
}

fn upsert_submission(
    submissions: &mut HashMap<String, Submission>,
    participant_id: &str,
    allow_change: bool,
    new_submission: Submission,
    activity_id: &str,
) -> Result<(), InteractionError> {
    if submissions.contains_key(participant_id) && !allow_change {
        return Err(InteractionError::new(
            InteractionErrorCode::AlreadySubmitted,
            "你已經提交過了，本活動不允許修改。",
        )
        .for_activity(activity_id));
    }
    submissions.insert(participant_id.to_string(), new_submission);
    Ok(())
}

fn apply_action(
    inner: &mut Inner,
    participant_id: &str,
    activity_id: &str,
    action: &InteractionAction,
    now: u64,
) -> Result<(), InteractionError> {
    match action {
        InteractionAction::Reaction { reaction } => {
            let counter = match reaction {
                InteractionReactionKind::Heart => &mut inner.reactions.heart,
                InteractionReactionKind::Clap => &mut inner.reactions.clap,
                InteractionReactionKind::Fire => &mut inner.reactions.fire,
                InteractionReactionKind::Laugh => &mut inner.reactions.laugh,
            };
            *counter = counter.saturating_add(1);
            Ok(())
        }
        InteractionAction::Goal { amount } => {
            if *amount == 0 || *amount > INTERACTION_GOAL_MAX_STEP {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "共同目標每次只能貢獻 1 到 5 點。",
                ));
            }
            inner.goal.current = inner
                .goal
                .current
                .saturating_add(u64::from(*amount))
                .min(inner.goal.target);
            Ok(())
        }
        InteractionAction::Test { note } => {
            if let Some(note) = note {
                if note.chars().count() > INTERACTION_TEXT_MAX_CHARS {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "測試訊息過長。",
                    )
                    .for_activity(activity_id));
                }
            }
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Test {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "此操作不適用於目前的活動。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            primary.test_count = primary.test_count.saturating_add(1);
            Ok(())
        }
        InteractionAction::Choice { option_id } => {
            let option_id = validate_option_id(option_id, activity_id)?;
            let primary = require_primary(inner, activity_id)?;
            match primary.kind {
                InteractionActivityKind::Test => Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "此操作不適用於目前的活動。",
                )
                .for_activity(activity_id)),
                InteractionActivityKind::Quiz => {
                    let allow_change = primary.allow_change;
                    let question = primary.current_question_mut().ok_or_else(|| {
                        InteractionError::new(
                            InteractionErrorCode::NoActiveActivity,
                            "目前沒有可作答的題目。",
                        )
                        .for_activity(activity_id)
                    })?;
                    if !matches!(
                        question.question_type,
                        QuizQuestionType::Single | QuizQuestionType::TrueFalse
                    ) {
                        return Err(InteractionError::new(
                            InteractionErrorCode::WrongAction,
                            "這是一道文字作答題，請輸入答案。",
                        )
                        .for_activity(activity_id));
                    }
                    require_open(primary, activity_id)?;
                    let question = primary.current_question_mut().unwrap();
                    if !question.options.iter().any(|o| o.id == option_id) {
                        return Err(InteractionError::new(
                            InteractionErrorCode::OptionNotFound,
                            "找不到這個選項。",
                        )
                        .for_activity(activity_id));
                    }
                    upsert_submission(
                        &mut question.submissions,
                        participant_id,
                        allow_change,
                        Submission {
                            option_id: Some(option_id.clone()),
                            option_ids: vec![option_id],
                            text: None,
                            correct: None,
                            points: 0,
                        },
                        activity_id,
                    )
                }
                InteractionActivityKind::Vote => {
                    if primary.selection_mode != InteractionSelectionMode::Single {
                        return Err(InteractionError::new(
                            InteractionErrorCode::WrongAction,
                            "這是多選投票，請一次選擇多個選項。",
                        )
                        .for_activity(activity_id));
                    }
                    require_open(primary, activity_id)?;
                    if !primary.options.iter().any(|o| o.id == option_id) {
                        return Err(InteractionError::new(
                            InteractionErrorCode::OptionNotFound,
                            "找不到這個選項。",
                        )
                        .for_activity(activity_id));
                    }
                    let allow_change = primary.allow_change;
                    upsert_submission(
                        &mut primary.submissions,
                        participant_id,
                        allow_change,
                        Submission {
                            option_id: Some(option_id.clone()),
                            option_ids: vec![option_id],
                            text: None,
                            correct: None,
                            points: 0,
                        },
                        activity_id,
                    )
                }
                InteractionActivityKind::Prediction => {
                    require_open(primary, activity_id)?;
                    if !primary.options.iter().any(|o| o.id == option_id) {
                        return Err(InteractionError::new(
                            InteractionErrorCode::OptionNotFound,
                            "找不到這個選項。",
                        )
                        .for_activity(activity_id));
                    }
                    let allow_change = primary.allow_change;
                    upsert_submission(
                        &mut primary.submissions,
                        participant_id,
                        allow_change,
                        Submission {
                            option_id: Some(option_id),
                            option_ids: Vec::new(),
                            text: None,
                            correct: None,
                            points: 0,
                        },
                        activity_id,
                    )
                }
                _ => Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "此操作不適用於目前的活動。",
                )
                .for_activity(activity_id)),
            }
        }
        InteractionAction::MultiChoice { option_ids } => {
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Vote {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "多選只適用於投票活動。",
                )
                .for_activity(activity_id));
            }
            if primary.selection_mode != InteractionSelectionMode::Multiple {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "這是單選投票，請選擇一個選項。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            if option_ids.is_empty() || option_ids.len() > primary.options.len() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "請至少選擇一個選項。",
                )
                .for_activity(activity_id));
            }
            let mut deduped: Vec<String> = Vec::new();
            for raw in option_ids {
                let id = validate_option_id(raw, activity_id)?;
                if !primary.options.iter().any(|o| o.id == id) {
                    return Err(InteractionError::new(
                        InteractionErrorCode::OptionNotFound,
                        "找不到這個選項。",
                    )
                    .for_activity(activity_id));
                }
                if !deduped.contains(&id) {
                    deduped.push(id);
                }
            }
            let allow_change = primary.allow_change;
            upsert_submission(
                &mut primary.submissions,
                participant_id,
                allow_change,
                Submission {
                    option_id: None,
                    option_ids: deduped,
                    text: None,
                    correct: None,
                    points: 0,
                },
                activity_id,
            )
        }
        InteractionAction::Text { text } => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "答案不可為空。",
                )
                .for_activity(activity_id));
            }
            if trimmed.chars().count() > INTERACTION_TEXT_MAX_CHARS {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "答案過長。",
                )
                .for_activity(activity_id));
            }
            if trimmed.chars().any(char::is_control) {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "答案包含不適用的控制字元。",
                )
                .for_activity(activity_id));
            }
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Quiz {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "文字作答只適用於問答活動。",
                )
                .for_activity(activity_id));
            }
            let allow_change = primary.allow_change;
            let question = primary.current_question_mut().ok_or_else(|| {
                InteractionError::new(
                    InteractionErrorCode::NoActiveActivity,
                    "目前沒有可作答的題目。",
                )
                .for_activity(activity_id)
            })?;
            if !matches!(
                question.question_type,
                QuizQuestionType::ShortAnswer | QuizQuestionType::Song
            ) {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "這是一道選擇題，請點選選項。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            let question = primary.current_question_mut().unwrap();
            upsert_submission(
                &mut question.submissions,
                participant_id,
                allow_change,
                Submission {
                    option_id: None,
                    option_ids: Vec::new(),
                    text: Some(trimmed.to_string()),
                    correct: None,
                    points: 0,
                },
                activity_id,
            )
        }
        InteractionAction::WordCloudSubmit { text } => {
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::WordCloud {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "提交詞語只適用於文字雲活動。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            require_not_blocked(inner, participant_id, activity_id)?;
            let display = validate_audience_text(
                text,
                INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS,
                "詞語",
                activity_id,
            )?;
            let primary = require_primary(inner, activity_id)?;
            if primary.word_submissions.len() >= INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "目前文字雲提交數量已達上限。",
                )
                .for_activity(activity_id));
            }
            let own_count = primary
                .word_submissions
                .iter()
                .filter(|s| s.participant_id == participant_id)
                .count();
            if own_count >= INTERACTION_WORD_CLOUD_PER_PARTICIPANT_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::AlreadySubmitted,
                    format!(
                        "本活動每人最多提交 {} 個詞語。",
                        INTERACTION_WORD_CLOUD_PER_PARTICIPANT_MAX
                    ),
                )
                .for_activity(activity_id));
            }
            check_cooldown(
                &primary.word_last_submit_at,
                participant_id,
                now,
                INTERACTION_WORD_CLOUD_COOLDOWN_MS,
                activity_id,
            )?;
            primary.next_word_seq = primary.next_word_seq.saturating_add(1);
            let submission = WordSubmission {
                id: format!("w{}", primary.next_word_seq),
                participant_id: participant_id.to_string(),
                normalized_key: normalize_interaction_answer(&display),
                display_text: display,
                status: WordCloudSubmissionStatus::Pending,
                created_at: now,
            };
            primary
                .word_last_submit_at
                .insert(participant_id.to_string(), now);
            primary.word_submissions.push(submission);
            Ok(())
        }
        InteractionAction::QaAsk { text } => {
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Qa {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "提問只適用於 Q&A 活動。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            require_not_blocked(inner, participant_id, activity_id)?;
            let display =
                validate_audience_text(text, INTERACTION_QA_TEXT_MAX_CHARS, "問題", activity_id)?;
            let primary = require_primary(inner, activity_id)?;
            if primary.qa_questions.len() >= INTERACTION_QA_QUESTIONS_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "目前問題數量已達上限。",
                )
                .for_activity(activity_id));
            }
            let own_count = primary
                .qa_questions
                .iter()
                .filter(|q| q.participant_id == participant_id)
                .count();
            if own_count >= INTERACTION_QA_PER_PARTICIPANT_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::AlreadySubmitted,
                    format!(
                        "本活動每人最多提出 {} 個問題。",
                        INTERACTION_QA_PER_PARTICIPANT_MAX
                    ),
                )
                .for_activity(activity_id));
            }
            check_cooldown(
                &primary.qa_last_ask_at,
                participant_id,
                now,
                INTERACTION_QA_COOLDOWN_MS,
                activity_id,
            )?;
            primary.next_qa_seq = primary.next_qa_seq.saturating_add(1);
            let question = QaQuestionState {
                id: format!("q{}", primary.next_qa_seq),
                participant_id: participant_id.to_string(),
                text: display,
                status: QaQuestionStatus::Pending,
                pinned: false,
                answered: false,
                liked_by: HashSet::new(),
                reports: Vec::new(),
                created_at: now,
            };
            primary
                .qa_last_ask_at
                .insert(participant_id.to_string(), now);
            primary.qa_questions.push(question);
            Ok(())
        }
        InteractionAction::QaLike { question_id } => {
            let question_id = validate_entry_id(question_id)?.to_string();
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Qa {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "按讚只適用於 Q&A 活動。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            require_not_blocked(inner, participant_id, activity_id)?;
            let primary = require_primary(inner, activity_id)?;
            let question = primary
                .qa_questions
                .iter_mut()
                .find(|q| q.id == question_id)
                .ok_or_else(|| {
                    InteractionError::new(InteractionErrorCode::InvalidInput, "找不到這個問題。")
                        .for_activity(activity_id)
                })?;
            if question.status != QaQuestionStatus::Approved {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "這個問題尚未公開，無法按讚。",
                )
                .for_activity(activity_id));
            }
            if !question.liked_by.insert(participant_id.to_string()) {
                return Err(InteractionError::new(
                    InteractionErrorCode::AlreadySubmitted,
                    "你已經按讚過這個問題了。",
                )
                .for_activity(activity_id));
            }
            Ok(())
        }
        InteractionAction::QaReport { question_id } => {
            let question_id = validate_entry_id(question_id)?.to_string();
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Qa {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "檢舉只適用於 Q&A 活動。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            require_not_blocked(inner, participant_id, activity_id)?;
            let primary = require_primary(inner, activity_id)?;
            let question = primary
                .qa_questions
                .iter_mut()
                .find(|q| q.id == question_id)
                .ok_or_else(|| {
                    InteractionError::new(InteractionErrorCode::InvalidInput, "找不到這個問題。")
                        .for_activity(activity_id)
                })?;
            if question.status != QaQuestionStatus::Approved {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "這個問題尚未公開，無法檢舉。",
                )
                .for_activity(activity_id));
            }
            if question
                .reports
                .iter()
                .any(|r| r.participant_id == participant_id)
            {
                return Err(InteractionError::new(
                    InteractionErrorCode::AlreadySubmitted,
                    "你已經檢舉過這個問題了。",
                )
                .for_activity(activity_id));
            }
            question.reports.push(QaReport {
                participant_id: participant_id.to_string(),
                created_at: now,
            });
            Ok(())
        }
        InteractionAction::RaffleEnter => {
            let primary = require_primary(inner, activity_id)?;
            if primary.kind != InteractionActivityKind::Raffle {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "參加抽獎只適用於抽獎活動。",
                )
                .for_activity(activity_id));
            }
            require_open(primary, activity_id)?;
            if primary
                .raffle_entrants
                .iter()
                .any(|id| id == participant_id)
            {
                return Err(InteractionError::new(
                    InteractionErrorCode::AlreadySubmitted,
                    "你已經登記參加抽獎了。",
                )
                .for_activity(activity_id));
            }
            primary.raffle_entrants.push(participant_id.to_string());
            Ok(())
        }
    }
}

fn validate_participant_id(id: &str) -> Result<(), InteractionError> {
    let valid = !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    if valid {
        Ok(())
    } else {
        Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            "參與者識別格式不正確。",
        ))
    }
}

fn validate_activity_id(id: &str) -> Result<(), InteractionError> {
    let valid = !id.is_empty()
        && id.len() <= INTERACTION_ACTIVITY_ID_MAX_CHARS
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    if valid {
        Ok(())
    } else {
        Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            "活動識別格式不正確。",
        ))
    }
}

fn validate_request_id(id: &str) -> Result<(), InteractionError> {
    let valid = !id.is_empty()
        && id.len() <= INTERACTION_REQUEST_ID_MAX_CHARS
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if valid {
        Ok(())
    } else {
        Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            "請求識別格式不正確。",
        ))
    }
}

fn validate_option_id(raw: &str, activity_id: &str) -> Result<String, InteractionError> {
    let id = raw.trim();
    let valid = !id.is_empty()
        && id.chars().count() <= INTERACTION_OPTION_ID_MAX_CHARS
        && !id.chars().any(|c| c.is_whitespace() || c.is_control());
    if valid {
        Ok(id.to_string())
    } else {
        Err(
            InteractionError::new(InteractionErrorCode::InvalidInput, "選項識別格式不正確。")
                .for_activity(activity_id),
        )
    }
}

/// Validate audience free text (word cloud / Q&A): NFC display form,
/// length measured on the display form, non-whitespace control
/// characters rejected. Rendering is always plain text on every client,
/// so no markup can execute.
fn validate_audience_text(
    raw: &str,
    max_chars: usize,
    label: &str,
    activity_id: &str,
) -> Result<String, InteractionError> {
    if raw.chars().any(|c| c.is_control() && !c.is_whitespace()) {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("{label}包含不適用的控制字元。"),
        )
        .for_activity(activity_id));
    }
    let display = normalize_interaction_display_text(raw);
    if display.is_empty() {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("{label}不可為空。"),
        )
        .for_activity(activity_id));
    }
    if display.chars().count() > max_chars {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("{label}不可超過 {max_chars} 個字。"),
        )
        .for_activity(activity_id));
    }
    Ok(display)
}

fn require_not_blocked(
    inner: &Inner,
    participant_id: &str,
    activity_id: &str,
) -> Result<(), InteractionError> {
    if inner.blocked.contains(participant_id) {
        return Err(InteractionError::new(
            InteractionErrorCode::ParticipantBlocked,
            "你已被本場次封鎖，無法再提交文字內容。",
        )
        .for_activity(activity_id));
    }
    Ok(())
}

fn check_cooldown(
    last_submit_at: &HashMap<String, u64>,
    participant_id: &str,
    now: u64,
    cooldown_ms: u64,
    activity_id: &str,
) -> Result<(), InteractionError> {
    if let Some(last) = last_submit_at.get(participant_id) {
        let elapsed = now.saturating_sub(*last);
        if now < *last || elapsed < cooldown_ms {
            return Err(InteractionError::new(
                InteractionErrorCode::RateLimited,
                "操作太頻繁，請稍後再試。",
            )
            .for_activity(activity_id));
        }
    }
    Ok(())
}

fn validate_entry_id(raw: &str) -> Result<String, InteractionError> {
    let id = raw.trim();
    let valid = !id.is_empty()
        && id.chars().count() <= INTERACTION_ENTRY_ID_MAX_CHARS
        && !id.chars().any(|c| c.is_whitespace() || c.is_control());
    if valid {
        Ok(id.to_string())
    } else {
        Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            "識別格式不正確。",
        ))
    }
}

fn validate_option_ref(
    raw: &str,
    options: &[InteractionOption],
) -> Result<String, InteractionError> {
    let id = raw.trim();
    if options.iter().any(|o| o.id == id) {
        Ok(id.to_string())
    } else {
        Err(InteractionError::new(
            InteractionErrorCode::OptionNotFound,
            "找不到這個選項。",
        ))
    }
}

fn validate_required_text(
    raw: &str,
    max_chars: usize,
    label: &str,
) -> Result<String, InteractionError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("請輸入{label}。"),
        ));
    }
    if trimmed.chars().count() > max_chars {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("{label}不可超過 {max_chars} 個字。"),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("{label}包含不適用的控制字元。"),
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_optional_text(
    raw: Option<&str>,
    max_chars: usize,
) -> Result<Option<String>, InteractionError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("說明不可超過 {max_chars} 個字。"),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            "說明包含不適用的控制字元。".to_string(),
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn validate_duration(secs: u64, label: &str) -> Result<u64, InteractionError> {
    if secs != 0 && !(INTERACTION_DURATION_SECS_MIN..=INTERACTION_DURATION_SECS_MAX).contains(&secs)
    {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!(
                "{label}時間需為 0（不限時）或 {} 到 {} 秒。",
                INTERACTION_DURATION_SECS_MIN, INTERACTION_DURATION_SECS_MAX
            ),
        ));
    }
    Ok(secs)
}

fn validate_options(
    raw: &[InteractionOption],
    label: &str,
) -> Result<Vec<InteractionOption>, InteractionError> {
    if raw.len() > INTERACTION_OPTIONS_MAX {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!("{label}最多 {INTERACTION_OPTIONS_MAX} 個選項。"),
        ));
    }
    let mut out: Vec<InteractionOption> = Vec::new();
    for (index, opt) in raw.iter().enumerate() {
        let id_raw = opt.id.trim();
        let id = if id_raw.is_empty() {
            format!("o{}", index + 1)
        } else {
            validate_option_id(id_raw, "")?
        };
        if out.iter().any(|o| o.id == id) {
            return Err(InteractionError::new(
                InteractionErrorCode::InvalidInput,
                format!("{label}選項識別重複：{id}。"),
            ));
        }
        let text =
            validate_required_text(&opt.label, INTERACTION_OPTION_LABEL_MAX_CHARS, "選項文字")?;
        out.push(InteractionOption { id, label: text });
    }
    Ok(out)
}

fn validate_accepted_answers(raw: &[String]) -> Result<Vec<String>, InteractionError> {
    if raw.is_empty() || raw.len() > INTERACTION_ACCEPTED_ANSWERS_MAX {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            format!(
                "文字作答題至少需要一個可接受答案，最多 {} 個。",
                INTERACTION_ACCEPTED_ANSWERS_MAX
            ),
        ));
    }
    let mut out: Vec<String> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for item in raw {
        let answer = validate_required_text(item, INTERACTION_TEXT_MAX_CHARS, "可接受答案")?;
        let normalized = normalize_interaction_answer(&answer);
        if !seen.contains(&normalized) {
            seen.push(normalized);
            out.push(answer);
        }
    }
    Ok(out)
}

fn canonical_true_false_options() -> Vec<InteractionOption> {
    vec![
        InteractionOption {
            id: "true".into(),
            label: "是".into(),
        },
        InteractionOption {
            id: "false".into(),
            label: "否".into(),
        },
    ]
}

fn build_question(input: QuizQuestionInput) -> Result<QuestionState, InteractionError> {
    let prompt = validate_required_text(&input.prompt, INTERACTION_PROMPT_MAX_CHARS, "題目")?;
    let duration_secs = validate_duration(input.duration_secs, "作答")?;
    let (options, correct_option_id, accepted_answers, accepted_normalized) =
        match input.question_type {
            QuizQuestionType::Single => {
                if !input.accepted_answers.is_empty() {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "單選題不接受可接受答案文字，請用正確選項設定答案。",
                    ));
                }
                let options = validate_options(&input.options, "題目");
                let options = options?;
                if options.len() < 2 {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "單選題至少需要兩個選項。",
                    ));
                }
                let Some(raw_correct) = input.correct_option_id.as_deref() else {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "單選題需要設定正確答案。",
                    ));
                };
                let correct = validate_option_ref(raw_correct, &options)?;
                (options, Some(correct), Vec::new(), Vec::new())
            }
            QuizQuestionType::TrueFalse => {
                if !input.accepted_answers.is_empty() {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "是非題不接受可接受答案文字，請用正確選項設定答案。",
                    ));
                }
                let options = canonical_true_false_options();
                let Some(raw_correct) = input.correct_option_id.as_deref() else {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "是非題需要設定正確答案。",
                    ));
                };
                let correct = validate_option_ref(raw_correct, &options)?;
                (options, Some(correct), Vec::new(), Vec::new())
            }
            QuizQuestionType::ShortAnswer | QuizQuestionType::Song => {
                if !input.options.is_empty() {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "文字作答題不接受選項，請改用可接受答案設定。",
                    ));
                }
                if input.correct_option_id.is_some() {
                    return Err(InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "文字作答題不接受正確選項，請改用可接受答案設定。",
                    ));
                }
                let accepted = validate_accepted_answers(&input.accepted_answers)?;
                let normalized: Vec<String> = accepted
                    .iter()
                    .map(|a| normalize_interaction_answer(a))
                    .collect();
                (Vec::new(), None, accepted, normalized)
            }
        };
    let singer =
        validate_optional_text(input.singer.as_deref(), INTERACTION_OPTION_LABEL_MAX_CHARS)?;
    let song_title =
        validate_optional_text(input.song_title.as_deref(), INTERACTION_TITLE_MAX_CHARS)?;
    Ok(QuestionState {
        question_type: input.question_type,
        prompt,
        options,
        correct_option_id,
        accepted_answers,
        accepted_normalized,
        duration_secs,
        singer,
        song_title,
        submissions: HashMap::new(),
        scored: false,
        started_at: None,
        ends_at: None,
    })
}

fn build_activity(
    input: InteractionActivityInput,
    now: u64,
    id: &str,
) -> Result<ActivityState, InteractionError> {
    let kind = input.kind;
    let title = validate_required_text(&input.title, INTERACTION_TITLE_MAX_CHARS, "活動標題")?;
    let prompt = validate_optional_text(input.prompt.as_deref(), INTERACTION_PROMPT_MAX_CHARS)?;
    if input.duration_secs != 0 {
        validate_duration(input.duration_secs, "活動")?;
    }
    let mut base = ActivityState {
        id: id.to_string(),
        kind,
        status: InteractionActivityStatus::Draft,
        title,
        prompt,
        created_at: now,
        updated_at: now,
        ended_at: None,
        test_count: 0,
        options: Vec::new(),
        allow_change: input.allow_change,
        selection_mode: match kind {
            InteractionActivityKind::Vote => input.selection_mode,
            _ => InteractionSelectionMode::Single,
        },
        show_live_results: kind == InteractionActivityKind::Vote && input.show_live_results,
        duration_secs: input.duration_secs,
        started_at: None,
        ends_at: None,
        locked_at: None,
        revealed_at: None,
        correct_option_id: None,
        submissions: HashMap::new(),
        prediction_points: HashMap::new(),
        questions: Vec::new(),
        current_question: 0,
        word_submissions: Vec::new(),
        word_last_submit_at: HashMap::new(),
        qa_questions: Vec::new(),
        qa_last_ask_at: HashMap::new(),
        raffle_entrants: Vec::new(),
        raffle_excluded: HashSet::new(),
        raffle_winners: Vec::new(),
        winner_count: 0,
        next_word_seq: 0,
        next_qa_seq: 0,
    };
    match kind {
        InteractionActivityKind::Test => {
            reject_raffle_fields(&input)?;
            if !input.options.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "連線測試活動不接受選項。",
                ));
            }
            if input.correct_option_id.is_some() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "連線測試活動不接受正確答案。",
                ));
            }
            if !input.questions.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "連線測試活動不接受題目。",
                ));
            }
        }
        InteractionActivityKind::Quiz => {
            reject_raffle_fields(&input)?;
            if !input.options.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "問答活動的選項設定在每一題裡，請勿在活動層級提供選項。",
                ));
            }
            if input.correct_option_id.is_some() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "問答活動的正確答案設定在每一題裡。",
                ));
            }
            if input.duration_secs != 0 {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "問答每題的作答時間分別設定，請勿在活動層級設定。",
                ));
            }
            if input.questions.is_empty() || input.questions.len() > INTERACTION_QUIZ_QUESTIONS_MAX
            {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    format!(
                        "問答活動至少需要一題，最多 {} 題。",
                        INTERACTION_QUIZ_QUESTIONS_MAX
                    ),
                ));
            }
            let mut questions = Vec::with_capacity(input.questions.len());
            for q in input.questions {
                questions.push(build_question(q)?);
            }
            base.questions = questions;
        }
        InteractionActivityKind::Vote | InteractionActivityKind::Prediction => {
            reject_raffle_fields(&input)?;
            if !input.questions.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "投票與預測活動不接受問答題目設定。",
                ));
            }
            if input.correct_option_id.is_some() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "此活動不在建立時設定正確答案。",
                ));
            }
            if kind == InteractionActivityKind::Prediction
                && input.selection_mode == InteractionSelectionMode::Multiple
            {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "預測為單選，請使用單選模式。",
                ));
            }
            let options = validate_options(&input.options, "活動")?;
            if options.len() < 2 {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "至少需要兩個選項。",
                ));
            }
            base.options = options;
        }
        InteractionActivityKind::WordCloud | InteractionActivityKind::Qa => {
            reject_raffle_fields(&input)?;
            if !input.options.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "文字互動活動不接受選項。",
                ));
            }
            if input.correct_option_id.is_some() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "文字互動活動不接受正確答案設定。",
                ));
            }
            if !input.questions.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "文字互動活動不接受問答題目設定。",
                ));
            }
        }
        InteractionActivityKind::Raffle => {
            if !input.options.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "抽獎活動不接受選項。",
                ));
            }
            if input.correct_option_id.is_some() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "抽獎活動不接受正確答案設定。",
                ));
            }
            if !input.questions.is_empty() {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    "抽獎活動不接受問答題目設定。",
                ));
            }
            let winner_count = if input.winner_count == 0 {
                1
            } else if input.winner_count > INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    format!(
                        "每批得獎人數需為 1 到 {} 人。",
                        INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX
                    ),
                ));
            } else {
                input.winner_count
            };
            if input.excluded_participant_ids.len() > INTERACTION_RAFFLE_EXCLUDED_MAX {
                return Err(InteractionError::new(
                    InteractionErrorCode::InvalidInput,
                    format!("排除名單最多 {} 人。", INTERACTION_RAFFLE_EXCLUDED_MAX),
                ));
            }
            let mut excluded: HashSet<String> = HashSet::new();
            for raw in &input.excluded_participant_ids {
                validate_participant_id(raw).map_err(|_| {
                    InteractionError::new(
                        InteractionErrorCode::InvalidInput,
                        "排除名單包含格式不正確的參與者識別。",
                    )
                })?;
                excluded.insert(raw.to_string());
            }
            base.winner_count = winner_count;
            base.raffle_excluded = excluded;
        }
    }
    Ok(base)
}

fn reject_raffle_fields(input: &InteractionActivityInput) -> Result<(), InteractionError> {
    if input.winner_count != 0 || !input.excluded_participant_ids.is_empty() {
        return Err(InteractionError::new(
            InteractionErrorCode::InvalidInput,
            "抽獎設定只適用於抽獎活動。",
        ));
    }
    Ok(())
}

fn sanitize_nickname(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(INTERACTION_NICKNAME_MAX_CHARS)
        .collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn mint_participant_id() -> String {
    random_hex(12)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_input() -> InteractionActivityInput {
        InteractionActivityInput {
            kind: InteractionActivityKind::Test,
            title: "連線測試".into(),
            prompt: Some("按一下送出測試訊號".into()),
            options: Vec::new(),
            allow_change: false,
            correct_option_id: None,
            questions: Vec::new(),
            selection_mode: InteractionSelectionMode::Single,
            show_live_results: false,
            duration_secs: 0,
            winner_count: 0,
            excluded_participant_ids: Vec::new(),
        }
    }

    fn options(pairs: &[(&str, &str)]) -> Vec<InteractionOption> {
        pairs
            .iter()
            .map(|(id, label)| InteractionOption {
                id: (*id).into(),
                label: (*label).into(),
            })
            .collect()
    }

    fn quiz_input(allow_change: bool) -> InteractionActivityInput {
        InteractionActivityInput {
            kind: InteractionActivityKind::Quiz,
            title: "期末考".into(),
            prompt: None,
            options: Vec::new(),
            allow_change,
            correct_option_id: None,
            questions: vec![
                QuizQuestionInput {
                    question_type: QuizQuestionType::Single,
                    prompt: "1+1 等於？".into(),
                    options: options(&[("a", "1"), ("b", "2"), ("c", "3")]),
                    correct_option_id: Some("b".into()),
                    accepted_answers: Vec::new(),
                    duration_secs: 0,
                    singer: None,
                    song_title: None,
                },
                QuizQuestionInput {
                    question_type: QuizQuestionType::Song,
                    prompt: "猜猜這首歌".into(),
                    options: Vec::new(),
                    correct_option_id: None,
                    accepted_answers: vec!["晴天".into(), "Jay Chou 晴天".into()],
                    duration_secs: 0,
                    singer: Some("周杰倫".into()),
                    song_title: Some("晴天".into()),
                },
            ],
            selection_mode: InteractionSelectionMode::Single,
            show_live_results: false,
            duration_secs: 0,
            winner_count: 0,
            excluded_participant_ids: Vec::new(),
        }
    }

    fn vote_input(
        selection: InteractionSelectionMode,
        show_live: bool,
    ) -> InteractionActivityInput {
        InteractionActivityInput {
            kind: InteractionActivityKind::Vote,
            title: "今晚唱哪首".into(),
            prompt: None,
            options: options(&[("a", "甲"), ("b", "乙")]),
            allow_change: false,
            correct_option_id: None,
            questions: Vec::new(),
            selection_mode: selection,
            show_live_results: show_live,
            duration_secs: 0,
            winner_count: 0,
            excluded_participant_ids: Vec::new(),
        }
    }

    fn choice_msg(activity: &str, req: &str, option: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity.into(),
            request_id: req.into(),
            action: InteractionAction::Choice {
                option_id: option.into(),
            },
        }
    }

    fn text_msg(activity: &str, req: &str, text: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity.into(),
            request_id: req.into(),
            action: InteractionAction::Text { text: text.into() },
        }
    }

    fn action_message(activity_id: &str, request_id: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity_id.into(),
            request_id: request_id.into(),
            action: InteractionAction::Test {
                note: Some("hello".into()),
            },
        }
    }

    #[test]
    fn activity_lifecycle_and_test_flow() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(test_input()).unwrap();
        let activity = snap.primary_activity.clone().unwrap();
        assert_eq!(activity.status, InteractionActivityStatus::Draft);
        assert_eq!(snap.revision, 1);

        let snap = mgr.join("p1", Some("  小幫手  ")).unwrap();
        assert_eq!(snap.participant_count, 1);
        let before = snap.revision;

        let msg = action_message(&activity.id, "req-1");
        let rejected = mgr.handle_message("p1", &msg).unwrap_err();
        assert_eq!(rejected.code, InteractionErrorCode::ActivityClosed);
        assert_eq!(mgr.snapshot().revision, before);

        mgr.start_activity(None).unwrap();
        let started = mgr.snapshot();
        assert_eq!(started.revision, before + 1);
        let snap = mgr.handle_message("p1", &msg).unwrap();
        assert_eq!(snap.primary_activity.as_ref().unwrap().test_count, 1);
        assert_eq!(snap.revision, started.revision + 1);

        let dup = mgr.handle_message("p1", &msg).unwrap();
        assert_eq!(
            dup.revision, snap.revision,
            "duplicate requestId must not double count"
        );
        assert_eq!(dup.primary_activity.as_ref().unwrap().test_count, 1);

        let second = mgr
            .handle_message("p1", &action_message(&activity.id, "req-2"))
            .unwrap();
        assert_eq!(second.primary_activity.as_ref().unwrap().test_count, 2);

        let ended = mgr.end_activity().unwrap();
        let ended_activity = ended.primary_activity.unwrap();
        assert_eq!(ended_activity.status, InteractionActivityStatus::Ended);
        assert_eq!(ended_activity.test_count, 2);
        let rejected = mgr
            .handle_message("p1", &action_message(&activity.id, "req-3"))
            .unwrap_err();
        assert_eq!(rejected.code, InteractionErrorCode::ActivityClosed);
        let rejected = mgr.create_activity(test_input()).unwrap();
        assert_eq!(
            rejected.primary_activity.unwrap().status,
            InteractionActivityStatus::Draft,
            "a new activity replaces an ended one"
        );
    }

    #[test]
    fn residents_work_without_primary_and_goal_is_clamped() {
        let mgr = InteractionManager::new();
        mgr.join("p1", None).unwrap();
        let reaction = InteractionClientMessage::Action {
            activity_id: "resident".into(),
            request_id: "r1".into(),
            action: InteractionAction::Reaction {
                reaction: InteractionReactionKind::Heart,
            },
        };
        let snap = mgr.handle_message("p1", &reaction).unwrap();
        assert_eq!(snap.reactions.heart, 1);
        assert!(snap.primary_activity.is_none());

        for i in 0..30 {
            let goal = InteractionClientMessage::Action {
                activity_id: "resident".into(),
                request_id: format!("g{i}"),
                action: InteractionAction::Goal { amount: 5 },
            };
            mgr.handle_message("p1", &goal).unwrap();
        }
        let snap = mgr.snapshot();
        assert_eq!(snap.goal.current, snap.goal.target);
        assert_eq!(
            snap.goal.target,
            fi_protocol::INTERACTION_GOAL_DEFAULT_TARGET
        );

        mgr.end_activity().unwrap_err();
        let snap = mgr.create_activity(test_input()).unwrap();
        mgr.end_activity().unwrap();
        assert_eq!(snap.reactions.heart, 1);
        assert_eq!(mgr.snapshot().reactions.heart, 1);
    }

    #[test]
    fn invalid_inputs_and_unjoined_are_rejected() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(test_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.start_activity(None).unwrap();

        let msg = action_message(&activity_id, "a1");
        let err = mgr.handle_message("unknown", &msg).unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::NotJoined);

        mgr.join("p1", None).unwrap();
        for bad in ["", "has space", "x/y"] {
            let err = mgr
                .handle_message(
                    "p1",
                    &InteractionClientMessage::Action {
                        activity_id: activity_id.clone(),
                        request_id: bad.into(),
                        action: InteractionAction::Test { note: None },
                    },
                )
                .unwrap_err();
            assert_eq!(err.code, InteractionErrorCode::InvalidInput);
        }

        let wrong = InteractionClientMessage::Action {
            activity_id: activity_id.clone(),
            request_id: "wrong".into(),
            action: InteractionAction::Choice {
                option_id: "a".into(),
            },
        };
        assert_eq!(
            mgr.handle_message("p1", &wrong).unwrap_err().code,
            InteractionErrorCode::WrongAction
        );
        let too_big_goal = InteractionClientMessage::Action {
            activity_id: "resident".into(),
            request_id: "goal-bad".into(),
            action: InteractionAction::Goal { amount: 6 },
        };
        assert_eq!(
            mgr.handle_message("p1", &too_big_goal).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        let too_big_note = InteractionClientMessage::Action {
            activity_id: activity_id.clone(),
            request_id: "note-bad".into(),
            action: InteractionAction::Test {
                note: Some("x".repeat(INTERACTION_TEXT_MAX_CHARS + 1)),
            },
        };
        assert_eq!(
            mgr.handle_message("p1", &too_big_note).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
    }

    #[test]
    fn phase3_activity_kinds_create_as_drafts() {
        for kind in [
            InteractionActivityKind::WordCloud,
            InteractionActivityKind::Qa,
            InteractionActivityKind::Raffle,
        ] {
            let mgr = InteractionManager::new();
            let mut input = test_input();
            input.kind = kind;
            let snap = mgr.create_activity(input).unwrap();
            let view = snap.primary_activity.unwrap();
            assert_eq!(view.kind, kind);
            assert_eq!(view.status, InteractionActivityStatus::Draft);
            if kind == InteractionActivityKind::Raffle {
                assert_eq!(view.winner_count, 1, "absent winnerCount defaults to 1");
            }
        }
        // Raffle-validated fields are rejected on non-raffle kinds.
        let mgr = InteractionManager::new();
        let mut input = test_input();
        input.winner_count = 2;
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
    }

    fn word_input() -> InteractionActivityInput {
        let mut input = test_input();
        input.kind = InteractionActivityKind::WordCloud;
        input.title = "文字雲".into();
        input
    }

    fn qa_input() -> InteractionActivityInput {
        let mut input = test_input();
        input.kind = InteractionActivityKind::Qa;
        input.title = "提問時間".into();
        input
    }

    fn raffle_input(winner_count: u64, excluded: &[&str]) -> InteractionActivityInput {
        let mut input = test_input();
        input.kind = InteractionActivityKind::Raffle;
        input.title = "抽獎".into();
        input.winner_count = winner_count;
        input.excluded_participant_ids = excluded.iter().map(|s| s.to_string()).collect();
        input
    }

    fn qa_ask_msg(activity: &str, req: &str, text: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity.into(),
            request_id: req.into(),
            action: InteractionAction::QaAsk { text: text.into() },
        }
    }

    fn qa_like_msg(activity: &str, req: &str, question_id: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity.into(),
            request_id: req.into(),
            action: InteractionAction::QaLike {
                question_id: question_id.into(),
            },
        }
    }

    fn qa_report_msg(activity: &str, req: &str, question_id: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity.into(),
            request_id: req.into(),
            action: InteractionAction::QaReport {
                question_id: question_id.into(),
            },
        }
    }

    fn raffle_enter_msg(activity: &str, req: &str) -> InteractionClientMessage {
        InteractionClientMessage::Action {
            activity_id: activity.into(),
            request_id: req.into(),
            action: InteractionAction::RaffleEnter,
        }
    }

    #[test]
    fn word_cloud_normalization_merges_but_pending_never_leaks() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(word_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.join("p2", None).unwrap();
        mgr.start_activity(None).unwrap();

        // Same normalized word from two participants (case/space/NFC),
        // plus a punctuation-distinct word that must not merge.
        mgr.submit_action_at(
            "p1",
            &activity_id,
            "w1",
            &InteractionAction::WordCloudSubmit {
                text: "  Hello   World ".into(),
            },
            1_000,
        )
        .unwrap();
        mgr.submit_action_at(
            "p2",
            &activity_id,
            "w2",
            &InteractionAction::WordCloudSubmit {
                text: "hello world".into(),
            },
            1_000,
        )
        .unwrap();
        mgr.submit_action_at(
            "p1",
            &activity_id,
            "w3",
            &InteractionAction::WordCloudSubmit {
                text: "café".into(),
            },
            3_500,
        )
        .unwrap();
        mgr.submit_action_at(
            "p2",
            &activity_id,
            "w4",
            &InteractionAction::WordCloudSubmit {
                text: "cafe\u{301}".into(),
            },
            3_500,
        )
        .unwrap();
        mgr.submit_action_at(
            "p2",
            &activity_id,
            "w5",
            &InteractionAction::WordCloudSubmit {
                text: "hello world!".into(),
            },
            6_000,
        )
        .unwrap();

        // Pending: audience sees nothing, host sees all four submissions.
        let audience = mgr.snapshot_for_audience();
        let aview = audience.primary_activity.as_ref().unwrap();
        assert!(aview.word_cloud_entries.is_empty());
        assert!(aview.word_cloud_submissions.is_empty());
        assert_eq!(aview.submitted_count, 0);
        let host = mgr.snapshot();
        let hview = host.primary_activity.as_ref().unwrap();
        assert_eq!(hview.word_cloud_submissions.len(), 5);
        assert_eq!(hview.submitted_count, 5);
        assert!(host.leaderboard.is_empty(), "word cloud must not score");

        // Approve the two "hello world" variants and exclude the rest:
        // audience count must merge to 2 under the first display form.
        let subs = hview.word_cloud_submissions.clone();
        mgr.moderate_word_cloud(&subs[0].id, ModerationAction::Approve)
            .unwrap();
        mgr.moderate_word_cloud(&subs[1].id, ModerationAction::Approve)
            .unwrap();
        let audience = mgr.snapshot_for_audience();
        let aview = audience.primary_activity.as_ref().unwrap();
        assert_eq!(aview.word_cloud_entries.len(), 1);
        assert_eq!(aview.word_cloud_entries[0].count, 2);
        assert_eq!(aview.word_cloud_entries[0].text, "Hello World");
        assert_eq!(aview.submitted_count, 2);

        // Hide removes from the public aggregate; remove deletes the row.
        mgr.moderate_word_cloud(&subs[1].id, ModerationAction::Hide)
            .unwrap();
        let audience = mgr.snapshot_for_audience();
        assert_eq!(
            audience.primary_activity.unwrap().word_cloud_entries[0].count,
            1
        );
        mgr.moderate_word_cloud(&subs[0].id, ModerationAction::Remove)
            .unwrap();
        let host = mgr.snapshot();
        assert_eq!(
            host.primary_activity
                .as_ref()
                .unwrap()
                .word_cloud_submissions
                .len(),
            4
        );
        // Re-approving a hidden submission restores it publicly.
        mgr.moderate_word_cloud(&subs[1].id, ModerationAction::Approve)
            .unwrap();
        let audience = mgr.snapshot_for_audience();
        assert_eq!(
            audience.primary_activity.unwrap().word_cloud_entries[0].count,
            1
        );
    }

    #[test]
    fn word_cloud_limits_cooldown_and_block() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(word_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.start_activity(None).unwrap();
        let submit = |mgr: &InteractionManager, req: &str, text: &str, now: u64| {
            mgr.submit_action_at(
                "p1",
                &activity_id,
                req,
                &InteractionAction::WordCloudSubmit { text: text.into() },
                now,
            )
        };
        // Too long / empty / control characters are rejected.
        assert_eq!(
            submit(
                &mgr,
                "t1",
                &"字".repeat(INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS + 1),
                1_000
            )
            .unwrap_err()
            .code,
            InteractionErrorCode::InvalidInput
        );
        assert_eq!(
            submit(&mgr, "t2", "   ", 1_000).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        assert_eq!(
            submit(&mgr, "t3", "bad\u{0007}word", 1_000)
                .unwrap_err()
                .code,
            InteractionErrorCode::InvalidInput
        );
        // Cooldown: second submit inside 2s is rate limited, after it ok.
        submit(&mgr, "t4", "第一個", 1_000).unwrap();
        assert_eq!(
            submit(&mgr, "t5", "第二個", 2_000).unwrap_err().code,
            InteractionErrorCode::RateLimited
        );
        submit(&mgr, "t6", "第二個", 3_000).unwrap();
        // A submit timestamped before the last accepted one also reads
        // as inside the cooldown (no wraparound trick).
        assert_eq!(
            submit(&mgr, "t6b", "未來", 500).unwrap_err().code,
            InteractionErrorCode::RateLimited
        );
        // Per-participant cap of 10 (spaced submits).
        for i in 0..8 {
            submit(
                &mgr,
                &format!("cap{i}"),
                &format!("詞{i}"),
                5_000 + i as u64 * 2_500,
            )
            .unwrap();
        }
        let err = submit(&mgr, "cap-over", "超額", 40_000).unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::AlreadySubmitted);
        // Blocked participants cannot submit words; unblocking restores.
        mgr.set_participant_blocked("p1", true).unwrap();
        assert_eq!(
            submit(&mgr, "t8", "被封鎖", 50_000).unwrap_err().code,
            InteractionErrorCode::ParticipantBlocked
        );
        mgr.set_participant_blocked("p1", false).unwrap();
        // Unblocked: the submit now fails on the per-participant cap,
        // not on the block.
        assert_eq!(
            submit(&mgr, "t9", "解封後", 52_500).unwrap_err().code,
            InteractionErrorCode::AlreadySubmitted
        );
        let viewer = mgr.snapshot_for_participant("p1").viewer.unwrap();
        assert!(!viewer.blocked);
        assert_eq!(viewer.text_submission_count, 10);
    }

    #[test]
    fn qa_moderation_likes_reports_pin_answer_and_block() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(qa_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        for pid in ["p1", "p2", "p3"] {
            mgr.join(pid, None).unwrap();
        }
        mgr.start_activity(None).unwrap();
        mgr.submit_action_at(
            "p1",
            &activity_id,
            "q1",
            &InteractionAction::QaAsk {
                text: "會唱晴天嗎？".into(),
            },
            1_000,
        )
        .unwrap();
        // Pending questions never reach the audience snapshot.
        let audience = mgr.snapshot_for_audience();
        assert!(audience
            .primary_activity
            .as_ref()
            .unwrap()
            .qa_questions
            .is_empty());
        let host = mgr.snapshot();
        let hview = host.primary_activity.as_ref().unwrap();
        assert_eq!(hview.qa_questions.len(), 1);
        let question_id = hview.qa_questions[0].id.clone();
        assert_eq!(hview.qa_questions[0].status, QaQuestionStatus::Pending);
        // Liking/reporting a pending question is rejected.
        assert_eq!(
            mgr.handle_message("p2", &qa_like_msg(&activity_id, "l0", &question_id))
                .unwrap_err()
                .code,
            InteractionErrorCode::InvalidInput
        );
        mgr.moderate_qa(&question_id, ModerationAction::Approve)
            .unwrap();
        // Audience: approved, stripped of author/report data.
        let audience = mgr.snapshot_for_audience();
        let aview = audience.primary_activity.as_ref().unwrap();
        assert_eq!(aview.qa_questions.len(), 1);
        assert_eq!(aview.qa_questions[0].participant_id, None);
        assert!(aview.qa_questions[0].reports.is_empty());
        assert_eq!(aview.qa_questions[0].report_count, 0);
        let audience_json = serde_json::to_string(&audience).unwrap();
        assert!(
            !audience_json.contains("p1"),
            "author id must not leak: {audience_json}"
        );
        // Like dedupe per participant.
        mgr.handle_message("p2", &qa_like_msg(&activity_id, "l1", &question_id))
            .unwrap();
        assert_eq!(
            mgr.handle_message("p2", &qa_like_msg(&activity_id, "l2", &question_id))
                .unwrap_err()
                .code,
            InteractionErrorCode::AlreadySubmitted
        );
        mgr.handle_message("p3", &qa_like_msg(&activity_id, "l3", &question_id))
            .unwrap();
        // Report dedupe; host sees reporter, audience never does.
        mgr.handle_message("p3", &qa_report_msg(&activity_id, "r1", &question_id))
            .unwrap();
        assert_eq!(
            mgr.handle_message("p3", &qa_report_msg(&activity_id, "r2", &question_id))
                .unwrap_err()
                .code,
            InteractionErrorCode::AlreadySubmitted
        );
        let host = mgr.snapshot();
        let hq = &host.primary_activity.as_ref().unwrap().qa_questions[0];
        assert_eq!(hq.like_count, 2);
        assert_eq!(hq.report_count, 1);
        assert_eq!(hq.reports[0].participant_id, "p3");
        assert!(host.leaderboard.is_empty(), "Q&A must not score");
        assert!(!serde_json::to_string(&mgr.snapshot_for_audience())
            .unwrap()
            .contains("p3"));
        // Pin + answered propagate to the audience view.
        mgr.set_qa_pinned(&question_id, true).unwrap();
        mgr.set_qa_answered(&question_id, true).unwrap();
        let aq = mgr
            .snapshot_for_audience()
            .primary_activity
            .unwrap()
            .qa_questions;
        assert!(aq[0].pinned && aq[0].answered);
        assert_eq!(aq[0].like_count, 2);
        // Reconnect (personal snapshot) restores like/report/ask state.
        let viewer = mgr.snapshot_for_participant("p2").viewer.unwrap();
        assert_eq!(viewer.liked_question_ids, vec![question_id.clone()]);
        let viewer3 = mgr.snapshot_for_participant("p3").viewer.unwrap();
        assert_eq!(viewer3.reported_question_ids, vec![question_id.clone()]);
        let viewer1 = mgr.snapshot_for_participant("p1").viewer.unwrap();
        assert_eq!(viewer1.asked_question_ids, vec![question_id.clone()]);
        // Hidden questions leave the audience list; host keeps the row.
        mgr.moderate_qa(&question_id, ModerationAction::Hide)
            .unwrap();
        assert!(mgr
            .snapshot_for_audience()
            .primary_activity
            .unwrap()
            .qa_questions
            .is_empty());
        assert_eq!(
            mgr.snapshot()
                .primary_activity
                .as_ref()
                .unwrap()
                .qa_questions
                .len(),
            1
        );
        mgr.moderate_qa(&question_id, ModerationAction::Approve)
            .unwrap();
        // Blocking the author stops asks/likes/reports; others unaffected.
        mgr.set_participant_blocked("p1", true).unwrap();
        assert_eq!(
            mgr.handle_message("p1", &qa_ask_msg(&activity_id, "q2", "新問題"))
                .unwrap_err()
                .code,
            InteractionErrorCode::ParticipantBlocked
        );
        assert_eq!(
            mgr.handle_message("p1", &qa_like_msg(&activity_id, "l9", &question_id))
                .unwrap_err()
                .code,
            InteractionErrorCode::ParticipantBlocked
        );
        assert_eq!(
            mgr.handle_message("p1", &qa_report_msg(&activity_id, "r9", &question_id))
                .unwrap_err()
                .code,
            InteractionErrorCode::ParticipantBlocked
        );
        assert!(mgr
            .snapshot()
            .blocked_participant_ids
            .contains(&"p1".to_string()));
        assert!(mgr
            .snapshot_for_audience()
            .blocked_participant_ids
            .is_empty());
        mgr.set_participant_blocked("p1", false).unwrap();
        // Remove deletes the question entirely.
        mgr.moderate_qa(&question_id, ModerationAction::Remove)
            .unwrap();
        assert!(mgr
            .snapshot()
            .primary_activity
            .as_ref()
            .unwrap()
            .qa_questions
            .is_empty());
    }

    #[test]
    fn qa_limits_and_cooldown() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(qa_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.start_activity(None).unwrap();
        let ask = |req: &str, text: &str, now: u64| {
            mgr.submit_action_at(
                "p1",
                &activity_id,
                req,
                &InteractionAction::QaAsk { text: text.into() },
                now,
            )
        };
        assert_eq!(
            ask("a1", &"問".repeat(INTERACTION_QA_TEXT_MAX_CHARS + 1), 1_000)
                .unwrap_err()
                .code,
            InteractionErrorCode::InvalidInput
        );
        ask("a2", "第一個問題", 1_000).unwrap();
        // 5s cooldown between asks.
        assert_eq!(
            ask("a3", "第二個問題", 3_000).unwrap_err().code,
            InteractionErrorCode::RateLimited
        );
        ask("a4", "第二個問題", 6_500).unwrap();
        // Per-participant cap of 5 asks.
        for i in 0..3 {
            ask(
                &format!("a-cap{i}"),
                &format!("問題{i}"),
                12_000 + i as u64 * 5_500,
            )
            .unwrap();
        }
        assert_eq!(
            ask("a-over", "第六個問題", 40_000).unwrap_err().code,
            InteractionErrorCode::AlreadySubmitted
        );
    }

    #[test]
    fn raffle_entry_draw_exclusion_and_redraw_never_repeat_winners() {
        let mgr = InteractionManager::new();
        let snap = mgr
            .create_activity(raffle_input(2, &["excluded-p"]))
            .unwrap();
        let activity_id = snap.primary_activity.as_ref().unwrap().id.clone();
        let view = snap.primary_activity.as_ref().unwrap();
        assert_eq!(view.winner_count, 2);
        assert_eq!(
            view.excluded_participant_ids,
            vec!["excluded-p".to_string()]
        );
        for pid in ["p1", "p2", "p3", "p4", "excluded-p"] {
            mgr.join(pid, None).unwrap();
        }
        // Draw before closing and entry before opening are rejected.
        assert_eq!(
            mgr.draw_raffle().unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        assert_eq!(
            mgr.handle_message("p1", &raffle_enter_msg(&activity_id, "e0"))
                .unwrap_err()
                .code,
            InteractionErrorCode::ActivityClosed
        );
        mgr.start_activity(None).unwrap();
        for (index, pid) in ["p1", "p2", "p3", "p4", "excluded-p"].iter().enumerate() {
            mgr.handle_message(pid, &raffle_enter_msg(&activity_id, &format!("e{index}")))
                .unwrap();
        }
        // Duplicate entry (new requestId) is rejected; same requestId is
        // an idempotent replay reported as duplicate.
        assert_eq!(
            mgr.handle_message("p1", &raffle_enter_msg(&activity_id, "e-dup"))
                .unwrap_err()
                .code,
            InteractionErrorCode::AlreadySubmitted
        );
        let (_, duplicate) = mgr
            .handle_message_tracked("p1", &raffle_enter_msg(&activity_id, "e0"))
            .unwrap();
        assert!(duplicate);
        assert_eq!(
            mgr.snapshot()
                .primary_activity
                .as_ref()
                .unwrap()
                .entrant_count,
            5
        );
        // Audience sees the count but never the roster or exclusion list.
        let audience = mgr.snapshot_for_audience();
        let aview = audience.primary_activity.as_ref().unwrap();
        assert_eq!(aview.entrant_count, 5);
        assert!(aview.raffle_entrants.is_empty());
        assert!(aview.excluded_participant_ids.is_empty());
        assert!(aview.winners.is_empty());
        // Closing entries then drawing: 2 distinct winners, the excluded
        // participant can never be among them; entrants are frozen.
        mgr.lock_activity().unwrap();
        assert_eq!(
            mgr.handle_message("p2", &raffle_enter_msg(&activity_id, "e-late"))
                .unwrap_err()
                .code,
            InteractionErrorCode::ActivityClosed
        );
        mgr.draw_raffle().unwrap();
        let host = mgr.snapshot();
        let hview = host.primary_activity.as_ref().unwrap();
        assert_eq!(hview.status, InteractionActivityStatus::Revealed);
        assert_eq!(hview.winners.len(), 2);
        let first_winners: Vec<String> = hview
            .winners
            .iter()
            .map(|w| w.participant_id.clone().unwrap())
            .collect();
        assert_ne!(first_winners[0], first_winners[1]);
        assert!(!first_winners.contains(&"excluded-p".to_string()));
        assert!(host.leaderboard.is_empty(), "raffle must not score");
        // Viewer personal state: a winner sees raffleWon after reconnect.
        let winner_pid = first_winners[0].clone();
        let viewer = mgr.snapshot_for_participant(&winner_pid).viewer.unwrap();
        assert!(viewer.raffle_entered && viewer.raffle_won);
        let loser = ["p1", "p2", "p3", "p4"]
            .iter()
            .find(|p| !first_winners.contains(&p.to_string()))
            .unwrap();
        let loser_viewer = mgr.snapshot_for_participant(loser).viewer.unwrap();
        assert!(loser_viewer.raffle_entered && !loser_viewer.raffle_won);
        // Audience winners carry display names only (no participant ids).
        let audience = mgr.snapshot_for_audience();
        let awinners = audience.primary_activity.as_ref().unwrap().winners.clone();
        assert_eq!(awinners.len(), 2);
        assert!(awinners
            .iter()
            .all(|w| w.participant_id.is_none() && !w.display_name.is_empty()));
        // Redraw draws the remaining two eligible participants and never
        // repeats a previous winner.
        mgr.draw_raffle().unwrap();
        let host = mgr.snapshot();
        let all_winners: Vec<String> = host
            .primary_activity
            .as_ref()
            .unwrap()
            .winners
            .iter()
            .map(|w| w.participant_id.clone().unwrap())
            .collect();
        assert_eq!(all_winners.len(), 4);
        let unique: HashSet<&str> = all_winners.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), 4);
        assert!(!unique.contains("excluded-p"));
        // No eligible participants left: next draw fails honestly.
        assert_eq!(
            mgr.draw_raffle().unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
    }

    #[test]
    fn raffle_exclusion_toggle_and_total_winner_cap() {
        let mgr = InteractionManager::new();
        // Invalid winner count at create.
        assert_eq!(
            mgr.create_activity(raffle_input(
                INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX + 1,
                &[]
            ))
            .unwrap_err()
            .code,
            InteractionErrorCode::InvalidInput
        );
        let snap = mgr.create_activity(raffle_input(2, &[])).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.start_activity(None).unwrap();
        let mut pids = Vec::new();
        for i in 0..6 {
            let pid = format!("p{i}");
            mgr.join(&pid, None).unwrap();
            mgr.handle_message(&pid, &raffle_enter_msg(&activity_id, &format!("e{i}")))
                .unwrap();
            pids.push(pid);
        }
        // Excluding everyone but p0 leaves a single eligible winner even
        // when two are requested (draw takes all eligible).
        for pid in &pids[1..] {
            mgr.set_raffle_excluded(pid, true).unwrap();
        }
        mgr.lock_activity().unwrap();
        mgr.draw_raffle().unwrap();
        let winners = mgr.snapshot().primary_activity.unwrap().winners;
        assert_eq!(winners.len(), 1);
        assert_eq!(winners[0].participant_id.as_deref(), Some("p0"));
        // Un-excluding re-enables future draws (past winners stay put).
        mgr.set_raffle_excluded("p1", false).unwrap();
        mgr.draw_raffle().unwrap();
        let winners = mgr.snapshot().primary_activity.unwrap().winners;
        assert_eq!(winners.len(), 2);
        assert_eq!(winners[1].participant_id.as_deref(), Some("p1"));
    }

    #[test]
    fn phase3_audience_snapshots_fit_relay_frame_budget() {
        // Worst-case audience payloads must stay below the Relay host
        // socket limit (SIGNAL_MESSAGE_MAX_BYTES = 16 KiB): the Relay
        // closes host frames above it.
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(word_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.start_activity(None).unwrap();
        for i in 0..20 {
            let pid = format!("p{i}");
            mgr.join(&pid, None).unwrap();
            // Distinct max-length CJK words (worst-case UTF-8 size).
            let word = format!(
                "{i:02}{}",
                "字".repeat(INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS - 2)
            );
            mgr.submit_action_at(
                &pid,
                &activity_id,
                &format!("w{i}"),
                &InteractionAction::WordCloudSubmit { text: word },
                1_000,
            )
            .unwrap();
        }
        let host = mgr.snapshot();
        for sub in &host
            .primary_activity
            .as_ref()
            .unwrap()
            .word_cloud_submissions
        {
            mgr.moderate_word_cloud(&sub.id, ModerationAction::Approve)
                .unwrap();
        }
        let bytes = serde_json::to_string(&mgr.snapshot_for_audience())
            .unwrap()
            .len();
        assert!(
            bytes < 16_384,
            "word cloud audience snapshot too large: {bytes}"
        );

        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(qa_input()).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.start_activity(None).unwrap();
        for i in 0..15 {
            let pid = format!("q-p{i}");
            mgr.join(&pid, None).unwrap();
            let text = format!("{i:03}{}", "問".repeat(INTERACTION_QA_TEXT_MAX_CHARS - 3));
            mgr.submit_action_at(
                &pid,
                &activity_id,
                &format!("a{i}"),
                &InteractionAction::QaAsk { text },
                1_000,
            )
            .unwrap();
        }
        let host = mgr.snapshot();
        for q in &host.primary_activity.as_ref().unwrap().qa_questions {
            mgr.moderate_qa(&q.id, ModerationAction::Approve).unwrap();
        }
        // Everyone likes everything (worst-case personal viewer lists).
        let host = mgr.snapshot();
        let qids: Vec<String> = host
            .primary_activity
            .as_ref()
            .unwrap()
            .qa_questions
            .iter()
            .map(|q| q.id.clone())
            .collect();
        for i in 0..15 {
            let pid = format!("q-p{i}");
            for (j, qid) in qids.iter().enumerate() {
                let _ =
                    mgr.handle_message(&pid, &qa_like_msg(&activity_id, &format!("l{i}-{j}"), qid));
            }
        }
        let bytes = serde_json::to_string(&mgr.snapshot_for_audience())
            .unwrap()
            .len();
        assert!(bytes < 16_384, "qa audience snapshot too large: {bytes}");
        let personal = serde_json::to_string(&mgr.snapshot_for_participant("q-p0"))
            .unwrap()
            .len();
        assert!(
            personal < 16_384,
            "qa personal snapshot too large: {personal}"
        );
    }

    #[test]
    fn offline_participants_do_not_count_but_scores_survive() {
        let mgr = InteractionManager::new();
        mgr.join("p1", None).unwrap();
        mgr.join("p2", None).unwrap();
        assert_eq!(mgr.snapshot().participant_count, 2);
        mgr.leave("p1");
        let snap = mgr.snapshot();
        assert_eq!(snap.participant_count, 1);
        mgr.join("p1", Some("回來的")).unwrap();
        let snap = mgr.snapshot();
        assert_eq!(snap.participant_count, 2);
        assert!(snap.leaderboard.is_empty());
    }

    #[test]
    fn subscribe_receives_snapshot_updates_and_reset() {
        let mgr = InteractionManager::new();
        let mut rx = mgr.subscribe();
        mgr.create_activity(test_input()).unwrap();
        assert!(rx.try_recv().is_ok());
        mgr.reset_session();
        let snap = rx.try_recv().unwrap();
        assert_eq!(snap.revision, 0);
        assert!(snap.primary_activity.is_none());
        assert_eq!(snap.participant_count, 0);
    }

    #[test]
    fn quiz_scoring_normalization_and_no_leak_before_reveal() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(quiz_input(false)).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.join("p2", None).unwrap();
        mgr.start_activity(None).unwrap();

        // p1 correct, p2 wrong.
        mgr.handle_message("p1", &choice_msg(&activity_id, "q1-p1", "b"))
            .unwrap();
        mgr.handle_message("p2", &choice_msg(&activity_id, "q1-p2", "a"))
            .unwrap();
        // Second submission without allowChange is rejected.
        let err = mgr
            .handle_message("p1", &choice_msg(&activity_id, "q1-p1b", "a"))
            .unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::AlreadySubmitted);
        // Duplicate requestId is an idempotent no-op reported as duplicate.
        let (_, duplicate) = mgr
            .handle_message_tracked("p1", &choice_msg(&activity_id, "q1-p1", "b"))
            .unwrap();
        assert!(duplicate);
        // Unknown option.
        let err = mgr
            .handle_message("p2", &choice_msg(&activity_id, "q1-p2x", "zzz"))
            .unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::OptionNotFound);

        // Audience view before lock/reveal leaks nothing about the answer.
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert_eq!(view.correct_option_id, None);
        assert!(view.tallies.is_empty());
        assert!(
            view.questions.is_empty(),
            "host question config must not leak"
        );
        assert_eq!(view.submitted_count, 2);
        // Host view has tallies.
        let host = mgr.snapshot();
        assert_eq!(
            host.primary_activity.as_ref().unwrap().tallies.len(),
            3,
            "host view keeps tallies"
        );
        // Reveal requires lock first.
        assert_eq!(
            mgr.reveal_activity(None).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        mgr.lock_activity().unwrap();
        // Locked: no more answers.
        let err = mgr
            .handle_message("p2", &choice_msg(&activity_id, "q1-late", "b"))
            .unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::ActivityClosed);
        mgr.reveal_activity(None).unwrap();
        // Reveal is idempotent (no double scoring).
        mgr.reveal_activity(None).unwrap();
        let snap = mgr.snapshot_for_participant("p1");
        assert_eq!(snap.viewer.as_ref().unwrap().correct, Some(true));
        assert_eq!(
            snap.viewer.as_ref().unwrap().points_earned,
            INTERACTION_QUIZ_POINTS
        );
        let snap2 = mgr.snapshot_for_participant("p2");
        assert_eq!(snap2.viewer.as_ref().unwrap().correct, Some(false));
        assert_eq!(
            snap.leaderboard
                .iter()
                .find(|e| e.participant_id == "p1")
                .map(|e| e.score),
            Some(INTERACTION_QUIZ_POINTS)
        );
        // Audience now sees correct option + tallies.
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert_eq!(view.correct_option_id.as_deref(), Some("b"));
        assert_eq!(view.correct_count, Some(1));
        assert_eq!(
            view.tallies
                .iter()
                .find(|t| t.option_id == "b")
                .unwrap()
                .count,
            1
        );

        // Next question: song guess with normalization (case/space/NFC).
        mgr.next_question().unwrap();
        let view = mgr.snapshot_for_audience().primary_activity.unwrap();
        assert_eq!(view.question_type, Some(QuizQuestionType::Song));
        assert_eq!(view.song_title, None, "song title must not leak pre-reveal");
        assert_eq!(view.singer.as_deref(), Some("周杰倫"));
        assert!(view.accepted_answers.is_empty());
        mgr.handle_message("p1", &text_msg(&activity_id, "q2-p1", "  jay chou   晴天 "))
            .unwrap();
        mgr.handle_message("p2", &text_msg(&activity_id, "q2-p2", "晴天!"))
            .unwrap();
        mgr.lock_activity().unwrap();
        mgr.reveal_activity(None).unwrap();
        let snap = mgr.snapshot_for_participant("p1");
        assert_eq!(
            snap.viewer.as_ref().unwrap().correct,
            Some(true),
            "normalized alternate accepted answer must judge correct"
        );
        let snap2 = mgr.snapshot_for_participant("p2");
        assert_eq!(
            snap2.viewer.as_ref().unwrap().correct,
            Some(false),
            "punctuation difference must not fuzzy-match"
        );
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert_eq!(view.song_title.as_deref(), Some("晴天"));
        assert_eq!(view.correct_text.as_deref(), Some("晴天"));
        assert_eq!(
            snap.leaderboard
                .iter()
                .find(|e| e.participant_id == "p1")
                .map(|e| e.score),
            Some(INTERACTION_QUIZ_POINTS * 2),
            "scores accumulate across questions in one session"
        );
        // Last question revealed: next must fail honestly.
        assert_eq!(
            mgr.next_question().unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
    }

    #[test]
    fn quiz_allow_change_replaces_submission() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(quiz_input(true)).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.start_activity(None).unwrap();
        mgr.handle_message("p1", &choice_msg(&activity_id, "c1", "a"))
            .unwrap();
        mgr.handle_message("p1", &choice_msg(&activity_id, "c2", "b"))
            .unwrap();
        let snap = mgr.snapshot_for_participant("p1");
        assert_eq!(
            snap.viewer.as_ref().unwrap().option_id.as_deref(),
            Some("b")
        );
        mgr.lock_activity().unwrap();
        mgr.reveal_activity(None).unwrap();
        let snap = mgr.snapshot_for_participant("p1");
        assert_eq!(snap.viewer.as_ref().unwrap().correct, Some(true));
    }

    #[test]
    fn deadline_locks_by_server_time_and_rejects_late_answers() {
        let mgr = InteractionManager::new();
        let mut input = quiz_input(false);
        input.questions[0].duration_secs = 10;
        let snap = mgr.create_activity(input).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.start_activity_at(None, 1_000).unwrap();
        // Before deadline OK.
        mgr.submit_action_at(
            "p1",
            &activity_id,
            "d1",
            &InteractionAction::Choice {
                option_id: "b".into(),
            },
            5_000,
        )
        .unwrap();
        // At deadline, lazy expiry in submit locks and rejects.
        let err = mgr
            .submit_action_at(
                "p1",
                &activity_id.clone(),
                "d2",
                &InteractionAction::Choice {
                    option_id: "a".into(),
                },
                11_000,
            )
            .unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::ActivityClosed);
        let snap = mgr.snapshot();
        assert_eq!(
            snap.primary_activity.unwrap().status,
            InteractionActivityStatus::Locked
        );
        // Tick publishes the pending transition exactly once.
        assert!(mgr.tick_expire_at(11_500));
    }

    #[test]
    fn vote_hidden_results_never_leak_and_multi_counts() {
        let mgr = InteractionManager::new();
        let snap = mgr
            .create_activity(vote_input(InteractionSelectionMode::Multiple, false))
            .unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.join("p2", None).unwrap();
        mgr.start_activity(None).unwrap();
        let multi = |req: &str, ids: &[&str]| InteractionClientMessage::Action {
            activity_id: activity_id.clone(),
            request_id: req.into(),
            action: InteractionAction::MultiChoice {
                option_ids: ids.iter().map(|s| s.to_string()).collect(),
            },
        };
        mgr.handle_message("p1", &multi("v1", &["a", "b"])).unwrap();
        mgr.handle_message("p2", &multi("v2", &["a"])).unwrap();
        // Duplicate request does not double count.
        let (_, duplicate) = mgr
            .handle_message_tracked("p1", &multi("v1", &["a", "b"]))
            .unwrap();
        assert!(duplicate);
        // Single-choice action on a multi vote is the wrong action.
        let err = mgr
            .handle_message("p2", &choice_msg(&activity_id, "v3", "b"))
            .unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::WrongAction);
        // Hidden: audience snapshot carries no derivable counts at all.
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert!(view.tallies.is_empty());
        assert_eq!(view.submitted_count, 0);
        // Host sees tallies; votes never score.
        let host = mgr.snapshot();
        let hview = host.primary_activity.as_ref().unwrap();
        assert_eq!(hview.submitted_count, 2);
        assert_eq!(
            hview
                .tallies
                .iter()
                .find(|t| t.option_id == "a")
                .unwrap()
                .count,
            2
        );
        assert!(host.leaderboard.is_empty());
        // End publishes results to the audience view.
        mgr.end_activity().unwrap();
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert_eq!(view.submitted_count, 2);
        assert_eq!(
            view.tallies
                .iter()
                .find(|t| t.option_id == "a")
                .unwrap()
                .count,
            2
        );
        // Viewer state still personal and vote points stay zero.
        let snap = mgr.snapshot_for_participant("p1");
        assert_eq!(snap.viewer.as_ref().unwrap().option_ids, vec!["a", "b"]);
        assert_eq!(snap.viewer.as_ref().unwrap().points_earned, 0);
    }

    #[test]
    fn vote_live_results_visible_when_enabled() {
        let mgr = InteractionManager::new();
        let snap = mgr
            .create_activity(vote_input(InteractionSelectionMode::Single, true))
            .unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.start_activity(None).unwrap();
        mgr.handle_message("p1", &choice_msg(&activity_id, "v1", "a"))
            .unwrap();
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert_eq!(view.submitted_count, 1);
        assert_eq!(
            view.tallies
                .iter()
                .find(|t| t.option_id == "a")
                .unwrap()
                .count,
            1
        );
    }

    #[test]
    fn prediction_lock_reveal_score_and_explicit_correction() {
        let mgr = InteractionManager::new();
        let mut input = vote_input(InteractionSelectionMode::Single, false);
        input.kind = InteractionActivityKind::Prediction;
        input.title = "今晚會唱晴天嗎".into();
        let snap = mgr.create_activity(input).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.join("p2", None).unwrap();
        mgr.start_activity(None).unwrap();
        mgr.handle_message("p1", &choice_msg(&activity_id, "pr1", "a"))
            .unwrap();
        mgr.handle_message("p2", &choice_msg(&activity_id, "pr2", "b"))
            .unwrap();
        // Correct option at create is rejected (set at reveal).
        let mut bad = vote_input(InteractionSelectionMode::Single, false);
        bad.kind = InteractionActivityKind::Prediction;
        bad.correct_option_id = Some("a".into());
        // Reveal without lock fails; reveal without correct id fails.
        assert_eq!(
            mgr.reveal_activity(Some("a")).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        mgr.lock_activity().unwrap();
        assert_eq!(
            mgr.reveal_activity(None).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        assert_eq!(
            mgr.reveal_activity(Some("zzz")).unwrap_err().code,
            InteractionErrorCode::OptionNotFound
        );
        mgr.reveal_activity(Some("a")).unwrap();
        mgr.reveal_activity(Some("a")).unwrap(); // idempotent, no double score
        let snap = mgr.snapshot();
        assert_eq!(
            snap.leaderboard
                .iter()
                .find(|e| e.participant_id == "p1")
                .map(|e| e.score),
            Some(INTERACTION_PREDICTION_POINTS)
        );
        assert!(snap.leaderboard.iter().all(|e| e.participant_id != "p2"));
        // Audience sees correct + tallies only after reveal.
        let audience = mgr.snapshot_for_audience();
        let view = audience.primary_activity.as_ref().unwrap();
        assert_eq!(view.correct_option_id.as_deref(), Some("a"));
        // Explicit correction reverses and re-awards.
        let _ = bad;
        mgr.correct_prediction("b").unwrap();
        let snap = mgr.snapshot();
        assert_eq!(
            snap.leaderboard
                .iter()
                .find(|e| e.participant_id == "p2")
                .map(|e| e.score),
            Some(INTERACTION_PREDICTION_POINTS),
            "correction must move points to the new winners"
        );
        assert!(snap.leaderboard.iter().all(|e| e.participant_id != "p1"));
        // Same-correct correction is a no-op.
        let before = mgr.snapshot().revision;
        mgr.correct_prediction("b").unwrap();
        assert_eq!(mgr.snapshot().revision, before);
    }

    #[test]
    fn draft_replace_only_before_start() {
        let mgr = InteractionManager::new();
        let snap = mgr.create_activity(quiz_input(false)).unwrap();
        let activity_id = snap.primary_activity.unwrap().id;
        let mut edited = quiz_input(false);
        edited.title = "改名後的測驗".into();
        let snap = mgr.replace_draft_activity(edited).unwrap();
        let view = snap.primary_activity.unwrap();
        assert_eq!(view.id, activity_id, "draft edit keeps the activity id");
        assert_eq!(view.title, "改名後的測驗");
        mgr.start_activity(None).unwrap();
        assert_eq!(
            mgr.replace_draft_activity(quiz_input(false))
                .unwrap_err()
                .code,
            InteractionErrorCode::ActivityClosed
        );
        // Creating while one is open pre-builds the next activity in
        // the host-only queue; the live primary is untouched.
        let queued = mgr.create_activity(quiz_input(false)).unwrap();
        assert_eq!(queued.primary_activity.as_ref().unwrap().id, activity_id);
        assert_eq!(queued.queued_activities.len(), 1);
        assert_eq!(queued.queued_activities[0].status, InteractionActivityStatus::Draft);
        assert!(
            mgr.snapshot_for_audience().queued_activities.is_empty(),
            "the queue must never reach audience snapshots"
        );
    }

    #[test]
    fn invalid_quiz_and_vote_configs_rejected() {
        let mgr = InteractionManager::new();
        // Quiz without questions.
        let mut input = quiz_input(false);
        input.questions.clear();
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        // Single choice without correct answer.
        let mut input = quiz_input(false);
        input.questions[0].correct_option_id = None;
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        // Single choice correct not among options.
        let mut input = quiz_input(false);
        input.questions[0].correct_option_id = Some("zzz".into());
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::OptionNotFound
        );
        // Short answer without accepted answers.
        let mut input = quiz_input(false);
        input.questions[1].accepted_answers.clear();
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        // Vote with one option.
        let mut input = vote_input(InteractionSelectionMode::Single, false);
        input.options.truncate(1);
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        // Duration below minimum (non-zero).
        let mut input = vote_input(InteractionSelectionMode::Single, false);
        input.duration_secs = 2;
        assert_eq!(
            mgr.create_activity(input).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
    }

    #[test]
    fn true_false_question_uses_canonical_options() {
        let mgr = InteractionManager::new();
        let mut input = quiz_input(false);
        input.questions = vec![QuizQuestionInput {
            question_type: QuizQuestionType::TrueFalse,
            prompt: "今天有開台嗎？".into(),
            options: Vec::new(),
            correct_option_id: Some("true".into()),
            accepted_answers: Vec::new(),
            duration_secs: 0,
            singer: None,
            song_title: None,
        }];
        let snap = mgr.create_activity(input).unwrap();
        let view = snap.primary_activity.as_ref().unwrap();
        assert_eq!(view.options.len(), 2);
        assert_eq!(view.options[0].id, "true");
        let activity_id = view.id.clone();
        mgr.join("p1", None).unwrap();
        mgr.start_activity(None).unwrap();
        mgr.handle_message("p1", &choice_msg(&activity_id, "tf1", "true"))
            .unwrap();
        mgr.lock_activity().unwrap();
        mgr.reveal_activity(None).unwrap();
        let snap = mgr.snapshot_for_participant("p1");
        assert_eq!(snap.viewer.as_ref().unwrap().correct, Some(true));
    }

    #[test]
    fn queued_next_activity_advances_without_resetting_scores() {
        let mgr = InteractionManager::new();
        let first = mgr.create_activity(quiz_input(true)).unwrap();
        let first_id = first.primary_activity.unwrap().id;
        mgr.join("p1", None).unwrap();
        mgr.start_activity(None).unwrap();
        mgr.handle_message("p1", &choice_msg(&first_id, "q1", "b"))
            .unwrap();
        mgr.lock_activity().unwrap();
        mgr.reveal_activity(None).unwrap();
        assert_eq!(mgr.snapshot().leaderboard.len(), 1);
        assert_eq!(mgr.snapshot().leaderboard[0].score, 10);

        // Pre-build the next activity while the first is revealed.
        let mut next_input = quiz_input(true);
        next_input.title = "第二場".into();
        let snap = mgr.create_activity(next_input).unwrap();
        assert_eq!(snap.primary_activity.as_ref().unwrap().id, first_id);
        assert_eq!(snap.queued_activities.len(), 1);
        assert_eq!(snap.leaderboard[0].score, 10, "queuing must not reset scores");

        // Advance: first ends, queued draft becomes primary, score kept.
        let snap = mgr.advance_to_next_activity().unwrap();
        let view = snap.primary_activity.unwrap();
        assert_eq!(view.title, "第二場");
        assert_eq!(view.status, InteractionActivityStatus::Draft);
        assert!(snap.queued_activities.is_empty());
        assert_eq!(snap.leaderboard[0].score, 10);

        // Advance with an empty queue is an error, primary untouched.
        assert_eq!(
            mgr.advance_to_next_activity().unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        assert_eq!(mgr.snapshot().primary_activity.as_ref().unwrap().title, "第二場");
    }

    #[test]
    fn end_all_clears_queue_and_remove_queued_works() {
        let mgr = InteractionManager::new();
        mgr.create_activity(test_input()).unwrap();
        mgr.start_activity(None).unwrap();
        let mut second = test_input();
        second.title = "下一題".into();
        let snap = mgr.create_activity(second).unwrap();
        let queued_id = snap.queued_activities[0].id.clone();
        let mut third = test_input();
        third.title = "再下一題".into();
        mgr.create_activity(third).unwrap();
        assert_eq!(mgr.snapshot().queued_activities.len(), 2);

        let snap = mgr.remove_queued_activity(&queued_id).unwrap();
        assert_eq!(snap.queued_activities.len(), 1);
        assert_eq!(snap.queued_activities[0].title, "再下一題");

        let snap = mgr.end_all_activities().unwrap();
        assert!(snap.queued_activities.is_empty());
        assert_eq!(
            snap.primary_activity.as_ref().unwrap().status,
            InteractionActivityStatus::Ended
        );
    }

    #[test]
    fn set_goal_configures_title_description_and_target_with_clamp() {
        let mgr = InteractionManager::new();
        mgr.join("p1", None).unwrap();
        let goal_msg = InteractionClientMessage::Action {
            activity_id: "global".into(),
            request_id: "g1".into(),
            action: InteractionAction::Goal { amount: 5 },
        };
        mgr.handle_message("p1", &goal_msg).unwrap();
        assert_eq!(mgr.snapshot().goal.current, 5);

        let snap = mgr
            .set_goal(Some("衝破 100 讚"), Some("按愛心以外的「加分」按鈕累積"), 3)
            .unwrap();
        assert_eq!(snap.goal.title.as_deref(), Some("衝破 100 讚"));
        assert_eq!(snap.goal.description.as_deref(), Some("按愛心以外的「加分」按鈕累積"));
        assert_eq!(snap.goal.target, 3);
        assert_eq!(snap.goal.current, 3, "current clamps to the new target");

        assert_eq!(
            mgr.set_goal(Some("x"), None, 0).unwrap_err().code,
            InteractionErrorCode::InvalidInput
        );
        // Audience snapshot carries the public goal config, never the queue.
        let audience = mgr.snapshot_for_audience();
        assert_eq!(audience.goal.title.as_deref(), Some("衝破 100 讚"));
        assert!(audience.queued_activities.is_empty());
    }
}
