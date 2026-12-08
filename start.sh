#!/usr/bin/env sh
# Run in the foreground (for testing). For running it permanently, use the systemd service in deploy/.
cd "$(dirname "$0")"
if [ -f .env ]; then set -a; . ./.env; set +a; fi
exec node server.js "$@"
