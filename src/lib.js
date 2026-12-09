// Shared helpers for the extension. Loaded before content.js (content script),
// by the popup, by the options page, and importScripts()'d by the worker.

(function () {
  const root = typeof globalThis !== "undefined" ? globalThis : self;

  const AUTO_DEFAULTS = {
    enabled: false,
    intervalMinutes: 5,
    scope: "all", // "all" | "favorites"
    maxPerScan: 20,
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
    autoApply: AUTO_DEFAULTS,
  };

  const UUID_RE =
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

  // Matches the Drips Wave issues URL, capturing the optional issue id.
  //   /wave/<program>/issues              -> list view
  //   /wave/<program>/issues/<issue-uuid> -> detail view
  const ISSUES_URL_RE = /^\/wave\/([^/]+)\/issues(?:\/([0-9a-f-]{36}))?/i;

  function parseWaveContext(url) {
    try {
      const u = new URL(url);
      const m = u.pathname.match(ISSUES_URL_RE);
      if (!m) return null;
      return {
        programSlug: m[1],
        issueId: m[2] ? m[2].toLowerCase() : null,
        isIssuesPage: true,
        isIssueDetail: Boolean(m[2]),
      };
    } catch (e) {
      return null;
    }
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

  // Accepts: https://github.com/owner/repo(.git), github.com/owner/repo,
  // git@github.com:owner/repo.git, or owner/repo.
  function parseRepoInput(input) {
    if (!input) return null;
    const text = String(input).trim();
    let m = text.match(
      /(?:https?:\/\/)?(?:www\.)?github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i,
    );
    if (!m) m = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (!m) return null;
    const owner = m[1].replace(/^git@/i, "");
    const repo = m[2].replace(/\.git$/i, "");
    if (!owner || !repo) return null;
    return {
      fullName: `${owner}/${repo}`.toLowerCase(),
      name: repo.toLowerCase(),
      url: `https://github.com/${owner}/${repo}`,
      owner,
    };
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

  async function saveAutoSettings(partial) {
    const current = await getAutoSettings();
    await saveSettings({ autoApply: { ...current, ...partial } });
  }

  function getHistory() {
    return new Promise((resolve) => {
      chrome.storage.local.get({ history: [] }, (items) => {
        resolve(Array.isArray(items.history) ? items.history : []);
      });
    });
  }

  async function pushHistory(entry) {
    const history = await getHistory();
    history.unshift({ ...entry, at: Date.now() });
    await new Promise((resolve) =>
      chrome.storage.local.set({ history: history.slice(0, 500) }, resolve),
    );
  }

  function getLocal(key, fallback) {
    return new Promise((resolve) => {
      chrome.storage.local.get({ [key]: fallback }, (items) =>
        resolve(items[key]),
      );
    });
  }

  async function getAutoLog() {
    const log = await getLocal("autoLog", []);
    return Array.isArray(log) ? log : [];
  }

  async function pushAutoLog(entry) {
    const log = await getAutoLog();
    log.unshift({ ...entry, at: Date.now() });
    await new Promise((resolve) =>
      chrome.storage.local.set({ autoLog: log.slice(0, 300) }, resolve),
    );
  }

  async function clearAutoLog() {
    await new Promise((resolve) =>
      chrome.storage.local.set({ autoLog: [] }, resolve),
    );
  }

  async function getAutoQuota() {
    const q = await getLocal("autoQuota", null);
    return q && typeof q === "object" ? q : null;
  }

  async function setAutoQuota(quota) {
    await new Promise((resolve) =>
      chrome.storage.local.set({ autoQuota: quota }, resolve),
    );
  }

  async function getAutoApplied() {
    const ids = await getLocal("autoApplied", []);
    return Array.isArray(ids) ? ids : [];
  }

  async function isAutoApplied(issueId) {
    const ids = await getAutoApplied();
    return ids.includes(issueId);
  }

  async function markAutoApplied(issueId) {
    const ids = await getAutoApplied();
    if (ids.includes(issueId)) return;
    ids.unshift(issueId);
    await new Promise((resolve) =>
      chrome.storage.local.set({ autoApplied: ids.slice(0, 5000) }, resolve),
    );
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

  // POST an application for a single issue. Uses the user's logged-in cookies
  // via the background worker so CORS/host permissions are handled centrally.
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

  const DripsShared = {
    DEFAULTS,
    AUTO_DEFAULTS,
    UUID_RE,
    parseWaveContext,
    isUuid,
    normalizeIssueId,
    extractIssueId,
    parseRepoInput,
    apiBase,
    getSettings,
    getAutoSettings,
    saveSettings,
    saveAutoSettings,
    getHistory,
    pushHistory,
    getAutoLog,
    pushAutoLog,
    clearAutoLog,
    getAutoQuota,
    setAutoQuota,
    getAutoApplied,
    isAutoApplied,
    markAutoApplied,
    callWorker,
    applyToIssue,
    resolveProgramId,
    fetchApplierCount,
    searchRepos,
    scanNow,
    getAutoStatus,
    getQuota,
    getQuotaDetails,
    withdrawApplication,
    openSidebar,
  };

  root.DripsShared = DripsShared;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = DripsShared;
  }
})();
