use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

use fi_protocol::{
    InteractionAction, InteractionActivityInput, InteractionActivityKind,
    InteractionActivityStatus, InteractionActivityView, InteractionClientMessage,
    InteractionErrorCode, InteractionGoal, InteractionLeaderboardEntry, InteractionReactionCounts,
    InteractionReactionKind, InteractionSnapshot, INTERACTION_ACTIVITY_ID_MAX_CHARS,
    INTERACTION_DEDUPE_CAP, INTERACTION_GOAL_MAX_STEP, INTERACTION_NICKNAME_MAX_CHARS,
    INTERACTION_PARTICIPANTS_MAX, INTERACTION_PROMPT_MAX_CHARS, INTERACTION_PROTOCOL_VERSION,
    INTERACTION_REQUEST_ID_MAX_CHARS, INTERACTION_TEXT_MAX_CHARS, INTERACTION_TITLE_MAX_CHARS,
};
use rand::RngCore;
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
}

impl ActivityState {
    fn view(&self) -> InteractionActivityView {
        InteractionActivityView {
            id: self.id.clone(),
            kind: self.kind,
            status: self.status,
            title: self.title.clone(),
            prompt: self.prompt.clone(),
            options: Vec::new(),
            allow_change: false,
            created_at: self.created_at,
            updated_at: self.updated_at,
            ended_at: self.ended_at,
            test_count: self.test_count,
            tallies: Vec::new(),
        }
    }
}

struct Inner {
    revision: u64,
    updated_at: u64,
    primary: Option<ActivityState>,
    reactions: InteractionReactionCounts,
    goal: InteractionGoal,
    participants: HashMap<String, Participant>,
    dedupe: HashMap<(String, String), ()>,
    dedupe_order: VecDeque<(String, String)>,
}

impl Inner {
    fn new() -> Self {
        Self {
            revision: 0,
            updated_at: 0,
            primary: None,
            reactions: InteractionReactionCounts::default(),
            goal: InteractionGoal::default(),
            participants: HashMap::new(),
            dedupe: HashMap::new(),
            dedupe_order: VecDeque::new(),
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
        InteractionSnapshot {
            protocol_version: INTERACTION_PROTOCOL_VERSION,
            revision: self.revision,
            updated_at: self.updated_at,
            primary_activity: self.primary.as_ref().map(ActivityState::view),
            reactions: self.reactions,
            goal: self.goal,
            leaderboard,
            participant_count,
        }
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

    pub fn snapshot(&self) -> InteractionSnapshot {
        self.inner.lock().unwrap().snapshot()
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

    pub fn create_activity(
        &self,
        input: InteractionActivityInput,
    ) -> Result<InteractionSnapshot, InteractionError> {
        let kind = input.kind;
        if kind != InteractionActivityKind::Test {
            return Err(InteractionError::new(
                InteractionErrorCode::UnsupportedAction,
                "此互動類型尚未在目前階段開放。",
            ));
        }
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
        let title = validate_required_text(&input.title, INTERACTION_TITLE_MAX_CHARS, "活動標題")?;
        let prompt = validate_optional_text(input.prompt.as_deref(), INTERACTION_PROMPT_MAX_CHARS)?;
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        if let Some(existing) = &inner.primary {
            if existing.status == InteractionActivityStatus::Open {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityExists,
                    "目前已有進行中的活動，請先結束後再建立。",
                ));
            }
        }
        let id = random_hex(12);
        inner.primary = Some(ActivityState {
            id: id.clone(),
            kind,
            status: InteractionActivityStatus::Draft,
            title,
            prompt,
            created_at: now,
            updated_at: now,
            ended_at: None,
            test_count: 0,
        });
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
        let now = now_ms();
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
            InteractionActivityStatus::Ended => {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityClosed,
                    "活動已結束，無法重新開始。",
                ));
            }
            InteractionActivityStatus::Draft => {}
        }
        primary.status = InteractionActivityStatus::Open;
        primary.updated_at = now;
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
        let next_title = match title {
            Some(raw) => Some(validate_required_text(
                raw,
                INTERACTION_TITLE_MAX_CHARS,
                "活動標題",
            )?),
            None => None,
        };
        let next_prompt = match prompt {
            Some(raw) => validate_optional_text(Some(raw), INTERACTION_PROMPT_MAX_CHARS)?,
            None => None,
        };
        let now = now_ms();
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
        if prompt.is_some() && primary.prompt != next_prompt {
            primary.prompt = next_prompt;
            changed = true;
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
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        let primary = inner.primary.as_mut().ok_or_else(|| {
            InteractionError::new(
                InteractionErrorCode::NoActiveActivity,
                "目前沒有可結束的活動。",
            )
        })?;
        if primary.status == InteractionActivityStatus::Ended {
            return Ok(inner.snapshot());
        }
        primary.status = InteractionActivityStatus::Ended;
        primary.ended_at = Some(now);
        primary.updated_at = now;
        inner.bump(now);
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
        validate_participant_id(participant_id)?;
        match message {
            InteractionClientMessage::Join { nickname } => {
                self.join(participant_id, nickname.as_deref())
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
    ) -> Result<InteractionSnapshot, InteractionError> {
        validate_activity_id(activity_id)?;
        validate_request_id(request_id)?;
        let now = now_ms();
        let mut inner = self.inner.lock().unwrap();
        let key = (participant_id.to_string(), request_id.to_string());
        if inner.dedupe.contains_key(&key) {
            return Ok(inner.snapshot());
        }
        if !inner.participants.contains_key(participant_id) {
            return Err(InteractionError::new(
                InteractionErrorCode::NotJoined,
                "請重新加入直播互動後再試。",
            ));
        }
        apply_action(&mut inner, activity_id, action)?;
        inner.bump(now);
        inner.record_dedupe(key);
        let snapshot = inner.snapshot();
        drop(inner);
        self.publish(snapshot.clone());
        Ok(snapshot)
    }
}

fn apply_action(
    inner: &mut Inner,
    activity_id: &str,
    action: &InteractionAction,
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
            if primary.kind != InteractionActivityKind::Test {
                return Err(InteractionError::new(
                    InteractionErrorCode::WrongAction,
                    "此操作不適用於目前的活動。",
                )
                .for_activity(activity_id));
            }
            if primary.status != InteractionActivityStatus::Open {
                return Err(InteractionError::new(
                    InteractionErrorCode::ActivityClosed,
                    "活動目前未開放或已結束。",
                )
                .for_activity(activity_id));
            }
            primary.test_count = primary.test_count.saturating_add(1);
            Ok(())
        }
        InteractionAction::Choice { .. }
        | InteractionAction::Text { .. }
        | InteractionAction::RaffleEnter => Err(InteractionError::new(
            InteractionErrorCode::UnsupportedAction,
            "此互動類型尚未在目前階段開放。",
        )
        .for_activity(activity_id)),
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
            InteractionErrorCode::UnsupportedAction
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
    fn unsupported_activity_kinds_are_rejected_honestly() {
        let mgr = InteractionManager::new();
        let mut input = test_input();
        input.kind = InteractionActivityKind::Vote;
        let err = mgr.create_activity(input).unwrap_err();
        assert_eq!(err.code, InteractionErrorCode::UnsupportedAction);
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
}
