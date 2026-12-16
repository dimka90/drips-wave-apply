// Service worker: performs cookie-authenticated Drips Wave API calls (with
// single-flight 401 refresh), runs Targeted Repo + Issue # Apply, fixed
// quota-aware Auto-Apply, and Maintainer Dashboard / Triage / Bulk Add APIs.

importScripts("lib.js");

const S = self.DripsShared;
const API_BASE = S.apiBase();
const ALARM = "dripsAutoApplyScan";
const ALARM_QUOTA = "dripsQuotaWatch";
const UUID_RE = S.UUID_RE;
const programIdCache = new Map();
const metricsCache = new Map(); // userId -> { at, metrics }
const METRICS_TTL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;
let scanning = false;
let pendingRescan = null; // null | { manual: boolean }
let targetedRunning = false;
let bulkAddRunning = false;
let refreshInFlight = null;

function isExtensionSender(sender) {
  if (!sender) return false;
  if (chrome.runtime?.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  const extOrigin =
    typeof chrome.runtime?.getURL === "function" ? chrome.runtime.getURL("") : "";
  if (!extOrigin) return false;
  return Boolean(sender.url && sender.url.startsWith(extOrigin));
}

function isSafeHttpsUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    return u.protocol === "https:";
  } catch (_) {
    return false;
  }
}

// ---- network helpers -------------------------------------------------------
function extractError(data, status) {
  const errFields =
    data && typeof data === "object"
      ? [data.code, data.error, data.message]
          .filter((v) => typeof v === "string" && v.trim())
          .join(" ")
      : typeof data === "string"
        ? data
        : "";
  const lower = errFields.toLowerCase();

  if (data && typeof data === "object") {
    if (
      data.code === "liveness_checkpoint_required" ||
      lower.includes("liveness_checkpoint_required")
    ) {
      return "Drips requires a quick identity check — open drips.network/wave/checkpoint.";
    }
    if (
      data.code === "unverified_email" ||
      lower.includes("unverified_email")
    ) {
      return "Verify your GitHub primary email address before applying.";
    }
  }
  if (lower.includes("turnstile") || lower.includes("captcha")) {
    return "Drips requires a human verification (Turnstile) check — apply directly on the Drips page.";
  }
  if (status === 403 && lower.includes("suspended")) {
    return "Your Drips account is currently suspended (403).";
  }
  if (status === 403 && lower.includes("restricted")) {
    return "Your Drips account is currently restricted from this action (403).";
  }
  if (data && typeof data === "object") {
    return data.error || data.message || `HTTP ${status}`;
  }
  if (typeof data === "string" && data.trim()) {
    return data.trim().slice(0, 220);
  }
  if (status === 401) return "Not logged in to Drips — open drips.network/wave and sign in.";
  if (status === 403) return "Action not permitted (403) — check your Drips session or repo access.";
  if (status === 409) return "Conflict — already applied or already in Wave (409).";
  if (status === 429) return "Rate limited by Drips (429) — slow down and retry shortly.";
  return `HTTP ${status}`;
}

async function refreshSessionToken() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/token/refresh`, {
        method: "POST",
        credentials: "include",
      });
      return res.ok;
    } catch (_) {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function apiRequest(path, options = {}, allowRefresh = true) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  let res;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    : null;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      credentials: "include",
      ...options,
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (err) {
    if (timer) clearTimeout(timer);
    const isAbort = err?.name === "AbortError";
    return {
      ok: false,
      status: 0,
      data: null,
      error: isAbort
        ? "Request timed out — Drips API did not respond in time."
        : err?.message || "Network request failed",
    };
  }
  if (timer) clearTimeout(timer);

  if (res.status === 401 && allowRefresh) {
    const refreshed = await refreshSessionToken();
    if (refreshed) {
      return apiRequest(path, options, false);
    }
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_) {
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
  return apiRequest(path, { method: "GET" });
}

function mapRepoRecord(r) {
  const repoObj = r?.repo || r || {};
  const orgObj = r?.org || repoObj.org || {};
  return {
    waveProgramRepoId: r?.id || null,
    waveProgramId: r?.waveProgramId || null,
    status: r?.status || "approved",
    repoId: repoObj.id || r?.id || null,
    fullName: repoObj.gitHubRepoFullName || "",
    name: repoObj.gitHubRepoName || "",
    url: repoObj.gitHubRepoUrl || "",
    description: (repoObj.description || "").slice(0, 160),
    stars: repoObj.stargazersCount || 0,
    issueCount: r?.issueCount || 0,
    pointsMultiplier: r?.pointsMultiplier ?? null,
    pointsUsed: r?.pointsUsed ?? null,
    pointsBudget: r?.pointsBudget ?? null,
    pointsRemaining: r?.pointsRemaining ?? null,
    orgPointsUsed: r?.orgPointsUsed ?? null,
    orgPointsBudget: r?.orgPointsBudget ?? null,
    orgPointsRemaining: r?.orgPointsRemaining ?? null,
    userApplicationsUsed: r?.userApplicationsUsed ?? null,
    userApplicationsLimit: r?.userApplicationsLimit ?? null,
    userApplicationsRemaining: r?.userApplicationsRemaining ?? null,
    orgApplicationsUsed: r?.orgApplicationsUsed ?? null,
    orgApplicationsLimit: r?.orgApplicationsLimit ?? null,
    orgApplicationsRemaining: r?.orgApplicationsRemaining ?? null,
    orgLogin: orgObj.gitHubOrgLogin || "",
    orgId: orgObj.id || null,
  };
}

// ---- program & repo resolution ---------------------------------------------
async function getDefaultProgramId() {
  const r = await resolveProgramId("stellar");
  return r.ok ? r.programId : null;
}

async function resolveProgramId(slug) {
  if (!slug) return { ok: false, error: "Missing slug" };
  const clean = String(slug).trim().toLowerCase();
  if (clean === "contributors" || clean === "maintainers") {
    return resolveProgramId("stellar");
  }
  if (programIdCache.has(clean)) {
    return { ok: true, programId: programIdCache.get(clean) };
  }
  const res = await apiGet(`/wave-programs/${encodeURIComponent(clean)}`);
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  if (res.data && res.data.id) {
    programIdCache.set(clean, res.data.id);
    return { ok: true, programId: res.data.id };
  }
  return { ok: false, error: "Program not found" };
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
  const pid = await normalizeProgramId(
    auto.programId || auto.programSlug || "stellar",
  );
  if (!pid) throw new Error("Wave program not found");
  if (pid !== auto.programId) await S.saveAutoSettings({ programId: pid });
  return pid;
}

async function searchRepos(programId, query) {
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  if (!pid) return { ok: false, error: "Wave program not found" };
  const q = String(query || "").trim();
  const path = `/wave-programs/${pid}/repos?limit=50${
    q ? `&search=${encodeURIComponent(q)}` : ""
  }`;
  const res = await apiGet(path);
  if (!res.ok) return res;
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  const repos = rows.map(mapRepoRecord);
  return { ok: true, repos, total: res.data?.pagination?.total || repos.length };
}

async function resolveRepo(programId, rawInput) {
  const text = String(rawInput || "").trim();
  if (!text) return { ok: false, error: "Enter a repo URL or owner/repo." };

  let pid;
  try {
    pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  } catch (err) {
    return { ok: false, error: err?.message || "Wave program not found" };
  }

  const parsed = S.parseRepoInput(text);
  if (parsed) {
    // 1. Exact authenticated lookup by owner/repo fullName
    const exact = await apiGet(
      `/wave-programs/${pid}/repos/applications?repoFullNames=${encodeURIComponent(
        parsed.displayFullName,
      )}`,
    );
    if (exact.ok && Array.isArray(exact.data?.data)) {
      const hit = exact.data.data.find(
        (r) =>
          (r.repo?.gitHubRepoFullName || "").toLowerCase() === parsed.fullName,
      );
      if (hit) {
        if (hit.status && hit.status !== "approved") {
          return {
            ok: false,
            error: `${parsed.displayFullName} is currently "${hit.status}" (not approved for this Wave).`,
          };
        }
        return { ok: true, repo: mapRepoRecord(hit) };
      }
    }

    // 2. Public search by repo name (paginated up to 3 pages)
    for (let page = 1; page <= 3; page++) {
      const res = await apiGet(
        `/wave-programs/${pid}/repos?limit=50&page=${page}&search=${encodeURIComponent(
          parsed.name,
        )}`,
      );
      if (!res.ok) {
        if (page === 1) return res;
        break;
      }
      const rows = Array.isArray(res.data?.data) ? res.data.data : [];
      const hit = rows.find(
        (r) =>
          (r.repo?.gitHubRepoFullName || "").toLowerCase() === parsed.fullName,
      );
      if (hit) {
        return { ok: true, repo: mapRepoRecord(hit) };
      }
      if (!res.data?.pagination?.hasNextPage) break;
    }
    return {
      ok: false,
      error: `${parsed.displayFullName} was not found in approved repos for this Wave.`,
    };
  }

  // Fallback for bare project / repo name without owner (e.g. "predinex-stellar")
  const res = await searchRepos(pid, text);
  if (!res.ok) return res;
  const lower = text.toLowerCase();
  const exactName = res.repos.filter(
    (r) => r.name.toLowerCase() === lower || r.fullName.toLowerCase() === lower,
  );
  const picked =
    exactName.length === 1
      ? exactName[0]
      : res.repos.length === 1
        ? res.repos[0]
        : null;

  if (picked) {
    // Enrich with authenticated per-repo / per-org application limits when available
    if (picked.fullName && picked.userApplicationsLimit == null) {
      const exact = await apiGet(
        `/wave-programs/${pid}/repos/applications?repoFullNames=${encodeURIComponent(
          picked.fullName,
        )}`,
      );
      if (exact.ok && Array.isArray(exact.data?.data)) {
        const hit = exact.data.data.find(
          (r) =>
            (r.repo?.gitHubRepoFullName || "").toLowerCase() ===
            picked.fullName.toLowerCase(),
        );
        if (hit && (!hit.status || hit.status === "approved")) {
          return { ok: true, repo: mapRepoRecord(hit) };
        }
      }
    }
    return { ok: true, repo: picked };
  }

  if (res.repos.length > 1) {
    const sorted = [...res.repos].sort((a, b) => {
      const aStarts = a.name.toLowerCase().startsWith(lower) ? 0 : 1;
      const bStarts = b.name.toLowerCase().startsWith(lower) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return (b.issueCount || 0) - (a.issueCount || 0);
    });
    return {
      ok: false,
      error: `Multiple repos match "${text}" — pick one from the list below or enter owner/repo.`,
      candidates: sorted.slice(0, 6),
    };
  }
  return { ok: false, error: `No approved repo found matching "${text}".` };
}

// ---- contributor core calls ------------------------------------------------
async function applyToIssue(issueId, message, programId) {
  if (!UUID_RE.test(String(issueId || ""))) {
    return { ok: false, status: 0, error: "Invalid issue id" };
  }
  const cleanMsg = String(message || "").trim();
  if (cleanMsg.length < 10) {
    return {
      ok: false,
      status: 400,
      error: "Application message must be at least 10 characters.",
    };
  }
  if (cleanMsg.length > 2000) {
    return {
      ok: false,
      status: 400,
      error: "Application message must be 2,000 characters or fewer.",
    };
  }
  const pid =
    (await normalizeProgramId(programId)) || (await getDefaultProgramId());
  if (!pid) {
    return { ok: false, status: 0, error: "Could not resolve Wave program" };
  }
  return apiRequest(`/wave-programs/${pid}/issues/${issueId}/applications`, {
    method: "POST",
    body: JSON.stringify({ applicationText: cleanMsg }),
  });
}

async function applicantCount(programId, issueId) {
  if (!issueId) return { ok: false, error: "Missing issueId" };
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  const res = await apiGet(
    `/wave-programs/${pid}/issues/${issueId}/applications?limit=50`,
  );
  if (!res.ok) return res;
  const total =
    res.data?.pagination?.total ??
    (Array.isArray(res.data?.data) ? res.data.data.length : 0);
  return { ok: true, count: total };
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

function buildPendingRepoCounts(quotaDetails) {
  const counts = new Map();
  const appliedIssueIds = new Set();
  const apps = Array.isArray(quotaDetails?.applications)
    ? quotaDetails.applications
    : [];
  for (const app of apps) {
    if (app.issue?.id) appliedIssueIds.add(app.issue.id);
    if (app.countsTowardQuota === false) continue;
    const fullName = (app.issue?.repo?.gitHubRepoFullName || "").toLowerCase();
    if (!fullName) continue;
    counts.set(fullName, (counts.get(fullName) || 0) + 1);
  }
  return { counts, appliedIssueIds };
}

async function withdrawApplication(programId, issueId, applicationId) {
  if (!issueId || !applicationId) {
    return { ok: false, error: "Missing withdraw parameters" };
  }
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  const res = await apiRequest(
    `/wave-programs/${pid}/issues/${issueId}/applications/${applicationId}/withdraw`,
    { method: "POST" },
  );
  if (res.ok) {
    const details = await getQuotaDetails(pid);
    if (details.ok) await saveQuotaSnapshot(details);
    await S.pushAutoLog({
      kind: "summary",
      text: `Withdrawn application ${applicationId} for issue ${issueId}.`,
      issueId,
    });
  }
  return res;
}

// ---- targeted repo + issue number lookup & batch apply ---------------------
// Resolves multiple issue numbers on a single repo efficiently:
// 1. Runs bounded-parallel search lookups (concurrency 4) and indexes every returned
//    issue by gitHubIssueNumber into a run-local Map.
// 2. If any requested numbers are still missing, scans up to 4 pages (limit=100)
//    ONCE for the whole batch and indexes all returned issues into the same Map,
//    avoiding N*4 redundant page requests.
async function lookupIssuesByNumbersBatch(
  programId,
  repoId,
  issueNumbers,
  { includeBacklog = false } = {},
) {
  const byNumber = new Map();
  const uniqueNums = Array.from(
    new Set(
      (issueNumbers || [])
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  );
  if (!uniqueNums.length) return byNumber;

  const filterParams = includeBacklog
    ? "&mine=true&eligibleForWaveProgram=true"
    : `&waveProgramId=${encodeURIComponent(programId)}`;

  const indexRows = (rows) => {
    for (const item of Array.isArray(rows) ? rows : []) {
      const n = Number(item?.gitHubIssueNumber);
      if (Number.isInteger(n) && n > 0 && !byNumber.has(n)) {
        byNumber.set(n, item);
      }
    }
  };

  // Phase 1: bounded parallel exact search (4 in flight at a time)
  const CONCURRENCY = 4;
  let cursor = 0;
  async function worker() {
    while (cursor < uniqueNums.length) {
      const targetNum = uniqueNums[cursor++];
      if (byNumber.has(targetNum)) continue;
      const searchRes = await apiGet(
        `/issues?limit=100&repoId=${encodeURIComponent(
          repoId,
        )}${filterParams}&search=${encodeURIComponent(String(targetNum))}`,
      );
      if (searchRes.ok && Array.isArray(searchRes.data?.data)) {
        indexRows(searchRes.data.data);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, uniqueNums.length) }, worker),
  );

  // Phase 2: single shared paginated fallback if any numbers weren't returned by search
  const missing = () => uniqueNums.filter((n) => !byNumber.has(n));
  if (missing().length > 0) {
    for (let page = 1; page <= 4; page++) {
      const pageRes = await apiGet(
        `/issues?limit=100&page=${page}&repoId=${encodeURIComponent(
          repoId,
        )}${filterParams}&sortBy=createdAt`,
      );
      if (!pageRes.ok || !Array.isArray(pageRes.data?.data)) break;
      indexRows(pageRes.data.data);
      if (missing().length === 0 || !pageRes.data?.pagination?.hasNextPage) {
        break;
      }
    }
  }

  return byNumber;
}

function isEligibleRepoIssue(issue) {
  return Boolean(
    issue &&
      issue.id &&
      issue.state === "open" &&
      !issue.assignedApplicant &&
      !issue.prLink &&
      !issue.hasPr &&
      !issue.completedAt &&
      !issue.resolvedInWave,
  );
}

async function fetchRepoOpenIssues(programId, repoId, minNeeded = 4) {
  const seen = new Set();
  const issues = [];
  const basePath =
    `/issues?limit=100&waveProgramId=${encodeURIComponent(programId)}` +
    `&repoId=${encodeURIComponent(repoId)}` +
    `&state=open&applicantAssigned=false&hasPr=false&appliedToByUserCurrentWave=false` +
    `&sortBy=points&sortOrder=desc`;

  let lastErr = null;
  let topPts = null;
  let eligibleCount = 0;
  let partial = false;
  for (let page = 1; page <= 3; page++) {
    const res = await apiGet(`${basePath}&page=${page}`);
    if (!res.ok) {
      lastErr = res;
      if (issues.length > 0) partial = true;
      break;
    }
    const rows = Array.isArray(res.data?.data) ? res.data.data : [];
    for (const row of rows) {
      if (!row?.id || seen.has(row.id)) continue;
      seen.add(row.id);
      issues.push(row);
      if (isEligibleRepoIssue(row)) {
        eligibleCount++;
        const pts = S.getIssuePoints(row);
        if (topPts === null || pts > topPts) topPts = pts;
      }
    }
    const hasNext = Boolean(res.data?.pagination?.hasNextPage);
    if (!hasNext || rows.length === 0) break;
    const lastPts = S.getIssuePoints(rows[rows.length - 1]);
    if (
      topPts !== null &&
      eligibleCount >= Math.max(20, minNeeded * 3) &&
      lastPts < topPts
    ) {
      break;
    }
    if (page === 3 && hasNext) {
      partial = true;
    }
  }

  if (!issues.length && lastErr) {
    return { ok: false, status: lastErr.status, error: lastErr.error };
  }
  return { ok: true, issues, partial };
}

function isTerminalApplyError(res) {
  if (!res) return false;
  if (res.status === 401 || res.status === 403 || res.status === 429) {
    return true;
  }
  const msg = String(res.error || "").toLowerCase();
  return (
    msg.includes("application limit") ||
    msg.includes("limit reached") ||
    msg.includes("maximum applications") ||
    msg.includes("per-repo") ||
    msg.includes("per-org") ||
    msg.includes("quota") ||
    msg.includes("no active wave") ||
    msg.includes("turnstile") ||
    msg.includes("captcha") ||
    msg.includes("suspended") ||
    msg.includes("restricted") ||
    msg.includes("identity check")
  );
}

function summarizePointTiers(issues) {
  const counts = new Map();
  for (const issue of issues || []) {
    const pts = S.getIssuePoints(issue);
    counts.set(pts, (counts.get(pts) || 0) + 1);
  }
  const entries = [...counts.entries()].sort((a, b) => b[0] - a[0]);
  const tierCounts = {};
  for (const [pts, cnt] of entries) {
    tierCounts[pts] = cnt;
  }
  const text = entries.map(([pts, cnt]) => `${cnt}×${pts}`).join(", ");
  return { tierCounts, text: text ? `${text} pts` : "" };
}

async function applyTargetedIssues(payload = {}) {
  const {
    repoInput,
    issueNumbers: rawNumbers,
    message: rawMessage,
    maxPerRepo: rawMaxPerRepo,
    programId: rawProgramId,
    dryRun = false,
  } = payload;

  if (!dryRun && targetedRunning) {
    return { ok: false, error: "A targeted apply batch is already running." };
  }
  if (!dryRun && scanning) {
    return {
      ok: false,
      error: "Background Auto-Apply scan is running — retry in a moment.",
    };
  }

  const hasRawNumbers = Array.isArray(rawNumbers)
    ? rawNumbers.length > 0
    : Boolean(String(rawNumbers ?? "").trim());
  const numbers = hasRawNumbers
    ? Array.isArray(rawNumbers)
      ? rawNumbers.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : S.parseIssueNumbers(rawNumbers)
    : [];
  const autoPick = !hasRawNumbers;
  if (hasRawNumbers && !numbers.length) {
    return {
      ok: false,
      error:
        "No valid issue numbers found. Enter numbers (e.g. 200, 300, 400) or leave Issue numbers blank to auto-pick top-point issues.",
    };
  }

  // Acquire the live-run lock synchronously before any await to prevent TOCTOU races
  if (!dryRun) targetedRunning = true;
  try {
    const settings = await S.getSettings();
    const message = String(
      rawMessage !== undefined ? rawMessage : settings.message || "",
    ).trim();
    if (!dryRun && message.length < 10) {
      return {
        ok: false,
        error: "Application message must be at least 10 characters.",
      };
    }
    if (!dryRun && message.length > 2000) {
      return {
        ok: false,
        error: "Application message must be 2,000 characters or fewer.",
      };
    }

    let pid;
    try {
      pid = (await normalizeProgramId(rawProgramId)) || (await ensureProgramId());
    } catch (err) {
      return { ok: false, error: err?.message || "Wave program not found" };
    }

    const resolved = await resolveRepo(pid, repoInput);
    if (!resolved.ok || !resolved.repo) {
      return {
        ok: false,
        error: resolved.error || "Could not resolve repository.",
        candidates: resolved.candidates,
      };
    }
    const repo = resolved.repo;
    const repoKey = (repo.fullName || "").toLowerCase();
    const maxPerRepo = Math.max(
      1,
      Math.min(20, Number(rawMaxPerRepo) || Number(settings.maxPerRepo) || 4),
    );

    // Fetch live quota AND either specific issue #s OR all open Wave issues for Auto-Pick
    const [quotaBefore, issueLookup] = await Promise.all([
      getQuotaDetails(pid),
      autoPick
        ? fetchRepoOpenIssues(pid, repo.repoId, maxPerRepo)
        : lookupIssuesByNumbersBatch(pid, repo.repoId, numbers, {
            includeBacklog: false,
          }),
    ]);

    if (!quotaBefore.ok && !dryRun) {
      return {
        ok: false,
        status: quotaBefore.status,
        error:
          quotaBefore.error || "Could not read your Drips quota — sign in first.",
      };
    }
    if (autoPick && !issueLookup.ok) {
      return {
        ok: false,
        status: issueLookup.status,
        error:
          issueLookup.error || "Could not fetch open Wave issues for this repo.",
      };
    }
    if (quotaBefore.ok) await saveQuotaSnapshot(quotaBefore);

    const { counts: repoPendingCounts, appliedIssueIds } = quotaBefore.ok
      ? buildPendingRepoCounts(quotaBefore)
      : { counts: new Map(), appliedIssueIds: new Set() };

    const effectiveMaxPerRepo =
      repo.userApplicationsLimit !== null && repo.userApplicationsLimit !== undefined
        ? Math.min(maxPerRepo, Number(repo.userApplicationsLimit))
        : maxPerRepo;
    let repoUsed = Math.max(
      repoPendingCounts.get(repoKey) || 0,
      repo.userApplicationsUsed !== null && repo.userApplicationsUsed !== undefined
        ? Number(repo.userApplicationsUsed)
        : 0,
    );
    let orgRemaining =
      repo.orgApplicationsRemaining !== null && repo.orgApplicationsRemaining !== undefined
        ? Number(repo.orgApplicationsRemaining)
        : null;
    let globalRemaining = quotaBefore.ok ? Number(quotaBefore.remaining ?? 0) : null;
    const globalLimit = quotaBefore.ok ? Number(quotaBefore.limit ?? 15) : 15;

    const items = [];
    let applied = 0;
    let ready = 0;
    let skipped = 0;
    let failed = 0;
    let batchStopReason = null;
    let poolStats = null;
    let autoPickNote = null;
    const delayMs = Number(settings.bulkDelayMs) || 400;

    if (autoPick) {
      const eligible = (issueLookup.issues || []).filter(
        (issue) => isEligibleRepoIssue(issue) && !appliedIssueIds.has(issue.id),
      );
      const ranked = S.rankRepoIssuesByPriority(eligible);
      const tiers = summarizePointTiers(ranked);
      const partialPool = Boolean(issueLookup.partial);
      poolStats = {
        totalOpen: (issueLookup.issues || []).length,
        eligibleCount: ranked.length,
        tierCounts: tiers.tierCounts,
        partial: partialPool,
      };

      const repoSlotsLeft = Math.max(0, effectiveMaxPerRepo - repoUsed);
      let slotsAvailable = repoSlotsLeft;
      if (orgRemaining !== null) {
        slotsAvailable = Math.min(slotsAvailable, Math.max(0, orgRemaining));
      }
      if (globalRemaining !== null) {
        slotsAvailable = Math.min(slotsAvailable, Math.max(0, globalRemaining));
      }

      if (repoSlotsLeft <= 0) {
        autoPickNote = `Per-repo limit already reached (${repoUsed}/${effectiveMaxPerRepo}).`;
      } else if (orgRemaining !== null && orgRemaining <= 0) {
        autoPickNote = "Per-org application limit reached for this repo's org.";
      } else if (globalRemaining !== null && globalRemaining <= 0) {
        autoPickNote = `Global application limit reached (${globalLimit}/${globalLimit}).`;
      } else if (!ranked.length) {
        autoPickNote =
          "No eligible open unassigned issues available in this repo.";
      } else {
        autoPickNote =
          `Pool: ${ranked.length} eligible (${tiers.text})` +
          (partialPool ? " · partial pool" : "");
        let consecutiveFailures = 0;
        let conflictSkips = 0;
        const MAX_CONFLICT_SKIPS = 12;

        for (let idx = 0; idx < ranked.length; idx++) {
          const issue = ranked[idx];
          if ((dryRun ? ready : applied) >= slotsAvailable) break;
          const num = issue.gitHubIssueNumber;
          const baseItem = {
            issueNumber: num,
            issueId: issue.id,
            title: issue.title || `Issue #${num}`,
            points: S.getIssuePoints(issue),
            complexity: issue.complexity || null,
            pendingApplicationsCount: Number(issue.pendingApplicationsCount || 0),
          };

          if (dryRun) {
            ready++;
            repoUsed++;
            if (orgRemaining !== null) orgRemaining--;
            if (globalRemaining !== null) globalRemaining--;
            items.push({
              ...baseItem,
              status: "ready",
              reason:
                baseItem.pendingApplicationsCount > 0
                  ? `${baseItem.pendingApplicationsCount} existing applicant(s)`
                  : "Open · 0 applicants",
            });
            continue;
          }

          const res = await applyToIssue(issue.id, message, pid);
          if (res.ok) {
            applied++;
            repoUsed++;
            consecutiveFailures = 0;
            appliedIssueIds.add(issue.id);
            if (orgRemaining !== null) orgRemaining--;
            if (globalRemaining !== null) globalRemaining--;
            await S.markAutoApplied(issue.id);
            await S.pushHistory({
              issueId: issue.id,
              issueNumber: num,
              programId: pid,
              message,
              source: "auto_pick",
              ok: true,
              status: res.status,
              title: baseItem.title,
              repo: repo.fullName,
              points: baseItem.points,
            });
            await S.pushAutoLog({
              kind: "applied",
              issueId: issue.id,
              title: `#${num} ${baseItem.title}`,
              repo: repo.fullName,
              status: res.status,
              manual: true,
            });
            items.push({
              ...baseItem,
              status: "applied",
              reason:
                baseItem.pendingApplicationsCount > 0
                  ? `${baseItem.pendingApplicationsCount} existing applicant(s)`
                  : "",
            });
          } else if (res.status === 409) {
            if (isTerminalApplyError(res)) {
              failed++;
              items.push({
                ...baseItem,
                status: "failed",
                reason: res.error || "Conflict — application limit reached.",
              });
              break;
            }
            skipped++;
            conflictSkips++;
            appliedIssueIds.add(issue.id);
            items.push({
              ...baseItem,
              status: "already_applied",
              reason: "You already applied to this issue — trying next.",
            });
            if (conflictSkips >= MAX_CONFLICT_SKIPS) break;
          } else {
            failed++;
            consecutiveFailures++;
            await S.pushHistory({
              issueId: issue.id,
              issueNumber: num,
              programId: pid,
              message,
              source: "auto_pick",
              ok: false,
              status: res.status,
              error: res.error,
              title: baseItem.title,
              repo: repo.fullName,
            });
            items.push({
              ...baseItem,
              status: "failed",
              reason: res.error || `HTTP ${res.status}`,
            });
            if (isTerminalApplyError(res) || consecutiveFailures >= 2) {
              break;
            }
          }

          if (applied < slotsAvailable && idx < ranked.length - 1 && delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
      }
    } else {
      const issueByNumber = issueLookup;
      for (let idx = 0; idx < numbers.length; idx++) {
        const num = numbers[idx];
        if (batchStopReason) {
          failed++;
          items.push({
            issueNumber: num,
            status: "failed",
            reason: `Stopped: ${batchStopReason}`,
          });
          continue;
        }

        const issue = issueByNumber.get(num) || null;

        if (!issue) {
          skipped++;
          items.push({
            issueNumber: num,
            status: "not_found",
            reason: "Not found in this Wave for this repo.",
          });
          continue;
        }

        const baseItem = {
          issueNumber: num,
          issueId: issue.id,
          title: issue.title || `Issue #${num}`,
          points: S.getIssuePoints(issue),
          complexity: issue.complexity || null,
          pendingApplicationsCount: Number(issue.pendingApplicationsCount || 0),
        };

        if (appliedIssueIds.has(issue.id)) {
          skipped++;
          items.push({
            ...baseItem,
            status: "already_applied",
            reason: "Already in your active applications.",
          });
          continue;
        }

        if (issue.state !== "open" || issue.completedAt || issue.resolvedInWave) {
          skipped++;
          items.push({
            ...baseItem,
            status: "closed",
            reason:
              issue.state !== "open"
                ? `Issue is ${issue.state}.`
                : "Already resolved in a Wave.",
          });
          continue;
        }

        if (issue.assignedApplicant) {
          skipped++;
          const assignee =
            issue.assignedApplicant.gitHubUsername || "another contributor";
          items.push({
            ...baseItem,
            status: "already_assigned",
            reason: `Already assigned to @${assignee}.`,
          });
          continue;
        }

        if (issue.prLink || issue.hasPr) {
          skipped++;
          items.push({
            ...baseItem,
            status: "has_pr",
            reason: "Already has a linked PR.",
          });
          continue;
        }

        if (repoUsed >= effectiveMaxPerRepo) {
          skipped++;
          items.push({
            ...baseItem,
            status: "repo_cap_reached",
            reason: `Per-repo limit reached (${repoUsed}/${effectiveMaxPerRepo}).`,
          });
          continue;
        }

        if (orgRemaining !== null && orgRemaining <= 0) {
          skipped++;
          items.push({
            ...baseItem,
            status: "repo_cap_reached",
            reason: "Per-org application limit reached for this repo's org.",
          });
          continue;
        }

        if (globalRemaining !== null && globalRemaining <= 0) {
          skipped++;
          items.push({
            ...baseItem,
            status: "quota_full",
            reason: `Global application limit reached (${globalLimit}/${globalLimit}).`,
          });
          continue;
        }

        if (dryRun) {
          ready++;
          repoUsed++;
          if (orgRemaining !== null) orgRemaining--;
          if (globalRemaining !== null) globalRemaining--;
          items.push({
            ...baseItem,
            status: "ready",
            reason:
              baseItem.pendingApplicationsCount > 0
                ? `${baseItem.pendingApplicationsCount} existing applicant(s)`
                : "Open · 0 applicants",
          });
          continue;
        }

        const res = await applyToIssue(issue.id, message, pid);
        if (res.ok) {
          applied++;
          repoUsed++;
          appliedIssueIds.add(issue.id);
          if (orgRemaining !== null) orgRemaining--;
          if (globalRemaining !== null) globalRemaining--;
          await S.markAutoApplied(issue.id);
          await S.pushHistory({
            issueId: issue.id,
            issueNumber: num,
            programId: pid,
            message,
            source: "targeted",
            ok: true,
            status: res.status,
            title: baseItem.title,
            repo: repo.fullName,
            points: baseItem.points,
          });
          await S.pushAutoLog({
            kind: "applied",
            issueId: issue.id,
            title: `#${num} ${baseItem.title}`,
            repo: repo.fullName,
            status: res.status,
            manual: true,
          });
          items.push({
            ...baseItem,
            status: "applied",
            reason: "",
          });
        } else if (res.status === 409) {
          if (isTerminalApplyError(res)) {
            failed++;
            batchStopReason = res.error || "application limit reached";
            items.push({
              ...baseItem,
              status: "failed",
              reason: res.error || "Conflict — application limit reached.",
            });
          } else {
            skipped++;
            appliedIssueIds.add(issue.id);
            items.push({
              ...baseItem,
              status: "already_applied",
              reason: "You already applied to this issue.",
            });
          }
        } else {
          failed++;
          if (isTerminalApplyError(res)) {
            batchStopReason = res.error || `HTTP ${res.status}`;
          }
          await S.pushHistory({
            issueId: issue.id,
            issueNumber: num,
            programId: pid,
            message,
            source: "targeted",
            ok: false,
            status: res.status,
            error: res.error,
            title: baseItem.title,
            repo: repo.fullName,
          });
          items.push({
            ...baseItem,
            status: "failed",
            reason: res.error || `HTTP ${res.status}`,
          });
        }

        if (!batchStopReason && idx < numbers.length - 1 && delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }

    let quotaAfter = quotaBefore.ok
      ? {
          used: quotaBefore.used,
          limit: quotaBefore.limit,
          remaining: quotaBefore.remaining,
        }
      : null;

    if (!dryRun && applied > 0) {
      const refreshed = await getQuotaDetails(pid);
      if (refreshed.ok) {
        await saveQuotaSnapshot(refreshed);
        quotaAfter = {
          used: refreshed.used,
          limit: refreshed.limit,
          remaining: refreshed.remaining,
        };
      }
    }

    const report = {
      ok: true,
      dryRun,
      autoPick,
      autoPickNote,
      poolStats,
      programId: pid,
      repoInput: String(repoInput || ""),
      repo,
      maxPerRepo: effectiveMaxPerRepo,
      repoPendingAfter: repoUsed,
      summary: {
        total: autoPick ? items.length : numbers.length,
        applied,
        ready,
        skipped,
        failed,
      },
      quotaBefore: quotaBefore.ok
        ? {
            used: quotaBefore.used,
            limit: quotaBefore.limit,
            remaining: quotaBefore.remaining,
          }
        : null,
      quotaAfter,
      items,
      completedAt: Date.now(),
    };

    if (!dryRun) {
      await S.setLastTargetedReport(report);
    }
    return report;
  } finally {
    if (!dryRun) {
      targetedRunning = false;
      drainPendingRescan();
    }
  }
}

// ---- auto-apply scanner (fixed Favorites repoId queries + per-repo cap) ----
function qualifies(issue) {
  return (
    issue.state === "open" &&
    !issue.prLink &&
    !issue.hasPr &&
    !issue.completedAt &&
    !issue.resolvedInWave &&
    Number(issue.pendingApplicationsCount || 0) === 0 &&
    !issue.assignedApplicant
  );
}

function drainPendingRescan() {
  if (!pendingRescan || scanning || targetedRunning) return;
  const req = pendingRescan;
  pendingRescan = null;
  setTimeout(async () => {
    if (scanning || targetedRunning) {
      pendingRescan = {
        manual: Boolean(req.manual || pendingRescan?.manual),
      };
      return;
    }
    if (!req.manual) {
      const auto = await S.getAutoSettings();
      if (!auto.enabled) return;
    }
    runScan(Boolean(req.manual));
  }, 250);
}

async function runScan(manual = false) {
  if (scanning) {
    return { ok: false, error: "Scan already running" };
  }
  if (targetedRunning) {
    pendingRescan = { manual: Boolean(manual || pendingRescan?.manual) };
    return { ok: true, queued: true, applied: 0, failed: 0, skipped: 0 };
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
  const maxPerRepo = Math.max(
    1,
    Math.min(20, Number(auto.maxPerRepo) || Number(settings.maxPerRepo) || 4),
  );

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
      return {
        ok: true,
        applied: 0,
        failed: 0,
        skipped: 0,
        limited: true,
        remaining: 0,
      };
    }

    if (message.length < 10) {
      await S.pushAutoLog({
        kind: "error",
        text: "Auto-apply paused: application message must be at least 10 characters.",
      });
      throw new Error("Application message must be at least 10 characters");
    }

    const { counts: repoPendingCounts, appliedIssueIds } =
      buildPendingRepoCounts(quota);
    const already = new Set([
      ...appliedIssueIds,
      ...(await S.getAutoApplied()),
      ...(await S.getHistory())
        .filter((h) => h && h.ok)
        .map((h) => h.issueId)
        .filter(Boolean),
    ]);

    // Fetch candidates: query each favorite repo directly by repoId when scope === "favorites"
    let issues = [];
    if (auto.scope === "favorites") {
      const favs = (auto.favorites || []).filter((f) => f && f.repoId);
      if (!favs.length) {
        await S.pushAutoLog({
          kind: "summary",
          text: "Favorites scope selected, but no favorite repos are configured.",
          manual,
        });
        return {
          ok: true,
          applied: 0,
          failed: 0,
          skipped: 0,
          remaining,
        };
      }
      for (const fav of favs) {
        const favKey = (fav.fullName || "").toLowerCase();
        if (favKey && (repoPendingCounts.get(favKey) || 0) >= maxPerRepo) {
          continue;
        }
        const path =
          `/issues?limit=50&waveProgramId=${encodeURIComponent(programId)}` +
          `&repoId=${encodeURIComponent(fav.repoId)}` +
          `&state=open&hasApplications=false&applicantAssigned=false&hasPr=false` +
          `&sortBy=createdAt`;
        const list = await apiGet(path);
        if (list.ok && Array.isArray(list.data?.data)) {
          issues.push(...list.data.data);
        }
      }
    } else {
      const path =
        `/issues?limit=100&waveProgramId=${encodeURIComponent(programId)}` +
        `&state=open&hasApplications=false&applicantAssigned=false&hasPr=false` +
        `&sortBy=createdAt`;
      const list = await apiGet(path);
      if (!list.ok) throw new Error(list.error || `HTTP ${list.status}`);
      issues = Array.isArray(list.data?.data) ? list.data.data : [];
    }

    const seenIds = new Set();
    const candidates = issues.filter((issue) => {
      if (!issue?.id || seenIds.has(issue.id)) return false;
      seenIds.add(issue.id);
      if (!qualifies(issue)) return false;
      if (already.has(issue.id)) return false;
      return true;
    });

    const perScan = Math.max(1, Math.min(200, Number(auto.maxPerScan) || 20));
    const limit = Math.min(perScan, remaining);

    // Enforce per-repo cap while selecting targets
    const plannedRepoCounts = new Map(repoPendingCounts);
    const targets = [];
    for (const issue of candidates) {
      if (targets.length >= limit) break;
      const rk = (issue.repo?.gitHubRepoFullName || "").toLowerCase();
      const usedInRepo = plannedRepoCounts.get(rk) || 0;
      if (rk && usedInRepo >= maxPerRepo) continue;
      targets.push(issue);
      if (rk) plannedRepoCounts.set(rk, usedInRepo + 1);
    }
    skipped = candidates.length - targets.length;

    for (const issue of targets) {
      const res = await applyToIssue(issue.id, message, programId);
      const repoName = issue.repo?.gitHubRepoFullName || "unknown repo";
      const common = {
        kind: res.ok ? "applied" : "error",
        issueId: issue.id,
        title: `#${issue.gitHubIssueNumber ?? "?"} ${issue.title}`,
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
          issueNumber: issue.gitHubIssueNumber,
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
          issueNumber: issue.gitHubIssueNumber,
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
    drainPendingRescan();
  }
}

function triggerRescanOrQueue(manual = false) {
  if (scanning || targetedRunning) {
    pendingRescan = { manual: Boolean(manual || pendingRescan?.manual) };
    return Promise.resolve({ ok: true, queued: true });
  }
  return runScan(Boolean(manual));
}

// ---- maintainer APIs (Overview, Applicant Triage, Bulk Add to Wave) --------
async function getMaintainerRepos(programId) {
  let pid;
  try {
    pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  } catch (err) {
    return { ok: false, error: err?.message || "Wave program not found" };
  }

  const res = await apiGet(`/wave-program-repos?status=approved&limit=50`);
  if (!res.ok) return res;
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  const mapped = rows
    .filter((r) => !pid || !r.waveProgramId || r.waveProgramId === pid)
    .map(mapRepoRecord);
  return { ok: true, programId: pid, repos: mapped };
}

async function getMaintainerRepoIssues(programId, repoId, mode = "pending") {
  if (!repoId) return { ok: false, error: "Select a repository first." };
  let pid;
  try {
    pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  } catch (err) {
    return { ok: false, error: err?.message || "Wave program not found" };
  }

  let path;
  if (mode === "backlog") {
    // Drips requires mine=true&eligibleForWaveProgram=true to list unadded backlog issues on your repos
    path = `/issues?limit=50&repoId=${encodeURIComponent(
      repoId,
    )}&mine=true&eligibleForWaveProgram=true&state=open&isInWaveProgram=false&sortBy=createdAt`;
  } else if (mode === "open") {
    path = `/issues?limit=50&repoId=${encodeURIComponent(
      repoId,
    )}&mine=true&waveProgramId=${encodeURIComponent(pid)}&state=open&sortBy=updatedAt`;
  } else {
    // pending review: open Wave issues with applications and not yet assigned
    path = `/issues?limit=50&repoId=${encodeURIComponent(
      repoId,
    )}&mine=true&waveProgramId=${encodeURIComponent(
      pid,
    )}&state=open&hasApplications=true&applicantAssigned=false&sortBy=updatedAt`;
  }

  const res = await apiGet(path);
  if (!res.ok) return res;
  const rows = Array.isArray(res.data?.data) ? res.data.data : [];
  const issues = rows.map((i) => ({
    id: i.id,
    gitHubIssueNumber: i.gitHubIssueNumber,
    title: i.title,
    state: i.state,
    complexity: i.complexity || null,
    points: i.points ?? (i.complexity ? S.complexityToPoints(i.complexity) : null),
    pendingApplicationsCount: Number(i.pendingApplicationsCount || 0),
    assignedApplicant: i.assignedApplicant
      ? {
          id: i.assignedApplicant.id,
          gitHubUsername: i.assignedApplicant.gitHubUsername,
          gitHubAvatarUrl: i.assignedApplicant.gitHubAvatarUrl,
          dueDate: i.assignedApplicant.dueDate || null,
        }
      : null,
    prLink: i.prLink || null,
    waveProgramId: i.waveProgramId || null,
    labels: Array.isArray(i.labels) ? i.labels.slice(0, 4).map((l) => l.name) : [],
    repoFullName: i.repo?.gitHubRepoFullName || "",
  }));

  return {
    ok: true,
    mode,
    issues,
    total: res.data?.pagination?.total ?? issues.length,
  };
}

async function fetchUserCodeMetrics(userId) {
  if (!userId) return null;
  const cached = metricsCache.get(userId);
  if (cached && Date.now() - cached.at < METRICS_TTL_MS) {
    return cached.metrics;
  }
  const res = await apiGet(`/users/${encodeURIComponent(userId)}/code-metrics`);
  if (!res.ok || !res.data?.metrics) return null;
  const m = res.data.metrics;
  const compact = {
    ossScoreBin: m.oss_composite?.bin || null,
    mergedPrsValue: m.total_merged_prs?.value ?? null,
    mergedPrsBin: m.total_merged_prs?.bin || null,
    mergeRateValue:
      typeof m.pr_merge_rate?.value === "number"
        ? Math.round(m.pr_merge_rate.value * 100)
        : null,
    mergeRateBin: m.pr_merge_rate?.bin || null,
  };
  metricsCache.set(userId, { at: Date.now(), metrics: compact });
  if (metricsCache.size > 200) {
    const oldest = metricsCache.keys().next().value;
    if (oldest) metricsCache.delete(oldest);
  }
  return compact;
}

async function getIssueApplicants(programId, issueId) {
  if (!issueId) return { ok: false, error: "Missing issueId" };
  let pid;
  try {
    pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  } catch (err) {
    return { ok: false, error: err?.message || "Wave program not found" };
  }

  const res = await apiGet(
    `/wave-programs/${pid}/issues/${encodeURIComponent(
      issueId,
    )}/applications?limit=50&sortBy=createdAt&sortOrder=asc`,
  );
  if (!res.ok) return res;

  const rawApps = Array.isArray(res.data?.data) ? res.data.data : [];
  // Enrich first 15 active applicants with cached OSS code-metrics
  const enriched = await Promise.all(
    rawApps.map(async (app, idx) => {
      const userId = app.applicant?.id;
      const shouldFetchMetrics =
        idx < 15 && (app.status === "pending" || app.status === "accepted");
      const codeMetrics = shouldFetchMetrics
        ? await fetchUserCodeMetrics(userId)
        : null;
      return {
        id: app.id,
        status: app.status,
        applicationText: app.applicationText || "",
        appliedAt: app.appliedAt,
        applicant: {
          id: userId,
          gitHubUsername: app.applicant?.gitHubUsername || "unknown",
          gitHubAvatarUrl: app.applicant?.gitHubAvatarUrl || null,
          verified: Boolean(app.applicant?.verified),
          currentWaveAssignmentCount: app.applicant?.currentWaveAssignmentCount,
          currentWavePointsEarned: app.applicant?.currentWavePointsEarned,
          currentWaveIssuesResolved: app.applicant?.currentWaveIssuesResolved,
          currentWaveSameOrgQuotaRemaining:
            app.applicant?.currentWaveSameOrgQuotaRemaining,
        },
        codeMetrics,
      };
    }),
  );

  return { ok: true, applications: enriched };
}

async function acceptApplication(programId, issueId, applicationId) {
  if (!issueId || !applicationId) {
    return { ok: false, error: "Missing parameters" };
  }
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  return apiRequest(
    `/wave-programs/${pid}/issues/${encodeURIComponent(
      issueId,
    )}/applications/${encodeURIComponent(applicationId)}/accept`,
    { method: "POST" },
  );
}

async function rejectApplication(programId, issueId, applicationId) {
  if (!issueId || !applicationId) {
    return { ok: false, error: "Missing parameters" };
  }
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  return apiRequest(
    `/wave-programs/${pid}/issues/${encodeURIComponent(
      issueId,
    )}/applications/${encodeURIComponent(applicationId)}/reject`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

async function unassignApplication(programId, issueId, applicationId) {
  if (!issueId || !applicationId) {
    return { ok: false, error: "Missing parameters" };
  }
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  return apiRequest(
    `/wave-programs/${pid}/issues/${encodeURIComponent(
      issueId,
    )}/applications/${encodeURIComponent(applicationId)}/unassign`,
    { method: "POST" },
  );
}

async function updateIssueComplexity(programId, issueId, complexity) {
  if (!issueId || !["small", "medium", "large"].includes(complexity)) {
    return { ok: false, error: "Invalid issueId or complexity." };
  }
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  return apiRequest(
    `/wave-programs/${pid}/issues/${encodeURIComponent(issueId)}/complexity`,
    {
      method: "PATCH",
      body: JSON.stringify({ complexity }),
    },
  );
}

async function removeIssueFromWave(programId, issueId) {
  if (!issueId) return { ok: false, error: "Missing issueId" };
  const pid = (await normalizeProgramId(programId)) || (await ensureProgramId());
  return apiRequest(
    `/wave-programs/${pid}/issues/${encodeURIComponent(issueId)}`,
    { method: "DELETE" },
  );
}

async function addIssuesToWave(payload = {}) {
  if (bulkAddRunning) {
    return { ok: false, error: "A bulk Wave add is already running." };
  }
  const {
    programId: rawProgramId,
    repoId,
    issues: directIssues = [], // [{ id, gitHubIssueNumber, title }]
    issueNumbers: rawNumbers = [],
    complexity = "medium",
  } = payload;

  if (!["small", "medium", "large"].includes(complexity)) {
    return { ok: false, error: "Complexity must be small, medium, or large." };
  }

  bulkAddRunning = true;
  try {
    let pid;
    try {
      pid = (await normalizeProgramId(rawProgramId)) || (await ensureProgramId());
    } catch (err) {
      return { ok: false, error: err?.message || "Wave program not found" };
    }

    const settings = await S.getSettings();
    const delayMs = Number(settings.bulkDelayMs) || 350;

    const queue = [];
    const seenIds = new Set();
    const results = [];
    let added = 0;
    let skipped = 0;
    let failed = 0;

    for (const item of Array.isArray(directIssues) ? directIssues : []) {
      if (!item?.id || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      queue.push({
        id: item.id,
        issueNumber: item.gitHubIssueNumber ?? item.issueNumber ?? null,
        title: item.title || "",
      });
    }

    const parsedNumbers = Array.isArray(rawNumbers)
      ? rawNumbers.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : S.parseIssueNumbers(rawNumbers);

    if (parsedNumbers.length && !repoId) {
      return {
        ok: false,
        error: "Select a repository before adding issue numbers.",
      };
    }

    const foundByNum = parsedNumbers.length
      ? await lookupIssuesByNumbersBatch(pid, repoId, parsedNumbers, {
          includeBacklog: true,
        })
      : new Map();

    for (const num of parsedNumbers) {
      const found = foundByNum.get(num) || null;
      if (!found) {
        skipped++;
        results.push({
          issueNumber: num,
          status: "not_found",
          reason:
            "Issue not found in Drips for this repo (make sure GitHub synced it).",
        });
        continue;
      }
      if (found.waveProgramId === pid) {
        skipped++;
        results.push({
          issueNumber: num,
          issueId: found.id,
          title: found.title,
          status: "already_in_wave",
          reason: "Already added to this Wave.",
        });
        continue;
      }
      if (found.state !== "open") {
        skipped++;
        results.push({
          issueNumber: num,
          issueId: found.id,
          title: found.title,
          status: "closed",
          reason: `Issue is ${found.state}.`,
        });
        continue;
      }
      if (!seenIds.has(found.id)) {
        seenIds.add(found.id);
        queue.push({
          id: found.id,
          issueNumber: found.gitHubIssueNumber ?? num,
          title: found.title || "",
        });
      }
    }

    for (const item of queue) {
      const res = await apiRequest(`/wave-programs/${pid}/issues`, {
        method: "POST",
        body: JSON.stringify({ issueId: item.id, complexity }),
      });
      if (res.ok) {
        added++;
        results.push({
          issueNumber: item.issueNumber,
          issueId: item.id,
          title: item.title,
          complexity,
          points: S.complexityToPoints(complexity),
          status: "added",
          reason: "",
        });
      } else if (res.status === 409) {
        skipped++;
        results.push({
          issueNumber: item.issueNumber,
          issueId: item.id,
          title: item.title,
          status: "already_in_wave",
          reason: "Already in this Wave.",
        });
      } else {
        failed++;
        results.push({
          issueNumber: item.issueNumber,
          issueId: item.id,
          title: item.title,
          status: "failed",
          reason: res.error || `HTTP ${res.status}`,
        });
        if (res.status === 401 || res.status === 403) break;
      }
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    }

    return {
      ok: true,
      complexity,
      summary: { added, skipped, failed, total: results.length },
      items: results,
    };
  } finally {
    bulkAddRunning = false;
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
    const wasAtLimit = (auto.lastError || "").includes(
      "Application limit reached",
    );

    if (
      previousRemaining !== null &&
      previousRemaining <= 0 &&
      remainingNow > 0
    ) {
      await S.pushAutoLog({
        kind: "summary",
        text: `Slot freed (${details.used}/${details.limit}). Resuming auto-apply.`,
      });
      await S.saveAutoSettings({ lastError: null });
      await triggerRescanOrQueue();
    } else if (remainingNow > 0 && wasAtLimit) {
      await S.saveAutoSettings({ lastError: null });
    } else if (remainingNow <= 0 && !wasAtLimit) {
      await S.saveAutoSettings({
        lastError: `Application limit reached (${details.limit}/${details.limit}). Waiting for a slot to free.`,
      });
    }
  } catch (_) {
    // Next watch tick will retry.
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

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: false })
    .catch(() => {});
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
    scheduleAlarm();
  }
});

// ---- message API -----------------------------------------------------------
// Only APPLY, PROGRAM_ID, and APPLICANT_COUNT are callable from content.js.
// All other actions are restricted strictly to extension pages (Side Panel, Popup, Options).
const EXTENSION_ONLY_ACTIONS = new Set([
  "SEARCH_REPOS",
  "RESOLVE_REPO",
  "AUTO_STATUS",
  "QUOTA",
  "QUOTA_DETAILS",
  "TARGETED_APPLY",
  "SCAN_NOW",
  "WITHDRAW",
  "MAINTAINER_REPOS",
  "MAINTAINER_ISSUES",
  "ISSUE_APPLICANTS",
  "ACCEPT_APPLICATION",
  "REJECT_APPLICATION",
  "UNASSIGN_APPLICATION",
  "ADD_ISSUES_TO_WAVE",
  "UPDATE_COMPLEXITY",
  "REMOVE_ISSUE_FROM_WAVE",
  "OPEN_SIDEBAR",
  "OPEN_TAB",
]);

function replyAsync(promise, sendResponse) {
  Promise.resolve(promise)
    .then((res) => sendResponse(res))
    .catch((err) =>
      sendResponse({
        ok: false,
        status: 0,
        error: err?.message || String(err || "Unexpected background error"),
      }),
    );
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id && chrome.runtime?.id && sender.id !== chrome.runtime.id) {
    return false;
  }
  if (!msg || !msg.type) return false;
  if (EXTENSION_ONLY_ACTIONS.has(msg.type) && !isExtensionSender(sender)) {
    sendResponse({ ok: false, status: 403, error: "Forbidden sender" });
    return false;
  }

  switch (msg.type) {
    case "APPLY":
      return replyAsync(applyToIssue(msg.issueId, msg.message, msg.programId), sendResponse);
    case "PROGRAM_ID":
      return replyAsync(resolveProgramId(msg.slug), sendResponse);
    case "APPLICANT_COUNT":
      return replyAsync(applicantCount(msg.programId, msg.issueId), sendResponse);
    case "SEARCH_REPOS":
      return replyAsync(searchRepos(msg.programId, msg.query), sendResponse);
    case "RESOLVE_REPO":
      return replyAsync(resolveRepo(msg.programId, msg.repoInput), sendResponse);
    case "TARGETED_APPLY":
      return replyAsync(applyTargetedIssues(msg), sendResponse);
    case "SCAN_NOW":
      return replyAsync(runScan(true), sendResponse);
    case "AUTO_STATUS":
      return replyAsync(
        S.getAutoSettings().then((auto) => ({ ok: true, ...auto, running: scanning })),
        sendResponse,
      );
    case "QUOTA":
      return replyAsync(getQuota(msg.programId), sendResponse);
    case "QUOTA_DETAILS":
      return replyAsync(getQuotaDetails(msg.programId), sendResponse);
    case "WITHDRAW":
      return replyAsync(
        withdrawApplication(msg.programId, msg.issueId, msg.applicationId).then(
          async (r) => {
            if (r.ok) {
              const auto = await S.getAutoSettings();
              if (auto.enabled) await triggerRescanOrQueue();
            }
            return r;
          },
        ),
        sendResponse,
      );
    case "MAINTAINER_REPOS":
      return replyAsync(getMaintainerRepos(msg.programId), sendResponse);
    case "MAINTAINER_ISSUES":
      return replyAsync(
        getMaintainerRepoIssues(msg.programId, msg.repoId, msg.mode),
        sendResponse,
      );
    case "ISSUE_APPLICANTS":
      return replyAsync(getIssueApplicants(msg.programId, msg.issueId), sendResponse);
    case "ACCEPT_APPLICATION":
      return replyAsync(
        acceptApplication(msg.programId, msg.issueId, msg.applicationId),
        sendResponse,
      );
    case "REJECT_APPLICATION":
      return replyAsync(
        rejectApplication(msg.programId, msg.issueId, msg.applicationId),
        sendResponse,
      );
    case "UNASSIGN_APPLICATION":
      return replyAsync(
        unassignApplication(msg.programId, msg.issueId, msg.applicationId),
        sendResponse,
      );
    case "ADD_ISSUES_TO_WAVE":
      return replyAsync(addIssuesToWave(msg), sendResponse);
    case "UPDATE_COMPLEXITY":
      return replyAsync(
        updateIssueComplexity(msg.programId, msg.issueId, msg.complexity),
        sendResponse,
      );
    case "REMOVE_ISSUE_FROM_WAVE":
      return replyAsync(
        removeIssueFromWave(msg.programId, msg.issueId),
        sendResponse,
      );
    case "OPEN_SIDEBAR":
      if (chrome.sidePanel && chrome.sidePanel.open) {
        return replyAsync(
          chrome.sidePanel.open({ windowId: msg.windowId }).then(() => ({ ok: true })),
          sendResponse,
        );
      }
      sendResponse({ ok: false, error: "Side panel is unavailable" });
      return false;
    case "OPEN_TAB":
      if (isSafeHttpsUrl(msg.url)) {
        chrome.tabs.create({ url: msg.url });
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: "Only https:// URLs can be opened." });
      }
      return false;
    default:
      return false;
  }
});

scheduleAlarm();
