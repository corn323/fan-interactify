#!/usr/bin/env bash
# Refresh the official Cloudflare IP ranges into a local allowlist.
#
# Sources (official, fetched fresh on every run — never hard-code a
# snapshot as the source of truth):
#   https://www.cloudflare.com/ips-v4
#   https://www.cloudflare.com/ips-v6
#
# Safety: both lists are downloaded to temp files and fully validated
# (every line a parseable CIDR of the right family, sane minimum
# counts) BEFORE anything is replaced. On any failure the existing
# files are left untouched and the script exits non-zero. Replaced
# files keep a .prev copy for manual rollback.
#
# Usage (on the VPS, as root):
#   sudo bash update-cloudflare-ranges.sh [DEST_DIR]
# Default DEST_DIR: /etc/fan-interactify/cloudflare
set -euo pipefail

DEST_DIR="${1:-/etc/fan-interactify/cloudflare}"
V4_URL="https://www.cloudflare.com/ips-v4"
V6_URL="https://www.cloudflare.com/ips-v6"
V4_MIN=5
V6_MIN=3

command -v curl >/dev/null || { echo "curl required" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 required" >&2; exit 1; }
mkdir -p "$DEST_DIR"

validate() { # $1=file $2=family(4|6) $3=min_count
  python3 - "$1" "$2" "$3" <<'PY'
import ipaddress, sys
path, fam, min_count = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
lines = [l.strip() for l in open(path) if l.strip()]
if len(lines) < min_count:
    sys.exit(f"too few ranges: {len(lines)} < {min_count}")
for line in lines:
    try:
        net = ipaddress.ip_network(line, strict=False)
    except ValueError:
        sys.exit(f"invalid CIDR: {line!r}")
    if net.version != fam:
        sys.exit(f"wrong family ({line!r} is v{net.version}, wanted v{fam})")
print(f"ok: {len(lines)} v{fam} CIDRs")
PY
}

tmp4="$(mktemp)"
tmp6="$(mktemp)"
trap 'rm -f "$tmp4" "$tmp6"' EXIT

echo "downloading $V4_URL"
curl -fsSL --max-time 30 "$V4_URL" -o "$tmp4"
echo "downloading $V6_URL"
curl -fsSL --max-time 30 "$V6_URL" -o "$tmp6"

echo "validating v4:"; validate "$tmp4" 4 "$V4_MIN"
echo "validating v6:"; validate "$tmp6" 6 "$V6_MIN"

# Both lists valid: only now replace, keeping .prev of the old files.
for pair in "$tmp4 ips-v4.txt" "$tmp6 ips-v6.txt"; do
  # shellcheck disable=SC2086
  set -- $pair
  src="$1"; name="$2"
  if [ -f "$DEST_DIR/$name" ]; then
    cp -a "$DEST_DIR/$name" "$DEST_DIR/$name.prev"
  fi
  install -m 0644 "$src" "$DEST_DIR/$name"
  echo "installed $DEST_DIR/$name ($(wc -l < "$DEST_DIR/$name") lines)"
done
echo "Cloudflare ranges refreshed in $DEST_DIR"
