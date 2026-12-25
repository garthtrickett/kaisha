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
# Installing takes most of the time, and the packages rarely change. The copy is made
# last, so an install that was cut short is done again.
installed=node_modules/.installed-lock.json
if ! cmp -s package-lock.json "$installed"; then
  npm ci --no-audit --no-fund --loglevel=error
  cp package-lock.json "$installed"
fi
npm run build --silent
# Quick unless it changed. Without it Kaisha still runs, and files stay as they were uploaded.
docker build -q -t kaisha-media deploy/media >/dev/null || echo "Couldn't build the media tools, so the old ones stay."

cp deploy/kaisha.service deploy/kaisha-backup.service deploy/kaisha-backup.timer "$units/"
systemctl --user daemon-reload
systemctl --user enable -q kaisha.service kaisha-backup.timer
systemctl --user restart kaisha.service kaisha-backup.timer

# Calls are optional too. LiveKit only restarts when its setup changed, as that cuts off whoever is talking.
if [ -f ~/.config/kaisha/livekit.env ]; then
  if ! cmp -s deploy/livekit.yaml "$home/livekit.yaml" || ! cmp -s deploy/kaisha-livekit.service "$units/kaisha-livekit.service"; then
    cp deploy/livekit.yaml "$home/"
    cp deploy/kaisha-livekit.service "$units/"
    systemctl --user daemon-reload
    systemctl --user enable -q kaisha-livekit.service
    systemctl --user restart kaisha-livekit.service
  fi
fi

# The agent on duty is optional: it runs once its settings exist.
if [ -f ~/.config/kaisha/agent/env ]; then
  cp deploy/kaisha-agent.service "$units/"
  systemctl --user daemon-reload
  systemctl --user enable -q kaisha-agent.service
  systemctl --user restart kaisha-agent.service
fi

for _ in $(seq 30); do
  if curl -fs http://127.0.0.1:8787/api/health >/dev/null; then
    echo "Live: $(git log -1 --format='%h %s')"
    # Kaisha shows what has landed but isn't live, so it has to hear what is. The key goes
    # through a file descriptor to keep it out of the list of running programs.
    if [ -f ~/.config/kaisha/agent-key ]; then
      repo=$(git remote get-url origin | sed -E 's#.*github\.com[:/]##; s#\.git$##')
      curl -fsS -o /dev/null -m 20 -H @<(echo "Authorization: Bearer $(cat ~/.config/kaisha/agent-key)") -H 'content-type: application/json' \
        -d "{\"repo\":\"$repo\",\"commit\":\"$(git rev-parse HEAD)\"}" http://127.0.0.1:8787/api/github/live ||
        echo "It's live, but Kaisha couldn't be told so."
    fi
    exit 0
  fi
  sleep 0.5
done
echo "Kaisha didn't start. See: journalctl --user -u kaisha" >&2
exit 1
