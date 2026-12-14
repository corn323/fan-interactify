//! Join-token generation and constant-time validation.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use std::sync::Mutex;
use subtle::ConstantTimeEq;

pub struct SessionToken {
    token: Mutex<Option<String>>,
}

impl Default for SessionToken {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionToken {
    pub fn new() -> Self {
        Self {
            token: Mutex::new(None),
        }
    }
    pub fn rotate(&self) -> String {
        let mut b = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut b);
        let t = URL_SAFE_NO_PAD.encode(b);
        *self.token.lock().unwrap() = Some(t.clone());
        t
    }
    pub fn current(&self) -> Option<String> {
        self.token.lock().unwrap().clone()
    }
    pub fn adopt(&self, token: &str) {
        *self.token.lock().unwrap() = if token.is_empty() {
            None
        } else {
            Some(token.to_string())
        };
    }
    pub fn invalidate(&self) {
        *self.token.lock().unwrap() = None;
    }
    pub fn is_valid(&self, candidate: Option<&str>) -> bool {
        let cur = self.token.lock().unwrap();
        let (Some(expected), Some(received)) = (cur.as_ref(), candidate) else {
            return false;
        };
        if expected.len() != received.len() || received.is_empty() {
            return false;
        }
        expected.as_bytes().ct_eq(received.as_bytes()).into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rotate_and_validate() {
        let t = SessionToken::new();
        let v = t.rotate();
        assert_eq!(v.len(), 43);
        assert!(t.is_valid(Some(&v)));
        assert!(!t.is_valid(Some("nope")));
        assert!(!t.is_valid(None));
        t.invalidate();
        assert!(!t.is_valid(Some(&v)));
    }
}
