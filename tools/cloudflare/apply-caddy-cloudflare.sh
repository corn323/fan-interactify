#!/usr/bin/env bash
# Apply the Cloudflare-aware Caddy reverse-proxy shape (Stage A).
#
# Why this shape: the VPS images ship Caddy 2.6.2, whose Caddyfile
# adapter has NO trusted_proxies / client_ip_headers support (verified
# 2026-12-14: "unrecognized servers option 'trusted_proxies'"). The
# equivalent, empirically verified on 2.6.2:
#   - TCP peer inside the official Cloudflare ranges (@cf remote_ip)
#     AND a single syntactically valid CF-Connecting-IP (@cfValid):
#       X-Forwarded-For := CF-Connecting-IP  (set by Cloudflare itself
#       on every proxied request; a client cannot pre-set it through
#       Cloudflare, and direct-to-origin clients are not in @cf)
#   - TCP peer inside the Cloudflare ranges WITHOUT a single valid
#     CF-Connecting-IP (missing / empty / garbage / comma-list /
#     duplicate headers): rejected with 400 at Caddy. Such a request
#     must never reach the relay, where it would otherwise collapse
#     into the shared loopback rate-limit bucket. Validation uses
#     vars_regexp over the {http.request.header.CF-Connecting-IP}
#     placeholder — Caddy joins duplicate header values with commas
#     in that placeholder, and the anchored single-IP RE2 rejects the
#     joined form, so duplicate headers are rejected too (verified
#     empirically on Caddy 2.6.2 with the full peer/header matrix).
#   - any other peer:
#       X-Forwarded-For := {remote_host}     (the real TCP peer)
#       CF-Connecting-IP / X-Real-IP stripped before upstream
# The relay then applies its existing rule (trust XFF only from a
# loopback peer when RELAY_TRUST_PROXY=true, rightmost entry wins),
# so per-IP rate limits see the true client in both gray-cloud
# (direct) and orange-cloud (proxied) operation. This is safe to
# apply BEFORE orange cloud is enabled (Stage A); it changes nothing
# about who can connect.
#
# Safety properties:
#   - Timestamped backup of the current Caddyfile before any change.
#   - Refuses to rewrite a Caddyfile containing directives outside the
#     known-simple shape this script generates (manual merge instead).
#   - caddy validate runs BEFORE install and again on the installed
#     file; reload failure or post-reload health failure restores the
#     backup and reloads again.
#   - The relay process itself is never touched.
#
# Usage (on each VPS, as root):
#   sudo bash apply-caddy-cloudflare.sh <domain> [upstream] [caddyfile]
#     domain    e.g. relay.corn323.com
#     upstream  default 127.0.0.1:8787
#     caddyfile default /etc/caddy/Caddyfile
set -euo pipefail

DOMAIN="${1:?usage: apply-caddy-cloudflare.sh <domain> [upstream] [caddyfile]}"
UPSTREAM="${2:-127.0.0.1:8787}"
CADDYFILE="${3:-/etc/caddy/Caddyfile}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST_DIR="/etc/fan-interactify/cloudflare"

command -v caddy >/dev/null || { echo "caddy not found" >&2; exit 1; }
[ -f "$CADDYFILE" ] || { echo "Caddyfile not found: $CADDYFILE" >&2; exit 1; }

# Refresh official ranges first (validates before replacing anything).
bash "$SCRIPT_DIR/update-cloudflare-ranges.sh" "$DEST_DIR"
V4_RANGES="$(tr '\n' ' ' < "$DEST_DIR/ips-v4.txt")"
V6_RANGES="$(tr '\n' ' ' < "$DEST_DIR/ips-v6.txt")"
# Caddyfile directives end at newline: the matcher list must be one
# line, and the two files joined with an explicit space (neither file
# is guaranteed a trailing newline).
CF_RANGES="$V4_RANGES $V6_RANGES"

# Anchored single-IP RE2 for CF-Connecting-IP (strict IPv4 octets with
# no leading zeros — matching what Go's IP parser accepts — plus full
# and compressed IPv6, optionally with an embedded IPv4 tail; zone ids
# and brackets are rejected, as Cloudflare never sends them). Dots are
# written [.] so the pattern needs no backslash escapes inside the
# quoted Caddyfile token. Validated on Caddy 2.6.2 against the
# peer/header matrix (valid v4/v6/mapped pass; missing, empty,
# garbage, comma-list, duplicate headers, ":::",
# leading-zero IPv4 all 400 before upstream).
CF_IP_RE='^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|:(?::[0-9a-fA-F]{1,4}){1,7}|::|(?:[0-9a-fA-F]{1,4}:){6}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|::(?:[0-9a-fA-F]{1,4}:){0,5}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|(?:[0-9a-fA-F]{1,4}:){1,5}:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|(?:[0-9a-fA-F]{1,4}:){1,4}:(?:[0-9a-fA-F]{1,4}:)(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|(?:[0-9a-fA-F]{1,4}:){1,3}:(?:[0-9a-fA-F]{1,4}:){1,2}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|(?:[0-9a-fA-F]{1,4}:){1,2}:(?:[0-9a-fA-F]{1,4}:){1,3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3}|(?:[0-9a-fA-F]{1,4}:){1}:(?:[0-9a-fA-F]{1,4}:){1,4}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])(?:[.](?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])){3})$'

# Refuse unexpected shapes: anything beyond the generated template's
# vocabulary needs a manual merge, not a blind rewrite. Files this
# script generated previously (legacy Stage A without @cfValid, or the
# current shape containing it) are recognised by their @cf matcher and
# may be regenerated in place; handle/respond blocks are part of the
# generated shape, other advanced directives are not.
if grep -Eq '^[[:space:]]*(route|file_server|tls|log|bind|invoke)[[:space:]]' "$CADDYFILE"; then
  echo "ERROR: $CADDYFILE contains directives outside the expected simple shape." >&2
  echo "Merge the @cf handle blocks from docs/cloudflare-proxy-deployment.md manually." >&2
  exit 3
fi
if grep -Eq '^[[:space:]]*(handle|respond)[[:space:]]' "$CADDYFILE" && ! grep -q '@cf remote_ip' "$CADDYFILE"; then
  echo "ERROR: $CADDYFILE contains directives outside the expected simple shape." >&2
  echo "Merge the @cf handle blocks from docs/cloudflare-proxy-deployment.md manually." >&2
  exit 3
fi

EMAIL="$(grep -E '^[[:space:]]*email[[:space:]]+' "$CADDYFILE" | head -1 | awk '{print $2}' || true)"
[ -n "$EMAIL" ] || EMAIL="contact@corn323.com"

STAMP="$(date +%Y%m%d%H%M%S)"
BACKUP="${CADDYFILE}.bak-${STAMP}"
cp -a "$CADDYFILE" "$BACKUP"
echo "backup: $BACKUP"

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
{
  printf '{\n\temail %s\n}\n\n' "$EMAIL"
  printf '%s {\n' "$DOMAIN"
  printf '\tencode gzip\n\n'
  printf '\t@cf remote_ip %s\n\n' "$CF_RANGES"
  printf '\t@cfValid {\n'
  printf '\t\tremote_ip %s\n' "$CF_RANGES"
  printf '\t\tvars_regexp {http.request.header.CF-Connecting-IP} "%s"\n' "$CF_IP_RE"
  printf '\t}\n\n'
  printf '\thandle @cfValid {\n'
  printf '\t\treverse_proxy %s {\n' "$UPSTREAM"
  printf '\t\t\theader_up X-Forwarded-For {http.request.header.CF-Connecting-IP}\n'
  printf '\t\t\theader_up CF-Connecting-IP ""\n'
  printf '\t\t\theader_up X-Real-IP ""\n'
  printf '\t\t}\n\t}\n\n'
  # Cloudflare-range peer without a single valid CF-Connecting-IP:
  # reject at Caddy; never proxy as the shared loopback bucket.
  printf '\thandle @cf {\n'
  printf '\t\trespond "Bad Request" 400\n'
  printf '\t}\n\n'
  printf '\thandle {\n'
  printf '\t\treverse_proxy %s {\n' "$UPSTREAM"
  printf '\t\t\theader_up X-Forwarded-For {remote_host}\n'
  printf '\t\t\theader_up CF-Connecting-IP ""\n'
  printf '\t\t\theader_up X-Real-IP ""\n'
  printf '\t\t}\n\t}\n'
  printf '}\n'
} > "$TMP"

echo "validating candidate config..."
caddy validate --config "$TMP" --adapter caddyfile >/dev/null

rollback() {
  echo "rolling back to $BACKUP" >&2
  install -m 0644 "$BACKUP" "$CADDYFILE"
  systemctl reload caddy || true
}

install -m 0644 "$TMP" "$CADDYFILE"
if ! caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null; then
  echo "ERROR: installed config failed validation" >&2
  rollback
  exit 1
fi

if ! systemctl reload caddy; then
  echo "ERROR: caddy reload failed" >&2
  rollback
  exit 1
fi

# Verify: upstream direct health, then the public vhost via SNI
# (still gray-cloud Stage A: DNS points straight here).
sleep 1
if ! curl -fsS --max-time 10 "http://${UPSTREAM}/health" >/dev/null; then
  echo "ERROR: upstream health check failed after reload" >&2
  rollback
  exit 1
fi
if ! curl -fsS --max-time 15 --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/health" >/dev/null; then
  echo "ERROR: public vhost health check failed after reload" >&2
  rollback
  exit 1
fi

echo "OK: $DOMAIN now proxies via @cf-aware handles (backup: $BACKUP)"
