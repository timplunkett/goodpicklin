#!/bin/bash
#
# Syncs the latest week's sign-up list from Ballers, using your logged-in
# Google Chrome (macOS only). Same as clicking the GP sync bookmark, but it
# never asks: it skips anything that looks wrong and prints why.
#
#   scripts/ballers-sync.sh                     # once
#   watch -n 3600 scripts/ballers-sync.sh       # every hour (brew install watch)
#
# One-time setup:
#   1. Chrome: View -> Developer -> Allow JavaScript from Apple Events.
#   2. Log in to Ballers in Chrome, open the Good Picklin' program page and
#      click the GP sync bookmark once, so Chrome remembers the passcode.
#   3. The first run asks to let your terminal control Google Chrome: allow it.
#
# It opens the program page in a background tab of the front Chrome window,
# loads assets/ballers-sync.js from goodpicklin.com, waits for the result and
# closes the tab.

set -euo pipefail

cd "$(dirname "$0")/.."
config_value() {
  sed -n "s/^$1: *\"\\(.*\\)\" *\$/\\1/p" _config.yml | head -n 1
}
api_url=$(config_value checkin_api_url)
page_url=$(config_value signup_url)
site_url=$(config_value url)
if [[ -z "$api_url" || -z "$page_url" || -z "$site_url" ]]; then
  echo "Couldn't read checkin_api_url, signup_url and url from _config.yml." >&2
  exit 1
fi

result=$(osascript - "$api_url" "$page_url" "$site_url" <<'APPLESCRIPT'
on run argv
  set apiUrl to item 1 of argv
  set pageUrl to item 2 of argv
  set siteUrl to item 3 of argv
  set loader to "(() => { const s = document.createElement('script'); " & ¬
    "s.src = '" & siteUrl & "/assets/ballers-sync.js?' + Date.now(); " & ¬
    "s.dataset.goodpicklinSync = ''; s.dataset.auto = '1'; " & ¬
    "s.dataset.api = '" & apiUrl & "'; " & ¬
    "document.body.appendChild(s); return 'started'; })()"
  set outcome to ""
  tell application "Google Chrome"
    if (count of windows) = 0 then make new window
    set w to window 1
    set previousTab to active tab index of w
    set t to make new tab at end of tabs of w with properties {URL:pageUrl}
    -- Keep whatever you were looking at in front.
    set active tab index of w to previousTab
    try
      repeat 60 times
        if not (loading of t) then exit repeat
        delay 0.5
      end repeat
      delay 1
      execute t javascript loader
      repeat 60 times
        delay 1
        set outcome to execute t javascript "document.documentElement.dataset.gpSyncResult || ''"
        if outcome is not missing value and outcome is not "" then exit repeat
      end repeat
    on error message
      set outcome to "Error: " & message
    end try
    close t
  end tell
  if outcome is missing value or outcome is "" then set outcome to "Error: no result after 60 seconds."
  return outcome
end run
APPLESCRIPT
)

echo "$(date '+%a %b %-d %-I:%M %p')  $result"
[[ "$result" != Error:* ]]
