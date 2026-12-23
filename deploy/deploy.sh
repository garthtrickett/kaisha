#!/usr/bin/env bash
# Puts the latest pushed version live: fetch, build, restart, check.
set -euo pipefail
home=~/.local/share/kaisha
app=$home/app
units=~/.config/systemd/user

mkdir -p "$home/data" "$units"
chmod 700 "$home"
[ -d "$app/.git" ] || git clone -q https://github.com/garthtrickett/kaisha.git "$app"
git -C "$app" fetch -q origin main
git -C "$app" checkout -q --detach origin/main
cd "$app"
npm ci --no-audit --no-fund --loglevel=error
npm run build --silent

cp deploy/kaisha.service deploy/kaisha-backup.service deploy/kaisha-backup.timer "$units/"
systemctl --user daemon-reload
systemctl --user enable -q kaisha.service kaisha-backup.timer
systemctl --user restart kaisha.service kaisha-backup.timer

for _ in $(seq 30); do
  if curl -fs http://127.0.0.1:8787/api/health >/dev/null; then
    echo "Live: $(git log -1 --format='%h %s')"
    exit 0
  fi
  sleep 0.5
done
echo "Kaisha didn't start. See: journalctl --user -u kaisha" >&2
exit 1
