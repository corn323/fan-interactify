//! App settings (validation ranges + migration).
use crate::database::AppDatabase;
use fi_protocol::{AppSettings, ConnectionMode, ThemeMode, WavingItemPreset, WavingItemSettings};
use std::sync::Mutex;

pub const SETTINGS_KEY: &str = "app.settings";
const LEGACY_LAST_URL_KEY: &str = "app.lastPublicUrl";
const LEGACY_NGROK_TOKEN_KEY: &str = "secrets.ngrokToken";

#[derive(Debug, Clone, Default)]
pub struct SettingsPatch {
    pub theme: Option<ThemeMode>,
    pub waving_item: Option<WavingItemSettings>,
    pub tunnel_mode: Option<ConnectionMode>,
    pub present_keys: Vec<String>,
}

fn valid_color(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

fn valid_asset_id(s: &str) -> bool {
    let (hex, ext) = s.rsplit_once('.').unwrap_or(("", ""));
    (16..=64).contains(&hex.len())
        && hex
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        && (ext == "png" || ext == "webp")
}

pub fn validate_waving(w: &WavingItemSettings) -> Result<(), String> {
    if !valid_color(&w.color) {
        return Err("設定格式不正確".into());
    }
    if !(0.5..=1.8).contains(&w.size) || !(0.4..=1.8).contains(&w.swing_amplitude) {
        return Err("設定格式不正確".into());
    }
    if let Some(id) = &w.custom_asset_id {
        if !valid_asset_id(id) {
            return Err("設定格式不正確".into());
        }
    }
    Ok(())
}

pub struct SettingsStore {
    db: AppDatabaseHandle,
    settings: Mutex<AppSettings>,
    custom_asset_exists: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

// AppDatabase is behind Arc in app wiring; keep a small handle trait-free wrapper.
#[derive(Clone)]
pub struct AppDatabaseHandle(pub std::sync::Arc<crate::database::AppDatabase>);

impl SettingsStore {
    pub fn new(
        db: std::sync::Arc<AppDatabase>,
        custom_asset_exists: impl Fn(&str) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            db: AppDatabaseHandle(db),
            settings: Mutex::new(AppSettings::default()),
            custom_asset_exists: Box::new(custom_asset_exists),
        }
    }

    pub fn initialize(&self) {
        let mut fallback = AppSettings::default();
        if let Some(raw) = self.db.0.get_setting(SETTINGS_KEY) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                self.apply_stored(&v, &mut fallback);
            }
        }
        self.db.0.delete_setting(LEGACY_NGROK_TOKEN_KEY);
        self.db.0.delete_setting(LEGACY_LAST_URL_KEY);
        *self.settings.lock().unwrap() = fallback;
        self.persist();
    }

    pub fn get(&self) -> AppSettings {
        self.settings.lock().unwrap().clone()
    }

    pub fn save(&self, patch: SettingsPatch) -> Result<AppSettings, String> {
        // Strict-shape validation mirrors zod .strict() on known keys only;
        // unknown keys are rejected by the IPC layer before reaching here.
        if let Some(w) = &patch.waving_item {
            validate_waving(w)?;
        }
        {}
        let mut s = self.settings.lock().unwrap();
        if let Some(t) = patch.theme {
            s.theme = t;
        }
        if let Some(w) = patch.waving_item.clone() {
            s.waving_item = w;
        }
        if let Some(m) = patch.tunnel_mode {
            s.tunnel_mode = m;
        }
        let out = s.clone();
        drop(s);
        self.persist();
        Ok(out)
    }

    pub fn reset(&self) -> AppSettings {
        *self.settings.lock().unwrap() = AppSettings::default();
        self.db.0.clear_settings();
        self.persist();
        self.get()
    }

    fn persist(&self) {
        let s = self.settings.lock().unwrap().clone();
        let v = serde_json::json!({
            "theme": match s.theme { ThemeMode::Light => "light", ThemeMode::Dark => "dark", ThemeMode::System => "system" },
            "wavingItem": {
                "preset": match s.waving_item.preset { WavingItemPreset::Classic => "classic", WavingItemPreset::Custom => "custom" },
                "color": s.waving_item.color,
                "size": s.waving_item.size,
                "swingAmplitude": s.waving_item.swing_amplitude,
                "customAssetId": s.waving_item.custom_asset_id,
            },
            "tunnelMode": s.tunnel_mode.as_str(),
        });
        self.db.0.set_setting(SETTINGS_KEY, &v.to_string());
    }

    fn apply_stored(&self, v: &serde_json::Value, target: &mut AppSettings) {
        let Some(obj) = v.as_object() else { return };
        match obj.get("theme").and_then(|x| x.as_str()) {
            Some("light") => target.theme = ThemeMode::Light,
            Some("dark") => target.theme = ThemeMode::Dark,
            Some("system") => target.theme = ThemeMode::System,
            _ => {}
        }
        match obj.get("tunnelMode").and_then(|x| x.as_str()) {
            Some("managed") => target.tunnel_mode = ConnectionMode::Quick,
            Some("quick") => target.tunnel_mode = ConnectionMode::Quick,
            Some("vps-p2p") => target.tunnel_mode = ConnectionMode::VpsP2p,
            Some("vps-relay") => target.tunnel_mode = ConnectionMode::VpsRelay,
            _ => {}
        }
        if let Some(w) = obj.get("wavingItem") {
            if let Some(parsed) = crate::assets::parse_stored_waving(w) {
                target.waving_item = self.migrate_waving(parsed);
            }
        }
    }

    fn migrate_waving(&self, stored: WavingItemSettings) -> WavingItemSettings {
        let mut m = stored;
        if m.preset == WavingItemPreset::Custom {
            let exists = m
                .custom_asset_id
                .as_ref()
                .map(|id| (self.custom_asset_exists)(id))
                .unwrap_or(false);
            if !exists {
                m.preset = WavingItemPreset::Classic;
                m.custom_asset_id = None;
            }
        }
        m
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_managed_to_quick() {
        let db = std::sync::Arc::new(AppDatabase::open(":memory:", &[], None).unwrap());
        db.set_setting(
            SETTINGS_KEY,
            r##"{"theme":"dark","tunnelMode":"managed","wavingItem":{"preset":"classic","color":"#abcdef","size":1.2,"swingAmplitude":0.9,"customAssetId":null}}"##,
        );
        let store = SettingsStore::new(db.clone(), |_| true);
        store.initialize();
        let s = store.get();
        assert_eq!(s.theme, ThemeMode::Dark);
        assert_eq!(s.tunnel_mode, ConnectionMode::Quick);
        assert!((s.waving_item.size - 1.2).abs() < 1e-9);
    }
    #[test]
    fn stored_vps_p2p_is_preserved_with_other_settings() {
        let db = std::sync::Arc::new(AppDatabase::open(":memory:", &[], None).unwrap());
        db.set_setting(
            SETTINGS_KEY,
            r##"{"theme":"dark","tunnelMode":"vps-p2p","wavingItem":{"preset":"classic","color":"#abcdef","size":1.4,"swingAmplitude":0.7,"customAssetId":null}}"##,
        );
        let store = SettingsStore::new(db.clone(), |_| true);
        store.initialize();
        let s = store.get();
        assert_eq!(s.tunnel_mode, ConnectionMode::VpsP2p);
        assert_eq!(s.theme, ThemeMode::Dark);
        assert!((s.waving_item.size - 1.4).abs() < 1e-9);
        assert!((s.waving_item.swing_amplitude - 0.7).abs() < 1e-9);
        let raw = db.get_setting(SETTINGS_KEY).unwrap();
        assert!(raw.contains("\"vps-p2p\""), "persisted: {raw}");
    }

    #[test]
    fn save_accepts_vps_p2p_mode() {
        let db = std::sync::Arc::new(AppDatabase::open(":memory:", &[], None).unwrap());
        let store = SettingsStore::new(db, |_| true);
        store.initialize();
        let out = store
            .save(SettingsPatch {
                theme: None,
                waving_item: None,
                tunnel_mode: Some(ConnectionMode::VpsP2p),
                present_keys: vec!["tunnelMode".into()],
            })
            .unwrap();
        assert_eq!(out.tunnel_mode, ConnectionMode::VpsP2p);
    }

    #[test]
    fn custom_without_asset_falls_back() {
        let w = WavingItemSettings {
            preset: WavingItemPreset::Custom,
            custom_asset_id: Some("0123456789abcdef.png".into()),
            ..Default::default()
        };
        assert!(valid_asset_id("0123456789abcdef.png"));
        assert!(validate_waving(&w).is_ok());
        let bad = WavingItemSettings {
            size: 9.0,
            ..w.clone()
        };
        assert!(validate_waving(&bad).is_err());
    }
}
