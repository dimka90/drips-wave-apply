// Service worker: performs privileged network calls (cookie-authenticated POST
// plus public API lookups) and runs the scheduled auto-apply scanner.

importScripts("lib.js");

const S = self.DripsShared;
const API_BASE = S.apiBase();
const ALARM = "dripsAutoApplyScan";
const ALARM_QUOTA = "dripsQuotaWatch";
const UUID_RE = S.UUID_RE;
const programIdCache = new Map();
let scanning = false;

// ---- network helpers -------------------------------------------------------
async function apiRequest(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    ...options,
  });
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = text;
    }
  }
  return {
    ok: res.ok,
    status: res.status,
    data,
    error: res.ok ? null : extractError(data, res.status),
  };
}

function apiGet(path) {
  return apiRequest(path);
}

function extractError(data, status) {
  if (data && typeof data === "object") {
    return data.error || data.message || `HTTP ${status}`;
  }
  if (typeof data === "string" && data.trim()) {
    return data.trim().slice(0, 200);
  }
  if (status === 401) return "Not logged in to Drips (401)";
  return `HTTP ${status}`;
}

async function applyToIssue(issueId, message, programId) {
  if (!UUID_RE.test(String(issueId || ""))) {
    return { ok: false, status: 0, error: "Invalid issue id" };
  }
  const pid = (await normalizeProgramId(programId)) || (await getDefaultProgramId());
  if (!pid) {
    return { ok: false, status: 0, error: "Could not resolve Wave program" };
  }
  const res = await fetch(
    `${API_BASE}/wave-programs/${pid}/issues/${issueId}/applications`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ applicationText: message || "" }),
    },
  );
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = text;
    }
  }
  return {
    ok: res.ok,
    status: res.status,
    error: res.ok ? null : extractError(data, res.status),
    data,
  };
}

async function getDefaultProgramId() {
  const r = await resolveProgramId("stellar");
  return r.ok ? r.programId : null;
}

async function resolveProgramId(slug) {
  if (!slug) return { ok: false, error: "Missing slug" };
  if (programIdCache.has(slug)) {
    return { ok: true, programId: programIdCache.get(slug) };
  }
  const res = await apiGet(`/wave-programs/${encodeURIComponent(slug)}`);
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  if (res.data && res.data.id) {
    programIdCache.set(slug, res.data.id);
    return { ok: true, programId: res.data.id };
  }
  return { ok: false, error: "Program not found" };
}

async function applicantCount(programId, issueId) {
  if (!programId || !issueId) return { ok: false, error: "Missing params" };
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  const res = await apiGet(
    `/wave-programs/${pid}/issues/${issueId}/applications`,
  );
  if (!res.ok) return res;
  const count = Array.isArray(res.data?.data) ? res.data.data.length : 0;
  return { ok: true, count };
}

async function searchRepos(programId, query) {
  const pid = await normalizeProgramId(programId);
  if (!pid) return { ok: false, error: "Wave program not found" };
  const q = String(query || "").trim();
  const path = `/wave-programs/${pid}/repos?limit=25${
    q ? `&search=${encodeURIComponent(q)}` : ""
  }`;
  const res = await apiGet(path);
  if (!res.ok) return res;
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  const repos = rows.map((r) => ({
    repoId: r.repo?.id || r.id,
    fullName: r.repo?.gitHubRepoFullName || "",
    name: r.repo?.gitHubRepoName || "",
    url: r.repo?.gitHubRepoUrl || "",
    description: (r.repo?.description || "").slice(0, 160),
    stars: r.repo?.stargazersCount || 0,
    issueCount: r.issueCount || 0,
    pointsRemaining: r.pointsRemaining,
  }));
  return { ok: true, repos, total: res.data?.pagination?.total || repos.length };
}

async function normalizeProgramId(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (UUID_RE.test(text)) return text;
  const resolved = await resolveProgramId(text);
  return resolved.ok ? resolved.programId : null;
}

async function ensureProgramId() {
  const auto = await S.getAutoSettings();
  const pid = await normalizeProgramId(auto.programId || auto.programSlug || "stellar");
  if (!pid) throw new Error("Wave program not found");
  if (pid !== auto.programId) await S.saveAutoSettings({ programId: pid });
  return pid;
}

async function getQuota(programId) {
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  const res = await apiGet(`/wave-programs/${pid}/quotas/applications`);
  if (!res.ok) return res;
  return { ok: true, ...res.data, programId: pid };
}

async function getQuotaDetails(programId) {
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  const res = await apiGet(`/wave-programs/${pid}/quotas/applications/details`);
  if (!res.ok) return res;
  return { ok: true, ...res.data, programId: pid };
}

async function saveQuotaSnapshot(quota) {
  await S.setAutoQuota({ ...quota, at: Date.now() });
}

async function withdrawApplication(programId, issueId, applicationId) {
  if (!programId || !issueId || !applicationId) {
    return { ok: false, error: "Missing withdraw parameters" };
  }
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  const res = await apiRequest(
    `/wave-programs/${pid}/issues/${issueId}/applications/${applicationId}/withdraw`,
    { method: "POST" },
  );
  if (res.ok) {
    const details = await getQuotaDetails(programId);
    if (details.ok) await saveQuotaSnapshot(details);
    await S.pushAutoLog({
      kind: "summary",
      text: `Withdrawn application ${applicationId} for issue ${issueId}.`,
      issueId,
    });
  }
  return res;
}

// ---- auto-apply scanner ----------------------------------------------------
function qualifies(issue) {
  return (
    issue.state === "open" &&
    !issue.prLink &&
    Number(issue.pendingApplicationsCount || 0) === 0 &&
    !issue.assignedApplicant
  );
}

async function runScan(manual = false) {
  if (scanning) {
    return { ok: false, error: "Scan already running" };
  }
  scanning = true;
  const startedAt = Date.now();
  let applied = 0;
  let skipped = 0;
  let failed = 0;
  let authError = false;
  let limited = false;
  let remaining = null;

  const auto = await S.getAutoSettings();
  const settings = await S.getSettings();
  const message = (settings.message || "").trim();

  try {
    const programId = await ensureProgramId();

    const quota = await getQuotaDetails(programId);
    if (!quota.ok) throw new Error(quota.error || "Could not read quota");
    await saveQuotaSnapshot(quota);
    remaining = Number(quota.remaining ?? 0);
    const quotaLimit = Number(quota.limit ?? 15);

    if (remaining <= 0) {
      limited = true;
      await S.saveAutoSettings({
        lastScanAt: Date.now(),
        lastError: `Application limit reached (${quotaLimit}/${quotaLimit}). Waiting for a slot to free.`,
      });
      await S.pushAutoLog({
        kind: "summary",
        text: `Skipped scan: application limit reached (${quota.used}/${quota.limit}). Waiting for a slot to free.`,
        manual,
      });
      return { ok: true, applied: 0, failed: 0, skipped: 0, limited: true, remaining: 0 };
    }

    if (!message) {
      await S.pushAutoLog({
        kind: "error",
        text: "Auto-apply paused: no application message set.",
      });
      throw new Error("No application message set");
    }

    const path =
      `/issues?limit=100&waveProgramId=${encodeURIComponent(programId)}` +
      `&state=open&hasApplications=false&applicantAssigned=false&hasPr=false` +
      `&sortBy=createdAt`;
    const list = await apiGet(path);
    if (!list.ok) throw new Error(list.error || `HTTP ${list.status}`);

    const issues = Array.isArray(list.data?.data) ? list.data.data : [];
    const already = new Set([
      ...(await S.getAutoApplied()),
      ...(await S.getHistory()).map((h) => h.issueId).filter(Boolean),
    ]);
    const favIds =
      auto.scope === "favorites"
        ? new Set((auto.favorites || []).map((f) => f.repoId).filter(Boolean))
        : null;

    const candidates = issues.filter((issue) => {
      if (!qualifies(issue)) return false;
      if (already.has(issue.id)) return false;
      if (favIds && !favIds.has(issue.repo?.id)) return false;
      return true;
    });

    const perScan = Math.max(1, Math.min(200, Number(auto.maxPerScan) || 20));
    const limit = Math.min(perScan, remaining);
    const targets = candidates.slice(0, limit);
    skipped = candidates.length - targets.length;

    for (const issue of targets) {
      const res = await applyToIssue(issue.id, message, programId);
      const repoName = issue.repo?.gitHubRepoFullName || "unknown repo";
      const common = {
        kind: res.ok ? "applied" : "error",
        issueId: issue.id,
        title: issue.title,
        repo: repoName,
        status: res.status,
        error: res.ok ? null : res.error,
        manual,
      };

      if (res.ok) {
        applied++;
        await S.markAutoApplied(issue.id);
        await S.pushHistory({
          issueId: issue.id,
          programId,
          message,
          source: "auto",
          ok: true,
          status: res.status,
          title: issue.title,
          repo: repoName,
        });
      } else {
        failed++;
        if (res.status === 401 || res.status === 403) authError = true;
        await S.pushHistory({
          issueId: issue.id,
          programId,
          message,
          source: "auto",
          ok: false,
          status: res.status,
          error: res.error,
          title: issue.title,
          repo: repoName,
        });
      }
      await S.pushAutoLog(common);

      if (authError) break;
      if (res.ok && remaining !== null) {
        remaining--;
        if (remaining <= 0) {
          limited = true;
          await S.pushAutoLog({
            kind: "summary",
            text: `Limit reached mid-scan (${quotaLimit}/${quotaLimit}). Stopping until a slot frees.`,
            manual,
          });
          break;
        }
      }
      const delay = Number(settings.bulkDelayMs) || 400;
      if (delay) await new Promise((r) => setTimeout(r, delay));
    }

    const refreshedQuota = await getQuotaDetails(programId);
    if (refreshedQuota.ok) await saveQuotaSnapshot(refreshedQuota);

    await S.saveAutoSettings({
      lastScanAt: Date.now(),
      lastError: limited
        ? `Application limit reached (${quotaLimit}/${quotaLimit}). Waiting for a slot to free.`
        : authError
          ? "Not logged in to Drips — open drips.network and sign in."
          : null,
      totalApplied: (auto.totalApplied || 0) + applied,
    });

    await S.pushAutoLog({
      kind: "summary",
      text: `${manual ? "Manual" : "Scheduled"} scan finished in ${
        Date.now() - startedAt
      }ms: ${applied} applied, ${failed} failed, ${skipped} deferred (limit ${limit}).`,
      manual,
    });

    return { ok: true, applied, failed, skipped, authError, limited, remaining };
  } catch (err) {
    const error = err?.message || String(err);
    await S.saveAutoSettings({ lastScanAt: Date.now(), lastError: error });
    await S.pushAutoLog({ kind: "error", text: error, manual });
    return { ok: false, error, applied, failed, skipped };
  } finally {
    scanning = false;
  }
}

// ---- quota watcher ---------------------------------------------------------
async function refreshQuotaWatch() {
  try {
    const auto = await S.getAutoSettings();
    if (!auto.enabled || !auto.programId || scanning) return;

    const previous = await S.getAutoQuota();
    const details = await getQuotaDetails(auto.programId);
    if (!details.ok) return;
    await saveQuotaSnapshot(details);

    const previousRemaining = previous ? Number(previous.remaining ?? 0) : null;
    const remainingNow = Number(details.remaining ?? 0);
    const wasAtLimit = (auto.lastError || "").includes("Application limit reached");

    if (previousRemaining !== null && previousRemaining <= 0 && remainingNow > 0) {
      await S.pushAutoLog({
        kind: "summary",
        text: `Slot freed (${details.used}/${details.limit}). Resuming auto-apply.`,
      });
      await S.saveAutoSettings({ lastError: null });
      await runScan(false);
    } else if (remainingNow > 0 && wasAtLimit) {
      await S.saveAutoSettings({ lastError: null });
    } else if (remainingNow <= 0 && !wasAtLimit) {
      await S.saveAutoSettings({
        lastError: `Application limit reached (${details.limit}/${details.limit}). Waiting for a slot to free.`,
      });
    }
  } catch (err) {
    // The next watch tick will retry.
  }
}

// ---- alarm scheduling ------------------------------------------------------
async function scheduleAlarm() {
  const auto = await S.getAutoSettings();
  await chrome.alarms.clear(ALARM);
  await chrome.alarms.clear(ALARM_QUOTA);
  if (!auto.enabled) return;
  const period = Math.max(1, Number(auto.intervalMinutes) || 5);
  chrome.alarms.create(ALARM, { periodInMinutes: period });
  chrome.alarms.create(ALARM_QUOTA, { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(scheduleAlarm);
chrome.runtime.onStartup.addListener(scheduleAlarm);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) runScan(false);
  if (alarm.name === ALARM_QUOTA) refreshQuotaWatch();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes.autoApply) return;
  const old = changes.autoApply.oldValue || {};
  const next = changes.autoApply.newValue || {};
  if (
    old.enabled !== next.enabled ||
    old.intervalMinutes !== next.intervalMinutes
  ) {
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: false })
    .catch(() => {});
}

scheduleAlarm();
  }
});

// ---- message API -----------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  switch (msg.type) {
    case "APPLY":
      applyToIssue(msg.issueId, msg.message, msg.programId).then(sendResponse);
      return true;
    case "PROGRAM_ID":
      resolveProgramId(msg.slug).then(sendResponse);
      return true;
    case "APPLICANT_COUNT":
      applicantCount(msg.programId, msg.issueId).then(sendResponse);
      return true;
    case "SEARCH_REPOS":
      searchRepos(msg.programId, msg.query).then(sendResponse);
      return true;
    case "SCAN_NOW":
      runScan(true).then(sendResponse);
      return true;
    case "AUTO_STATUS":
      S.getAutoSettings().then((auto) =>
        sendResponse({ ok: true, ...auto, running: scanning }),
      );
      return true;
    case "QUOTA":
      getQuota(msg.programId).then(sendResponse);
      return true;
    case "QUOTA_DETAILS":
      getQuotaDetails(msg.programId).then(sendResponse);
      return true;
    case "WITHDRAW":
      withdrawApplication(msg.programId, msg.issueId, msg.applicationId)
        .then(async (r) => {
          if (r.ok) {
            const auto = await S.getAutoSettings();
            if (auto.enabled) await runScan(false);
          }
          sendResponse(r);
        });
      return true;
    case "OPEN_SIDEBAR":
      if (chrome.sidePanel && chrome.sidePanel.open) {
        chrome.sidePanel
          .open({ windowId: msg.windowId })
          .then(() => sendResponse({ ok: true }))
          .catch((err) =>
            sendResponse({ ok: false, error: err?.message || String(err) }),
          );
      } else {
        sendResponse({ ok: false, error: "Side panel is unavailable" });
      }
      return true;
    case "OPEN_TAB":
      if (msg.url) chrome.tabs.create({ url: msg.url });
      sendResponse({ ok: true });
      return false;
    default:
      return false;
  }
});

scheduleAlarm();
