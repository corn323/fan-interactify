//! Token hashing and connect-credential MAC.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use rand::RngCore;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub fn random_token(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn random_secret_bytes(bytes: usize) -> Vec<u8> {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    buf
}

pub fn hash_token(token: &str) -> String {
    let mut h = Sha256::new();
    h.update(token.as_bytes());
    hex(&h.finalize())
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn token_matches(expected_hash_hex: &str, presented: Option<&str>) -> bool {
    let Some(p) = presented else { return false };
    let received = hash_token(p);
    received
        .as_bytes()
        .ct_eq(expected_hash_hex.as_bytes())
        .into()
}

pub fn safe_equal(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

pub fn client_id() -> String {
    hex(&random_secret_bytes(12))
}

fn to_base36(mut n: u64) -> String {
    if n == 0 {
        return "0".into();
    }
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut s = Vec::new();
    while n > 0 {
        s.push(digits[(n % 36) as usize]);
        n /= 36;
    }
    s.reverse();
    String::from_utf8(s).unwrap_or_default()
}

fn from_base36(s: &str) -> Option<u64> {
    u64::from_str_radix(s, 36).ok()
}

pub fn credential_mac(secret: &[u8], session_id: &str, cid: &str, expires_at: u64) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("hmac key");
    mac.update(format!("{session_id}\n{cid}\n{expires_at}").as_bytes());
    hex(&mac.finalize().into_bytes())
}

pub fn issue_credential(
    secret: &[u8],
    session_id: &str,
    ttl_ms: u64,
    now_ms: u64,
) -> (String, String, u64) {
    issue_credential_for(secret, session_id, &client_id(), ttl_ms, now_ms)
}

/// Issue a credential for a caller-supplied client id. Audience clients pass
/// their persisted id on credential refresh so a failover to another node
/// reuses the same identity instead of leaving a ghost entry behind.
pub fn issue_credential_for(
    secret: &[u8],
    session_id: &str,
    cid: &str,
    ttl_ms: u64,
    now_ms: u64,
) -> (String, String, u64) {
    let expires_at = now_ms + ttl_ms;
    let cred = format!(
        "{}.{}",
        to_base36(expires_at),
        credential_mac(secret, session_id, cid, expires_at)
    );
    (cid.to_string(), cred, expires_at)
}

/// Client ids are 12 random bytes hex-encoded (24 lowercase hex chars).
pub fn valid_client_id(cid: &str) -> bool {
    cid.len() == 24
        && cid
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

pub fn validate_credential(
    secret: &[u8],
    session_id: &str,
    cid: Option<&str>,
    credential: Option<&str>,
    now_ms: u64,
) -> bool {
    let (Some(cid), Some(cred)) = (cid, credential) else {
        return false;
    };
    let Some(sep) = cred.find('.') else {
        return false;
    };
    if sep == 0 || sep == cred.len() - 1 {
        return false;
    }
    let Some(expires_at) = from_base36(&cred[..sep]) else {
        return false;
    };
    if expires_at <= now_ms {
        return false;
    }
    let expected = credential_mac(secret, session_id, cid, expires_at);
    expected
        .as_bytes()
        .ct_eq(&cred.as_bytes()[sep + 1..])
        .into()
}

pub fn internal_signature(secret: &str, body: &[u8]) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("hmac key");
    mac.update(body);
    hex(&mac.finalize().into_bytes())
}

pub fn internal_signature_ok(secret: &str, body: &[u8], presented: &str) -> bool {
    if secret.is_empty() {
        return false;
    }
    internal_signature(secret, body)
        .as_bytes()
        .ct_eq(presented.as_bytes())
        .into()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credential_roundtrip() {
        let secret = b"test-secret-32-bytes-long-enough!!";
        let (cid, cred, _exp) = issue_credential(secret, "sess1", 3_600_000, 1_000);
        assert!(validate_credential(
            secret,
            "sess1",
            Some(&cid),
            Some(&cred),
            2_000
        ));
        assert!(!validate_credential(
            secret,
            "sess1",
            Some(&cid),
            Some(&cred),
            9_999_999_999
        ));
        assert!(!validate_credential(
            secret,
            "other",
            Some(&cid),
            Some(&cred),
            2_000
        ));
        assert!(token_matches(&hash_token("abc"), Some("abc")));
        assert!(!token_matches(&hash_token("abc"), Some("abd")));
    }
}
