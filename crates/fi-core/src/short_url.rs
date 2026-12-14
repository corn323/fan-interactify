//! Short-URL generation (manager + validation).
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::Duration;

pub const SHORTENER_ORIGIN: &str = "https://shorten.corn323.com";
pub const SHORTENER_CREATE_ENDPOINT: &str = "https://shorten.corn323.com/api/create";
pub const SHORTENER_TIMEOUT_MS: u64 = 8_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortUrlState {
    pub status: String, // idle|generating|ready|error
    pub url: Option<String>,
    pub target: Option<String>,
    pub error: Option<String>,
}

impl Default for ShortUrlState {
    fn default() -> Self {
        Self {
            status: "idle".into(),
            url: None,
            target: None,
            error: None,
        }
    }
}

pub fn is_shareable_target(value: &str) -> bool {
    match url::Url::parse(value) {
        Ok(u) => u.scheme() == "https" && u.username().is_empty() && u.password().is_none(),
        Err(_) => false,
    }
}

pub fn is_shortener_url(value: &str) -> bool {
    let Ok(u) = url::Url::parse(value) else {
        return false;
    };
    if u.origin().ascii_serialization() != SHORTENER_ORIGIN
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return false;
    }
    let p = u.path();
    p.len() > 1
        && p[1..]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[derive(Debug, Clone)]
pub struct CreatedShortUrl {
    pub id: String,
    pub short_url: String,
}

fn error_message(code: &str) -> String {
    match code {
        "invalid_url" => "短網址服務無法接受此網址，請稍後再試。".into(),
        "invalid_target" => "目前沒有可用的分享網址。".into(),
        "timeout" => "建立短網址逾時，請稍後再試。".into(),
        "network" => "無法連線到短網址服務，請檢查網路後再試。".into(),
        "rate_limited" => "短網址建立次數過多，請稍後再試。".into(),
        "unavailable" => "短網址服務暫時無法使用，請稍後再試。".into(),
        "invalid_response" => "短網址服務回應異常，請稍後再試。".into(),
        _ => "建立短網址失敗，請稍後再試。".into(),
    }
}

pub async fn create_short_url(target: &str) -> Result<CreatedShortUrl, String> {
    if !is_shareable_target(target) {
        return Err(error_message("invalid_target"));
    }
    let http = reqwest::Client::builder()
        .timeout(Duration::from_millis(SHORTENER_TIMEOUT_MS))
        .build()
        .map_err(|_| error_message("network"))?;
    let resp = http
        .post(SHORTENER_CREATE_ENDPOINT)
        .header("accept", "application/json")
        .json(&serde_json::json!({"url": target}))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                error_message("timeout")
            } else {
                error_message("network")
            }
        })?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let payload: Option<serde_json::Value> = serde_json::from_str(&text).ok();
    if !status.is_success() {
        if let Some(p) = &payload {
            if p.get("ok") == Some(&serde_json::json!(false))
                && p.get("error").and_then(|e| e.as_str()) == Some("invalid_url")
            {
                return Err(error_message("invalid_url"));
            }
        }
        let code = match status.as_u16() {
            400 => "invalid_url",
            404 => "invalid_url",
            429 => "rate_limited",
            s if s >= 500 => "unavailable",
            _ => "invalid_response",
        };
        return Err(error_message(code));
    }
    let Some(p) = payload else {
        return Err(error_message("invalid_response"));
    };
    if p.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return Err(error_message("invalid_response"));
    }
    let id = p
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let short = p
        .get("shortUrl")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if id.is_empty() || id.len() > 64 || !is_shortener_url(&short) {
        return Err(error_message("invalid_response"));
    }
    Ok(CreatedShortUrl {
        id,
        short_url: short,
    })
}

pub struct ShortUrlManager {
    state: Mutex<ShortUrlState>,
}

impl Default for ShortUrlManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ShortUrlManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(ShortUrlState::default()),
        }
    }
    pub fn get_state(&self) -> ShortUrlState {
        self.state.lock().unwrap().clone()
    }
    pub fn set_state(&self, s: ShortUrlState) {
        *self.state.lock().unwrap() = s;
    }
    pub async fn ensure(&self, target: Option<String>, force: bool) -> ShortUrlState {
        let Some(target) = target else {
            let s = ShortUrlState {
                status: "idle".into(),
                ..Default::default()
            };
            self.set_state(s.clone());
            return s;
        };
        {
            let cur = self.get_state();
            if !force && cur.status == "ready" && cur.target.as_deref() == Some(&target) {
                return cur;
            }
        }
        self.set_state(ShortUrlState {
            status: "generating".into(),
            target: Some(target.clone()),
            ..Default::default()
        });
        match create_short_url(&target).await {
            Ok(c) => {
                let s = ShortUrlState {
                    status: "ready".into(),
                    url: Some(c.short_url),
                    target: Some(target),
                    error: None,
                };
                self.set_state(s.clone());
                s
            }
            Err(msg) => {
                let s = ShortUrlState {
                    status: "error".into(),
                    url: None,
                    target: Some(target),
                    error: Some(msg),
                };
                self.set_state(s.clone());
                s
            }
        }
    }
    pub fn invalidate(&self) {
        self.set_state(ShortUrlState::default());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn url_validation() {
        assert!(is_shareable_target("https://example.com/?t=x"));
        assert!(!is_shareable_target("http://example.com"));
        assert!(is_shortener_url("https://shorten.corn323.com/abc-1"));
        assert!(!is_shortener_url("https://shorten.corn323.com/a/b"));
        assert!(!is_shortener_url("https://evil.example/abc"));
    }
}
