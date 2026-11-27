#!/usr/bin/env bash
set -euo pipefail

LABEL="com.itera.host-agent"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT="$REPO_DIR/host/host-agent.js"
NODE_BIN="$(command -v node)"
LOG_DIR="$HOME/Library/Logs/itera"
LOG_FILE="$LOG_DIR/host-agent.log"
OLD_PLIST="$HOME/Library/LaunchAgents/com.itera.launcher-agent.plist"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  launchctl bootout "gui/$(id -u)" "$OLD_PLIST" 2>/dev/null || true
  rm -f "$PLIST" "$OLD_PLIST"
  exit 0
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
launchctl bootout "gui/$(id -u)" "$OLD_PLIST" 2>/dev/null || true
rm -f "$OLD_PLIST"
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE_BIN</string><string>$AGENT</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_FILE</string>
  <key>StandardErrorPath</key><string>$LOG_FILE</string>
</dict></plist>
PLIST

launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 1

SERVICE="gui/$(id -u)/$LABEL"
SERVICE_STATE="$(launchctl print "$SERVICE" 2>&1 || true)"
if ! grep -q 'state = running' <<<"$SERVICE_STATE"; then
  echo "Itera host-agent failed to stay running." >&2
  echo "$SERVICE_STATE" >&2
  if [[ -f "$LOG_FILE" ]]; then
    echo "--- $LOG_FILE ---" >&2
    tail -n 80 "$LOG_FILE" >&2
  fi
  exit 1
fi

echo "Itera host-agent is running ($LABEL)."
