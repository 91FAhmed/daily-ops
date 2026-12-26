#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"

sed "s|__PROJECT_DIR__|$PROJECT_DIR|g" "$PROJECT_DIR/systemd/opsquest-reminder.service" > "$UNIT_DIR/opsquest-reminder.service"
cp "$PROJECT_DIR/systemd/opsquest-reminder.timer" "$UNIT_DIR/opsquest-reminder.timer"

systemctl --user daemon-reload
systemctl --user enable --now opsquest-reminder.timer
echo "Installed and enabled opsquest-reminder.timer"
systemctl --user list-timers opsquest-reminder.timer --no-pager || true
