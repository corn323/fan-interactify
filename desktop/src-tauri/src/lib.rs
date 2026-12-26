use fi_core::app_service::{AppPaths, AppRuntimeState, AppService};
use fi_core::interaction::InteractionError;
use fi_core::settings::SettingsPatch;
use fi_protocol::{
    AppSettings, ConnectionMode, InteractionActivityInput, InteractionActivityView, ThemeMode,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, WindowEvent,
};
use tokio::sync::mpsc;

/// E2E-only WebView2 driver handoff + startup diagnostics. Present only in
/// `desktop-e2e` feature builds (Desktop E2E CI); release builds contain
/// none of this code. See `e2e_seams.rs`.
#[cfg(feature = "desktop-e2e")]
mod e2e_seams;

/// Upper bound on the whole quit sequence in `quit_app`. `AppService::shutdown`
/// is itself bounded (graceful, then forced), this is the outer belt so the
/// tray "結束程式" action can never hang forever.
const QUIT_TIMEOUT: Duration = Duration::from_secs(30);

pub struct Managed {
    svc: Arc<AppService>,
    quitting: Arc<AtomicBool>,
    pump_tasks: Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>,
}

/// Atomically claim the quit sequence: `true` only for the first caller.
/// Repeat tray quit clicks must not spawn a second shutdown.
fn begin_quit(quitting: &AtomicBool) -> bool {
    !quitting.swap(true, Ordering::SeqCst)
}

fn svc(app: &tauri::AppHandle) -> Arc<AppService> {
    app.state::<Managed>().svc.clone()
}

fn parse_settings_patch(v: &Value) -> Result<SettingsPatch, String> {
    let obj = v.as_object().ok_or("設定格式不正確")?;
    for k in obj.keys() {
        if !matches!(k.as_str(), "theme" | "wavingItem" | "tunnelMode") {
            return Err("設定格式不正確".into());
        }
    }
    let theme = match obj.get("theme") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(match s.as_str() {
            "light" => ThemeMode::Light,
            "dark" => ThemeMode::Dark,
            "system" => ThemeMode::System,
            _ => return Err("設定格式不正確".into()),
        }),
        Some(_) => return Err("設定格式不正確".into()),
    };
    let tunnel_mode = match obj.get("tunnelMode") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(ConnectionMode::parse(s).ok_or("設定格式不正確")?),
        Some(_) => return Err("設定格式不正確".into()),
    };
    let waving_item = match obj.get("wavingItem") {
        None | Some(Value::Null) => None,
        Some(w) => Some(parse_waving(w)?),
    };
    let mut present = Vec::new();
    if theme.is_some() {
        present.push("theme".into());
    }
    if waving_item.is_some() {
        present.push("wavingItem".into());
    }
    if tunnel_mode.is_some() {
        present.push("tunnelMode".into());
    }
    Ok(SettingsPatch {
        theme,
        waving_item,
        tunnel_mode,
        present_keys: present,
    })
}

fn parse_waving(w: &Value) -> Result<fi_protocol::WavingItemSettings, String> {
    let obj = w.as_object().ok_or("設定格式不正確")?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "preset" | "color" | "size" | "swingAmplitude" | "customAssetId"
        ) {
            return Err("設定格式不正確".into());
        }
    }
    let preset = match obj.get("preset").and_then(|x| x.as_str()) {
        Some("classic") => fi_protocol::WavingItemPreset::Classic,
        Some("custom") => fi_protocol::WavingItemPreset::Custom,
        _ => return Err("設定格式不正確".into()),
    };
    let color = obj
        .get("color")
        .and_then(|x| x.as_str())
        .ok_or("設定格式不正確")?
        .to_string();
    let size = obj
        .get("size")
        .and_then(|x| x.as_f64())
        .ok_or("設定格式不正確")?;
    let swing = obj
        .get("swingAmplitude")
        .and_then(|x| x.as_f64())
        .ok_or("設定格式不正確")?;
    let custom_asset_id = match obj.get("customAssetId") {
        Some(Value::Null) | None => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err("設定格式不正確".into()),
    };
    Ok(fi_protocol::WavingItemSettings {
        preset,
        color,
        size,
        swing_amplitude: swing,
        custom_asset_id,
    })
}

#[tauri::command]
fn get_state(app: tauri::AppHandle) -> AppRuntimeState {
    svc(&app).get_state()
}

#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> AppSettings {
    svc(&app).get_settings()
}

#[tauri::command]
fn save_settings(app: tauri::AppHandle, patch: Value) -> Result<AppSettings, String> {
    let parsed = parse_settings_patch(&patch)?;
    let theme_changed = parsed.theme.is_some();
    let before_theme = svc(&app).get_settings().theme;
    let out = svc(&app).save_settings(parsed)?;
    if theme_changed && before_theme != out.theme {
        let label = match out.theme {
            ThemeMode::Light => "light",
            ThemeMode::Dark => "dark",
            ThemeMode::System => "system",
        };
        let _ = app.emit("event:theme", label);
    }
    Ok(out)
}

#[tauri::command]
fn get_version(app: tauri::AppHandle) -> fi_core::app_service::AppVersionInfo {
    svc(&app).version_info()
}

#[tauri::command]
fn get_qr_code(app: tauri::AppHandle) -> Option<String> {
    svc(&app).get_qr_code()
}

#[tauri::command]
fn get_interaction_qr_code(app: tauri::AppHandle) -> Option<String> {
    svc(&app).get_interaction_qr_code()
}

#[tauri::command]
fn get_join_url(app: tauri::AppHandle) -> Option<String> {
    svc(&app).get_join_url()
}

#[tauri::command]
fn get_short_url(app: tauri::AppHandle) -> fi_core::short_url::ShortUrlState {
    svc(&app).short_url_state()
}

fn interaction_err(err: InteractionError) -> String {
    err.message
}

#[tauri::command]
fn interaction_get_state(app: tauri::AppHandle) -> Value {
    let service = svc(&app);
    json!({
        "snapshot": service.interaction_snapshot(),
        "joinUrl": service.interaction_join_url(),
    })
}

#[tauri::command]
fn interaction_create_activity(
    app: tauri::AppHandle,
    input: InteractionActivityInput,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_create_activity(input)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_start_activity(
    app: tauri::AppHandle,
    activity_id: Option<String>,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_start_activity(activity_id.as_deref())
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_update_activity(
    app: tauri::AppHandle,
    title: Option<String>,
    prompt: Option<String>,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_update_activity(title.as_deref(), prompt.as_deref())
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_end_activity(app: tauri::AppHandle) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_end_activity()
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_advance_activity(app: tauri::AppHandle) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_advance_activity()
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_end_all_activities(
    app: tauri::AppHandle,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_end_all_activities()
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_remove_queued_activity(
    app: tauri::AppHandle,
    activity_id: String,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_remove_queued_activity(&activity_id)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_set_goal(
    app: tauri::AppHandle,
    title: Option<String>,
    description: Option<String>,
    target: u64,
) -> Result<Value, String> {
    let snapshot = svc(&app)
        .interaction_set_goal(title.as_deref(), description.as_deref(), target)
        .map_err(interaction_err)?;
    Ok(serde_json::to_value(snapshot).unwrap_or(Value::Null))
}

#[tauri::command]
fn interaction_replace_draft_activity(
    app: tauri::AppHandle,
    input: InteractionActivityInput,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_replace_draft_activity(input)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_lock_activity(app: tauri::AppHandle) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_lock_activity()
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_reveal_activity(
    app: tauri::AppHandle,
    correct_option_id: Option<String>,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_reveal_activity(correct_option_id.as_deref())
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_next_question(app: tauri::AppHandle) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_next_question()
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_correct_prediction(
    app: tauri::AppHandle,
    correct_option_id: String,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_correct_prediction(&correct_option_id)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_moderate_word_cloud(
    app: tauri::AppHandle,
    submission_id: String,
    moderation: String,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_moderate_word_cloud(&submission_id, &moderation)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_moderate_qa(
    app: tauri::AppHandle,
    question_id: String,
    moderation: String,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_moderate_qa(&question_id, &moderation)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_set_qa_pinned(
    app: tauri::AppHandle,
    question_id: String,
    pinned: bool,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_set_qa_pinned(&question_id, pinned)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_set_qa_answered(
    app: tauri::AppHandle,
    question_id: String,
    answered: bool,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_set_qa_answered(&question_id, answered)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_set_participant_blocked(
    app: tauri::AppHandle,
    participant_id: String,
    blocked: bool,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_set_participant_blocked(&participant_id, blocked)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_set_raffle_excluded(
    app: tauri::AppHandle,
    participant_id: String,
    excluded: bool,
) -> Result<InteractionActivityView, String> {
    svc(&app)
        .interaction_set_raffle_excluded(&participant_id, excluded)
        .map_err(interaction_err)
}

#[tauri::command]
fn interaction_draw_raffle(app: tauri::AppHandle) -> Result<InteractionActivityView, String> {
    svc(&app).interaction_draw_raffle().map_err(interaction_err)
}

#[tauri::command]
async fn generate_short_url(
    app: tauri::AppHandle,
    force: Option<bool>,
) -> fi_core::short_url::ShortUrlState {
    svc(&app).generate_short_url(force.unwrap_or(false)).await
}

#[tauri::command]
async fn service_start(app: tauri::AppHandle) -> Result<AppRuntimeState, String> {
    Ok(svc(&app).start_service().await)
}

#[tauri::command]
async fn service_stop(app: tauri::AppHandle) -> Result<AppRuntimeState, String> {
    Ok(svc(&app).stop_service().await)
}

#[tauri::command]
async fn tunnel_start(app: tauri::AppHandle) -> Result<AppRuntimeState, String> {
    Ok(svc(&app).start_tunnel().await)
}

#[tauri::command]
async fn tunnel_restart(app: tauri::AppHandle) -> Result<AppRuntimeState, String> {
    Ok(svc(&app).restart_tunnel().await)
}

#[tauri::command]
async fn tunnel_set_mode(app: tauri::AppHandle, mode: String) -> Result<AppRuntimeState, String> {
    let m = ConnectionMode::parse(&mode).ok_or("不支援的連線模式。".to_string())?;
    svc(&app).set_tunnel_mode(m).await
}

#[tauri::command]
fn devices_clear(app: tauri::AppHandle) -> AppRuntimeState {
    svc(&app).clear_devices()
}

#[tauri::command]
fn waving_item_get_asset(app: tauri::AppHandle) -> Option<Value> {
    svc(&app)
        .get_waving_asset_data_url()
        .map(|data_url| json!({"kind": "image", "dataUrl": data_url}))
}

#[tauri::command]
async fn waving_item_import_image(app: tauri::AppHandle) -> Result<Option<AppSettings>, String> {
    let file = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .add_filter("圖片", &["png", "webp"])
            .set_title("選擇應援物圖片")
            .pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(path) = file else { return Ok(None) };
    let bytes = tokio::fs::read(&path).await.map_err(|e| e.to_string())?;
    Ok(Some(svc(&app).import_waving_image(&bytes)?))
}

#[tauri::command]
fn data_reset_settings(app: tauri::AppHandle, confirm: bool) -> Result<AppSettings, String> {
    if !confirm {
        return Err("需要確認".into());
    }
    Ok(svc(&app).reset_settings())
}

#[tauri::command]
fn data_clear_legacy(app: tauri::AppHandle, confirm: bool) -> Result<usize, String> {
    if !confirm {
        return Err("需要確認".into());
    }
    // Deleted-row count on success (0 = nothing to clear); SQL failures
    // propagate as Err so the UI cannot report a fake success.
    svc(&app).clear_legacy()
}

fn resolve_user_data_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(v) = std::env::var("FI_USER_DATA_DIR") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    let app_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("fan-interactify-data"));
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let legacy = PathBuf::from(appdata).join("fan-interactify");
            if legacy.join("fan-interactify.db").exists() {
                return legacy;
            }
            if app_dir.join("fan-interactify.db").exists() {
                return app_dir;
            }
            return legacy;
        }
    }
    let _ = &app_dir;
    app_dir
}

fn pick_existing(candidates: &[PathBuf], fallback: PathBuf) -> PathBuf {
    for c in candidates {
        if c.exists() {
            return c.clone();
        }
    }
    fallback
}

fn repo_fallback(relative: &str) -> PathBuf {
    // desktop/src-tauri -> repo root = ../../
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(relative)
}

fn build_paths(app: &tauri::AppHandle) -> AppPaths {
    let resource = app
        .path()
        .resource_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    let audience_dir = pick_existing(
        &[
            resource.join("public"),
            repo_fallback("audience"),
            repo_fallback("desktop/resources/public"),
        ],
        resource.join("public"),
    );
    let interaction_dir = pick_existing(
        &[
            resource.join("interactionPage"),
            repo_fallback("interactionPage"),
            repo_fallback("liveStickInteractionPage"),
            repo_fallback("desktop/resources/interactionPage"),
        ],
        resource.join("interactionPage"),
    );
    let interactive_dir = pick_existing(
        &[
            resource.join("interactive"),
            repo_fallback("interactive"),
            repo_fallback("desktop/resources/interactive"),
        ],
        resource.join("interactive"),
    );
    let interactive_page_dir = pick_existing(
        &[
            resource.join("interactivePage"),
            repo_fallback("interactivePage"),
            repo_fallback("desktop/resources/interactivePage"),
        ],
        resource.join("interactivePage"),
    );
    let cloudflared_name = if cfg!(windows) {
        "cloudflared.exe"
    } else {
        "cloudflared"
    };
    let cloudflared_binary = pick_existing(
        &[
            resource.join("bin").join(cloudflared_name),
            repo_fallback("desktop/resources/bin").join(cloudflared_name),
        ],
        PathBuf::from(cloudflared_name),
    )
    .to_string_lossy()
    .to_string();
    let user_data_dir = resolve_user_data_dir(app);
    let mut legacy = vec![user_data_dir.join("userData.db")];
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            legacy.push(
                PathBuf::from(&appdata)
                    .join("fan-interactify")
                    .join("userData.db"),
            );
        }
    }
    legacy.push(repo_fallback("userData.db"));
    AppPaths {
        user_data_dir,
        audience_dir: audience_dir.clone(),
        interaction_dir,
        interactive_dir,
        interactive_page_dir,
        simulator_dir: repo_fallback("tools/simulator"),
        classic_dir: audience_dir,
        cloudflared_binary,
        legacy_db_candidates: legacy,
        dev_mode: cfg!(debug_assertions),
        public_port: fi_core::servers::PUBLIC_PORT,
        local_port: fi_core::servers::LOCAL_PORT,
    }
}

/// Build the `main` window from its tauri.conf.json entry.
///
/// tauri.conf.json sets `"create": false` for `main`, so this is the only
/// creation point in every build: Tauri's own setup runs this very
/// `WebviewWindowBuilder::from_config(...).build()` for `create: true`
/// windows right before the app's setup callback (tauri src/app.rs), so
/// the release window is identical to the auto-created one (label, title,
/// size, decorations, background color, CSP/capabilities by label, icon).
/// Building here additionally lets the `desktop-e2e` build hand
/// msedgedriver's WebView2 variables to the webview before it exists —
/// a built webview's browser arguments cannot change afterwards.
fn build_main_window(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .ok_or("no `main` window in tauri.conf.json")?;
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?;
    #[cfg(feature = "desktop-e2e")]
    let builder = e2e_seams::apply_webview2_driver_overrides(builder);
    builder.build()?;
    #[cfg(feature = "desktop-e2e")]
    e2e_seams::note("main window built");
    Ok(())
}

pub fn run() {
    #[cfg(feature = "desktop-e2e")]
    e2e_seams::init_log();
    let quitting = Arc::new(AtomicBool::new(false));
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_state,
            get_settings,
            save_settings,
            get_version,
            get_qr_code,
            get_interaction_qr_code,
            get_join_url,
            get_short_url,
            interaction_get_state,
            interaction_create_activity,
            interaction_start_activity,
            interaction_update_activity,
            interaction_end_activity,
            interaction_replace_draft_activity,
            interaction_advance_activity,
            interaction_end_all_activities,
            interaction_remove_queued_activity,
            interaction_set_goal,
            interaction_lock_activity,
            interaction_reveal_activity,
            interaction_next_question,
            interaction_correct_prediction,
            interaction_moderate_word_cloud,
            interaction_moderate_qa,
            interaction_set_qa_pinned,
            interaction_set_qa_answered,
            interaction_set_participant_blocked,
            interaction_set_raffle_excluded,
            interaction_draw_raffle,
            generate_short_url,
            service_start,
            service_stop,
            tunnel_start,
            tunnel_restart,
            tunnel_set_mode,
            devices_clear,
            waving_item_get_asset,
            waving_item_import_image,
            data_reset_settings,
            data_clear_legacy,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let paths = build_paths(&handle);
            let (tx, mut rx) = mpsc::channel::<fi_core::tunnel::TunnelUpdate>(64);
            let svc = AppService::new(paths, tx);
            let mut pump_tasks: Vec<tauri::async_runtime::JoinHandle<()>> = Vec::new();
            // Tunnel update forwarder.
            {
                let weak = Arc::downgrade(&svc);
                let quitting2 = quitting.clone();
                pump_tasks.push(tauri::async_runtime::spawn(async move {
                    while let Some(u) = rx.recv().await {
                        if let Some(s) = weak.upgrade() {
                            s.handle_tunnel_update(u);
                        } else if quitting2.load(Ordering::SeqCst) {
                            break;
                        }
                    }
                }));
            }
            // State + live event pumps.
            {
                let mut state_rx = svc.subscribe_state();
                let h = handle.clone();
                pump_tasks.push(tauri::async_runtime::spawn(async move {
                    while let Some(st) = state_rx.recv().await {
                        let _ = h.emit("event:state", st);
                    }
                }));
            }
            {
                let mut live_rx = svc.subscribe_live();
                let h = handle.clone();
                pump_tasks.push(tauri::async_runtime::spawn(async move {
                    while let Some(snap) = live_rx.recv().await {
                        let _ = h.emit("event:live", snap);
                    }
                }));
            }
            {
                let mut interaction_rx = svc.subscribe_interaction();
                let weak = Arc::downgrade(&svc);
                let h = handle.clone();
                pump_tasks.push(tauri::async_runtime::spawn(async move {
                    loop {
                        match interaction_rx.recv().await {
                            Ok(snapshot) => {
                                let _ = h.emit("event:interaction", snapshot);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                if let Some(s) = weak.upgrade() {
                                    let _ = h.emit("event:interaction", s.interaction_snapshot());
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }));
            }
            app.manage(Managed {
                svc,
                quitting: quitting.clone(),
                pump_tasks: Mutex::new(pump_tasks),
            });
            // Main window (create:false in tauri.conf.json; see
            // build_main_window). Built after Managed is registered so a
            // fast close can never race the window-event handler's state.
            build_main_window(app)?;
            #[cfg(feature = "desktop-e2e")]
            e2e_seams::note("setup: managed state + main window ready");
            // System tray.
            {
                let show_item =
                    MenuItem::with_id(app, "show", "開啟 Fan-Interactify", true, None::<&str>)?;
                let quit_item = MenuItem::with_id(app, "quit", "結束程式", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
                let icon = app.default_window_icon().cloned();
                let mut builder = TrayIconBuilder::new()
                    .tooltip("Fan-Interactify")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => show_main(app),
                        "quit" => quit_app(app),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_main(tray.app_handle());
                        }
                    });
                if let Some(icon) = icon {
                    builder = builder.icon(icon);
                }
                let _ = builder.build(app);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let quitting = window
                    .app_handle()
                    .state::<Managed>()
                    .quitting
                    .load(Ordering::SeqCst);
                if !quitting {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                let quitting = app_handle
                    .state::<Managed>()
                    .quitting
                    .load(Ordering::SeqCst);
                if !quitting {
                    api.prevent_exit();
                    if let Some(w) = app_handle.get_webview_window("main") {
                        let _ = w.hide();
                    }
                }
            }
        });
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn quit_app(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<Managed>() else {
        app.exit(0);
        return;
    };
    // Only the first quit request runs shutdown; repeats are no-ops.
    if !begin_quit(&state.quitting) {
        return;
    }
    let svc = state.svc.clone();
    let pump_tasks =
        std::mem::take(&mut *state.pump_tasks.lock().unwrap_or_else(|e| e.into_inner()));
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        // Wait for the full shutdown (tunnel child/tree, VPS transport,
        // local servers, all background tasks) before exiting. Bounded:
        // on timeout or error, log explicitly, force-clean, then exit.
        match tokio::time::timeout(QUIT_TIMEOUT, svc.shutdown()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                eprintln!("[fan-interactify] shutdown error: {e}");
            }
            Err(_) => {
                eprintln!(
                    "[fan-interactify] shutdown timed out after {QUIT_TIMEOUT:?}; forcing cleanup"
                );
                if tokio::time::timeout(Duration::from_secs(5), svc.force_stop())
                    .await
                    .is_err()
                {
                    eprintln!("[fan-interactify] forced cleanup also timed out; exiting anyway");
                }
            }
        }
        for pump in &pump_tasks {
            pump.abort();
        }
        for pump in pump_tasks {
            let _ = pump.await;
        }
        handle.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn begin_quit_claims_exactly_once() {
        let quitting = AtomicBool::new(false);
        assert!(begin_quit(&quitting));
        assert!(!begin_quit(&quitting));
        assert!(!begin_quit(&quitting));
        assert!(quitting.load(Ordering::SeqCst));
    }
}
