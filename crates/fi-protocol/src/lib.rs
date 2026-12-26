//! Wire-compatible v1 protocol types.
//! JSON field names/shapes mirror `types/protocol.ts`, `types/display.ts`,
//! `types/live.ts`, `types/settings.ts`, `types/connection.ts` exactly.
//! New fields are `#[serde(default, skip_serializing_if = "Option::is_none")]`
//! so v1 peers ignore them.

use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

pub const PROTOCOL_VERSION: u32 = 1;
pub const P2P_VIEWER_LIMIT: usize = 500;
pub const RELAY_VIEWER_LIMIT: usize = 1_000;

pub const CLOSE_SESSION_CLOSED: u16 = 4000;
pub const CLOSE_REPLACED: u16 = 4001;
pub const CLOSE_INVALID: u16 = 4004;

pub const AUDIENCE_MESSAGE_WINDOW_MS: u64 = 5_000;
pub const AUDIENCE_MESSAGE_LIMIT: u32 = 60;
pub const AUDIENCE_EVENT_MAX_BYTES: usize = 2_048;
pub const SIGNAL_MESSAGE_MAX_BYTES: usize = 16_384;
pub const HEARTBEAT_MS: u64 = 4_000;

pub const INTERACTION_PROTOCOL_VERSION: u32 = 1;
pub const INTERACTION_MESSAGE_MAX_BYTES: usize = 4_096;
pub const INTERACTION_MESSAGE_WINDOW_MS: u64 = 5_000;
pub const INTERACTION_MESSAGE_LIMIT: u32 = 12;
pub const INTERACTION_ACTIVITY_ID_MAX_CHARS: usize = 64;
pub const INTERACTION_REQUEST_ID_MAX_CHARS: usize = 64;
pub const INTERACTION_TITLE_MAX_CHARS: usize = 80;
pub const INTERACTION_PROMPT_MAX_CHARS: usize = 240;
pub const INTERACTION_OPTION_ID_MAX_CHARS: usize = 32;
pub const INTERACTION_OPTION_LABEL_MAX_CHARS: usize = 80;
pub const INTERACTION_OPTIONS_MAX: usize = 12;
pub const INTERACTION_NICKNAME_MAX_CHARS: usize = 24;
pub const INTERACTION_TEXT_MAX_CHARS: usize = 120;
pub const INTERACTION_GOAL_MAX_STEP: u32 = 5;
pub const INTERACTION_GOAL_DEFAULT_TARGET: u64 = 100;
pub const INTERACTION_PARTICIPANTS_MAX: usize = 5_000;
pub const INTERACTION_DEDUPE_CAP: usize = 4_096;
pub const INTERACTION_QUIZ_QUESTIONS_MAX: usize = 20;
pub const INTERACTION_ACCEPTED_ANSWERS_MAX: usize = 20;
pub const INTERACTION_DURATION_SECS_MIN: u64 = 5;
pub const INTERACTION_DURATION_SECS_MAX: u64 = 3_600;
pub const INTERACTION_QUIZ_POINTS: u64 = 10;
pub const INTERACTION_PREDICTION_POINTS: u64 = 10;
pub const INTERACTION_WORD_CLOUD_TEXT_MAX_CHARS: usize = 40;
pub const INTERACTION_WORD_CLOUD_PER_PARTICIPANT_MAX: usize = 10;
pub const INTERACTION_WORD_CLOUD_COOLDOWN_MS: u64 = 2_000;
pub const INTERACTION_WORD_CLOUD_SUBMISSIONS_MAX: usize = 1_000;
pub const INTERACTION_WORD_CLOUD_AUDIENCE_ENTRIES_MAX: usize = 50;
pub const INTERACTION_QA_TEXT_MAX_CHARS: usize = 120;
pub const INTERACTION_QA_PER_PARTICIPANT_MAX: usize = 5;
pub const INTERACTION_QA_COOLDOWN_MS: u64 = 5_000;
pub const INTERACTION_QA_QUESTIONS_MAX: usize = 300;
pub const INTERACTION_QA_AUDIENCE_QUESTIONS_MAX: usize = 20;
pub const INTERACTION_RAFFLE_WINNERS_PER_DRAW_MAX: u64 = 25;
pub const INTERACTION_RAFFLE_WINNERS_TOTAL_MAX: usize = 100;
pub const INTERACTION_RAFFLE_EXCLUDED_MAX: usize = 100;
pub const INTERACTION_ENTRY_ID_MAX_CHARS: usize = 32;
/// Host-side pre-built activity queue bound (next-question queue). The
/// queue itself is host-only state: audience/OBS snapshots never carry
/// it (see `audience_filter` / Relay `sanitize_snapshot`).
pub const INTERACTION_QUEUE_MAX: usize = 20;

/// Display form of audience free text (word-cloud words, Q&A questions):
/// Unicode NFC, trim, collapse internal whitespace runs to one space, drop
/// zero-width characters, preserve case and punctuation. The equality key
/// for word-cloud aggregation is `normalize_interaction_answer` applied to
/// this display form, so case/whitespace-only variants merge while
/// different wording or punctuation stays distinct.
pub fn normalize_interaction_display_text(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.nfc() {
        if matches!(ch, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}') {
            continue;
        }
        if ch.is_whitespace() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            continue;
        }
        out.push(ch);
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

/// Normalize a free-text answer for equality judging (short-answer / song
/// guess): Unicode NFC, trim, collapse internal whitespace runs to one
/// space, Unicode lowercase, drop zero-width characters. Punctuation and
/// wording are preserved — judging is exact equality on this normalized
/// form against the host's accepted answers, never fuzzy matching.
pub fn normalize_interaction_answer(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.nfc() {
        if matches!(ch, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}') {
            continue;
        }
        if ch.is_whitespace() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            continue;
        }
        for lc in ch.to_lowercase() {
            out.push(lc);
        }
    }
    while out.ends_with(' ') {
        out.pop();
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConnectionMode {
    Quick,
    VpsP2p,
    VpsRelay,
}

impl ConnectionMode {
    pub fn is_vps(self) -> bool {
        matches!(self, Self::VpsP2p | Self::VpsRelay)
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Quick => "quick",
            Self::VpsP2p => "vps-p2p",
            Self::VpsRelay => "vps-relay",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "quick" => Some(Self::Quick),
            "vps-p2p" => Some(Self::VpsP2p),
            "vps-relay" => Some(Self::VpsRelay),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VpsSessionMode {
    VpsP2p,
    VpsRelay,
}

impl VpsSessionMode {
    pub fn viewer_limit(self) -> usize {
        match self {
            Self::VpsP2p => P2P_VIEWER_LIMIT,
            Self::VpsRelay => RELAY_VIEWER_LIMIT,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WavingItemPreset {
    Classic,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WavingItemSettings {
    pub preset: WavingItemPreset,
    pub color: String,
    pub size: f64,
    #[serde(rename = "swingAmplitude")]
    pub swing_amplitude: f64,
    #[serde(rename = "customAssetId")]
    pub custom_asset_id: Option<String>,
}

impl Default for WavingItemSettings {
    fn default() -> Self {
        Self {
            preset: WavingItemPreset::Classic,
            color: "#7dd3fc".into(),
            size: 1.0,
            swing_amplitude: 1.0,
            custom_asset_id: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    Light,
    Dark,
    System,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppSettings {
    pub theme: ThemeMode,
    #[serde(rename = "wavingItem")]
    pub waving_item: WavingItemSettings,
    #[serde(rename = "tunnelMode")]
    pub tunnel_mode: ConnectionMode,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: ThemeMode::System,
            waving_item: WavingItemSettings::default(),
            tunnel_mode: ConnectionMode::Quick,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DisplayPayload {
    pub preset: WavingItemPreset,
    pub color: String,
    pub size: f64,
    #[serde(rename = "swingAmplitude")]
    pub swing_amplitude: f64,
    #[serde(rename = "imageUrl")]
    pub image_url: String,
    pub version: u64,
}

pub type RotationDirection = i8;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceSnapshot {
    pub id: String,
    pub rotation: RotationDirection,
    pub intensity: f64,
    #[serde(rename = "joinedAt")]
    pub joined_at: u64,
    #[serde(rename = "lastSeen")]
    pub last_seen: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LiveSnapshot {
    #[serde(rename = "updatedAt")]
    pub updated_at: u64,
    pub devices: Vec<DeviceSnapshot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AudienceEvent {
    Motion { gamma: f64, seq: u64, ts: u64 },
    Heartbeat { seq: u64, ts: u64 },
    Bye { seq: u64, ts: u64 },
}

impl AudienceEvent {
    pub fn seq(&self) -> u64 {
        match self {
            Self::Motion { seq, .. } | Self::Heartbeat { seq, .. } | Self::Bye { seq, .. } => *seq,
        }
    }
    pub fn is_motion(&self) -> bool {
        matches!(self, Self::Motion { .. })
    }
    /// Equivalent of TS `isAudienceEvent`: seq finite >= 0; motion gamma in [-180, 180].
    pub fn validate(&self) -> bool {
        match self {
            Self::Motion { gamma, .. } => gamma.is_finite() && (-180.0..=180.0).contains(gamma),
            _ => true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IceCandidatePayload {
    pub candidate: String,
    #[serde(rename = "sdpMid")]
    pub sdp_mid: Option<String>,
    #[serde(rename = "sdpMLineIndex")]
    pub sdp_m_line_index: Option<i32>,
}

/// Maximum accepted length of a negotiation id (audience mints UUID-shaped
/// ids; the bound only rejects abusive/accidental oversized values).
pub const NEGOTIATION_ID_MAX_CHARS: usize = 64;

/// Orderable key parsed from a negotiation id. Keys are only comparable
/// within the same variant: the v2 sequence space and the legacy
/// `(epochMs, counter)` space are independent (audience upgrades must not
/// be judged against counters minted by older builds, and vice versa).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum NegotiationOrderKey {
    /// v2 audience: `n2-<seq>-<random>` where `seq` is a per-client,
    /// persistently allocated, strictly increasing sequence (never derived
    /// from the wall clock). Only comparable with other v2 ids.
    Sequence(u64),
    /// Legacy audience: `<epochMs>-<counter>-<random>`. Only comparable
    /// with other legacy ids of the same client.
    Legacy(u64, u64),
}

/// Parse the ordering key of a negotiation id, if it carries one.
///
/// - `n2-<seq>-<random>`: `Sequence(seq)`; `seq` must be non-empty ASCII
///   digits that fit in `u64` (overflow/unparsable yields `None`, never a
///   wrapped comparison).
/// - `<epochMs>-<counter>-<random>`: `Legacy((epochMs, counter))` for
///   backwards compatibility; `counter` defaults to 0 when absent or
///   unparsable, exactly as earlier hosts parsed it.
/// - Anything else (random-UUID ids from older builds included): `None` —
///   such ids carry no chronology and only exact-duplicate suppression
///   applies to them; they are never claimed to be provably new/old.
pub fn parse_negotiation_order_key(id: &str) -> Option<NegotiationOrderKey> {
    let id = id.trim();
    if id.is_empty() {
        return None;
    }
    if let Some(rest) = id.strip_prefix("n2-") {
        let seq_raw = rest.split('-').next().unwrap_or("");
        if seq_raw.is_empty() || !seq_raw.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        // u64 overflow is unordered (None), never a wrapped small value.
        return seq_raw
            .parse::<u64>()
            .ok()
            .map(NegotiationOrderKey::Sequence);
    }
    let mut parts = id.split('-');
    let ts_raw = parts.next()?;
    if ts_raw.is_empty() || !ts_raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let ts: u64 = ts_raw.parse().ok()?;
    let counter = parts
        .next()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Some(NegotiationOrderKey::Legacy(ts, counter))
}

/// WebRTC signaling payload (relay-forwarded, both directions).
///
/// `negotiationId` (additive, optional): minted by the audience for every
/// P2P negotiation attempt and echoed by the host on Answer/ICE/Fallback.
/// It lets each side drop signals that belong to a superseded attempt
/// (delayed Answer/ICE/Fallback from a previous negotiation must never
/// disturb the live PeerConnection). Absent (`None`) means a legacy peer:
/// receivers then fall back to the pre-id behaviour (apply to the current
/// negotiation). Old peers ignore the field entirely (serde default:
/// unknown fields are skipped), so new<->old interop is preserved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SignalData {
    Offer {
        sdp: String,
        #[serde(
            rename = "negotiationId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        negotiation_id: Option<String>,
    },
    Answer {
        sdp: String,
        #[serde(
            rename = "negotiationId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        negotiation_id: Option<String>,
    },
    Ice {
        candidate: IceCandidatePayload,
        #[serde(
            rename = "negotiationId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        negotiation_id: Option<String>,
    },
    Fallback {
        reason: String,
        #[serde(
            rename = "negotiationId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        negotiation_id: Option<String>,
    },
}

impl SignalData {
    /// The negotiation id carried by this signal, if any. Empty/oversized
    /// ids are treated as absent so a malformed peer cannot poison the
    /// staleness check.
    pub fn negotiation_id(&self) -> Option<&str> {
        let raw = match self {
            SignalData::Offer { negotiation_id, .. }
            | SignalData::Answer { negotiation_id, .. }
            | SignalData::Ice { negotiation_id, .. }
            | SignalData::Fallback { negotiation_id, .. } => negotiation_id.as_deref(),
        }?;
        let id = raw.trim();
        if id.is_empty() || id.chars().count() > NEGOTIATION_ID_MAX_CHARS {
            None
        } else {
            Some(id)
        }
    }

    /// Whether the wire carried a negotiation id that is present but
    /// malformed (empty after trimming, or over the length bound).
    /// Absent ids (legacy peers) return `false`. Receivers must drop
    /// malformed-id signals instead of silently treating them as
    /// legacy: otherwise a present-but-garbage id on e.g. Fallback/
    /// ICE would fall back to "apply to current negotiation" behaviour
    /// and could disturb a live negotiation it does not belong to.
    pub fn has_invalid_negotiation_id(&self) -> bool {
        let raw = match self {
            SignalData::Offer { negotiation_id, .. }
            | SignalData::Answer { negotiation_id, .. }
            | SignalData::Ice { negotiation_id, .. }
            | SignalData::Fallback { negotiation_id, .. } => negotiation_id.as_deref(),
        };
        match raw {
            None => false,
            Some(raw) => {
                let id = raw.trim();
                id.is_empty() || id.chars().count() > NEGOTIATION_ID_MAX_CHARS
            }
        }
    }

    /// Lowercase wire kind name (for diagnostics; never carries payload).
    pub fn kind_str(&self) -> &'static str {
        match self {
            SignalData::Offer { .. } => "offer",
            SignalData::Answer { .. } => "answer",
            SignalData::Ice { .. } => "ice",
            SignalData::Fallback { .. } => "fallback",
        }
    }

    /// Whether this signal is provably stale relative to `current` (the
    /// receiver's live negotiation id): both sides carry an id and they
    /// differ. When either side has no id (legacy peer), staleness cannot
    /// be proven this way and the signal is NOT stale by this check.
    pub fn is_stale_for(&self, current: Option<&str>) -> bool {
        match (self.negotiation_id(), current) {
            (Some(id), Some(cur)) => id != cur,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ClientToServerMessage {
    Signal { data: SignalData },
    Relay { event: AudienceEvent },
    Interaction { message: InteractionClientMessage },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ServerToClientMessage {
    Welcome {
        #[serde(rename = "clientId")]
        client_id: String,
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        mode: VpsSessionMode,
        display: DisplayPayload,
        #[serde(rename = "heartbeatMs")]
        heartbeat_ms: u64,
        #[serde(rename = "hostOnline")]
        host_online: bool,
        /// Additive: other shard base URLs for failover (v1 clients ignore).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(rename = "failoverUrls")]
        failover_urls: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(rename = "sessionEpoch")]
        session_epoch: Option<u64>,
    },
    Signal {
        data: SignalData,
    },
    Relay {
        event: RelayDisplayEvent,
    },
    Display {
        display: DisplayPayload,
    },
    #[serde(rename = "host-status")]
    HostStatus {
        online: bool,
    },
    Error {
        code: String,
        message: String,
    },
    Interaction {
        message: InteractionHostMessage,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum RelayDisplayEvent {
    Display { display: DisplayPayload },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum HostToServerMessage {
    Signal {
        #[serde(rename = "clientId")]
        client_id: String,
        data: SignalData,
    },
    Relay {
        #[serde(rename = "clientId")]
        client_id: String,
        event: RelayDisplayEvent,
    },
    #[serde(rename = "relay-broadcast")]
    RelayBroadcast { event: RelayDisplayEvent },
    Interaction {
        #[serde(rename = "clientId")]
        client_id: String,
        message: InteractionHostMessage,
    },
    #[serde(rename = "interaction-broadcast")]
    InteractionBroadcast { snapshot: InteractionSnapshot },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ServerToHostMessage {
    Welcome {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        mode: VpsSessionMode,
        display: DisplayPayload,
        #[serde(rename = "clientCount")]
        client_count: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[serde(rename = "sessionEpoch")]
        session_epoch: Option<u64>,
    },
    #[serde(rename = "client-joined")]
    ClientJoined {
        #[serde(rename = "clientId")]
        client_id: String,
    },
    #[serde(rename = "client-left")]
    ClientLeft {
        #[serde(rename = "clientId")]
        client_id: String,
    },
    Signal {
        #[serde(rename = "clientId")]
        client_id: String,
        data: SignalData,
    },
    Relay {
        #[serde(rename = "clientId")]
        client_id: String,
        event: AudienceEvent,
    },
    /// Additive batch envelope (worker -> host): the relay aggregates motion
    /// per client and the host expands batches into individual events.
    #[serde(rename = "relay-batch")]
    RelayBatch {
        events: Vec<RelayBatchItem>,
    },
    Display {
        display: DisplayPayload,
    },
    Error {
        code: String,
        message: String,
    },
    Interaction {
        #[serde(rename = "clientId")]
        client_id: String,
        message: InteractionClientMessage,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RelayBatchItem {
    #[serde(rename = "clientId")]
    pub client_id: String,
    pub event: AudienceEvent,
    /// P2P peers are marked so host accounting matches v1 counts.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub p2p: bool,
}

// ----- live interaction (independent from waving-stick v1 events) -----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InteractionActivityKind {
    Quiz,
    Vote,
    Prediction,
    WordCloud,
    Qa,
    Raffle,
    Test,
}

impl InteractionActivityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Quiz => "quiz",
            Self::Vote => "vote",
            Self::Prediction => "prediction",
            Self::WordCloud => "word-cloud",
            Self::Qa => "qa",
            Self::Raffle => "raffle",
            Self::Test => "test",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InteractionActivityStatus {
    Draft,
    Open,
    Locked,
    Revealed,
    Ended,
}

/// Quiz question kinds. `single`/`true-false` judge by option id;
/// `short-answer`/`song` judge a free-text answer against the host's
/// accepted answers (exact equality after `normalize_interaction_answer`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QuizQuestionType {
    Single,
    TrueFalse,
    ShortAnswer,
    Song,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InteractionSelectionMode {
    #[default]
    Single,
    Multiple,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuizQuestionInput {
    #[serde(rename = "questionType")]
    pub question_type: QuizQuestionType,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub options: Vec<InteractionOption>,
    #[serde(
        default,
        rename = "correctOptionId",
        skip_serializing_if = "Option::is_none"
    )]
    pub correct_option_id: Option<String>,
    #[serde(default, rename = "acceptedAnswers")]
    pub accepted_answers: Vec<String>,
    #[serde(default, rename = "durationSecs")]
    pub duration_secs: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub singer: Option<String>,
    #[serde(default, rename = "songTitle", skip_serializing_if = "Option::is_none")]
    pub song_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InteractionOption {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InteractionActivityInput {
    pub kind: InteractionActivityKind,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default)]
    pub options: Vec<InteractionOption>,
    #[serde(default, rename = "allowChange")]
    pub allow_change: bool,
    #[serde(
        default,
        rename = "correctOptionId",
        skip_serializing_if = "Option::is_none"
    )]
    pub correct_option_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<QuizQuestionInput>,
    #[serde(default, rename = "selectionMode")]
    pub selection_mode: InteractionSelectionMode,
    #[serde(
        default,
        rename = "showLiveResults",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub show_live_results: bool,
    #[serde(default, rename = "durationSecs", skip_serializing_if = "is_zero_u64")]
    pub duration_secs: u64,
    /// Raffle only: winners drawn per draw (1..=25; 0/absent means 1).
    #[serde(default, rename = "winnerCount", skip_serializing_if = "is_zero_u64")]
    pub winner_count: u64,
    /// Raffle only: participant ids excluded from eligibility at create.
    #[serde(
        default,
        rename = "excludedParticipantIds",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub excluded_participant_ids: Vec<String>,
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InteractionTally {
    #[serde(rename = "optionId")]
    pub option_id: String,
    pub count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WordCloudSubmissionStatus {
    Pending,
    Approved,
    Hidden,
}

/// One aggregated word-cloud row: an approved display text and how many
/// approved submissions normalized to it. Published to the audience.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WordCloudEntryView {
    pub text: String,
    pub count: u64,
}

/// One raw word-cloud submission. Host view only: pending/hidden words
/// must never reach audience or OBS snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WordCloudSubmissionView {
    pub id: String,
    pub text: String,
    #[serde(rename = "participantId")]
    pub participant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    pub status: WordCloudSubmissionStatus,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QaQuestionStatus {
    Pending,
    Approved,
    Hidden,
}

/// One audience report against a Q&A question. Host view only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QaReportView {
    #[serde(rename = "participantId")]
    pub participant_id: String,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

/// One Q&A question. Audience snapshots carry only approved questions
/// with `participantId`/`nickname`/`reports` stripped and
/// `reportCount` omitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QaQuestionView {
    pub id: String,
    pub text: String,
    #[serde(
        rename = "participantId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub participant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    pub status: QaQuestionStatus,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub answered: bool,
    #[serde(rename = "likeCount", default)]
    pub like_count: u64,
    #[serde(rename = "reportCount", default, skip_serializing_if = "is_zero_u64")]
    pub report_count: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reports: Vec<QaReportView>,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
}

/// One raffle entrant. Host view only (the audience receives only the
/// entrant count and, after a draw, the winners).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RaffleEntrantView {
    #[serde(rename = "participantId")]
    pub participant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    #[serde(default)]
    pub excluded: bool,
}

/// One raffle winner. `displayName` is safe to show everywhere
/// (nickname, or `觀眾-` + the first 6 participant-id characters).
/// `participantId` is host-only and stripped from audience snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RaffleWinnerView {
    #[serde(
        rename = "participantId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub participant_id: Option<String>,
    #[serde(rename = "displayName")]
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InteractionActivityView {
    pub id: String,
    pub kind: InteractionActivityKind,
    pub status: InteractionActivityStatus,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(default)]
    pub options: Vec<InteractionOption>,
    #[serde(rename = "allowChange")]
    pub allow_change: bool,
    #[serde(rename = "createdAt")]
    pub created_at: u64,
    #[serde(rename = "updatedAt")]
    pub updated_at: u64,
    #[serde(rename = "endedAt", default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<u64>,
    #[serde(rename = "testCount")]
    pub test_count: u64,
    #[serde(default)]
    pub tallies: Vec<InteractionTally>,
    #[serde(
        default,
        rename = "questionType",
        skip_serializing_if = "Option::is_none"
    )]
    pub question_type: Option<QuizQuestionType>,
    #[serde(
        default,
        rename = "selectionMode",
        skip_serializing_if = "Option::is_none"
    )]
    pub selection_mode: Option<InteractionSelectionMode>,
    #[serde(
        default,
        rename = "showLiveResults",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub show_live_results: bool,
    #[serde(default, rename = "durationSecs", skip_serializing_if = "is_zero_u64")]
    pub duration_secs: u64,
    #[serde(rename = "startedAt", default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(rename = "endsAt", default, skip_serializing_if = "Option::is_none")]
    pub ends_at: Option<u64>,
    #[serde(rename = "lockedAt", default, skip_serializing_if = "Option::is_none")]
    pub locked_at: Option<u64>,
    #[serde(
        rename = "revealedAt",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub revealed_at: Option<u64>,
    #[serde(rename = "submittedCount", default)]
    pub submitted_count: u64,
    #[serde(
        rename = "correctCount",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub correct_count: Option<u64>,
    #[serde(
        rename = "correctOptionId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub correct_option_id: Option<String>,
    #[serde(
        rename = "correctText",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub correct_text: Option<String>,
    #[serde(default, rename = "acceptedAnswers")]
    pub accepted_answers: Vec<String>,
    #[serde(
        rename = "questionIndex",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub question_index: Option<usize>,
    #[serde(
        rename = "totalQuestions",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub total_questions: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub singer: Option<String>,
    #[serde(rename = "songTitle", default, skip_serializing_if = "Option::is_none")]
    pub song_title: Option<String>,
    /// Full quiz question configuration (host view only; the audience
    /// filter always clears it). Lets the host UI re-edit a draft quiz.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<QuizQuestionInput>,
    /// Word cloud: approved words aggregated by normalized text, sorted
    /// by count desc then text asc. The audience filter caps this list.
    #[serde(
        rename = "wordCloudEntries",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub word_cloud_entries: Vec<WordCloudEntryView>,
    /// Word cloud: every raw submission (host view only; the audience
    /// filter always clears it so pending words never leak).
    #[serde(
        rename = "wordCloudSubmissions",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub word_cloud_submissions: Vec<WordCloudSubmissionView>,
    /// Q&A: all questions in the host view; audience snapshots carry
    /// only approved questions, stripped and capped (see protocol doc).
    #[serde(rename = "qaQuestions", default, skip_serializing_if = "Vec::is_empty")]
    pub qa_questions: Vec<QaQuestionView>,
    /// Raffle: winners drawn per draw (1..=25).
    #[serde(rename = "winnerCount", default, skip_serializing_if = "is_zero_u64")]
    pub winner_count: u64,
    /// Raffle: number of participants who entered (all statuses).
    #[serde(rename = "entrantCount", default)]
    pub entrant_count: u64,
    /// Raffle: entrant roster (host view only; audience filter clears).
    #[serde(
        rename = "raffleEntrants",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub raffle_entrants: Vec<RaffleEntrantView>,
    /// Raffle: excluded participant ids (host view only).
    #[serde(
        rename = "excludedParticipantIds",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub excluded_participant_ids: Vec<String>,
    /// Raffle: winners drawn so far this activity (public display names;
    /// participant ids are host-only). Empty until the first draw.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub winners: Vec<RaffleWinnerView>,
}

/// Per-participant state. Present only in snapshots addressed to one
/// participant (Quick per-socket frames, VPS targeted frames); broadcast
/// snapshots always carry `viewer: None` so the Relay cache never holds
/// personal data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InteractionViewerState {
    #[serde(rename = "participantId")]
    pub participant_id: String,
    #[serde(default)]
    pub submitted: bool,
    #[serde(rename = "optionId", default, skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,
    #[serde(default, rename = "optionIds")]
    pub option_ids: Vec<String>,
    #[serde(default, rename = "textSubmitted")]
    pub text_submitted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub correct: Option<bool>,
    #[serde(default, rename = "pointsEarned")]
    pub points_earned: u64,
    /// Word cloud / Q&A: how many text items this participant has
    /// submitted to the current activity.
    #[serde(default, rename = "textSubmissionCount")]
    pub text_submission_count: u64,
    /// Q&A: ids of questions this participant asked (any status), used
    /// to mark own questions and pending ones after reconnect.
    #[serde(default, rename = "askedQuestionIds")]
    pub asked_question_ids: Vec<String>,
    /// Q&A: ids of questions this participant liked.
    #[serde(default, rename = "likedQuestionIds")]
    pub liked_question_ids: Vec<String>,
    /// Q&A: ids of questions this participant reported.
    #[serde(default, rename = "reportedQuestionIds")]
    pub reported_question_ids: Vec<String>,
    /// Raffle: this participant entered the current raffle.
    #[serde(default, rename = "raffleEntered")]
    pub raffle_entered: bool,
    /// Raffle: this participant is among the drawn winners so far.
    #[serde(default, rename = "raffleWon")]
    pub raffle_won: bool,
    /// This participant is blocked from text interactions this session.
    #[serde(default)]
    pub blocked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct InteractionReactionCounts {
    pub heart: u64,
    pub clap: u64,
    pub fire: u64,
    pub laugh: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InteractionGoal {
    pub current: u64,
    pub target: u64,
    /// Optional host-set goal name shown to the audience and on OBS
    /// (additive; v1 peers without the field see the unnamed default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Optional host-set explanation of how the audience contributes
    /// (additive; absent means the audience UI supplies generic copy).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

impl Default for InteractionGoal {
    fn default() -> Self {
        Self {
            current: 0,
            target: INTERACTION_GOAL_DEFAULT_TARGET,
            title: None,
            description: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InteractionLeaderboardEntry {
    #[serde(rename = "participantId")]
    pub participant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nickname: Option<String>,
    pub score: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InteractionSnapshot {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    pub revision: u64,
    #[serde(rename = "updatedAt")]
    pub updated_at: u64,
    #[serde(rename = "primaryActivity", default)]
    pub primary_activity: Option<InteractionActivityView>,
    #[serde(default)]
    pub reactions: InteractionReactionCounts,
    #[serde(default)]
    pub goal: InteractionGoal,
    #[serde(default)]
    pub leaderboard: Vec<InteractionLeaderboardEntry>,
    #[serde(rename = "participantCount", default)]
    pub participant_count: usize,
    /// Session-scoped text-interaction blocks (host view only; audience
    /// snapshots always carry an empty list so no blocked id leaks).
    #[serde(
        rename = "blockedParticipantIds",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub blocked_participant_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer: Option<InteractionViewerState>,
    /// Pre-built next activities (host view only; audience snapshots,
    /// Relay cache/broadcast and OBS snapshots always carry an empty
    /// list). Additive: v1 peers ignore the field.
    #[serde(
        rename = "queuedActivities",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub queued_activities: Vec<InteractionActivityView>,
}

impl Default for InteractionSnapshot {
    fn default() -> Self {
        Self {
            protocol_version: INTERACTION_PROTOCOL_VERSION,
            revision: 0,
            updated_at: 0,
            primary_activity: None,
            reactions: InteractionReactionCounts::default(),
            goal: InteractionGoal::default(),
            leaderboard: Vec::new(),
            participant_count: 0,
            blocked_participant_ids: Vec::new(),
            viewer: None,
            queued_activities: Vec::new(),
        }
    }
}

impl InteractionSnapshot {
    pub fn empty() -> Self {
        Self::default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InteractionReactionKind {
    Heart,
    Clap,
    Fire,
    Laugh,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum InteractionAction {
    Test {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    Reaction {
        reaction: InteractionReactionKind,
    },
    Goal {
        amount: u32,
    },
    Choice {
        #[serde(rename = "optionId")]
        option_id: String,
    },
    MultiChoice {
        #[serde(rename = "optionIds")]
        option_ids: Vec<String>,
    },
    Text {
        text: String,
    },
    WordCloudSubmit {
        text: String,
    },
    QaAsk {
        text: String,
    },
    QaLike {
        #[serde(rename = "questionId")]
        question_id: String,
    },
    QaReport {
        #[serde(rename = "questionId")]
        question_id: String,
    },
    RaffleEnter,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InteractionClientMessage {
    Join {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        nickname: Option<String>,
    },
    Action {
        #[serde(rename = "activityId")]
        activity_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        action: InteractionAction,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InteractionErrorCode {
    InvalidMessage,
    InvalidInput,
    NotJoined,
    NoActiveActivity,
    ActivityNotFound,
    ActivityClosed,
    ActivityExists,
    AlreadySubmitted,
    WrongAction,
    OptionNotFound,
    UnsupportedAction,
    RateLimited,
    HostOffline,
    TooManyParticipants,
    ParticipantBlocked,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum InteractionHostMessage {
    Welcome {
        #[serde(rename = "participantId")]
        participant_id: String,
        #[serde(rename = "protocolVersion")]
        protocol_version: u32,
        snapshot: InteractionSnapshot,
    },
    Snapshot {
        snapshot: InteractionSnapshot,
    },
    Rejected {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(
            rename = "activityId",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        activity_id: Option<String>,
        code: InteractionErrorCode,
        message: String,
    },
}

// ----- transport/UI state (mirror types/connection.ts + types/ipc.ts) -----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VpsLinkStatus {
    Disabled,
    Connecting,
    Online,
    Reconnecting,
    Offline,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TransportState {
    pub vps: VpsLinkStatus,
    #[serde(rename = "p2pCount")]
    pub p2p_count: usize,
    #[serde(rename = "relayCount")]
    pub relay_count: usize,
    #[serde(rename = "fallbackCount")]
    pub fallback_count: usize,
    pub error: Option<String>,
}

impl Default for TransportState {
    fn default() -> Self {
        Self {
            vps: VpsLinkStatus::Disabled,
            p2p_count: 0,
            relay_count: 0,
            fallback_count: 0,
            error: None,
        }
    }
}

pub const VIEWER_COUNT_NOTICE: usize = 120;
pub const VIEWER_COUNT_RECOMMEND: usize = 150;
pub const VIEWER_COUNT_WARNING: usize = 180;

pub fn viewer_count_notice(count: usize) -> &'static str {
    if count < VIEWER_COUNT_NOTICE {
        "none"
    } else if count >= VIEWER_COUNT_WARNING {
        "warning"
    } else if count >= VIEWER_COUNT_RECOMMEND {
        "recommend"
    } else {
        "notice"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audience_event_json_matches_ts_shape() {
        let ev: AudienceEvent =
            serde_json::from_str(r#"{"type":"motion","gamma":12.5,"seq":3,"ts":100}"#).unwrap();
        assert_eq!(ev.seq(), 3);
        assert!(ev.is_motion() && ev.validate());
        let bad: AudienceEvent =
            serde_json::from_str(r#"{"type":"motion","gamma":999.0,"seq":1,"ts":1}"#).unwrap();
        assert!(!bad.validate());
        let hb: AudienceEvent =
            serde_json::from_str(r#"{"type":"heartbeat","seq":4,"ts":200}"#).unwrap();
        assert_eq!(serde_json::to_value(hb).unwrap()["type"], "heartbeat");
        let sig: SignalData = serde_json::from_str(
            r#"{"kind":"ice","candidate":{"candidate":"c","sdpMid":null,"sdpMLineIndex":0}}"#,
        )
        .unwrap();
        assert!(matches!(sig, SignalData::Ice { .. }));
        let w: ServerToHostMessage = serde_json::from_str(r##"{"type":"welcome","sessionId":"s1","protocolVersion":1,"mode":"vps-relay","display":{"preset":"classic","color":"#7dd3fc","size":1,"swingAmplitude":1,"imageUrl":"/assets/waving-item?v=1","version":1},"clientCount":0}"##).unwrap();
        assert!(matches!(w, ServerToHostMessage::Welcome { .. }));
    }

    #[test]
    fn negotiation_id_backward_and_forward_compatible() {
        // Legacy wire shape (no negotiationId anywhere) still parses.
        let offer: SignalData =
            serde_json::from_str(r#"{"kind":"offer","sdp":"v=0 old"}"#).unwrap();
        assert_eq!(offer.negotiation_id(), None);
        let fb: SignalData = serde_json::from_str(r#"{"kind":"fallback","reason":"t"}"#).unwrap();
        assert_eq!(fb.negotiation_id(), None);
        // Serializing a legacy signal omits the field, so old peers see
        // exactly the v1 shape they already handle.
        let legacy = serde_json::to_string(&offer).unwrap();
        assert!(!legacy.contains("negotiationId"), "legacy shape: {legacy}");
        assert_eq!(legacy, r#"{"kind":"offer","sdp":"v=0 old"}"#);

        // New shape round-trips the id on every variant.
        let with_id = SignalData::Answer {
            sdp: "v=0 a".into(),
            negotiation_id: Some("n-1".into()),
        };
        let wire = serde_json::to_string(&with_id).unwrap();
        assert!(wire.contains(r#""negotiationId":"n-1""#), "wire: {wire}");
        let back: SignalData = serde_json::from_str(&wire).unwrap();
        assert_eq!(back.negotiation_id(), Some("n-1"));

        // Unknown extra fields are ignored by serde: an old binary
        // reading a new frame keeps the payload it understands.
        let old_shape: serde_json::Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(old_shape["kind"], "answer");
        assert_eq!(old_shape["sdp"], "v=0 a");

        // Staleness: only provable when both sides carry an id.
        assert!(with_id.is_stale_for(Some("n-0")));
        assert!(!with_id.is_stale_for(Some("n-1")));
        assert!(!with_id.is_stale_for(None));
        assert!(!offer.is_stale_for(Some("n-1")));

        // Empty/oversized ids count as absent (legacy semantics).
        let empty = SignalData::Ice {
            candidate: IceCandidatePayload {
                candidate: "c".into(),
                sdp_mid: None,
                sdp_m_line_index: None,
            },
            negotiation_id: Some("  ".into()),
        };
        assert_eq!(empty.negotiation_id(), None);
        let huge = SignalData::Fallback {
            reason: "x".into(),
            negotiation_id: Some("x".repeat(NEGOTIATION_ID_MAX_CHARS + 1)),
        };
        assert_eq!(huge.negotiation_id(), None);
        assert!(!huge.is_stale_for(Some("n-1")));

        // Present-but-malformed ids are distinguishable from absent
        // (legacy) ids so receivers drop them instead of degrading to
        // legacy apply-to-current handling.
        assert!(!offer.has_invalid_negotiation_id(), "absent = legacy");
        assert!(empty.has_invalid_negotiation_id(), "blank = malformed");
        assert!(huge.has_invalid_negotiation_id(), "oversized = malformed");
        assert!(!with_id.has_invalid_negotiation_id(), "valid id");

        // Old-binary shape simulation: a pre-negotiationId peer's
        // structs (only the originally-known fields) must still read
        // new frames (unknown `negotiationId` ignored), and new code
        // reads old frames (covered above). This is shape-level
        // evidence; running an actual old binary is tracked separately.
        #[derive(Debug, serde::Deserialize)]
        #[serde(tag = "kind", rename_all = "lowercase")]
        #[allow(dead_code)]
        enum OldSignalData {
            Offer { sdp: String },
            Answer { sdp: String },
            Ice { candidate: IceCandidatePayload },
            Fallback { reason: String },
        }
        let new_offer_wire =
            r#"{"kind":"offer","sdp":"v=0 new","negotiationId":"1730000000000-1-r"}"#;
        let old_reads_new: OldSignalData = serde_json::from_str(new_offer_wire).unwrap();
        assert!(matches!(old_reads_new, OldSignalData::Offer { .. }));
        let new_fallback_wire =
            r#"{"kind":"fallback","reason":"cap","negotiationId":"1730000000000-1-r"}"#;
        let old_reads_fb: OldSignalData = serde_json::from_str(new_fallback_wire).unwrap();
        assert!(matches!(old_reads_fb, OldSignalData::Fallback { .. }));

        // Legacy JSON fixtures for every kind parse with no id.
        for legacy_json in [
            r#"{"kind":"offer","sdp":"v=0 o"}"#,
            r#"{"kind":"answer","sdp":"v=0 a"}"#,
            r#"{"kind":"ice","candidate":{"candidate":"c","sdpMid":"0","sdpMLineIndex":0}}"#,
            r#"{"kind":"fallback","reason":"t"}"#,
        ] {
            let sig: SignalData = serde_json::from_str(legacy_json).unwrap();
            assert_eq!(sig.negotiation_id(), None, "{legacy_json}");
            assert!(!sig.has_invalid_negotiation_id(), "{legacy_json}");
        }
    }

    #[test]
    fn negotiation_order_key_parsing_v2_and_legacy() {
        // v2: sequence space, independent of any wall clock.
        assert_eq!(
            parse_negotiation_order_key("n2-1-ab12cd34"),
            Some(NegotiationOrderKey::Sequence(1))
        );
        assert_eq!(
            parse_negotiation_order_key("n2-9007199254740991-x"),
            Some(NegotiationOrderKey::Sequence(9007199254740991))
        );
        assert_eq!(
            parse_negotiation_order_key("n2-18446744073709551615-x"),
            Some(NegotiationOrderKey::Sequence(u64::MAX))
        );
        // Sequence ordering is strict within the v2 space.
        assert!(
            parse_negotiation_order_key("n2-2-a").unwrap()
                > parse_negotiation_order_key("n2-1-b").unwrap()
        );
        // Equal sequence, different random suffix: same key (host drops
        // the later one as not-newer; the honest minter never reuses a
        // sequence value).
        assert_eq!(
            parse_negotiation_order_key("n2-7-aaa"),
            parse_negotiation_order_key("n2-7-bbb")
        );

        // Malformed / overflowing v2 sequences are unordered, never wrapped.
        assert_eq!(parse_negotiation_order_key("n2--x"), None);
        assert_eq!(parse_negotiation_order_key("n2-abc-x"), None);
        assert_eq!(parse_negotiation_order_key("n2-"), None);
        assert_eq!(
            parse_negotiation_order_key("n2-99999999999999999999999999-x"),
            None,
            "u64 overflow must not wrap to a small sequence"
        );
        assert_eq!(parse_negotiation_order_key("n2-+1-x"), None);

        // Legacy space kept byte-compatible with earlier hosts.
        assert_eq!(
            parse_negotiation_order_key("1730000000000-2-r"),
            Some(NegotiationOrderKey::Legacy(1730000000000, 2))
        );
        assert_eq!(
            parse_negotiation_order_key("1730000000000"),
            Some(NegotiationOrderKey::Legacy(1730000000000, 0))
        );
        assert_eq!(
            parse_negotiation_order_key("1730000000000-abc"),
            Some(NegotiationOrderKey::Legacy(1730000000000, 0))
        );
        assert_eq!(
            parse_negotiation_order_key("99999999999999999999999-1-r"),
            None,
            "legacy timestamp overflow is unordered"
        );
        // Random UUIDs / other shapes: unordered.
        assert_eq!(
            parse_negotiation_order_key("9f3a1b2c-1234-4abc-8def-0123456789ab"),
            None
        );
        assert_eq!(parse_negotiation_order_key(""), None);
        assert_eq!(parse_negotiation_order_key("   "), None);
        assert_eq!(parse_negotiation_order_key("n1"), None);
        assert_eq!(parse_negotiation_order_key("-2-x"), None);
        // Trimming matches SignalData::negotiation_id normalization.
        assert_eq!(
            parse_negotiation_order_key("  n2-3-x  "),
            Some(NegotiationOrderKey::Sequence(3))
        );
        // The two spaces are distinct variants and never compare equal.
        assert_ne!(
            parse_negotiation_order_key("n2-2-x"),
            parse_negotiation_order_key("2-2-x")
        );
    }

    #[test]
    fn negotiation_id_v2_wire_compatible_with_old_peers() {
        // New v2 id round-trips on every variant.
        for wire in [
            r#"{"kind":"offer","sdp":"v=0 o","negotiationId":"n2-1-ab12"}"#,
            r#"{"kind":"answer","sdp":"v=0 a","negotiationId":"n2-1-ab12"}"#,
            r#"{"kind":"ice","candidate":{"candidate":"c","sdpMid":null,"sdpMLineIndex":0},"negotiationId":"n2-2-cd34"}"#,
            r#"{"kind":"fallback","reason":"t","negotiationId":"n2-3-ef56"}"#,
        ] {
            let sig: SignalData = serde_json::from_str(wire).unwrap();
            assert!(sig.negotiation_id().unwrap().starts_with("n2-"), "{wire}");
            assert!(!sig.has_invalid_negotiation_id(), "{wire}");
            assert_eq!(serde_json::to_string(&sig).unwrap(), wire, "{wire}");
        }
        // Superseded/overflow-length v2 ids beyond 64 chars are malformed.
        let huge = SignalData::Fallback {
            reason: "x".into(),
            negotiation_id: Some(format!("n2-1-{}", "x".repeat(70))),
        };
        assert_eq!(huge.negotiation_id(), None);
        assert!(huge.has_invalid_negotiation_id());

        // An old-shaped peer struct (only originally-known fields) must
        // read the new v2 wire frame: unknown `negotiationId` is ignored
        // by serde, so old Hosts keep negotiating (unordered there).
        #[derive(Debug, serde::Deserialize)]
        #[serde(tag = "kind", rename_all = "lowercase")]
        #[allow(dead_code)]
        enum OldSignalData {
            Offer { sdp: String },
            Answer { sdp: String },
            Ice { candidate: IceCandidatePayload },
            Fallback { reason: String },
        }
        let v2_offer = r#"{"kind":"offer","sdp":"v=0 new","negotiationId":"n2-1-ab12"}"#;
        let old_reads: OldSignalData = serde_json::from_str(v2_offer).unwrap();
        assert!(matches!(old_reads, OldSignalData::Offer { .. }));
    }

    #[test]
    fn interaction_client_wire_shape_roundtrips() {
        let heart = r#"{"type":"interaction","message":{"type":"action","activityId":"global","requestId":"r-1","action":{"kind":"reaction","reaction":"heart"}}}"#;
        let parsed: ClientToServerMessage = serde_json::from_str(heart).unwrap();
        assert_eq!(serde_json::to_string(&parsed).unwrap(), heart);
        assert!(matches!(parsed, ClientToServerMessage::Interaction { .. }));

        let join = r#"{"type":"interaction","message":{"type":"join"}}"#;
        let parsed: ClientToServerMessage = serde_json::from_str(join).unwrap();
        assert_eq!(serde_json::to_string(&parsed).unwrap(), join);

        let named = r#"{"type":"interaction","message":{"type":"join","nickname":"小幫手"}}"#;
        let parsed: ClientToServerMessage = serde_json::from_str(named).unwrap();
        assert_eq!(serde_json::to_string(&parsed).unwrap(), named);

        for (wire, expected) in [
            (r#"{"kind":"test"}"#, InteractionAction::Test { note: None }),
            (
                r#"{"kind":"test","note":"hi"}"#,
                InteractionAction::Test {
                    note: Some("hi".into()),
                },
            ),
            (
                r#"{"kind":"reaction","reaction":"clap"}"#,
                InteractionAction::Reaction {
                    reaction: InteractionReactionKind::Clap,
                },
            ),
            (
                r#"{"kind":"goal","amount":3}"#,
                InteractionAction::Goal { amount: 3 },
            ),
            (
                r#"{"kind":"choice","optionId":"a"}"#,
                InteractionAction::Choice {
                    option_id: "a".into(),
                },
            ),
            (
                r#"{"kind":"text","text":"hello"}"#,
                InteractionAction::Text {
                    text: "hello".into(),
                },
            ),
            (r#"{"kind":"raffle_enter"}"#, InteractionAction::RaffleEnter),
        ] {
            let action: InteractionAction = serde_json::from_str(wire).unwrap();
            assert_eq!(action, expected, "{wire}");
            assert_eq!(serde_json::to_string(&action).unwrap(), wire);
        }
    }

    #[test]
    fn interaction_host_wire_shape_and_snapshot_defaults() {
        let snapshot_json = r#"{"type":"interaction","message":{"type":"snapshot","snapshot":{"protocolVersion":1,"revision":2,"updatedAt":123}}}"#;
        let parsed: ServerToClientMessage = serde_json::from_str(snapshot_json).unwrap();
        let reserialized = serde_json::to_string(&parsed).unwrap();
        assert_eq!(
            serde_json::from_str::<ServerToClientMessage>(&reserialized).unwrap(),
            parsed
        );
        let ServerToClientMessage::Interaction {
            message: InteractionHostMessage::Snapshot { snapshot },
        } = parsed
        else {
            panic!("expected interaction snapshot");
        };
        assert_eq!(snapshot.protocol_version, INTERACTION_PROTOCOL_VERSION);
        assert_eq!(snapshot.revision, 2);
        assert!(snapshot.primary_activity.is_none());
        assert_eq!(snapshot.reactions, InteractionReactionCounts::default());
        assert_eq!(snapshot.goal.current, 0);
        assert_eq!(snapshot.goal.target, INTERACTION_GOAL_DEFAULT_TARGET);
        assert!(snapshot.leaderboard.is_empty());
        assert_eq!(snapshot.participant_count, 0);

        let broadcast = r#"{"type":"interaction-broadcast","snapshot":{"protocolVersion":1,"revision":2,"updatedAt":123,"reactions":{"heart":1,"clap":2,"fire":3,"laugh":4},"goal":{"current":5,"target":100},"leaderboard":[{"participantId":"p1","nickname":"A","score":7}],"participantCount":1}}"#;
        let parsed: HostToServerMessage = serde_json::from_str(broadcast).unwrap();
        let reserialized = serde_json::to_string(&parsed).unwrap();
        assert_eq!(
            serde_json::from_str::<HostToServerMessage>(&reserialized).unwrap(),
            parsed
        );

        let welcome = r#"{"type":"interaction","message":{"type":"welcome","participantId":"p1","protocolVersion":1,"snapshot":{"protocolVersion":1,"revision":0,"updatedAt":0}}}"#;
        let parsed: ServerToClientMessage = serde_json::from_str(welcome).unwrap();
        let reserialized = serde_json::to_string(&parsed).unwrap();
        assert_eq!(
            serde_json::from_str::<ServerToClientMessage>(&reserialized).unwrap(),
            parsed
        );

        let rejected = r#"{"type":"interaction","message":{"type":"rejected","requestId":"r-1","code":"rate_limited","message":"slow down"}}"#;
        let parsed: ServerToClientMessage = serde_json::from_str(rejected).unwrap();
        assert_eq!(serde_json::to_string(&parsed).unwrap(), rejected);

        let targeted_host = serde_json::json!({
            "type": "interaction",
            "clientId": "c1",
            "message": {
                "type": "rejected",
                "requestId": "r-1",
                "activityId": "a",
                "code": "rate_limited",
                "message": "slow down"
            }
        });
        let parsed: HostToServerMessage = serde_json::from_value(targeted_host.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), targeted_host);

        let targeted_client = serde_json::json!({
            "type": "interaction",
            "clientId": "c1",
            "message": {"type": "join", "nickname": "小幫手"}
        });
        let parsed: ServerToHostMessage = serde_json::from_value(targeted_client.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), targeted_client);
    }

    #[test]
    fn phase2_wire_shapes_and_answer_normalization() {
        // New client actions round-trip.
        let multi = r#"{"kind":"multi_choice","optionIds":["a","b"]}"#;
        let action: InteractionAction = serde_json::from_str(multi).unwrap();
        assert_eq!(
            action,
            InteractionAction::MultiChoice {
                option_ids: vec!["a".into(), "b".into()]
            }
        );
        assert_eq!(serde_json::to_string(&action).unwrap(), multi);

        // Activity input with quiz questions / vote fields round-trips.
        let input: InteractionActivityInput = serde_json::from_str(
            r#"{"kind":"quiz","title":"猜歌場","questions":[{"questionType":"song","prompt":"聽前奏猜歌名","acceptedAnswers":["晴天","Jay Chou 晴天"],"durationSecs":30,"singer":"周杰倫","songTitle":"晴天"}],"allowChange":false}"#,
        )
        .unwrap();
        assert_eq!(input.questions.len(), 1);
        assert_eq!(input.questions[0].question_type, QuizQuestionType::Song);
        assert_eq!(input.questions[0].duration_secs, 30);
        let vote: InteractionActivityInput = serde_json::from_str(
            r#"{"kind":"vote","title":"今晚唱哪首","options":[{"id":"a","label":"甲"}],"selectionMode":"multiple","showLiveResults":true,"durationSecs":60}"#,
        )
        .unwrap();
        assert_eq!(vote.selection_mode, InteractionSelectionMode::Multiple);
        assert!(vote.show_live_results);
        assert_eq!(vote.duration_secs, 60);

        // New activity statuses use lowercase wire names.
        for (status, wire) in [
            (InteractionActivityStatus::Locked, r#""locked""#),
            (InteractionActivityStatus::Revealed, r#""revealed""#),
        ] {
            assert_eq!(serde_json::to_string(&status).unwrap(), wire);
            assert_eq!(
                serde_json::from_str::<InteractionActivityStatus>(wire).unwrap(),
                status
            );
        }

        // Snapshot with viewer + phase-2 activity fields round-trips;
        // a legacy snapshot without them still parses with defaults.
        let legacy = r#"{"protocolVersion":1,"revision":2,"updatedAt":123}"#;
        let snap: InteractionSnapshot = serde_json::from_str(legacy).unwrap();
        assert!(snap.viewer.is_none());
        let with_viewer = r#"{"protocolVersion":1,"revision":3,"updatedAt":1,"primaryActivity":{"id":"a1","kind":"vote","status":"open","title":"今晚唱哪首","allowChange":false,"createdAt":1,"updatedAt":1,"testCount":0,"tallies":[],"selectionMode":"multiple","submittedCount":2},"reactions":{"heart":0,"clap":0,"fire":0,"laugh":0},"goal":{"current":0,"target":100},"leaderboard":[],"participantCount":2,"viewer":{"participantId":"p1","submitted":true,"optionIds":["a"],"textSubmitted":false,"pointsEarned":0}}"#;
        let parsed: InteractionSnapshot = serde_json::from_str(with_viewer).unwrap();
        let viewer = parsed.viewer.as_ref().unwrap();
        assert_eq!(viewer.participant_id, "p1");
        assert_eq!(viewer.option_ids, vec!["a".to_string()]);
        let activity = parsed.primary_activity.as_ref().unwrap();
        assert_eq!(
            activity.selection_mode,
            Some(InteractionSelectionMode::Multiple)
        );
        assert_eq!(activity.submitted_count, 2);
        assert_eq!(
            serde_json::from_str::<InteractionSnapshot>(&serde_json::to_string(&parsed).unwrap())
                .unwrap(),
            parsed
        );

        // Normalization: trim/collapse/case/NFC, no fuzzy punctuation folding.
        assert_eq!(
            normalize_interaction_answer("  Hello   World "),
            "hello world"
        );
        assert_eq!(normalize_interaction_answer("CAFÉ"), "café");
        // Decomposed e + combining acute NFC-composes to the same form.
        assert_eq!(
            normalize_interaction_answer("cafe\u{301}"),
            normalize_interaction_answer("café")
        );
        assert_eq!(normalize_interaction_answer("a\u{200b}b"), "ab");
        assert_ne!(
            normalize_interaction_answer("晴天!"),
            normalize_interaction_answer("晴天"),
            "punctuation must not be folded away"
        );
        assert_eq!(normalize_interaction_answer("   "), "");
    }

    #[test]
    fn phase3_wire_shapes_and_display_normalization() {
        // New client actions round-trip with snake_case kinds.
        for (wire, expected) in [
            (
                r#"{"kind":"word_cloud_submit","text":"晴天"}"#,
                InteractionAction::WordCloudSubmit {
                    text: "晴天".into(),
                },
            ),
            (
                r#"{"kind":"qa_ask","text":"今天會唱什麼？"}"#,
                InteractionAction::QaAsk {
                    text: "今天會唱什麼？".into(),
                },
            ),
            (
                r#"{"kind":"qa_like","questionId":"q3"}"#,
                InteractionAction::QaLike {
                    question_id: "q3".into(),
                },
            ),
            (
                r#"{"kind":"qa_report","questionId":"q3"}"#,
                InteractionAction::QaReport {
                    question_id: "q3".into(),
                },
            ),
        ] {
            let action: InteractionAction = serde_json::from_str(wire).unwrap();
            assert_eq!(action, expected, "{wire}");
            assert_eq!(serde_json::to_string(&action).unwrap(), wire);
        }

        // Raffle activity input fields; legacy inputs default to 0/empty.
        let raffle: InteractionActivityInput = serde_json::from_str(
            r#"{"kind":"raffle","title":"抽獎","winnerCount":3,"excludedParticipantIds":["p1","p2"]}"#,
        )
        .unwrap();
        assert_eq!(raffle.winner_count, 3);
        assert_eq!(raffle.excluded_participant_ids, vec!["p1", "p2"]);
        let legacy: InteractionActivityInput =
            serde_json::from_str(r#"{"kind":"word-cloud","title":"文字雲"}"#).unwrap();
        assert_eq!(legacy.winner_count, 0);
        assert!(legacy.excluded_participant_ids.is_empty());

        // New error code wire name.
        assert_eq!(
            serde_json::to_string(&InteractionErrorCode::ParticipantBlocked).unwrap(),
            r#""participant_blocked""#
        );

        // Phase-3 activity view fields round-trip; legacy activity JSON
        // without them parses with defaults (old Relay tolerance).
        let wire = r#"{"protocolVersion":1,"revision":9,"updatedAt":5,"primaryActivity":{"id":"a1","kind":"qa","status":"open","title":"提問時間","allowChange":false,"createdAt":1,"updatedAt":1,"testCount":0,"tallies":[],"submittedCount":0,"qaQuestions":[{"id":"q1","text":"會唱晴天嗎？","status":"approved","pinned":true,"answered":false,"likeCount":4,"createdAt":2}],"winnerCount":0,"entrantCount":0},"reactions":{"heart":0,"clap":0,"fire":0,"laugh":0},"goal":{"current":0,"target":100},"leaderboard":[],"participantCount":3,"viewer":{"participantId":"p9","submitted":false,"optionIds":[],"textSubmitted":false,"pointsEarned":0,"textSubmissionCount":1,"askedQuestionIds":["q1"],"likedQuestionIds":["q1"],"reportedQuestionIds":[],"raffleEntered":false,"raffleWon":false,"blocked":true}}"#;
        let parsed: InteractionSnapshot = serde_json::from_str(wire).unwrap();
        let activity = parsed.primary_activity.as_ref().unwrap();
        assert_eq!(activity.qa_questions.len(), 1);
        assert_eq!(activity.qa_questions[0].id, "q1");
        assert!(activity.qa_questions[0].pinned);
        assert_eq!(activity.qa_questions[0].like_count, 4);
        assert_eq!(activity.qa_questions[0].report_count, 0);
        let viewer = parsed.viewer.as_ref().unwrap();
        assert_eq!(viewer.text_submission_count, 1);
        assert_eq!(viewer.asked_question_ids, vec!["q1".to_string()]);
        assert!(viewer.blocked);
        // Serializing omits the empty host-only collections and the
        // zero raffle/report counters (v1 peers see known shapes only).
        let out = serde_json::to_string(&parsed).unwrap();
        assert!(!out.contains("wordCloudSubmissions"), "{out}");
        assert!(!out.contains("raffleEntrants"), "{out}");
        assert!(!out.contains("reportCount"), "{out}");
        assert_eq!(
            serde_json::from_str::<InteractionSnapshot>(&out).unwrap(),
            parsed
        );

        // Display normalization preserves case/punctuation, collapses
        // whitespace and NFC-composes; the equality key additionally
        // folds case (word-cloud aggregation merge rule).
        assert_eq!(
            normalize_interaction_display_text("  Hello   World "),
            "Hello World"
        );
        assert_eq!(normalize_interaction_display_text("cafe\u{301}"), "café");
        assert_eq!(
            normalize_interaction_answer(&normalize_interaction_display_text("HELLO")),
            normalize_interaction_answer(&normalize_interaction_display_text("hello"))
        );
        assert_ne!(
            normalize_interaction_answer(&normalize_interaction_display_text("晴天!")),
            normalize_interaction_answer(&normalize_interaction_display_text("晴天"))
        );
    }
}
