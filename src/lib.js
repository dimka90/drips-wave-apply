// Shared helpers for the extension. Loaded before content.js (content script),
// by the popup, by the side panel, by the options page, and importScripts()'d by the worker.

(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;

  const AUTO_DEFAULTS = {
    enabled: false,
    intervalMinutes: 5,
    scope: "all", // "all" | "favorites"
    maxPerScan: 20,
    maxPerRepo: 4,
    programSlug: "stellar",
    programId: "fdc01c95-806f-4b6a-998b-a6ed37e0d81b",
    favorites: [], // [{ repoId, fullName, name, url, addedAt }]
    lastScanAt: null,
    lastError: null,
    totalApplied: 0,
  };

  const DEFAULTS = {
    message: "Hello maintainer, please can I take this?",
    bulkDelayMs: 400,
    maxPerRepo: 4,
    autoApply: AUTO_DEFAULTS,
  };

  const UUID_RE =
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  // Matches Drips Wave issues URLs:
  //   /wave/contributors/issues               -> contributor list view
  //   /wave/contributors/issues/<issue-uuid>  -> contributor detail view
  //   /wave/maintainers/issues                -> maintainer list view
  //   /wave/maintainers/issues/<issue-uuid>   -> maintainer detail view
  //   /wave/<program>/issues[/<issue-uuid>]   -> program-scoped view
  const ISSUES_URL_RE = /^\/wave\/([^/]+)\/issues(?:\/([0-9a-f-]{36}))?/i;
  const ROLE_SEGMENTS = new Set(["contributors", "maintainers"]);

  function parseWaveContext(url) {
    try {
      const u = new URL(url);
      const m = u.pathname.match(ISSUES_URL_RE);
      if (!m) return null;
      const seg = m[1].toLowerCase();
      const isRoleView = ROLE_SEGMENTS.has(seg);
      return {
        programSlug: isRoleView ? null : m[1],
        viewRole: isRoleView ? seg : "contributors",
        issueId: m[2] ? m[2].toLowerCase() : null,
        isIssuesPage: true,
        isIssueDetail: Boolean(m[2]),
      };
    } catch (e) {
      return null;
    }
  }

  function buildIssueUrl(issueId, role = "contributors", programSlug = "stellar") {
    if (role === "maintainers") {
      return `https://www.drips.network/wave/maintainers/issues/${issueId}`;
    }
    const slug =
      programSlug && !ROLE_SEGMENTS.has(String(programSlug).toLowerCase())
        ? encodeURIComponent(programSlug)
        : "stellar";
    return `https://www.drips.network/wave/${slug}/issues/${issueId}`;
  }

  function isUuid(value) {
    return typeof value === "string" && UUID_RE.test(value.trim());
  }

  function normalizeIssueId(value) {
    if (!value) return null;
    const m = String(value).match(UUID_RE);
    return m ? m[0].toLowerCase() : null;
  }

  // Accepts a bare uuid, a full drips issue URL, or a pasted snippet containing
  // a uuid (e.g. the fetch() call from the browser console).
  function extractIssueId(input) {
    if (!input) return null;
    return normalizeIssueId(input);
  }

  function apiBase() {
    return "https://wave-api.drips.network/api";
  }

  // Accepts:
  //   https://github.com/owner/repo(.git)
  //   https://github.com/owner/repo/issues/123
  //   github.com/owner/repo
  //   git@github.com:owner/repo.git
  //   owner/repo
  function parseRepoInput(input) {
    if (!input) return null;
    const text = String(input).trim();
    let m = text.match(
      /(?:https?:\/\/)?(?:www\.)?github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/(?:issues|pulls|tree|blob)(?:\/.*)?)?\/?$/i,
    );
    if (!m) m = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/);
    if (!m) return null;
    const owner = m[1].replace(/^git@/i, "");
    const repo = m[2].replace(/\.git$/i, "");
    if (!owner || !repo) return null;
    return {
      fullName: `${owner}/${repo}`.toLowerCase(),
      displayFullName: `${owner}/${repo}`,
      name: repo.toLowerCase(),
      url: `https://github.com/${owner}/${repo}`,
      owner,
    };
  }

  // Extracts the first GitHub owner/repo found inside a block of pasted issue URLs.
  function extractRepoFromText(input) {
    if (!input) return null;
    const m = String(input).match(
      /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/\d+/i,
    );
    if (!m) return null;
    return parseRepoInput(`${m[1]}/${m[2]}`);
  }

  // Parses GitHub issue numbers from free-form input:
  //   "200, 300, 400"
  //   "#1254 #1255 #1256"
  //   "1254-1257, 1260"
  //   "https://github.com/owner/repo/issues/200\nhttps://github.com/owner/repo/issues/300"
  // Returns deduplicated sorted-by-appearance positive integers (max 100 items, max range span 50).
  function parseIssueNumbers(input, { maxCount = 100, maxRangeSpan = 50 } = {}) {
    if (!input) return [];
    const raw = String(input);
    const seen = new Set();
    const out = [];

    const pushNum = (n) => {
      if (!Number.isInteger(n) || n <= 0 || n > 10000000) return;
      if (seen.has(n) || out.length >= maxCount) return;
      seen.add(n);
      out.push(n);
    };

    // First pull numbers from any pasted GitHub issue URLs and strip the URLs
    const stripped = raw.replace(
      /(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/(\d+)[^\s,;]*/gi,
      (_, numStr) => {
        pushNum(Number(numStr));
        return " ";
      },
    );

    // Split remaining tokens by comma, whitespace, or semicolon
    const tokens = stripped.split(/[\s,;]+/).filter(Boolean);
    for (const token of tokens) {
      const rangeMatch = token.match(/^#?(\d+)\s*(?:-|\.\.)\s*#?(\d+)$/);
      if (rangeMatch) {
        const a = Number(rangeMatch[1]);
        const b = Number(rangeMatch[2]);
        const start = Math.min(a, b);
        const end = Math.min(Math.max(a, b), start + maxRangeSpan - 1);
        for (let n = start; n <= end; n++) {
          pushNum(n);
        }
        continue;
      }
      const singleMatch = token.match(/^#?(\d+)$/);
      if (singleMatch) {
        pushNum(Number(singleMatch[1]));
      }
    }

    return out;
  }

  function complexityToPoints(complexity) {
    switch (String(complexity || "").toLowerCase()) {
      case "small":
      case "trivial":
        return 100;
      case "medium":
        return 150;
      case "large":
      case "high":
        return 200;
      default:
        return 100;
    }
  }

  function complexityLabel(complexity) {
    switch (String(complexity || "").toLowerCase()) {
      case "small":
        return "Trivial";
      case "medium":
        return "Medium";
      case "large":
        return "High";
      default:
        return complexity ? String(complexity) : "Unset";
    }
  }

  function getIssuePoints(issue) {
    if (!issue) return 0;
    if (
      issue.points !== null &&
      issue.points !== undefined &&
      Number.isFinite(Number(issue.points))
    ) {
      return Number(issue.points);
    }
    return complexityToPoints(issue.complexity);
  }

  // Ranks open eligible issues for repo-only auto-pick:
  // 1) Highest points first (200 -> 150 -> 100)
  // 2) Fewest existing applicants first (0 applicants before contested issues)
  // 3) Newest createdAt first, then higher gitHubIssueNumber
  function rankRepoIssuesByPriority(issues) {
    return [...(issues || [])].sort((a, b) => {
      const ptsDiff = getIssuePoints(b) - getIssuePoints(a);
      if (ptsDiff !== 0) return ptsDiff;
      const appDiff =
        Number(a?.pendingApplicationsCount || 0) -
        Number(b?.pendingApplicationsCount || 0);
      if (appDiff !== 0) return appDiff;
      const tA = a?.createdAt ? Date.parse(a.createdAt) || 0 : 0;
      const tB = b?.createdAt ? Date.parse(b.createdAt) || 0 : 0;
      if (tB !== tA) return tB - tA;
      return Number(b?.gitHubIssueNumber || 0) - Number(a?.gitHubIssueNumber || 0);
    });
  }

  function formatApplyReportText(report) {
    if (!report) return "";
    const repoName = report.repo?.fullName || report.repoInput || "Unknown repo";
    const modeLabel = report.dryRun
      ? report.autoPick
        ? "Auto-Pick Preview"
        : "Preview"
      : report.autoPick
        ? "Auto-Pick Report"
        : "Apply Report";
    const s = report.summary || {};
    const lines = [
      `Drips Wave ${modeLabel} — ${repoName}`,
      `Summary: ${
        report.dryRun
          ? `${s.ready || 0} ready`
          : `${s.applied || 0} applied`
      }, ${s.skipped || 0} skipped, ${s.failed || 0} failed` +
        (report.quotaAfter
          ? ` | Quota: ${report.quotaAfter.used}/${report.quotaAfter.limit} (${report.quotaAfter.remaining} left)`
          : ""),
    ];
    if (report.autoPickNote) {
      lines.push(`Note: ${report.autoPickNote}`);
    }
    lines.push("");

    const tagMap = {
      applied: "APPLIED",
      ready: "READY",
      already_applied: "ALREADY APPLIED",
      already_assigned: "ASSIGNED",
      closed: "CLOSED",
      has_pr: "HAS PR",
      not_found: "NOT FOUND",
      repo_cap_reached: "REPO CAP",
      quota_full: "QUOTA FULL",
      failed: "FAILED",
    };

    for (const item of report.items || []) {
      const tag = tagMap[item.status] || String(item.status || "").toUpperCase();
      const pts = item.points ? ` [${item.points} pts]` : "";
      const title = item.title ? ` — ${item.title}` : "";
      const reason = item.reason ? ` (${item.reason})` : "";
      const url = item.issueId ? ` — ${buildIssueUrl(item.issueId)}` : "";
      lines.push(`[${tag}] #${item.issueNumber}${title}${pts}${reason}${url}`);
    }

    return lines.join("\n").trim();
  }

  function getSettings() {
    return new Promise((resolve) => {
      const store =
        typeof chrome !== "undefined" && chrome.storage && chrome.storage.sync
          ? chrome.storage.sync
          : null;
      if (!store) {
        return resolve({ ...DEFAULTS, autoApply: { ...AUTO_DEFAULTS } });
      }
      store.get(DEFAULTS, (items) => {
        resolve({
          ...DEFAULTS,
          ...items,
          autoApply: { ...AUTO_DEFAULTS, ...(items.autoApply || {}) },
        });
      });
    });
  }

  function getAutoSettings() {
    return getSettings().then((s) => s.autoApply);
  }

  function saveSettings(partial) {
    return new Promise((resolve) => {
      const store =
        typeof chrome !== "undefined" && chrome.storage && chrome.storage.sync
          ? chrome.storage.sync
          : null;
      if (!store) return resolve();
      store.set(partial, () => resolve());
    });
  }

  // Per-key write serializer prevents read-modify-write races when concurrent actions
  // append to history, autoLog, autoApplied, or autoApply. Uses Web Locks API
  // across extension contexts (SW / Side Panel / Options) when available, with an
  // in-process promise-chain fallback.
  const storageQueues = new Map();
  function enqueueStorageWrite(key, fn) {
    if (
      typeof navigator !== "undefined" &&
      navigator.locks &&
      typeof navigator.locks.request === "function"
    ) {
      return navigator.locks.request(`drips-storage:${key}`, () => fn());
    }
    const prev = storageQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    storageQueues.set(key, next);
    next
      .finally(() => {
        if (storageQueues.get(key) === next) storageQueues.delete(key);
      })
      .catch(() => {});
    return next;
  }

  function saveAutoSettings(partial) {
    return enqueueStorageWrite("autoApply", async () => {
      const current = await getAutoSettings();
      await saveSettings({ autoApply: { ...current, ...partial } });
    });
  }

  function getHistory() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ history: [] }, (items) => {
        resolve(Array.isArray(items.history) ? items.history : []);
      });
    });
  }

  function pushHistory(entry) {
    return enqueueStorageWrite("history", async () => {
      const history = await getHistory();
      history.unshift({ ...entry, at: Date.now() });
      await new Promise((resolve) =>
        chrome.storage.local.set({ history: history.slice(0, 500) }, resolve),
      );
    });
  }

  function getLocal(key, fallback) {
    return new Promise((resolve) => {
      chrome.storage.local.get({ [key]: fallback }, (items) =>
        resolve(items[key]),
      );
    });
  }

  function setLocal(partial) {
    return new Promise((resolve) => {
      chrome.storage.local.set(partial, () => resolve());
    });
  }

  async function getAutoLog() {
    const log = await getLocal("autoLog", []);
    return Array.isArray(log) ? log : [];
  }

  function pushAutoLog(entry) {
    return enqueueStorageWrite("autoLog", async () => {
      const log = await getAutoLog();
      log.unshift({ ...entry, at: Date.now() });
      await setLocal({ autoLog: log.slice(0, 300) });
    });
  }

  function clearAutoLog() {
    return enqueueStorageWrite("autoLog", () => setLocal({ autoLog: [] }));
  }

  async function getAutoQuota() {
    const q = await getLocal("autoQuota", null);
    return q && typeof q === "object" ? q : null;
  }

  async function setAutoQuota(quota) {
    await setLocal({ autoQuota: quota });
  }

  async function getLastTargetedReport() {
    const r = await getLocal("lastTargetedReport", null);
    return r && typeof r === "object" ? r : null;
  }

  async function setLastTargetedReport(report) {
    await setLocal({ lastTargetedReport: report });
  }

  async function getAutoApplied() {
    const ids = await getLocal("autoApplied", []);
    return Array.isArray(ids) ? ids : [];
  }

  async function isAutoApplied(issueId) {
    const ids = await getAutoApplied();
    return ids.includes(issueId);
  }

  function markAutoApplied(issueId) {
    return enqueueStorageWrite("autoApplied", async () => {
      const ids = await getAutoApplied();
      if (ids.includes(issueId)) return;
      ids.unshift(issueId);
      await setLocal({ autoApplied: ids.slice(0, 5000) });
    });
  }

  function callWorker(type, payload = {}) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type, ...payload }, (response) => {
        if (chrome.runtime.lastError) {
          return resolve({
            ok: false,
            status: 0,
            error: chrome.runtime.lastError.message,
          });
        }
        resolve(response || { ok: false, status: 0, error: "No response" });
      });
    });
  }

  // ---- Contributor worker calls --------------------------------------------
  function applyToIssue(issueId, message, programId) {
    return callWorker("APPLY", { issueId, message, programId });
  }

  function resolveProgramId(slug) {
    return callWorker("PROGRAM_ID", { slug });
  }

  function fetchApplierCount(programId, issueId) {
    return callWorker("APPLICANT_COUNT", { programId, issueId });
  }

  function searchRepos(programId, query) {
    return callWorker("SEARCH_REPOS", { programId, query });
  }

  function resolveRepo(programId, repoInput) {
    return callWorker("RESOLVE_REPO", { programId, repoInput });
  }

  function applyTargetedIssues(payload) {
    return callWorker("TARGETED_APPLY", payload);
  }

  function scanNow() {
    return callWorker("SCAN_NOW");
  }

  function getAutoStatus() {
    return callWorker("AUTO_STATUS");
  }

  function getQuota(programId) {
    return callWorker("QUOTA", { programId });
  }

  function getQuotaDetails(programId) {
    return callWorker("QUOTA_DETAILS", { programId });
  }

  function withdrawApplication(programId, issueId, applicationId) {
    return callWorker("WITHDRAW", { programId, issueId, applicationId });
  }

  function openSidebar(windowId) {
    return callWorker("OPEN_SIDEBAR", { windowId });
  }

  // ---- Maintainer worker calls ---------------------------------------------
  function getMaintainerRepos(programId) {
    return callWorker("MAINTAINER_REPOS", { programId });
  }

  function getMaintainerRepoIssues(programId, repoId, mode = "pending") {
    return callWorker("MAINTAINER_ISSUES", { programId, repoId, mode });
  }

  function getIssueApplicants(programId, issueId) {
    return callWorker("ISSUE_APPLICANTS", { programId, issueId });
  }

  function acceptApplication(programId, issueId, applicationId) {
    return callWorker("ACCEPT_APPLICATION", { programId, issueId, applicationId });
  }

  function rejectApplication(programId, issueId, applicationId) {
    return callWorker("REJECT_APPLICATION", { programId, issueId, applicationId });
  }

  function unassignApplication(programId, issueId, applicationId) {
    return callWorker("UNASSIGN_APPLICATION", { programId, issueId, applicationId });
  }

  function addIssuesToWave(payload) {
    return callWorker("ADD_ISSUES_TO_WAVE", payload);
  }

  function updateIssueComplexity(programId, issueId, complexity) {
    return callWorker("UPDATE_COMPLEXITY", { programId, issueId, complexity });
  }

  function removeIssueFromWave(programId, issueId) {
    return callWorker("REMOVE_ISSUE_FROM_WAVE", { programId, issueId });
  }

  const DripsShared = {
    DEFAULTS,
    AUTO_DEFAULTS,
    UUID_RE,
    parseWaveContext,
    buildIssueUrl,
    isUuid,
    normalizeIssueId,
    extractIssueId,
    parseRepoInput,
    extractRepoFromText,
    parseIssueNumbers,
    complexityToPoints,
    complexityLabel,
    getIssuePoints,
    rankRepoIssuesByPriority,
    formatApplyReportText,
    apiBase,
    getSettings,
    getAutoSettings,
    saveSettings,
    saveAutoSettings,
    getHistory,
    pushHistory,
    getLocal,
    setLocal,
    getAutoLog,
    pushAutoLog,
    clearAutoLog,
    getAutoQuota,
    setAutoQuota,
    getLastTargetedReport,
    setLastTargetedReport,
    getAutoApplied,
    isAutoApplied,
    markAutoApplied,
    callWorker,
    applyToIssue,
    resolveProgramId,
    fetchApplierCount,
    searchRepos,
    resolveRepo,
    applyTargetedIssues,
    scanNow,
    getAutoStatus,
    getQuota,
    getQuotaDetails,
    withdrawApplication,
    openSidebar,
    getMaintainerRepos,
    getMaintainerRepoIssues,
    getIssueApplicants,
    acceptApplication,
    rejectApplication,
    unassignApplication,
    addIssuesToWave,
    updateIssueComplexity,
    removeIssueFromWave,
  };

  root.DripsShared = DripsShared;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = DripsShared;
  }
})();
