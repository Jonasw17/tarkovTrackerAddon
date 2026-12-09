#!/usr/bin/env sh
# Writes an nginx snippet that trusts Cloudflare's IP ranges and takes the visitor's
# IP from the CF-Connecting-IP header. Cloudflare rarely changes these ranges, but
# re-running this now and then (or from a monthly cron job) keeps it current.
#   sudo sh deploy/nginx/cloudflare-realip.sh
#   sudo nginx -t && sudo systemctl reload nginx
# Pass "-" to print it instead (e.g. to paste into Nginx Proxy Manager's Advanced tab):
#   sh deploy/nginx/cloudflare-realip.sh -
set -eu
out=${1:-/etc/nginx/snippets/cloudflare-realip.conf}
tmp=$(mktemp)
{
  echo "# Cloudflare IP ranges, generated $(date -u +%F) by cloudflare-realip.sh"
  for v in 4 6; do
    curl -fsS "https://www.cloudflare.com/ips-v$v" | tr -d '\r' | grep -E '^[0-9a-fA-F:.]+/[0-9]+$' | sed 's/^/set_real_ip_from /; s/$/;/'
  done
  echo "real_ip_header CF-Connecting-IP;"
} > "$tmp"
if ! grep -q set_real_ip_from "$tmp"; then echo "Could not download the Cloudflare IP lists." >&2; rm -f "$tmp"; exit 1; fi
if [ "$out" = "-" ]; then cat "$tmp"; rm -f "$tmp"; exit 0; fi
mkdir -p "$(dirname "$out")"
mv "$tmp" "$out"
chmod 644 "$out"
echo "Wrote $out. Now run: sudo nginx -t && sudo systemctl reload nginx"
