//! Waving-item image validation (header parsers mirror `imageValidation.ts`)
//! and the asset store (mirror of `wavingItemStore.ts`).
use base64::{engine::general_purpose::STANDARD, Engine as _};
use fi_protocol::{DisplayPayload, WavingItemPreset, WavingItemSettings};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

pub const MAX_WAVING_ITEM_BYTES: usize = 3 * 1024 * 1024;
pub const MIN_WAVING_ITEM_DIMENSION: u32 = 16;
pub const MAX_WAVING_ITEM_DIMENSION: u32 = 4096;

#[derive(Debug, Clone, PartialEq)]
pub struct ImageInfo {
    pub kind: &'static str, // "png" | "webp"
    pub width: u32,
    pub height: u32,
}

fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 33 {
        return None;
    }
    if &b[0..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    if &b[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
    let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
    Some((w, h))
}

fn webp_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 30 {
        return None;
    }
    if &b[0..4] != b"RIFF" || &b[8..12] != b"WEBP" {
        return None;
    }
    let chunk = &b[12..16];
    if chunk == b"VP8X" {
        let w = 1 + u32::from_le_bytes([b[24], b[25], b[26], 0]);
        let h = 1 + u32::from_le_bytes([b[27], b[28], b[29], 0]);
        Some((w, h))
    } else if chunk == b"VP8L" {
        if b[20] != 0x2f {
            return None;
        }
        let bits = u32::from_le_bytes([b[21], b[22], b[23], b[24]]);
        Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
    } else if chunk == b"VP8 " {
        if !(b[23] == 0x9d && b[24] == 0x01 && b[25] == 0x2a) {
            return None;
        }
        let w = u16::from_le_bytes([b[26], b[27]]) as u32 & 0x3fff;
        let h = u16::from_le_bytes([b[28], b[29]]) as u32 & 0x3fff;
        Some((w, h))
    } else {
        None
    }
}

pub fn validate_image(bytes: &[u8]) -> Result<ImageInfo, String> {
    if bytes.is_empty() {
        return Err("圖片檔案是空的，請重新選擇。".into());
    }
    if bytes.len() > MAX_WAVING_ITEM_BYTES {
        return Err("圖片不可超過 3 MB。".into());
    }
    let (kind, size) = if let Some(s) = png_size(bytes) {
        ("png", s)
    } else if let Some(s) = webp_size(bytes) {
        ("webp", s)
    } else if bytes.starts_with(b"\x89PNG") || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF") {
        return Err("圖片內容損壞或不完整，請重新選擇。".into());
    } else {
        return Err("只支援 PNG 或 WebP 圖片。".into());
    };
    let (w, h) = size;
    if w < MIN_WAVING_ITEM_DIMENSION
        || h < MIN_WAVING_ITEM_DIMENSION
        || w > MAX_WAVING_ITEM_DIMENSION
        || h > MAX_WAVING_ITEM_DIMENSION
    {
        return Err("圖片尺寸需在 16 到 4096 像素之間。".into());
    }
    Ok(ImageInfo {
        kind,
        width: w,
        height: h,
    })
}

/// Lenient stored-waving parse (mirror of `storedWavingItemSchema` + defaults).
pub fn parse_stored_waving(v: &serde_json::Value) -> Option<WavingItemSettings> {
    let obj = v.as_object()?;
    let d = WavingItemSettings::default();
    let color = obj
        .get("color")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    if let Some(c) = &color {
        if !(c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|ch| ch.is_ascii_hexdigit()))
        {
            return None;
        }
    }
    Some(WavingItemSettings {
        preset: if obj.get("preset").and_then(|x| x.as_str()) == Some("custom") {
            WavingItemPreset::Custom
        } else {
            WavingItemPreset::Classic
        },
        color: color.unwrap_or(d.color),
        size: clamp_opt(obj.get("size").and_then(|x| x.as_f64()), 0.5, 1.8, d.size),
        swing_amplitude: clamp_opt(
            obj.get("swingAmplitude").and_then(|x| x.as_f64()),
            0.4,
            1.8,
            d.swing_amplitude,
        ),
        custom_asset_id: obj.get("customAssetId").and_then(|x| {
            if x.is_null() {
                None
            } else {
                x.as_str().map(|s| s.to_string())
            }
        }),
    })
}

fn clamp_opt(v: Option<f64>, lo: f64, hi: f64, fb: f64) -> f64 {
    match v {
        Some(n) if n.is_finite() => n.clamp(lo, hi),
        _ => fb,
    }
}

#[derive(Clone)]
pub struct WavingItemStore {
    public_dir: PathBuf,
    assets_dir: PathBuf,
    version: Arc<AtomicU64>,
    listeners: Arc<Mutex<Vec<mpsc::Sender<DisplayPayload>>>>,
    get_settings: Arc<dyn Fn() -> WavingItemSettings + Send + Sync>,
}

impl WavingItemStore {
    pub fn new(
        public_dir: PathBuf,
        assets_dir: PathBuf,
        get_settings: impl Fn() -> WavingItemSettings + Send + Sync + 'static,
    ) -> Self {
        Self {
            public_dir,
            assets_dir,
            version: Arc::new(AtomicU64::new(1)),
            listeners: Arc::new(Mutex::new(Vec::new())),
            get_settings: Arc::new(get_settings),
        }
    }

    pub fn snapshot(&self) -> DisplayPayload {
        let s = (self.get_settings)();
        DisplayPayload {
            preset: s.preset,
            color: s.color,
            size: s.size,
            swing_amplitude: s.swing_amplitude,
            image_url: format!(
                "/assets/waving-item?v={}",
                self.version.load(Ordering::SeqCst)
            ),
            version: self.version.load(Ordering::SeqCst),
        }
    }

    pub fn subscribe(&self) -> mpsc::Receiver<DisplayPayload> {
        let (tx, rx) = mpsc::channel(16);
        self.listeners.lock().unwrap().push(tx);
        rx
    }

    pub fn notify_changed(&self) {
        self.version.fetch_add(1, Ordering::SeqCst);
        let snap = self.snapshot();
        let subs = self.listeners.lock().unwrap().clone();
        for tx in subs {
            let _ = tx.try_send(snap.clone());
        }
    }

    fn classic_file(&self) -> PathBuf {
        self.public_dir.join("lightStick.png")
    }

    pub fn resolve_current_path(&self) -> (PathBuf, &'static str) {
        let s = (self.get_settings)();
        if s.preset == WavingItemPreset::Custom {
            if let Some(id) = &s.custom_asset_id {
                if let Some(p) = self.custom_path(id) {
                    let ct = if id.ends_with(".webp") {
                        "image/webp"
                    } else {
                        "image/png"
                    };
                    return (p, ct);
                }
            }
        }
        (self.classic_file(), "image/png")
    }

    pub fn read_current(&self) -> Option<(Vec<u8>, String)> {
        let (p, ct) = self.resolve_current_path();
        std::fs::read(&p).ok().map(|b| (b, ct.to_string()))
    }

    pub fn read_renderer_asset_data_url(&self) -> Option<String> {
        let (bytes, ct) = self.read_current()?;
        Some(format!("data:{ct};base64,{}", STANDARD.encode(bytes)))
    }

    pub fn custom_path(&self, id: &str) -> Option<PathBuf> {
        if !valid_custom_asset_id(id) {
            return None;
        }
        let p = self.assets_dir.join(id);
        // Parent must equal assets_dir (no traversal).
        if p.parent() != Some(self.assets_dir.as_path()) {
            return None;
        }
        if p.is_file() {
            Some(p)
        } else {
            None
        }
    }

    pub fn write_custom_image(&self, bytes: &[u8]) -> Result<String, String> {
        let info = validate_image(bytes)?;
        std::fs::create_dir_all(&self.assets_dir).map_err(|e| e.to_string())?;
        let id = format!(
            "{}.{}",
            crate::live_state::uuid_v4().replace('-', ""),
            info.kind
        );
        let path = self.assets_dir.join(&id);
        std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn prune_unused(&self, keep: Option<&str>) -> usize {
        let Ok(entries) = std::fs::read_dir(&self.assets_dir) else {
            return 0;
        };
        let mut removed = 0;
        for e in entriesflatten(entries) {
            let name = e.file_name().to_string_lossy().to_string();
            if !valid_custom_asset_id(&name) || Some(name.as_str()) == keep {
                continue;
            }
            if std::fs::remove_file(e.path()).is_ok() {
                removed += 1;
            }
        }
        removed
    }
}

fn entriesflatten(rd: std::fs::ReadDir) -> Vec<std::fs::DirEntry> {
    rd.flatten().collect()
}

pub fn valid_custom_asset_id(id: &str) -> bool {
    let Some((hex, ext)) = id.rsplit_once('.') else {
        return false;
    };
    (16..=64).contains(&hex.len())
        && hex
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        && (ext == "png" || ext == "webp")
}

pub fn asset_content_type(id: &str) -> &'static str {
    if id.ends_with(".webp") {
        "image/webp"
    } else {
        "image/png"
    }
}

pub fn classic_file_in(dir: &Path) -> PathBuf {
    dir.join("lightStick.png")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn png_header_dims() {
        let mut b = vec![0u8; 33];
        b[0..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        b[12..16].copy_from_slice(b"IHDR");
        b[16..20].copy_from_slice(&100u32.to_be_bytes());
        b[20..24].copy_from_slice(&50u32.to_be_bytes());
        let info = validate_image(&b).unwrap();
        assert_eq!((info.width, info.height), (100, 50));
        assert!(validate_image(b"").is_err());
        assert!(validate_image(b"hello world hello").is_err());
    }
}
