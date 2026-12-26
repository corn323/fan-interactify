//! App orchestration: service lifecycle, settings, tunnel and transport wiring.
//! The Tauri shell calls these methods; events fan out to state subscribers.
use fi_protocol::{
    AppSettings, ConnectionMode, InteractionActivityInput, InteractionActivityView,
    InteractionClientMessage, InteractionErrorCode, InteractionHostMessage, InteractionSnapshot,
    LiveSnapshot, TransportState, VpsLinkStatus,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

/// Upper bound for the graceful half of `shutdown()` before the forced
/// cleanup path runs. Quit must never hang forever on a stuck task.
const SHUTDOWN_GRACEFUL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Bound for the graceful half of server-task stop: `axum::serve` gets
/// this long to close its listener and return on its own after the
/// shutdown signal; past it the task is aborted (and still awaited), so
/// stop always terminates with the listener actually dropped.
const SERVER_GRACEFUL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

/// Period of the TTL reaper that removes audiences which vanished
/// without Bye/ClientLeft. Device TTL itself (15s, see
/// `LiveState::default`) is several heartbeat intervals (4s), so a 5s
/// tick only bounds removal latency to TTL..TTL+5s.
const TTL_CLEANUP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

use crate::assets::WavingItemStore;
use crate::database::AppDatabase;
use crate::interaction::{InteractionError, InteractionManager, ModerationAction};
use crate::live_state::LiveState;
use crate::servers::{build_quick_interaction_join_url, ServerCtx, LOCAL_PORT, PUBLIC_PORT};
use crate::session_token::SessionToken;
use crate::settings::{SettingsPatch, SettingsStore};
use crate::short_url::{ShortUrlManager, ShortUrlState};
use crate::tunnel::{TunnelManager, TunnelUpdate};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceState {
    pub status: String, // stopped|starting|running|stopping|error
    pub public_port: u16,
    pub local_port: u16,
    pub started_at: Option<u64>,
    pub error: Option<String>,
}

impl Default for ServiceState {
    fn default() -> Self {
        Self {
            status: "stopped".into(),
            public_port: PUBLIC_PORT,
            local_port: LOCAL_PORT,
            started_at: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelState {
    pub status: String, // disabled|starting|online|reconnecting|error
    pub public_url: Option<String>,
    pub started_at: Option<u64>,
    pub error: Option<String>,
}

impl Default for TunnelState {
    fn default() -> Self {
        Self {
            status: "disabled".into(),
            public_url: None,
            started_at: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRuntimeState {
    pub service: ServiceState,
    pub tunnel: TunnelState,
    pub transport: TransportState,
    pub short_url: ShortUrlState,
    pub device_count: usize,
    pub relay_available: bool,
    pub interaction_join_url: Option<String>,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppVersionInfo {
    pub app: String,
    pub tauri: String,
    pub webview: String,
    pub rust: String,
}

pub struct AppPaths {
    pub user_data_dir: PathBuf,
    pub audience_dir: PathBuf,
    pub interaction_dir: PathBuf,
    pub interactive_dir: PathBuf,
    pub interactive_page_dir: PathBuf,
    pub simulator_dir: PathBuf,
    pub classic_dir: PathBuf,
    pub cloudflared_binary: String,
    pub legacy_db_candidates: Vec<PathBuf>,
    pub dev_mode: bool,
    /// Public (audience) local port to bind. Production uses
    /// `servers::PUBLIC_PORT` (3001); `0` requests an ephemeral port
    /// (integration tests), with the bound port published in
    /// `ServiceState.public_port` / `ServerCtx` after binding.
    pub public_port: u16,
    /// Local control/OBS port to bind (production: 3002; `0` = ephemeral).
    pub local_port: u16,
}

pub struct AppService {
    settings: Arc<SettingsStore>,
    waving: Arc<WavingItemStore>,
    live: LiveState,
    interaction: Arc<InteractionManager>,
    token: Arc<SessionToken>,
    db: Arc<AppDatabase>,
    short_url: Arc<ShortUrlManager>,
    tunnel: Arc<TunnelManager>,
    relay_endpoints: Vec<fi_transport::RelayEndpoint>,
    service: Mutex<ServiceState>,
    tunnel_state: Mutex<TunnelState>,
    transport: Mutex<TransportState>,
    active_mode: Mutex<ConnectionMode>,
    ctx: ServerCtx,
    server_tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// Graceful-shutdown signal for the current server generation:
    /// flipping it lets each `axum::serve` future close its listener and
    /// return on its own; `stop_server_tasks` awaits that completion
    /// (abort only as a bounded fallback), so a stopped service can
    /// never leave a listener behind a merely-aborted task.
    server_shutdown: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    /// Requested bind ports from `AppPaths` (production 3001/3002, tests
    /// may use 0 = ephemeral). The *actual* bound ports are published to
    /// `ServiceState`/`ServerCtx` after each successful bind.
    cfg_public_port: u16,
    cfg_local_port: u16,
    vps_handle: Mutex<Option<fi_transport::VpsTransportHandle>>,
    state_subs: Mutex<Vec<mpsc::Sender<AppRuntimeState>>>,
    qr_cache: Mutex<Option<(String, String)>>,
    interaction_qr_cache: Mutex<Option<(String, String)>>,
    transport_rx: Mutex<Option<mpsc::Receiver<fi_transport::HostEvent>>>,
    transport_pump_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    /// Serializes every lifecycle operation (start/stop/restart/set-mode/
    /// quit shutdown) so concurrent calls queue instead of racing the
    /// servers, tunnel child and VPS handle. Internal `*_locked` helpers
    /// assume the guard is held and never re-acquire it.
    lifecycle: tokio::sync::Mutex<()>,
    /// Set once shutdown begins; start-type operations then refuse to create
    /// new servers/transports (checked again after every long await).
    shutting_down: AtomicBool,
}

/// Runtime-free display push: safe to call from Tauri's main thread.
/// Returns false (update dropped, next change re-pushes full state) when
/// the channel is full or closed.
fn try_push_display(
    tx: &mpsc::Sender<fi_transport::DisplayUpdate>,
    update: fi_transport::DisplayUpdate,
) -> bool {
    match tx.try_send(update) {
        Ok(()) => true,
        Err(e) => {
            tracing::warn!("display push dropped: {e}");
            false
        }
    }
}

/// Graceful-shutdown future for one `axum::serve` task: resolves when
/// the shared watch flag flips (or the sender is dropped).
async fn server_graceful_shutdown(mut rx: tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow_and_update() {
        return;
    }
    let _ = rx.changed().await;
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl AppService {
    pub fn new(paths: AppPaths, tunnel_updates: mpsc::Sender<TunnelUpdate>) -> Arc<Self> {
        let user_data = paths.user_data_dir.clone();
        let db_file = user_data.join("fan-interactify.db");
        let backup_dir = user_data.join("legacy-backups");
        let db = Arc::new(
            AppDatabase::open(
                &db_file.to_string_lossy(),
                &paths.legacy_db_candidates,
                Some(&backup_dir),
            )
            .expect("open app database"),
        );
        let waving_assets_dir = user_data.join("waving-items");
        // Settings needs asset existence before waving store exists; build
        // store first with a settings closure wired after construction.
        let settings = Arc::new(SettingsStore::new(db.clone(), {
            let dir = waving_assets_dir.clone();
            move |id: &str| dir.join(id).is_file()
        }));
        settings.initialize();
        let waving = Arc::new(WavingItemStore::new(
            paths.classic_dir.clone(),
            waving_assets_dir.clone(),
            {
                let s = settings.clone();
                move || s.get().waving_item.clone()
            },
        ));
        let live = LiveState::default();
        let interaction = Arc::new(InteractionManager::new());
        let token = Arc::new(SessionToken::new());
        let ctx = ServerCtx {
            live: live.clone(),
            waving: waving.clone(),
            token: token.clone(),
            interaction: interaction.clone(),
            public_url: Arc::new(Mutex::new(None)),
            interaction_url: Arc::new(Mutex::new(None)),
            audience_dir: paths.audience_dir.clone(),
            interaction_dir: paths.interaction_dir.clone(),
            interactive_dir: paths.interactive_dir.clone(),
            interactive_page_dir: paths.interactive_page_dir.clone(),
            simulator_dir: paths.simulator_dir.clone(),
            dev_mode: paths.dev_mode,
            last_snapshot: Arc::new(Mutex::new(live.snapshot())),
            public_port: Arc::new(std::sync::atomic::AtomicU16::new(paths.public_port)),
            local_port: Arc::new(std::sync::atomic::AtomicU16::new(paths.local_port)),
        };
        let tunnel = TunnelManager::new(
            paths.cloudflared_binary.clone(),
            paths.public_port,
            tunnel_updates,
        );
        let endpoints = fi_transport::resolve_relay_endpoints();
        let relay_available = !endpoints.is_empty();
        let _ = relay_available;
        Arc::new(Self {
            settings,
            waving,
            live,
            interaction,
            token,
            db,
            short_url: Arc::new(ShortUrlManager::new()),
            tunnel,
            relay_endpoints: endpoints,
            service: Mutex::new(ServiceState {
                public_port: paths.public_port,
                local_port: paths.local_port,
                ..ServiceState::default()
            }),
            tunnel_state: Mutex::new(TunnelState::default()),
            transport: Mutex::new(TransportState::default()),
            active_mode: Mutex::new(ConnectionMode::Quick),
            ctx,
            server_tasks: Mutex::new(Vec::new()),
            server_shutdown: Mutex::new(None),
            cfg_public_port: paths.public_port,
            cfg_local_port: paths.local_port,
            vps_handle: Mutex::new(None),
            state_subs: Mutex::new(Vec::new()),
            qr_cache: Mutex::new(None),
            interaction_qr_cache: Mutex::new(None),
            transport_rx: Mutex::new(None),
            transport_pump_task: Mutex::new(None),
            lifecycle: tokio::sync::Mutex::new(()),
            shutting_down: AtomicBool::new(false),
        })
    }

    pub fn relay_available(&self) -> bool {
        !self.relay_endpoints.is_empty()
    }

    pub fn get_state(&self) -> AppRuntimeState {
        AppRuntimeState {
            service: self.service.lock().unwrap().clone(),
            tunnel: self.tunnel_state.lock().unwrap().clone(),
            transport: self.transport.lock().unwrap().clone(),
            short_url: self.short_url.get_state(),
            device_count: self.live.count(),
            relay_available: self.relay_available(),
            interaction_join_url: self.ctx.interaction_join_url(),
            updated_at: now_ms(),
        }
    }

    pub fn subscribe_state(&self) -> mpsc::Receiver<AppRuntimeState> {
        let (tx, rx) = mpsc::channel(32);
        self.state_subs.lock().unwrap().push(tx);
        rx
    }

    pub fn subscribe_live(&self) -> mpsc::Receiver<LiveSnapshot> {
        self.live.subscribe()
    }

    pub fn subscribe_interaction(&self) -> tokio::sync::broadcast::Receiver<InteractionSnapshot> {
        self.interaction.subscribe()
    }

    pub fn interaction_snapshot(&self) -> InteractionSnapshot {
        self.interaction.snapshot()
    }

    pub fn interaction_join_url(&self) -> Option<String> {
        self.ctx.interaction_join_url()
    }

    fn require_interaction_service(&self) -> Result<(), InteractionError> {
        if self.service.lock().unwrap().status == "running" {
            Ok(())
        } else {
            Err(InteractionError {
                code: InteractionErrorCode::Internal,
                message: "請先啟動直播服務，再操作直播互動。".into(),
                activity_id: None,
            })
        }
    }

    pub fn interaction_create_activity(
        &self,
        input: InteractionActivityInput,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.create_activity(input)?;
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "建立活動後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_start_activity(
        &self,
        activity_id: Option<&str>,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.start_activity(activity_id)?;
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "開始活動後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_update_activity(
        &self,
        title: Option<&str>,
        prompt: Option<&str>,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.update_activity(title, prompt)?;
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "更新活動後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_end_activity(&self) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.end_activity()?;
        self.push_interaction_viewer_snapshots();
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "結束活動後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    /// End the current activity and promote the next queued one.
    pub fn interaction_advance_activity(&self) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.advance_to_next_activity()?;
        self.interaction_view_result(snapshot, "切換下一題後找不到活動資料。")
    }

    /// End the current activity and discard the whole pre-built queue.
    pub fn interaction_end_all_activities(
        &self,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.end_all_activities()?;
        self.push_interaction_viewer_snapshots();
        self.interaction_view_result(snapshot, "結束活動後找不到活動資料。")
    }

    pub fn interaction_remove_queued_activity(
        &self,
        activity_id: &str,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.remove_queued_activity(activity_id)?;
        self.interaction_view_result(snapshot, "移除佇列題目後找不到活動資料。")
    }

    /// Configure the shared goal (name / description / target).
    pub fn interaction_set_goal(
        &self,
        title: Option<&str>,
        description: Option<&str>,
        target: u64,
    ) -> Result<InteractionSnapshot, InteractionError> {
        self.require_interaction_service()?;
        self.interaction.set_goal(title, description, target)
    }

    pub fn interaction_replace_draft_activity(
        &self,
        input: InteractionActivityInput,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.replace_draft_activity(input)?;
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "更新草稿後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_lock_activity(&self) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.lock_activity()?;
        self.push_interaction_viewer_snapshots();
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "鎖定後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_reveal_activity(
        &self,
        correct_option_id: Option<&str>,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.reveal_activity(correct_option_id)?;
        self.push_interaction_viewer_snapshots();
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "揭曉後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_next_question(&self) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.next_question()?;
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "切換題目後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    pub fn interaction_correct_prediction(
        &self,
        correct_option_id: &str,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.correct_prediction(correct_option_id)?;
        self.push_interaction_viewer_snapshots();
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: "修正結果後找不到活動資料。".into(),
            activity_id: None,
        })
    }

    fn interaction_view_result(
        &self,
        snapshot: InteractionSnapshot,
        missing: &str,
    ) -> Result<InteractionActivityView, InteractionError> {
        snapshot.primary_activity.ok_or_else(|| InteractionError {
            code: InteractionErrorCode::Internal,
            message: missing.into(),
            activity_id: None,
        })
    }

    pub fn interaction_moderate_word_cloud(
        &self,
        submission_id: &str,
        action: &str,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let action = ModerationAction::parse(action)?;
        let snapshot = self
            .interaction
            .moderate_word_cloud(submission_id, action)?;
        self.interaction_view_result(snapshot, "審核詞語後找不到活動資料。")
    }

    pub fn interaction_moderate_qa(
        &self,
        question_id: &str,
        action: &str,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let action = ModerationAction::parse(action)?;
        let snapshot = self.interaction.moderate_qa(question_id, action)?;
        self.interaction_view_result(snapshot, "審核問題後找不到活動資料。")
    }

    pub fn interaction_set_qa_pinned(
        &self,
        question_id: &str,
        pinned: bool,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.set_qa_pinned(question_id, pinned)?;
        self.interaction_view_result(snapshot, "置頂問題後找不到活動資料。")
    }

    pub fn interaction_set_qa_answered(
        &self,
        question_id: &str,
        answered: bool,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.set_qa_answered(question_id, answered)?;
        self.interaction_view_result(snapshot, "標記問題後找不到活動資料。")
    }

    pub fn interaction_set_participant_blocked(
        &self,
        participant_id: &str,
        blocked: bool,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self
            .interaction
            .set_participant_blocked(participant_id, blocked)?;
        // The blocked participant's own viewer block must flip promptly
        // in VPS mode (their next text submit is rejected either way).
        self.send_interaction_viewer_snapshot(participant_id);
        self.interaction_view_result(snapshot, "封鎖狀態更新後找不到活動資料。")
    }

    pub fn interaction_set_raffle_excluded(
        &self,
        participant_id: &str,
        excluded: bool,
    ) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self
            .interaction
            .set_raffle_excluded(participant_id, excluded)?;
        self.interaction_view_result(snapshot, "更新排除名單後找不到活動資料。")
    }

    pub fn interaction_draw_raffle(&self) -> Result<InteractionActivityView, InteractionError> {
        self.require_interaction_service()?;
        let snapshot = self.interaction.draw_raffle()?;
        // Winners must learn their personal `raffleWon` state in VPS
        // mode; entrants get the updated public winners via broadcast.
        self.push_interaction_viewer_snapshots();
        self.interaction_view_result(snapshot, "抽獎後找不到活動資料。")
    }

    /// After a host transition that changes personal judging state
    /// (reveal/correct/lock/end), push each submitted participant a
    /// targeted snapshot carrying their own viewer block. The shared
    /// broadcast snapshot deliberately carries `viewer: None`.
    /// No-op in Quick mode (no VPS handle; Quick sockets re-derive their
    /// personal snapshot from the manager on every broadcast tick).
    fn push_interaction_viewer_snapshots(&self) {
        let handle = self.vps_handle.lock().unwrap();
        let Some(handle) = handle.as_ref() else {
            return;
        };
        for participant_id in self.interaction.submitted_participant_ids() {
            let snapshot = self.interaction.snapshot_for_participant(&participant_id);
            handle.send_interaction_message(
                participant_id,
                InteractionHostMessage::Snapshot { snapshot },
            );
        }
    }

    fn send_interaction_viewer_snapshot(&self, participant_id: &str) {
        let handle = self.vps_handle.lock().unwrap();
        let Some(handle) = handle.as_ref() else {
            return;
        };
        let snapshot = self.interaction.snapshot_for_participant(participant_id);
        handle.send_interaction_message(
            participant_id.to_string(),
            InteractionHostMessage::Snapshot { snapshot },
        );
    }

    fn emit_state(&self) {
        let st = self.get_state();
        for tx in self.state_subs.lock().unwrap().iter() {
            let _ = tx.try_send(st.clone());
        }
    }

    pub fn get_settings(&self) -> AppSettings {
        self.settings.get()
    }

    pub fn short_url_state(&self) -> ShortUrlState {
        self.short_url.get_state()
    }

    pub fn save_settings(&self, patch: SettingsPatch) -> Result<AppSettings, String> {
        let waving_changed = patch.waving_item.is_some();
        let out = self.settings.save(patch)?;
        if waving_changed {
            self.waving.notify_changed();
            if let Some(id) = &out.waving_item.custom_asset_id.clone() {
                self.waving.prune_unused(Some(id));
            } else {
                // keep behavior parity: prune when switching away handled by store callers;
                let _ = self.waving.prune_unused(None);
            }
            self.push_display_to_vps();
        }
        self.emit_state();
        Ok(out)
    }

    pub fn reset_settings(&self) -> AppSettings {
        let out = self.settings.reset();
        self.waving.notify_changed();
        self.waving.prune_unused(None);
        self.push_display_to_vps();
        self.emit_state();
        out
    }

    /// Clear imported legacy device rows. Returns the deleted row count
    /// (0 is a successful no-op) and propagates database errors so the UI
    /// never reports success for a failed delete.
    pub fn clear_legacy(&self) -> Result<usize, String> {
        self.db
            .clear_legacy_devices()
            .map_err(|e| format!("清除舊裝置資料失敗：{e}"))
    }

    pub fn get_waving_asset_data_url(&self) -> Option<String> {
        self.waving.read_renderer_asset_data_url()
    }

    pub fn import_waving_image(&self, bytes: &[u8]) -> Result<AppSettings, String> {
        let id = self.waving.write_custom_image(bytes)?;
        let mut w = self.settings.get().waving_item;
        w.preset = fi_protocol::WavingItemPreset::Custom;
        w.custom_asset_id = Some(id.clone());
        let out = self.save_settings(SettingsPatch {
            theme: None,
            waving_item: Some(w),
            tunnel_mode: None,
            present_keys: vec!["wavingItem".into()],
        })?;
        Ok(out)
    }

    pub fn get_join_url(&self) -> Option<String> {
        self.ctx.join_url()
    }

    pub fn get_qr_code(&self) -> Option<String> {
        let url = self.get_join_url()?;
        {
            let cache = self.qr_cache.lock().unwrap();
            if let Some((u, d)) = cache.as_ref() {
                if u == &url {
                    return Some(d.clone());
                }
            }
        }
        let data_url = crate::qr::qr_data_url(&url).ok()?;
        *self.qr_cache.lock().unwrap() = Some((url, data_url.clone()));
        Some(data_url)
    }

    /// QR for the audience interaction page. Encodes exactly
    /// `interaction_join_url()` — the same value the desktop UI displays
    /// next to the QR — so the scanned URL and the shown URL can never
    /// diverge when the mode/session/tunnel changes. The interaction
    /// page is a superset of the stick-only page (it embeds the
    /// light-stick client), so this is the single audience entry QR.
    /// Reuses the same `qr::qr_data_url` generator as `get_qr_code`.
    pub fn get_interaction_qr_code(&self) -> Option<String> {
        let url = self.interaction_join_url()?;
        {
            let cache = self.interaction_qr_cache.lock().unwrap();
            if let Some((u, d)) = cache.as_ref() {
                if u == &url {
                    return Some(d.clone());
                }
            }
        }
        let data_url = crate::qr::qr_data_url(&url).ok()?;
        *self.interaction_qr_cache.lock().unwrap() = Some((url, data_url.clone()));
        Some(data_url)
    }

    pub async fn generate_short_url(&self, force: bool) -> ShortUrlState {
        // Short links land on the interaction page (stick included) so
        // the short URL always agrees with the QR entry point.
        let target = self.interaction_join_url().or_else(|| self.get_join_url());
        let st = self.short_url.ensure(target, force).await;
        self.emit_state();
        st
    }

    pub fn clear_devices(&self) -> AppRuntimeState {
        self.live.clear();
        self.emit_state();
        self.get_state()
    }

    /// One TTL reaper tick: drop devices whose last heartbeat is older
    /// than the TTL relative to `at_ms` and, when (and only when) at
    /// least one device was removed, push the new runtime state so the
    /// host audience count updates. The matching `LiveSnapshot` flows
    /// through `LiveState`'s own throttled subscribers (OBS/desktop
    /// lightsticks) from inside `cleanup_at`.
    fn run_ttl_cleanup_at(&self, at_ms: u64) -> usize {
        let removed = self.live.cleanup_at(at_ms);
        if removed > 0 {
            tracing::debug!("ttl cleanup removed {removed} expired audience device(s)");
            self.emit_state();
        }
        removed
    }

    /// Single writer for the served public URL: keeps the QR cache and
    /// OBS `/live` subscribers in lockstep with `ctx.public_url` so the
    /// settings QR, the OBS QR and the actual join URL can never diverge.
    fn set_public_url(&self, url: Option<String>) {
        let changed = {
            let mut guard = self.ctx.public_url.lock().unwrap();
            if *guard == url {
                false
            } else {
                *guard = url.clone();
                true
            }
        };
        if changed {
            *self.qr_cache.lock().unwrap() = None;
            self.ctx.live.publish_url(url);
        }
    }

    fn set_interaction_url(&self, url: Option<String>) {
        let changed = {
            let mut guard = self.ctx.interaction_url.lock().unwrap();
            let changed = *guard != url;
            *guard = url;
            changed
        };
        if changed {
            *self.interaction_qr_cache.lock().unwrap() = None;
            // Nudge OBS /live subscribers so the QR browser source
            // reloads /qr.svg (which now prefers the interaction URL)
            // even when only the interaction URL changed (relay mode
            // delivers JoinUrl before InteractionJoinUrl). Re-publishing
            // the unchanged public URL is harmless: subscribers only
            // treat it as "reload the QR image".
            let public = self.ctx.public_url.lock().unwrap().clone();
            self.ctx.live.publish_url(public);
        }
    }

    pub fn handle_tunnel_update(&self, u: TunnelUpdate) {
        if u.mode != *self.active_mode.lock().unwrap() {
            return;
        }
        let prev_url = self.tunnel_state.lock().unwrap().public_url.clone();
        {
            let mut ts = self.tunnel_state.lock().unwrap();
            ts.status = u.status.to_string();
            ts.public_url = u.public_url.clone();
            ts.started_at = u.started_at;
            ts.error = u.error.clone();
        }
        if u.status == "online" {
            if let Some(url) = &u.public_url {
                if prev_url.as_deref() != Some(url.as_str()) {
                    self.short_url.invalidate();
                }
                self.set_public_url(Some(url.clone()));
                let interaction_url = self
                    .token
                    .current()
                    .and_then(|t| build_quick_interaction_join_url(url, &t));
                self.set_interaction_url(interaction_url);
            }
        } else {
            // starting/reconnecting/error/disabled: the tunnel is not
            // reachable, so the previous URL must stop being served
            // (join URL, QR codes and the short-url target all derive
            // from it). Short URLs die with their target.
            self.short_url.invalidate();
            self.set_public_url(None);
            self.set_interaction_url(None);
        }
        self.emit_state();
    }

    pub async fn start_service(self: &Arc<Self>) -> AppRuntimeState {
        let _guard = self.lifecycle.lock().await;
        self.start_service_locked().await
    }

    async fn start_service_locked(self: &Arc<Self>) -> AppRuntimeState {
        if self.shutting_down.load(Ordering::SeqCst) {
            return self.get_state();
        }
        {
            let mut svc = self.service.lock().unwrap();
            if svc.status == "running" || svc.status == "starting" {
                // Drop before get_state(): it re-locks this same std Mutex
                // (the previous code deadlocked on duplicate starts).
                drop(svc);
                return self.get_state();
            }
            svc.status = "starting".into();
            svc.error = None;
            svc.started_at = None;
        }
        self.token.rotate();
        self.interaction.reset_session();
        self.short_url.invalidate();
        *self.ctx.public_url.lock().unwrap() = None;
        self.set_interaction_url(None);
        *self.qr_cache.lock().unwrap() = None;
        self.emit_state();

        // Bind both servers first (fail fast with original port messages).
        let cfg_pub = self.cfg_public_port;
        let cfg_local = self.cfg_local_port;
        let pub_listener = match tokio::net::TcpListener::bind(("127.0.0.1", cfg_pub)).await {
            Ok(l) => l,
            Err(e) => {
                let mut svc = self.service.lock().unwrap();
                svc.status = "error".into();
                svc.error = Some(format!(
                    "觀眾服務連接埠 {cfg_pub} 可能已被占用（{e}），請關閉占用程式後再試。"
                ));
                drop(svc);
                self.emit_state();
                return self.get_state();
            }
        };
        let local_listener = match tokio::net::TcpListener::bind(("127.0.0.1", cfg_local)).await {
            Ok(l) => l,
            Err(e) => {
                let mut svc = self.service.lock().unwrap();
                svc.status = "error".into();
                svc.error = Some(format!(
                    "本機控制服務連接埠 {cfg_local} 可能已被占用（{e}），請關閉占用程式後再試。"
                ));
                drop(svc);
                self.emit_state();
                return self.get_state();
            }
        };
        // Publish the actual bound ports (ephemeral when cfg was 0) so
        // state reporting, dev-session URLs and the tunnel target all
        // agree with the kernel-assigned ports.
        let actual_pub = pub_listener
            .local_addr()
            .map(|a| a.port())
            .unwrap_or(cfg_pub);
        let actual_local = local_listener
            .local_addr()
            .map(|a| a.port())
            .unwrap_or(cfg_local);
        self.ctx
            .public_port
            .store(actual_pub, std::sync::atomic::Ordering::SeqCst);
        self.ctx
            .local_port
            .store(actual_local, std::sync::atomic::Ordering::SeqCst);
        self.tunnel.set_port(actual_pub);
        // Quit raced the binds: drop the listeners (ports freed on drop)
        // instead of spawning servers nobody will stop gracefully.
        if self.shutting_down.load(Ordering::SeqCst) {
            let mut svc = self.service.lock().unwrap();
            svc.status = "stopped".into();
            svc.started_at = None;
            drop(svc);
            self.emit_state();
            return self.get_state();
        }
        // Direct serve with cloned ctx (listener already bound). Each
        // server gets a graceful-shutdown future tied to one shared
        // watch flag; stop_server_tasks flips it and awaits completion.
        let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
        let ctx_pub = self.ctx.clone();
        let ctx_local = self.ctx.clone();
        let graceful_pub = server_graceful_shutdown(shutdown_rx.clone());
        let t1 = tokio::spawn(async move {
            if let Err(e) = axum::serve(
                pub_listener,
                crate::servers::public_router(ctx_pub)
                    .into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(graceful_pub)
            .await
            {
                tracing::warn!("public server exited with error: {e}");
            }
        });
        let graceful_local = server_graceful_shutdown(shutdown_rx.clone());
        let t2 = tokio::spawn(async move {
            if let Err(e) = axum::serve(
                local_listener,
                crate::servers::local_router(ctx_local)
                    .into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(graceful_local)
            .await
            {
                tracing::warn!("local server exited with error: {e}");
            }
        });
        // Keep last_snapshot fresh even with no /live clients (mirrors
        // localServer.startLiveSubscription). Membership changes also
        // push AppRuntimeState from here: every removal path in every
        // mode (socket close, Bye, ClientLeft, TTL reap, manual clear)
        // flows through LiveState snapshots, so the host audience count
        // cannot stay stale in any mode. Motion-only snapshots (same
        // device count) never re-emit.
        let mut live_rx = self.live.subscribe();
        let last_snap = self.ctx.last_snapshot.clone();
        let mut shutdown_rx_snap = shutdown_rx.clone();
        let snap_svc: std::sync::Weak<Self> = Arc::downgrade(self);
        let t3 = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx_snap.changed() => {
                        if changed.is_err() || *shutdown_rx_snap.borrow() {
                            break;
                        }
                    }
                    snap = live_rx.recv() => {
                        match snap {
                            Some(s) => {
                                let prev_count =
                                    last_snap.lock().unwrap().devices.len();
                                let count_changed = prev_count != s.devices.len();
                                *last_snap.lock().unwrap() = s;
                                if count_changed {
                                    if let Some(svc) = snap_svc.upgrade() {
                                        svc.emit_state();
                                    }
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
        });
        // TTL reaper (one per service generation, tied to the same
        // graceful-shutdown watch and registered in server_tasks so
        // stop_server_tasks awaits it): audiences that disappear
        // without Bye/ClientLeft — killed app, lost network, half-open
        // socket — are removed from LiveState (snapshot + host count
        // follow from the reap) instead of lingering as ghosts.
        // MissedTickBehavior::Skip prevents a catch-up burst after a
        // scheduling stall, and cleanup_at re-checks last_seen under
        // the LiveState lock, so delayed ticks cannot reap live peers.
        // The Weak upgrade keeps this task from extending AppService's
        // own lifetime if stopped out-of-band.
        let mut shutdown_rx_cleanup = shutdown_rx.clone();
        let cleanup_svc: std::sync::Weak<Self> = Arc::downgrade(self);
        let t4 = tokio::spawn(async move {
            let mut interval = tokio::time::interval(TTL_CLEANUP_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // Skip the immediate first tick: a fresh generation has
            // just been cleared/rotated by the start path.
            interval.tick().await;
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx_cleanup.changed() => {
                        if changed.is_err() || *shutdown_rx_cleanup.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        let Some(svc) = cleanup_svc.upgrade() else {
                            break;
                        };
                        svc.run_ttl_cleanup_at(now_ms());
                    }
                }
            }
        });
        // Interaction deadline reaper: server-time expiry for
        // quiz/vote/prediction activities (locks at the deadline, ends
        // timed votes). Tied to the same graceful-shutdown watch and
        // registered in server_tasks. The manager itself is authoritative
        // even without this task (submit/host paths expire lazily); this
        // task only makes the transition visible without new traffic.
        let mut shutdown_rx_tick = shutdown_rx.clone();
        let tick_svc: std::sync::Weak<Self> = Arc::downgrade(self);
        let t5 = tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.tick().await;
            loop {
                tokio::select! {
                    biased;
                    changed = shutdown_rx_tick.changed() => {
                        if changed.is_err() || *shutdown_rx_tick.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        let Some(svc) = tick_svc.upgrade() else {
                            break;
                        };
                        svc.interaction.tick_expire();
                    }
                }
            }
        });
        if self.shutting_down.load(Ordering::SeqCst) {
            for t in [t1, t2, t3, t4, t5] {
                t.abort();
                let _ = t.await;
            }
            let mut svc = self.service.lock().unwrap();
            svc.status = "stopped".into();
            svc.started_at = None;
            drop(svc);
            self.emit_state();
            return self.get_state();
        }
        // Register the new generation, terminating any previous one
        // first: replacing the registry must never silently detach a
        // live server task (dropping its JoinHandle would leave the
        // task — and its listener — running untracked). Under the
        // lifecycle lock the previous generation should already be
        // drained; if it is not, it is still stopped and awaited here.
        let old_tasks = {
            let mut guard = self.server_tasks.lock().unwrap();
            std::mem::replace(&mut *guard, vec![t1, t2, t3, t4, t5])
        };
        let old_shutdown = {
            let mut guard = self.server_shutdown.lock().unwrap();
            (*guard).replace(shutdown_tx)
        };
        drop(old_shutdown);
        if !old_tasks.is_empty() {
            tracing::warn!(
                "start_service: terminating {} previous server task(s) before registering new generation",
                old_tasks.len()
            );
            for t in old_tasks {
                t.abort();
                let _ = t.await;
            }
        }
        {
            let mut svc = self.service.lock().unwrap();
            svc.status = "running".into();
            svc.public_port = actual_pub;
            svc.local_port = actual_local;
            svc.started_at = Some(now_ms());
        }
        self.emit_state();
        let mode = self.settings.get().tunnel_mode;
        *self.active_mode.lock().unwrap() = mode;
        if self.shutting_down.load(Ordering::SeqCst) {
            self.stop_server_tasks().await;
            let mut svc = self.service.lock().unwrap();
            svc.status = "stopped".into();
            svc.started_at = None;
            drop(svc);
            self.emit_state();
            return self.get_state();
        }
        self.start_transport(mode).await;
        self.get_state()
    }

    /// Stop every local server task and wait until each has actually
    /// ended. First the graceful-shutdown signal lets each
    /// `axum::serve` future close its listener and return on its own;
    /// a task that does not finish within `SERVER_GRACEFUL_TIMEOUT`
    /// is aborted and still awaited. Either way this returns only
    /// after the serve futures have been dropped, i.e. after the
    /// listeners (and thus the ports) are really released — task
    /// failures are logged instead of swallowed.
    async fn stop_server_tasks(&self) {
        let tasks: Vec<tokio::task::JoinHandle<()>> =
            self.server_tasks.lock().unwrap().drain(..).collect();
        let shutdown_tx = self.server_shutdown.lock().unwrap().take();
        if let Some(tx) = shutdown_tx {
            let _ = tx.send(true);
        }
        for mut t in tasks {
            match tokio::time::timeout(SERVER_GRACEFUL_TIMEOUT, &mut t).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) if e.is_cancelled() => {}
                Ok(Err(e)) => {
                    tracing::warn!("server task failed: {e}");
                }
                Err(_) => {
                    tracing::warn!(
                        "server task did not exit gracefully within {:?}; aborting",
                        SERVER_GRACEFUL_TIMEOUT
                    );
                    t.abort();
                    match t.await {
                        Ok(()) => {}
                        Err(e) if e.is_cancelled() => {}
                        Err(e) => tracing::warn!("server task failed after abort: {e}"),
                    }
                }
            }
        }
    }

    pub async fn stop_service(self: &Arc<Self>) -> AppRuntimeState {
        let _guard = self.lifecycle.lock().await;
        self.stop_service_locked().await
    }

    async fn stop_service_locked(self: &Arc<Self>) -> AppRuntimeState {
        let already_stopped = {
            let mut svc = self.service.lock().unwrap();
            if svc.status == "stopped" || svc.status == "stopping" {
                true
            } else {
                svc.status = "stopping".into();
                false
            }
        };
        if already_stopped {
            // Idempotent stop: still reap any server tasks a racing force
            // path may have left registered.
            self.stop_server_tasks().await;
            return self.get_state();
        }
        self.emit_state();
        let mode = *self.active_mode.lock().unwrap();
        self.stop_transport(mode).await;
        *self.tunnel_state.lock().unwrap() = TunnelState::default();
        *self.transport.lock().unwrap() = TransportState::default();
        self.short_url.invalidate();
        *self.ctx.public_url.lock().unwrap() = None;
        self.set_interaction_url(None);
        self.live.clear();
        self.stop_server_tasks().await;
        self.token.invalidate();
        *self.qr_cache.lock().unwrap() = None;
        {
            let mut svc = self.service.lock().unwrap();
            svc.status = "stopped".into();
            svc.started_at = None;
            svc.error = None;
        }
        self.emit_state();
        self.get_state()
    }

    pub async fn start_tunnel(self: &Arc<Self>) -> AppRuntimeState {
        let _guard = self.lifecycle.lock().await;
        self.start_tunnel_locked().await
    }

    async fn start_tunnel_locked(self: &Arc<Self>) -> AppRuntimeState {
        if self.service.lock().unwrap().status != "running" {
            return self.start_service_locked().await;
        }
        let mode = self.settings.get().tunnel_mode;
        *self.active_mode.lock().unwrap() = mode;
        self.start_transport(mode).await;
        self.get_state()
    }

    pub async fn restart_tunnel(self: &Arc<Self>) -> AppRuntimeState {
        let _guard = self.lifecycle.lock().await;
        self.restart_tunnel_locked().await
    }

    async fn restart_tunnel_locked(self: &Arc<Self>) -> AppRuntimeState {
        if self.service.lock().unwrap().status != "running" {
            return self.start_service_locked().await;
        }
        let mode = self.settings.get().tunnel_mode;
        *self.active_mode.lock().unwrap() = mode;
        if mode == ConnectionMode::Quick {
            self.short_url.invalidate();
            *self.ctx.public_url.lock().unwrap() = None;
            self.set_interaction_url(None);
            self.interaction.reset_session();
            {
                let mut ts = self.tunnel_state.lock().unwrap();
                ts.status = "starting".into();
                ts.public_url = None;
                ts.started_at = None;
                ts.error = None;
            }
            self.emit_state();
            self.tunnel.stop().await;
            self.tunnel.start().await;
            return self.get_state();
        }
        self.stop_transport(mode).await;
        self.start_transport(mode).await;
        self.get_state()
    }

    pub async fn set_tunnel_mode(
        self: &Arc<Self>,
        mode: ConnectionMode,
    ) -> Result<AppRuntimeState, String> {
        let _guard = self.lifecycle.lock().await;
        self.set_tunnel_mode_locked(mode).await
    }

    async fn set_tunnel_mode_locked(
        self: &Arc<Self>,
        mode: ConnectionMode,
    ) -> Result<AppRuntimeState, String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("應用程式正在結束，無法切換連線模式。".into());
        }
        let previous = self.settings.get().tunnel_mode;
        if mode == previous {
            return Ok(self.get_state());
        }
        if mode.is_vps() && !self.relay_available() {
            return Err("VPS 模式尚未設定 Relay 服務，請改用一般模式。".into());
        }
        if self.service.lock().unwrap().status != "running" {
            self.settings.save(SettingsPatch {
                theme: None,
                waving_item: None,
                tunnel_mode: Some(mode),
                present_keys: vec!["tunnelMode".into()],
            })?;
            *self.active_mode.lock().unwrap() = mode;
            self.emit_state();
            return Ok(self.get_state());
        }
        let old = *self.active_mode.lock().unwrap();
        self.stop_transport(old).await;
        *self.active_mode.lock().unwrap() = mode;
        self.start_transport(mode).await;
        let started_err = self.tunnel_state.lock().unwrap().error.clone();
        let online = self.tunnel_state.lock().unwrap().status == "online";
        if !online && started_err.is_some() {
            let err = started_err.unwrap_or_else(|| "連線模式切換失敗。".into());
            // Roll back to the previous mode (best effort) so active mode,
            // transport and the saved setting stay consistent.
            self.stop_transport(mode).await;
            *self.active_mode.lock().unwrap() = old;
            self.start_transport(old).await;
            return Err(err);
        }
        self.settings.save(SettingsPatch {
            theme: None,
            waving_item: None,
            tunnel_mode: Some(mode),
            present_keys: vec!["tunnelMode".into()],
        })?;
        self.emit_state();
        Ok(self.get_state())
    }

    async fn start_transport(self: &Arc<Self>, mode: ConnectionMode) {
        if self.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        match mode {
            ConnectionMode::Quick => {
                self.tunnel.start().await;
            }
            ConnectionMode::VpsP2p | ConnectionMode::VpsRelay => {
                if self.relay_endpoints.is_empty() {
                    let mut ts = self.tunnel_state.lock().unwrap();
                    ts.status = "error".into();
                    ts.error = Some("VPS 模式尚未設定 Relay 服務，請改用一般模式。".into());
                    drop(ts);
                    self.emit_state();
                    return;
                }
                {
                    let mut tr = self.transport.lock().unwrap();
                    tr.vps = VpsLinkStatus::Connecting;
                    tr.error = None;
                }
                {
                    let mut ts = self.tunnel_state.lock().unwrap();
                    ts.status = "starting".into();
                    ts.public_url = None;
                    ts.error = None;
                }
                self.emit_state();
                let (tx, rx) = mpsc::channel::<fi_transport::HostEvent>(4096);
                *self.transport_rx.lock().unwrap() = Some(rx);
                let display = self.waving.snapshot();
                let asset = self.current_custom_asset_bytes();
                let cfg = fi_transport::TransportConfig {
                    endpoints: self.relay_endpoints.clone(),
                    mode,
                    initial_display: display,
                    events: tx,
                    p2p_max_peers: fi_protocol::P2P_VIEWER_LIMIT,
                };
                match fi_transport::start_vps_transport(cfg).await {
                    Ok(mut handle) => {
                        // Quit raced session creation: tear the just-created
                        // transport down instead of registering it.
                        if self.shutting_down.load(Ordering::SeqCst) {
                            handle.shutdown().await;
                            return;
                        }
                        *self.vps_handle.lock().unwrap() = Some(handle);
                        self.spawn_transport_pump();
                        // Initial asset upload when custom.
                        if let Some(bytes) = asset {
                            self.push_display_to_vps_with_asset(Some(bytes));
                        }
                    }
                    Err(e) => {
                        {
                            let mut ts = self.tunnel_state.lock().unwrap();
                            ts.status = "error".into();
                            ts.error = Some(e);
                        }
                        {
                            let mut tr = self.transport.lock().unwrap();
                            tr.vps = VpsLinkStatus::Error;
                        }
                        self.emit_state();
                    }
                }
            }
        }
    }

    async fn stop_transport(self: &Arc<Self>, mode: ConnectionMode) {
        match mode {
            ConnectionMode::Quick => {
                self.tunnel.stop().await;
                self.set_interaction_url(None);
            }
            _ => {
                let taken_handle = self.vps_handle.lock().unwrap().take();
                if let Some(mut h) = taken_handle {
                    // Awaited shutdown: every node/display task ends and the
                    // host WebSocket is released before we return.
                    h.shutdown().await;
                }
                self.stop_transport_pump().await;
                *self.ctx.public_url.lock().unwrap() = None;
                self.set_interaction_url(None);
                *self.transport.lock().unwrap() = TransportState::default();
            }
        }
        self.interaction.reset_session();
        self.emit_state();
    }

    /// Close the event receiver slot and wait (bounded, then abort) for the
    /// transport pump task to end, so no event forwarding outlives transport.
    async fn stop_transport_pump(&self) {
        if let Some(mut rx) = self.transport_rx.lock().unwrap().take() {
            rx.close();
        }
        let taken_pump = self.transport_pump_task.lock().unwrap().take();
        if let Some(mut pump) = taken_pump {
            if tokio::time::timeout(std::time::Duration::from_secs(3), &mut pump)
                .await
                .is_err()
            {
                pump.abort();
                let _ = pump.await;
            }
        }
    }

    /// App-quit shutdown: refuse new work, run the graceful stop under the
    /// lifecycle lock, terminalize the tunnel, and — if grace expires —
    /// fall back to [`Self::force_stop`] so quit is always bounded.
    /// Idempotent: only the first call performs shutdown.
    pub async fn shutdown(self: &Arc<Self>) -> Result<(), String> {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let graceful = async {
            let _guard = self.lifecycle.lock().await;
            self.stop_service_locked().await;
            // stop_service used the restartable tunnel stop; terminalize it
            // so nothing can revive cloudflared during/after quit.
            self.tunnel.shutdown().await;
        };
        match tokio::time::timeout(SHUTDOWN_GRACEFUL_TIMEOUT, graceful).await {
            Ok(()) => Ok(()),
            Err(_) => {
                tracing::warn!(
                    "graceful shutdown timed out after {:?}; forcing cleanup",
                    SHUTDOWN_GRACEFUL_TIMEOUT
                );
                self.force_stop().await;
                Err("優雅停止逾時，已強制清理背景程序。".into())
            }
        }
    }

    /// Bounded forced cleanup used when graceful shutdown times out (or by
    /// the desktop quit path after its own timeout). Does not take the
    /// lifecycle lock: every step is safe to run against a stuck lifecycle
    /// operation because each subsystem checks `shutting_down`/terminal
    /// state after its long awaits. Idempotent.
    pub async fn force_stop(self: &Arc<Self>) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let taken_handle = self.vps_handle.lock().unwrap().take();
        if let Some(mut h) = taken_handle {
            if tokio::time::timeout(std::time::Duration::from_secs(5), h.shutdown())
                .await
                .is_err()
            {
                tracing::warn!("forced VPS transport shutdown timed out");
            }
        }
        self.stop_transport_pump().await;
        if tokio::time::timeout(std::time::Duration::from_secs(5), self.tunnel.shutdown())
            .await
            .is_err()
        {
            tracing::warn!("forced tunnel shutdown timed out");
        }
        self.stop_server_tasks().await;
        *self.tunnel_state.lock().unwrap() = TunnelState::default();
        *self.transport.lock().unwrap() = TransportState::default();
        self.short_url.invalidate();
        *self.ctx.public_url.lock().unwrap() = None;
        self.set_interaction_url(None);
        self.interaction.reset_session();
        self.live.clear();
        self.token.invalidate();
        *self.qr_cache.lock().unwrap() = None;
        {
            let mut svc = self.service.lock().unwrap();
            svc.status = "stopped".into();
            svc.started_at = None;
            svc.error = None;
        }
        self.emit_state();
    }

    fn spawn_transport_pump(self: &Arc<Self>) {
        if let Some(old) = self.transport_pump_task.lock().unwrap().take() {
            old.abort();
        }
        let this = self.clone();
        let pump = tokio::spawn(async move {
            let mut interaction_rx = this.interaction.subscribe();
            this.push_interaction_snapshot(&this.interaction.snapshot());
            loop {
                let rx_opt = {
                    let mut guard = this.transport_rx.lock().unwrap();
                    guard.take()
                };
                let Some(mut rx) = rx_opt else { return };
                loop {
                    tokio::select! {
                        biased;
                        ev = rx.recv() => {
                            match ev {
                                Some(ev) => this.handle_host_event(ev).await,
                                None => break,
                            }
                        }
                        upd = interaction_rx.recv() => {
                            match upd {
                                Ok(snapshot) => this.push_interaction_snapshot(&snapshot),
                                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                    this.push_interaction_snapshot(&this.interaction.snapshot());
                                }
                                Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
                            }
                        }
                    }
                }
                // Receiver consumed (stop) or replaced; loop to pick new one
                // only if transport still active.
                if this.vps_handle.lock().map(|g| g.is_some()).unwrap_or(false) {
                    continue;
                }
                return;
            }
        });
        *self.transport_pump_task.lock().unwrap() = Some(pump);
    }

    fn push_interaction_snapshot(&self, _host_snapshot: &InteractionSnapshot) {
        // The Relay caches and re-serves exactly what we broadcast, so
        // only the audience-filtered snapshot may leave the host: the
        // full host view (tallies, pre-reveal answers) must never reach
        // audience clients through the Relay cache or broadcast.
        let audience = self.interaction.snapshot_for_audience();
        let handle = self.vps_handle.lock().unwrap();
        if let Some(h) = handle.as_ref() {
            h.publish_interaction_snapshot(audience);
        }
    }

    fn send_interaction_rejection(
        &self,
        client_id: &str,
        request_id: &str,
        activity_id: Option<&str>,
        err: InteractionError,
    ) {
        let handle = self.vps_handle.lock().unwrap();
        if let Some(h) = handle.as_ref() {
            h.send_interaction_message(
                client_id.to_string(),
                InteractionHostMessage::Rejected {
                    request_id: request_id.to_string(),
                    activity_id: err.activity_id.or_else(|| activity_id.map(str::to_string)),
                    code: err.code,
                    message: err.message,
                },
            );
        }
    }

    async fn handle_host_event(self: &Arc<Self>, ev: fi_transport::HostEvent) {
        use fi_protocol::AudienceEvent;
        use fi_transport::HostEvent;
        match ev {
            HostEvent::Transport(st) => {
                *self.transport.lock().unwrap() = st.clone();
                if st.vps == VpsLinkStatus::Online {
                    let mut ts = self.tunnel_state.lock().unwrap();
                    if ts.status != "online" {
                        ts.status = "online".into();
                        ts.started_at = Some(now_ms());
                        ts.error = None;
                    }
                }
                self.emit_state();
            }
            HostEvent::JoinUrl(url) => {
                // Single writer: QR cache + OBS subscribers follow.
                self.set_public_url(url.clone());
                {
                    let mut ts = self.tunnel_state.lock().unwrap();
                    ts.public_url = url.clone();
                    if url.is_some() {
                        ts.status = "online".into();
                        ts.started_at = Some(now_ms());
                        ts.error = None;
                    }
                }
                self.emit_state();
            }
            HostEvent::InteractionJoinUrl(url) => {
                self.set_interaction_url(url);
                self.emit_state();
            }
            HostEvent::JoinToken(tok) => match tok {
                Some(t) => self.token.adopt(&t),
                None => self.token.invalidate(),
            },
            HostEvent::ClientJoined { client_id } => {
                if !self.live.has(&client_id) {
                    let _ = self.live.add_device_with_id(&client_id);
                }
                self.emit_state();
            }
            HostEvent::ClientLeft { client_id } => {
                self.live.remove(&client_id);
                self.interaction.leave(&client_id);
                self.emit_state();
            }
            HostEvent::Interaction { client_id, message } => {
                let (request_id, activity_id) = match &message {
                    InteractionClientMessage::Action {
                        activity_id,
                        request_id,
                        ..
                    } => (request_id.clone(), Some(activity_id.clone())),
                    InteractionClientMessage::Join { .. } => (String::new(), None),
                };
                match self
                    .interaction
                    .handle_message_tracked(&client_id, &message)
                {
                    Ok(_) => {
                        // Targeted personal snapshot: join restore,
                        // successful submits and duplicate retries (lost
                        // first response) all re-send this client's own
                        // viewer state directly instead of relying on the
                        // shared broadcast (which carries viewer: None).
                        self.send_interaction_viewer_snapshot(&client_id);
                    }
                    Err(err) => {
                        self.send_interaction_rejection(
                            &client_id,
                            &request_id,
                            activity_id.as_deref(),
                            err,
                        );
                    }
                }
            }
            HostEvent::Audience {
                client_id, event, ..
            } => match event {
                AudienceEvent::Motion { gamma, .. } => {
                    if gamma.is_finite() && (-180.0..=180.0).contains(&gamma) {
                        self.live.update_gamma(&client_id, gamma);
                    }
                }
                AudienceEvent::Heartbeat { .. } => self.live.touch(&client_id),
                AudienceEvent::Bye { .. } => {
                    // Immediate removal; push the new count right away
                    // (the snapshot keeper would also catch it, but do
                    // not depend on a throttled flush for membership).
                    if self.live.remove(&client_id) {
                        self.emit_state();
                    }
                }
            },
        }
    }

    fn current_custom_asset_bytes(&self) -> Option<Vec<u8>> {
        let s = self.settings.get().waving_item;
        if s.preset == fi_protocol::WavingItemPreset::Custom {
            self.waving.read_current().map(|(b, _)| b)
        } else {
            None
        }
    }

    fn push_display_to_vps(&self) {
        self.push_display_to_vps_with_asset(None);
    }

    fn push_display_to_vps_with_asset(&self, asset_override: Option<Vec<u8>>) {
        let sender = {
            let handle = self.vps_handle.lock().unwrap();
            handle.as_ref().map(|h| h.display_sender())
        };
        if let Some(tx) = sender {
            let display = self.waving.snapshot();
            let asset = match asset_override {
                Some(b) => Some(b),
                None => self.current_custom_asset_bytes(),
            };
            // NOTE: this runs on Tauri's main thread from the sync
            // `save_settings` command, where there is no Tokio runtime
            // context — `tokio::spawn` here panics ("there is no reactor
            // running") and aborts the whole app. `try_send` needs no
            // runtime; dropping one update when the channel is full is
            // safe because the next change pushes a fresh full snapshot.
            let _ = try_push_display(&tx, fi_transport::DisplayUpdate { display, asset });
        }
    }

    pub fn version_info(&self) -> AppVersionInfo {
        AppVersionInfo {
            app: env!("CARGO_PKG_VERSION").to_string(),
            tauri: "2.x".into(),
            webview: "system".into(),
            rust: "1".into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_service(tag: &str) -> (Arc<AppService>, PathBuf) {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "fi-core-svctest-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let (tx, _rx) = mpsc::channel(16);
        let svc = AppService::new(
            AppPaths {
                user_data_dir: dir.clone(),
                audience_dir: dir.clone(),
                interaction_dir: dir.clone(),
                interactive_dir: dir.clone(),
                interactive_page_dir: dir.clone(),
                simulator_dir: dir.clone(),
                classic_dir: dir.clone(),
                cloudflared_binary: "nonexistent-cloudflared".into(),
                legacy_db_candidates: vec![],
                dev_mode: true,
                public_port: 0,
                local_port: 0,
            },
            tx,
        );
        (svc, dir)
    }

    #[test]
    fn try_push_display_works_without_tokio_runtime() {
        // Regression: save_settings runs on Tauri's main thread with no
        // Tokio reactor; the previous tokio::spawn push panicked there and
        // aborted the app when changing waving settings during VPS mode.
        let (tx, mut rx) = mpsc::channel::<fi_transport::DisplayUpdate>(4);
        let display = fi_protocol::DisplayPayload {
            preset: fi_protocol::WavingItemPreset::Classic,
            color: "#d8b36a".into(),
            size: 1.4,
            swing_amplitude: 0.6,
            image_url: String::new(),
            version: 2,
        };
        assert!(try_push_display(
            &tx,
            fi_transport::DisplayUpdate {
                display,
                asset: None,
            },
        ));
        let got = rx.try_recv().expect("update queued");
        assert_eq!(got.display.color, "#d8b36a");
    }

    #[tokio::test]
    async fn tunnel_url_change_keeps_qr_obs_and_short_url_consistent() {
        let (svc, dir) = test_service("urlconsistency");
        svc.token.rotate();
        let mut url_rx = svc.ctx.live.subscribe_url();
        let upd = |status: &'static str, url: Option<&str>| TunnelUpdate {
            status,
            public_url: url.map(str::to_string),
            started_at: Some(now_ms()),
            error: None,
            mode: ConnectionMode::Quick,
        };

        svc.handle_tunnel_update(upd("online", Some("https://one.trycloudflare.com")));
        let join1 = svc.get_join_url().expect("join url after online");
        assert!(join1.starts_with("https://one.trycloudflare.com/?t="));
        let qr1 = svc.get_qr_code().expect("qr after online");
        // The interaction QR must encode exactly the interaction join
        // URL the UI displays (same source value, same generator).
        let interaction1 = svc.interaction_join_url().expect("interaction url after online");
        assert!(interaction1.starts_with("https://one.trycloudflare.com/interactive/?t="));
        let interaction_qr1 = svc.get_interaction_qr_code().expect("interaction qr after online");
        assert_eq!(
            interaction_qr1,
            crate::qr::qr_data_url(&interaction1).unwrap(),
            "interaction QR must encode the displayed interaction URL"
        );
        assert_ne!(interaction_qr1, qr1, "interaction QR must not encode the stick-only join URL");
        svc.short_url.set_state(ShortUrlState {
            status: "ready".into(),
            url: Some("https://shorten.corn323.com/abc".into()),
            target: Some(join1.clone()),
            error: None,
        });

        // Re-emitting the same URL changes nothing: short URL survives
        // and the QR image is byte-identical.
        svc.handle_tunnel_update(upd("online", Some("https://one.trycloudflare.com")));
        assert_eq!(svc.short_url_state().status, "ready");
        assert_eq!(svc.get_qr_code().unwrap(), qr1);

        // A genuinely new tunnel URL invalidates the short URL (its
        // target is gone) and regenerates the QR from the new join URL.
        svc.handle_tunnel_update(upd("online", Some("https://two.trycloudflare.com")));
        assert_eq!(svc.short_url_state().status, "idle");
        let join2 = svc.get_join_url().unwrap();
        assert!(join2.starts_with("https://two.trycloudflare.com/?t="));
        let qr2 = svc.get_qr_code().unwrap();
        assert_ne!(qr2, qr1, "QR must encode the new join URL");
        let interaction2 = svc.interaction_join_url().unwrap();
        assert!(interaction2.starts_with("https://two.trycloudflare.com/interactive/?t="));
        let interaction_qr2 = svc.get_interaction_qr_code().unwrap();
        assert_eq!(interaction_qr2, crate::qr::qr_data_url(&interaction2).unwrap());
        assert_ne!(interaction_qr2, interaction_qr1, "interaction QR must follow the new URL");

        // Tunnel down (reconnecting): no stale join URL may be served to
        // the settings QR, OBS QR or short-url creation.
        svc.handle_tunnel_update(upd("reconnecting", None));
        assert_eq!(svc.get_join_url(), None);
        assert_eq!(svc.get_qr_code(), None);
        assert_eq!(svc.interaction_join_url(), None);
        assert_eq!(svc.get_interaction_qr_code(), None);
        assert_eq!(svc.short_url_state().status, "idle");

        // OBS subscribers observed the URL transitions. Interaction-URL
        // changes re-publish the public URL to nudge /qr.svg reloads, so
        // consecutive duplicates may appear; assert the distinct
        // transition sequence.
        let mut frames: Vec<Option<String>> = Vec::new();
        while let Ok(Some(frame)) =
            tokio::time::timeout(std::time::Duration::from_millis(300), url_rx.recv()).await
        {
            if frames.last() != Some(&frame) {
                frames.push(frame);
            }
        }
        assert_eq!(
            frames,
            vec![
                Some("https://one.trycloudflare.com".to_string()),
                Some("https://two.trycloudflare.com".to_string()),
                None,
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_legacy_propagates_db_error_and_reports_count() {
        let (svc, dir) = test_service("clearlegacy");
        // Empty: Ok(0), not an error.
        assert_eq!(svc.clear_legacy().unwrap(), 0);
        // Force a SQL error by dropping the table through a second
        // connection to the same file, then prove the failure reaches the
        // caller (never a fake success).
        {
            let conn = rusqlite::Connection::open(&svc.db.file).unwrap();
            conn.execute("DROP TABLE legacy_device_data", []).unwrap();
        }
        let err = svc.clear_legacy().unwrap_err();
        assert!(err.contains("清除舊裝置資料失敗"), "err: {err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ttl_cleanup_updates_host_count_and_pushes_only_on_removal() {
        let (svc, dir) = test_service("ttlcount");
        let mut state_rx = svc.subscribe_state();
        svc.live.add_device_with_id("dev1").unwrap();
        let seen = svc
            .live
            .snapshot()
            .devices
            .iter()
            .find(|d| d.id == "dev1")
            .unwrap()
            .last_seen;
        let ttl = svc.live.ttl_ms();
        // Exactly at the boundary the device survives; no state push.
        assert_eq!(svc.run_ttl_cleanup_at(seen + ttl), 0);
        assert!(svc.live.has("dev1"));
        assert!(
            state_rx.try_recv().is_err(),
            "no removal => no runtime-state broadcast"
        );
        // One ms past expiry: reaped, snapshot/count drop, state pushed.
        assert_eq!(svc.run_ttl_cleanup_at(seen + ttl + 1), 1);
        assert_eq!(svc.live.count(), 0);
        assert_eq!(svc.get_state().device_count, 0);
        let pushed = state_rx.try_recv().expect("removal pushes runtime state");
        assert_eq!(pushed.device_count, 0);
        assert!(
            state_rx.try_recv().is_err(),
            "exactly one push per reaping tick"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ttl_cleanup_keeps_device_whose_heartbeat_just_refreshed() {
        let (svc, dir) = test_service("ttlheartbeat");
        svc.live.add_device_with_id("dev1").unwrap();
        svc.live.touch("dev1");
        let seen_after_touch = svc
            .live
            .snapshot()
            .devices
            .iter()
            .find(|d| d.id == "dev1")
            .unwrap()
            .last_seen;
        let ttl = svc.live.ttl_ms();
        assert_eq!(svc.run_ttl_cleanup_at(seen_after_touch + ttl), 0);
        assert!(svc.live.has("dev1"), "refreshed heartbeat survives tick");
        assert_eq!(svc.run_ttl_cleanup_at(seen_after_touch + ttl + 1), 1);
        assert!(!svc.live.has("dev1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// VPS-path membership semantics at the host boundary: Bye and
    /// ClientLeft remove immediately, Heartbeat refreshes, and a late
    /// heartbeat for an already-removed id must not resurrect it.
    #[tokio::test]
    async fn host_events_bye_clientleft_remove_and_heartbeat_keeps() {
        use fi_protocol::AudienceEvent;
        let (svc, dir) = test_service("hostevents");
        svc.live.add_device_with_id("bye-dev").unwrap();
        svc.live.add_device_with_id("left-dev").unwrap();
        svc.live.add_device_with_id("hb-dev").unwrap();

        svc.handle_host_event(fi_transport::HostEvent::Audience {
            client_id: "bye-dev".into(),
            event: AudienceEvent::Bye { seq: 7, ts: 1 },
            via_p2p: false,
        })
        .await;
        assert!(!svc.live.has("bye-dev"), "Bye removes immediately");
        assert_eq!(svc.get_state().device_count, 2);

        svc.handle_host_event(fi_transport::HostEvent::ClientLeft {
            client_id: "left-dev".into(),
        })
        .await;
        assert!(!svc.live.has("left-dev"), "ClientLeft removes immediately");
        assert_eq!(svc.get_state().device_count, 1);

        svc.handle_host_event(fi_transport::HostEvent::Audience {
            client_id: "hb-dev".into(),
            event: AudienceEvent::Heartbeat { seq: 3, ts: 1 },
            via_p2p: false,
        })
        .await;
        assert!(svc.live.has("hb-dev"), "Heartbeat keeps membership");

        svc.handle_host_event(fi_transport::HostEvent::Audience {
            client_id: "bye-dev".into(),
            event: AudienceEvent::Heartbeat { seq: 8, ts: 2 },
            via_p2p: false,
        })
        .await;
        assert!(
            !svc.live.has("bye-dev"),
            "late heartbeat must not resurrect a removed device"
        );
        assert_eq!(svc.live.count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The TTL reaper is one of the per-generation server tasks:
    /// present exactly once while running (duplicate starts do not
    /// duplicate it), awaited away on stop, recreated on restart.
    #[tokio::test]
    async fn ttl_reaper_task_follows_service_lifecycle() {
        let (svc, dir) = test_service("ttltask");
        let task_count = || svc.server_tasks.lock().unwrap().len();
        assert_eq!(task_count(), 0);
        let st = svc.start_service().await;
        assert_eq!(st.service.status, "running");
        // 2 servers + snapshot keeper + TTL reaper + interaction tick.
        assert_eq!(task_count(), 5);
        let st = svc.start_service().await;
        assert_eq!(st.service.status, "running");
        assert_eq!(task_count(), 5, "duplicate start spawns no second reaper");
        let st = svc.stop_service().await;
        assert_eq!(st.service.status, "stopped");
        assert_eq!(task_count(), 0, "stop awaits the reaper task");
        let st = svc.start_service().await;
        assert_eq!(st.service.status, "running");
        assert_eq!(task_count(), 5, "restart recreates one reaper");
        let st = svc.stop_service().await;
        assert_eq!(st.service.status, "stopped");
        assert_eq!(task_count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
