# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

Source for [goodpicklin.com](https://goodpicklin.com), a landing page for
**Good Picklin’ Social Open Play**, a Saturday facilitated pickleball open play
hosted by Tim and Megh Plunkett. It is a small, unthemed Jekyll site served by
GitHub Pages.

### Who visits, and what they need

1. **In-person attendees at the courts** who want to find their skill level.
   They arrive on a phone (often via the QR code on the printed sign), take the
   quiz at `/levels`, and **tell the host their result**. Courts are not mapped
   to levels; the host uses the result to organize games.
2. **Prospective attendees** who want the details and the sign-up link.

### Sign-ups are on a third-party site

Sign-ups, dates, times, location and price live on Ballers
(`site.signup_url` in `_config.yml`), which we don't control. That site is the
source of truth: **do not copy schedules, addresses or prices onto this site**,
because they will go stale. Link to `{{ site.signup_url }}` instead of
hard-coding the URL.

## Layout of the repo

| Path | Purpose |
| --- | --- |
| `_config.yml` | Site settings, `signup_url`, plugins, defaults, excludes |
| `_layouts/default.html` | The only layout. Pages can set `stylesheets:`, `scripts:`, `body_class:` and `noindex:` in front matter. |
| `index.html` | Homepage (persona 2) |
| `levels.md`, `assets/levels.js`, `assets/levels.css` | Skill level quiz at `/levels` (persona 1) |
| `checkin.html`, `assets/checkin.js`, `assets/checkin.css`, `checkin-build.json` | Host check-in at `/checkin` (noindex, not linked) |
| `apps-script/Code.gs` | Apps Script web app behind `/checkin` (not published by Jekyll) |
| `sign.html`, `assets/sign.css`, `assets/qr-*.svg` | Printable court sign at `/sign` (noindex, not linked) |
| `assets/logo.svg`, `assets/logo-dark.svg` (always outlined; the header picks it in dark mode), `assets/logo.png`, `assets/og-image.png`, `assets/icons/`, `favicon.*`, `apple-touch-icon.png` | Logo, favicons, home-screen icons and the link-preview image (listed for Android in `site.webmanifest` and `checkin.webmanifest`). All are generated from `design/logo-figma.svg` by `npm run logo` (`scripts/build-logo.mjs`); don't edit them by hand. |
| `design/` | Logo source files from Figma, plus the Ballers logo and Inter fonts used by `npm run story` (not published). Keep the letter layers named `G` and `P`: the dark-mode outline targets them. |
| `scripts/` | Node tooling, not published |
| `social/` | Images for social media, not published: `profile-picture.png` (sized for circular crops) from `npm run logo`, and the weekly Instagram story `story-YYYY-MM-DD.png` from `npm run story` (`scripts/build-story.mjs`; always next Saturday, 1:00–3:30 PM, dark style; `--date YYYY-MM-DD` to override; git-ignored) |
| `assets/main.css` | Site-wide styles (plain CSS, light + dark via CSS variables) |
| `404.html` | Not-found page |

## Conventions

- **No theme, no CSS framework, no build step beyond Jekyll.** Plain CSS in
  `assets/`; colors and radii come from the variables at the top of
  `assets/main.css`. Mobile first: most quiz traffic is on phones at the courts.
- **Only GitHub Pages-supported plugins**, listed under `plugins:` in
  `_config.yml` (Pages ignores the `Gemfile`). Currently: `jekyll-seo-tag`.
- Use the typographic apostrophe in the name: **Good Picklin’**.
- New files that shouldn't be published (tooling, docs) must be added to
  `exclude:` in `_config.yml`.
- The QR code SVGs are static. If the domain or the `/levels` path changes,
  regenerate them (any QR generator; error correction M).

## The skill level quiz

- Five sections of six statements (`first` … `fifth`), mapped to levels in
  `assets/levels.js`: Cucumber (2.0), Gherkin (2.5), Sweet Pickle (3.0), Bread
  and Butter (3.5), Dill (4.0), Spicy Pickle (4.5+).
- A section is "passed" with **5 or more** statements checked. The result is
  the first level not passed. Sections are revealed one at a time.
- A DUPR rating ≥ 4.4 counts as one checked statement in the `fifth` section.
- Append `?admin` to the URL to get a "Show all" button that reveals every
  section.
- The quiz relies on `.questions`, `.level--results` and `#level-show-all`
  starting hidden (`assets/levels.css`); keep those rules.

## Host check-in

`/checkin` is a phone-first check-in list for hosts. Several hosts can use it
at once. The Google Sheet ("Good Picklin' v1") stays the source of truth:

- `apps-script/Code.gs` is pasted into the sheet's Apps Script project and
  deployed as a web app (Execute as: Me, Who has access: Anyone). Its `/exec`
  URL goes in `checkin_api_url` in `_config.yml`.
- Every request carries a shared passcode, checked against the `PASSCODE`
  script property. The page remembers it per device in `localStorage`.
- Week tabs are `W1`, `W2`, …; the highest number is the current week. Columns:
  Here | Name | Level | Notes | History. Level and Notes are lookups into
  Descriptions until a host types over them. A `Flag` checkbox column (added
  by the script on first use, found by its header) marks players whose notes
  need updating; Finish week asks for those notes first and clears the flags.
- Tags (`TAGS` in `Code.gs`: FPC, Ballers, Bounce, CPL) are a comma-separated
  `Tags` column in Descriptions and on week tabs (found by header, added on
  first use; on week tabs a lookup like Notes until a host changes it). The
  list shows a player's tags; Notes appear only in the player dialog.
  `previewTags()` / `migrateTags()` (run from the Apps Script editor) moved
  tags out of Notes.
- Sign-ups: "Add a player" adds one person. Host tools → "Replace the
  sign-up list" takes the *whole* Ballers list: missing names are added and
  names not on it are removed (never anyone checked in), after a preview. The
  player dialog's "Remove from sign-ups" takes one person off. Removing blanks
  the row rather than deleting it, so the table keeps its shape.
- "Sync from Ballers" (Host tools) is a bookmarklet for a computer: a tiny
  loader (built in `checkin.html` with the API and sign-up URLs) that adds
  `assets/ballers-sync.js` to the page. On the Ballers program page, logged
  in, it fetches the next session's players from Ballers'
  `/api/public/clinics/lesson_players?lesson_id=` (session ID from
  `[data-lesson]`; it needs the login, so Code.gs can't fetch it itself),
  previews the changes against the latest week and sends `replace`. Changes
  to the script ship with a push; only an API URL change means re-dragging
  the bookmark.
- `scripts/ballers-sync.sh` (macOS) runs the same script unattended in a
  Chrome tab via AppleScript. It reuses an open tab on the program page
  (reloading it doesn't raise Chrome) and only makes one when there's none,
  then puts the previously front app back. Run it with e.g. `watch -n 3600
  scripts/ballers-sync.sh`. Its automatic mode (`data-auto="1"`) never asks:
  it skips when anyone is checked in on the latest week (after a session
  Ballers moves on to next week's players), when the next session's date has
  passed, or when it would remove more than half the list, and reports
  through `<html data-gp-sync-result>`. The shell script prints the run's
  result plus the last change: its own (saved in git-ignored
  `.ballers-sync-last`) or, if newer, the latest entry on the week's Signups
  tab (`lastSignup`, sent by Code.gs when asked with `?signups=1`).
- Each week has a `W<n> Signups` tab (Time | Total | Active | Limit, with a
  chart). Every add/remove appends a row: Total is the running count of
  sign-ups, Active the list's size; a drop gets a row with a blank Total. The
  last row is the session end (Saturday 3:30 PM) so the chart spans the week;
  entries go above it. Limit is `=$I$1*6` (I1 = courts, default 6). "Start new
  week" copies the latest Signups tab for the new week.
- "Finish week" records *everyone on the list* in the Appearances table, with
  the `Attended` checkbox column checked for players checked in and unchecked
  for no-shows. It adds first-timers (attended only) to Descriptions and copies
  typed level/notes changes there. New rows are inserted *inside* Sheets tables
  (above the last row) so table references like `Appearances[Name]` include
  them. History on week tabs and the roster's visit counts use attended rows
  only; the Attendance tab shows sign-ups vs attended per player.
- `migrateAttendance()` in `Code.gs` is a one-time backfill (run from the
  Apps Script editor): it added `Attended`, matched old sessions to W1, W2, …
  (W1 has no Here column: players with notes attended), added missing no-shows,
  switched History to attended-only and created the Attendance tab.
- Changes to `Code.gs` only take effect after a new deployment version:
  Deploy → Manage deployments → edit (pencil) → Version: New version. This
  keeps the URL, so `_config.yml` doesn't change; don't create a new
  deployment. To roll back, edit it again and pick an older version.
- Every change to `Code.gs` bumps `VERSION` at its top, by semantic
  versioning: major when the deployed check-in page would break (e.g. a
  request or response field it relies on changes), minor for new features
  (new actions or fields), patch for fixes. The bottom of the check-in page shows it
  (`v1.4.0`). It's a label of our own, unrelated to Google's deployment
  version numbers.
- `checkin.webmanifest` (set with `manifest:` in the page's front matter) makes
  "Add to Home screen" open `/checkin` as a standalone app. Without it Chrome
  uses `site.webmanifest`, whose `start_url` is the homepage.
- The page knows its build time (`site.time`, in `data-build`) and checks
  `/checkin-build.json` on load, every 2 minutes and when the app comes back
  to the front. If the site has been pushed since, a banner offers a reload
  (held while saves are pending). The layout adds `?v=<build time>` to CSS
  and JS so a reload gets fresh files despite GitHub Pages' 10-minute cache.
  The bottom of Host tools shows the Code.gs version and when the page was
  built. A home-screen install never needs re-adding for an update.
- POSTs are sent as `text/plain` JSON: Apps Script can't answer a CORS
  preflight.

## Local development

```sh
bundle install
bundle exec jekyll serve
```

Always use `bundle exec`. `.bundle/config` (not committed) installs gems into
`vendor/bundle` so system Ruby doesn't need `sudo`.

Lint JavaScript with `npm run lint`.

## Commits

- Semantic commit messages with a capitalized scope and subject, e.g.
  `feat(Check-in): Add player lookup`. Scopes so far: `Check-in`, `Story`,
  `Logo`, `Sign`. Types: `feat` (new feature), `fix` (bug fix), `docs`
  (documentation only), `style` (formatting, no change in meaning),
  `refactor` (neither fix nor feature), `perf` (performance), `test` (tests),
  `build` (build system or external dependencies), `ci` (CI configuration),
  `chore` (other changes that don't touch source or tests), `revert`
  (reverts a commit), `task` (planned operational or maintenance change).
- Do not include Claude session links (`Claude-Session: …`) in commit messages.
