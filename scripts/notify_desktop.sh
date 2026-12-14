#!/usr/bin/env bash

set -euo pipefail

message=$(head -c 1000)
message=${message//$'\r'/ }
message=${message//$'\n'/ }
[[ -n "${message}" ]] || exit 2

title=${MONITOR_NOTIFICATION_TITLE:-Training Monitor}

if command -v notify-send >/dev/null 2>&1; then
  notify-send --app-name="Training Monitor" "${title}" "${message}"
  printf '{"ok":true,"channel":"notify-send"}\n'
elif command -v osascript >/dev/null 2>&1; then
  osascript - "${title}" "${message}" <<'APPLESCRIPT'
on run argv
  display notification (item 2 of argv) with title (item 1 of argv)
end run
APPLESCRIPT
  printf '{"ok":true,"channel":"macos-osascript"}\n'
else
  printf '%s\n' "${message}" >&2
  printf '{"ok":false,"reason":"no_desktop_notifier_available"}\n'
  exit 2
fi
