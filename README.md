# Drips Wave Apply

Chrome MV3 extension for **Contributors and Maintainers** on [Drips Wave](https://www.drips.network/wave) — using your existing logged-in Drips session (no separate API keys or backend required).

## Features

### Contributor Workspace
- **Repo Apply (Targeted #s or Auto-Pick Top Points):** Paste any approved repo (`owner/repo` or GitHub URL) and either:
  - Enter specific issue numbers (`200, 300, 400`, `#1254-1257`, or pasted GitHub issue URLs), **or**
  - Leave **Issue numbers** blank to **auto-pick up to 4 open issues** (prioritizing **200 pts → 150 pts → 100 pts**, with 0-applicant issues first).
  - **Preview before applying:** Resolves each issue to its live Drips issue, showing title, points, and whether it's open, already applied, assigned, or closed.
  - **Per-repo cap & global quota:** Automatically enforces Drips's per-repo limit (default 4 pending applications per repo) and global application limit (e.g. 15 slots).
  - **Live Report Card + 1-click Copy Summary:** Shows Applied / Skipped / Failed status per issue with clickable Drips links, points badges, and a copyable summary (persisted across sidebar reopens).
- **Live Quota & Active Applications:** Track global slots, per-repo pending counts, and withdraw applications in one click.
- **Auto-Apply Scanner:** Scheduled quota-aware scanner with direct `repoId` querying for Favorite repos and automatic per-repo cap enforcement.
- **Issue-Page Panel & List Checkboxes:** Floating apply panel on Drips issue detail pages and row checkboxes for bulk apply on list views.

### Maintainer Workspace
- **Repo & Wave Points Budget Overview:** View all your approved Wave repos, remaining Wave points budget (`used / budget`), org points remaining, and open Wave issue counts.
- **Applicant Triage & Quick-Assign:** Expand any open issue in the Side Panel to review incoming applicants along with live **Drips OSS Code Metrics** (OSS Activity Score, Merged PRs, PR Merge Rate), and **Assign**, **Reject**, or **Unassign** directly without opening every issue tab.
- **Inline Complexity Editing:** Switch any open Wave issue between `Trivial (100 pts)`, `Medium (150 pts)`, and `High (200 pts)` or remove unassigned issues from the Wave.
- **Bulk Add Issues to Wave:** Check multiple synced backlog GitHub issues — or paste issue numbers (`42, 43, 50-55`) — pick a complexity level, preview projected points cost against your remaining budget, and add them to the Wave in one batch.

## Install (unpacked)

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select this `drips-wave-apply` folder

After code changes, click **Reload** on the extension card and refresh open Drips tabs.

## Testing

```bash
node tests/run-tests.mjs
```

## Permissions

- `storage` — settings, favorites, history, last targeted apply report
- `activeTab` — detect active Drips Wave tab
- `alarms` — scheduled auto-apply scans and quota watcher
- `sidePanel` — Contributor & Maintainer sidebar UI
- Host access: `https://www.drips.network/*`, `https://wave-api.drips.network/*`

## Notes

- Requires being logged into Drips (`drips.network/wave`) in the same Chrome profile. Uses browser cookies with automatic single-flight 401 token refresh.
- Not affiliated with Drips.
