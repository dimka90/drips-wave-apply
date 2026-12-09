# Drips Wave Apply

Chrome MV3 extension for applying to [Drips Wave](https://www.drips.network/wave) issues using your existing logged-in Drips session.

## Features

- Manual apply from an issue page (floating panel) or the popup/sidebar
- Bulk apply on Drips issue lists (row checkboxes/select all)
- Auto-apply scanner (configurable interval, message, scope, max per scan)
- Live application quota check (Drips limit, e.g. 15 slots); auto-apply stops at limit and resumes when a slot frees
- Sidebar view with quota status, active applications, and withdraw action
- Favorite repos (search or paste GitHub URL / `owner/repo`)
- Local application history and auto-apply activity log

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this project folder

After code changes, click **Reload** on the extension card and refresh open Drips tabs.

## Usage

- **Issue page:** open a Drips Wave issue and use the Drips Apply panel.
- **Popup:** click the extension icon to apply to the current issue, save your message, or open the sidebar.
- **Sidebar:** shows application quota, active applications (with Withdraw), auto-apply controls, and history.
- **Settings:** configure auto-apply, scan scope, favorites, and message template.

## Auto-apply behavior

- Scans open issues with no applications and no linked PR.
- Respects Drips application quota (`used/limit/remaining`) before and during scans.
- When quota is full, scanning pauses; a periodic quota check resumes scans after a slot is freed (e.g. withdrawal/assignment changes).
- Dedupes issues it has already auto-applied to.

## Permissions

- `storage` — settings, history, favorites, auto-apply state
- `activeTab` / `scripting` — apply from the current Drips tab
- `alarms` — scheduled scans and quota watch
- `sidePanel` — sidebar UI
- Host access: `https://www.drips.network/*`, `https://wave-api.drips.network/*`

## Project structure

```text
manifest.json
icons/
src/
  background.js   # service worker: API calls, scans, quota watch, alarms
  content.js      # issue-page panel + bulk list UI
  content.css
  lib.js          # shared helpers/storage/API wrappers
  ui.js           # shared popup/sidebar controller
  popup.*         # action popup
  sidepanel.*     # Chrome side panel
  options.*       # settings page
```

## Notes

- Requires being logged into Drips in the same Chrome profile (requests use browser credentials).
- This project is not affiliated with Drips.
