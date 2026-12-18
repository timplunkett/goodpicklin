#!/bin/bash
#
# Syncs the latest week's sign-up list from Ballers, using your logged-in
# Google Chrome (macOS only). Same as clicking the GP sync bookmark, but it
# never asks: it skips anything that looks wrong and prints why.
#
#   scripts/ballers-sync.sh                     # once
#   watch -n 600 scripts/ballers-sync.sh        # every 10 min (brew install watch)
#
# It prints two lines: what this run did, and the last change to the week's
# list with when it happened. A change this script made is remembered in
# .ballers-sync-last (git-ignored); otherwise, e.g. on a fresh run or after a
# change made another way, it's the latest entry on the week's Signups tab.
#
# One-time setup:
#   1. Chrome: View -> Developer -> Allow JavaScript from Apple Events.
#   2. Log in to Ballers in Chrome, open the Good Picklin' program page and
#      click the GP sync bookmark once, so Chrome remembers the passcode.
#   3. The first run asks to let your terminal control Google Chrome and
#      System Events: allow both.
#
# It keeps one Ballers tab open for this (the first run makes it, in the front
# Chrome window, and then puts your previous app back in front). Later runs
# reload that tab and run assets/ballers-sync.js from goodpicklin.com in it,
# which doesn't bring Chrome forward. You can drag the tab into its own window
# and minimize it; just don't close it, or the next run makes a new one.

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
  -- The app in front now, to put back if making the tab raises Chrome.
  tell application "System Events" to set frontApp to name of first application process whose frontmost is true
  tell application "Google Chrome"
    set t to missing value
    repeat with w in windows
      repeat with candidate in tabs of w
        if URL of candidate starts with pageUrl then
          set t to contents of candidate
          exit repeat
        end if
      end repeat
      if t is not missing value then exit repeat
    end repeat
    if t is missing value then
      if (count of windows) = 0 then make new window
      set w to window 1
      set previousTab to active tab index of w
      set t to make new tab at end of tabs of w with properties {URL:pageUrl}
      -- Keep whatever you were looking at in front.
      set active tab index of w to previousTab
    else
      tell t to reload
    end if
    try
      delay 0.5
      repeat 60 times
        if not (loading of t) then exit repeat
        delay 0.5
      end repeat
      delay 1
      execute t javascript loader
      -- Apps Script can be slow: a sync that adds players often takes over
      -- a minute, and giving up early loses its result (the change still
      -- happens, but is not remembered in .ballers-sync-last).
      repeat 180 times
        delay 1
        set outcome to execute t javascript "document.documentElement.dataset.gpSyncResult || ''"
        if outcome is not missing value and outcome is not "" then exit repeat
      end repeat
    on error message
      set outcome to "Error: " & message
    end try
  end tell
  if frontApp is not "Google Chrome" then
    tell application "System Events" to set frontmost of application process frontApp to true
  end if
  if outcome is missing value or outcome is "" then set outcome to "Error: no result after 3 minutes. The sheet may still have changed."
  return outcome
end run
APPLESCRIPT
)

state_file=.ballers-sync-last
fmt() { date -r "$1" '+%a %b %-d %-I:%M %p'; }

kind='' message='' sheet_ms='' sheet_text=''
IFS=$'\x1f' read -r kind message sheet_ms sheet_text <<< "$result" || true
if [[ -z "$message" ]]; then
  # A plain message (e.g. an AppleScript error, or an older ballers-sync.js).
  message=$kind
  [[ "$message" == Error:* ]] && kind=error || kind=unknown
fi

now=$(date +%s)
if [[ "$kind" == changed ]]; then
  printf '%s\t%s\n' "$now" "$message" > "$state_file"
fi

# The last change: this script's, unless the sheet has a newer one.
file_time='' file_message=''
if [[ -f "$state_file" ]]; then
  IFS=$'\t' read -r file_time file_message < "$state_file" || true
fi
sheet_time=0
if [[ "$sheet_ms" =~ ^[0-9]+$ ]]; then
  sheet_time=$((sheet_ms / 1000))
fi
last=''
if [[ "$file_time" =~ ^[0-9]+$ ]] && (( file_time + 120 >= sheet_time )); then
  last="$(fmt "$file_time")  $file_message"
elif (( sheet_time > 0 )); then
  last="$(fmt "$sheet_time")  $sheet_text"
fi

echo "Last run:     $(fmt "$now")  $message"
if [[ -n "$last" ]]; then
  echo "Last change:  $last"
fi
[[ "$kind" != error ]]
