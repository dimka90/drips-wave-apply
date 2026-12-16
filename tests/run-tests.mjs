import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const S = require(path.join(ROOT, "src/lib.js"));

let passed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}

test("manifest.json is valid MV3 and all referenced files exist", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, "2.0.0");
  assert.ok(
    !manifest.permissions.includes("scripting"),
    "Unused scripting permission should be removed for least-privilege security",
  );
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.side_panel.default_path)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.action.default_popup)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.options_ui.page)));
  for (const cs of manifest.content_scripts) {
    for (const f of [...(cs.js || []), ...(cs.css || [])]) {
      assert.ok(fs.existsSync(path.join(ROOT, f)), `Missing file: ${f}`);
    }
  }
});

test("parseWaveContext handles contributors, maintainers, and program slugs accurately", () => {
  const contribDetail = S.parseWaveContext(
    "https://www.drips.network/wave/contributors/issues/3943f134-c24f-42f8-be55-d01748bb3f58?",
  );
  assert.equal(contribDetail.viewRole, "contributors");
  assert.equal(contribDetail.programSlug, null);
  assert.equal(contribDetail.isIssueDetail, true);
  assert.equal(contribDetail.issueId, "3943f134-c24f-42f8-be55-d01748bb3f58");

  const mntList = S.parseWaveContext(
    "https://www.drips.network/wave/maintainers/issues",
  );
  assert.equal(mntList.viewRole, "maintainers");
  assert.equal(mntList.programSlug, null);
  assert.equal(mntList.isIssueDetail, false);

  const progDetail = S.parseWaveContext(
    "https://www.drips.network/wave/stellar/issues/3943f134-c24f-42f8-be55-d01748bb3f58",
  );
  assert.equal(progDetail.programSlug, "stellar");
  assert.equal(progDetail.isIssueDetail, true);
});

test("parseRepoInput, extractRepoFromText, and parseIssueNumbers handle all user formats", () => {
  assert.equal(
    S.parseRepoInput("https://github.com/Invoice-Liquidity-Network/ILN-Smart-Contract")
      .fullName,
    "invoice-liquidity-network/iln-smart-contract",
  );
  assert.equal(
    S.parseRepoInput("Invoice-Liquidity-Network/ILN-Smart-Contract").name,
    "iln-smart-contract",
  );
  assert.equal(
    S.parseRepoInput("https://github.com/owner/repo/issues/200").fullName,
    "owner/repo",
  );
  assert.equal(
    S.extractRepoFromText("check https://github.com/acme/demo/issues/42 and #43")
      .displayFullName,
    "acme/demo",
  );

  assert.deepEqual(S.parseIssueNumbers("200, 300, 400"), [200, 300, 400]);
  assert.deepEqual(S.parseIssueNumbers("#1254 #1255, #1254"), [1254, 1255]);
  assert.deepEqual(S.parseIssueNumbers("1254-1257, 1260"), [1254, 1255, 1256, 1257, 1260]);
  assert.deepEqual(
    S.parseIssueNumbers(
      "https://github.com/a/b/issues/10\nhttps://github.com/a/b/issues/20 #30",
    ),
    [10, 20, 30],
  );
  // Range span safety cap prevents huge expansions
  assert.equal(S.parseIssueNumbers("1-99999").length, 50);
});

test("complexity helpers and formatApplyReportText produce crisp copyable reports", () => {
  assert.equal(S.complexityToPoints("small"), 100);
  assert.equal(S.complexityToPoints("medium"), 150);
  assert.equal(S.complexityToPoints("large"), 200);
  assert.equal(S.complexityLabel("large"), "High");

  const txt = S.formatApplyReportText({
    dryRun: false,
    repo: { fullName: "Invoice-Liquidity-Network/ILN-Smart-Contract" },
    summary: { applied: 2, skipped: 1, failed: 0 },
    quotaAfter: { used: 6, limit: 15, remaining: 9 },
    items: [
      {
        issueNumber: 200,
        issueId: "11111111-1111-1111-1111-111111111111",
        title: "Add fixture",
        points: 200,
        status: "applied",
      },
      {
        issueNumber: 300,
        issueId: "22222222-2222-2222-2222-222222222222",
        title: "Old issue",
        status: "already_assigned",
        reason: "Already assigned to @alice.",
      },
    ],
  });
  assert.ok(txt.includes("Invoice-Liquidity-Network/ILN-Smart-Contract"));
  assert.ok(txt.includes("[APPLIED] #200 — Add fixture [200 pts]"));
  assert.ok(txt.includes("https://www.drips.network/wave/stellar/issues/11111111-1111-1111-1111-111111111111"));
  assert.ok(txt.includes("[ASSIGNED] #300 — Old issue (Already assigned to @alice.)"));
  assert.equal(
    S.buildIssueUrl("11111111-1111-1111-1111-111111111111", "maintainers"),
    "https://www.drips.network/wave/maintainers/issues/11111111-1111-1111-1111-111111111111",
  );
});

test("ui.js avoids unsafe innerHTML sinks and blocking window.confirm dialogs", () => {
  const uiJs = fs.readFileSync(path.join(ROOT, "src/ui.js"), "utf8");
  assert.ok(!uiJs.includes(".innerHTML"), "Expected zero innerHTML usage in src/ui.js for XSS safety");
  assert.ok(!uiJs.includes("window.confirm("), "Expected non-blocking inline confirm instead of window.confirm in Side Panel");
  assert.ok(uiJs.includes("wireInlineConfirm"), "Expected inline 2-click confirm helper");
  assert.ok(uiJs.includes("chrome.tabs.onActivated"), "Expected live tab sync in Side Panel");
  const spHtml = fs.readFileSync(path.join(ROOT, "src/sidepanel.html"), "utf8");
  assert.ok(spHtml.includes('id="tabContributor"') && spHtml.includes('id="tabMaintainer"'));
  assert.ok(spHtml.includes('id="targetRepo"') && spHtml.includes('id="targetIssues"'));
  assert.ok(spHtml.includes('id="reportCard"') && spHtml.includes('id="copyReportBtn"'));
  assert.ok(spHtml.includes('id="mntRepoSelect"') && spHtml.includes('id="mntBulkCard"'));
});

function bootMockWorker(fetchHandler) {
  const syncStore = {
    message: "Hello maintainer, I can implement this cleanly.",
    bulkDelayMs: 0,
    maxPerRepo: 4,
    autoApply: {
      ...S.AUTO_DEFAULTS,
      favorites: [
        {
          repoId: "repo-fav-1",
          fullName: "Invoice-Liquidity-Network/ILN-Smart-Contract",
          name: "ILN-Smart-Contract",
        },
      ],
    },
  };
  const localStore = { history: [], autoLog: [], autoApplied: [] };
  let messageListener = null;

  const openedTabs = [];
  const chromeMock = {
    runtime: {
      id: "ext-test-id",
      getURL: (p = "") => `chrome-extension://ext-test-id/${p}`,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: {
        addListener: (fn) => {
          messageListener = fn;
        },
      },
    },
    tabs: {
      create: (opts) => openedTabs.push(opts),
    },
    alarms: {
      clear: async () => true,
      create: () => {},
      onAlarm: { addListener: () => {} },
    },
    sidePanel: {
      setPanelBehavior: async () => {},
    },
    storage: {
      onChanged: { addListener: () => {} },
      sync: {
        get: (defaults, cb) => cb({ ...defaults, ...syncStore }),
        set: (partial, cb) => {
          Object.assign(syncStore, partial);
          cb && cb();
        },
      },
      local: {
        get: (defaults, cb) => {
          const out = {};
          for (const k of Object.keys(defaults)) {
            out[k] = k in localStore ? localStore[k] : defaults[k];
          }
          cb(out);
        },
        set: (partial, cb) => {
          Object.assign(localStore, partial);
          cb && cb();
        },
      },
    },
  };

  const ctx = vm.createContext({
    chrome: chromeMock,
    AbortController,
    URL,
    URLSearchParams,
    Date,
    Set,
    Map,
    Array,
    RegExp,
    String,
    Number,
    Boolean,
    Math,
    Object,
    JSON,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    fetch: fetchHandler,
    importScripts: () => {},
  });
  ctx.self = ctx;
  ctx.globalThis = ctx;
  ctx.DripsShared = null;

  const libSrc = fs.readFileSync(path.join(ROOT, "src/lib.js"), "utf8");
  const bgSrc = fs.readFileSync(path.join(ROOT, "src/background.js"), "utf8");
  vm.runInContext(libSrc, ctx);
  vm.runInContext(bgSrc, ctx);

  function send(msg, customSender = null) {
    const sender = customSender || {
      id: "ext-test-id",
      url: "chrome-extension://ext-test-id/src/sidepanel.html",
    };
    return new Promise((resolve) => {
      messageListener(msg, sender, resolve);
    });
  }
  return { send, syncStore, localStore, openedTabs };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  };
}

test("background TARGETED_APPLY enforces 4-per-repo cap, resolves issue #s, retries 401 refresh, and returns report", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const repoId = "5f018475-406b-4bb6-a3d7-6e7514868a22";
  const appliedPosts = [];
  let refreshedOnce = false;

  const issuesDb = {
    200: {
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaa200",
      gitHubIssueNumber: 200,
      title: "Add V2 migration fixture",
      state: "open",
      points: 200,
      complexity: "large",
      pendingApplicationsCount: 0,
      assignedApplicant: null,
      prLink: null,
    },
    201: {
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaa201",
      gitHubIssueNumber: 201,
      title: "Harden storage checks",
      state: "open",
      points: 150,
      complexity: "medium",
      pendingApplicationsCount: 1,
      assignedApplicant: null,
      prLink: null,
    },
    202: {
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaa202",
      gitHubIssueNumber: 202,
      title: "Third open issue hits 4/4 repo cap",
      state: "open",
      points: 200,
      complexity: "large",
      pendingApplicationsCount: 0,
      assignedApplicant: null,
      prLink: null,
    },
    203: {
      id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaa203",
      gitHubIssueNumber: 203,
      title: "Already assigned issue",
      state: "open",
      points: 100,
      complexity: "small",
      pendingApplicationsCount: 0,
      assignedApplicant: { gitHubUsername: "bob" },
      prLink: null,
    },
  };

  let failFirstQuotaWith401 = true;

  const { send, localStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === "/api/auth/token/refresh" && opts.method === "POST") {
      refreshedOnce = true;
      return jsonResponse({ accessToken: "fresh-token" }, 200);
    }
    if (p === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-1",
            waveProgramId: pid,
            status: "approved",
            issueCount: 18,
            pointsUsed: 1800,
            pointsBudget: 25000,
            pointsRemaining: 23200,
            repo: {
              id: repoId,
              gitHubRepoName: "ILN-Smart-Contract",
              gitHubRepoFullName: "Invoice-Liquidity-Network/ILN-Smart-Contract",
              gitHubRepoUrl: "https://github.com/Invoice-Liquidity-Network/ILN-Smart-Contract",
            },
          },
        ],
      });
    }
    if (p === `/api/wave-programs/${pid}/quotas/applications/details`) {
      if (failFirstQuotaWith401) {
        failFirstQuotaWith401 = false;
        return jsonResponse({ error: "Expired" }, 401);
      }
      // User already has 2 pending applications on ILN-Smart-Contract -> only 2 more fit under cap=4!
      const apps = [
        {
          id: "app-old-1",
          status: "pending",
          countsTowardQuota: true,
          issue: {
            id: "old-issue-1",
            gitHubIssueNumber: 101,
            title: "Existing 1",
            repo: { gitHubRepoFullName: "Invoice-Liquidity-Network/ILN-Smart-Contract" },
          },
        },
        {
          id: "app-old-2",
          status: "pending",
          countsTowardQuota: true,
          issue: {
            id: "old-issue-2",
            gitHubIssueNumber: 102,
            title: "Existing 2",
            repo: { gitHubRepoFullName: "Invoice-Liquidity-Network/ILN-Smart-Contract" },
          },
        },
      ];
      return jsonResponse({
        used: 2 + appliedPosts.length,
        limit: 15,
        remaining: 13 - appliedPosts.length,
        applications: apps,
      });
    }
    if (p === "/api/issues") {
      const search = u.searchParams.get("search");
      const hit = search ? issuesDb[Number(search)] : null;
      return jsonResponse({
        data: hit ? [hit] : [],
        pagination: { hasNextPage: false },
      });
    }
    if (p.endsWith("/applications") && opts.method === "POST") {
      const m = p.match(/\/issues\/([^/]+)\/applications$/);
      appliedPosts.push(m[1]);
      return jsonResponse({ id: "new-app-" + appliedPosts.length, status: "pending" }, 201);
    }
    return jsonResponse({ error: "Unhandled " + p }, 404);
  });

  // 1. Dry-run preview does NOT POST applications
  const preview = await send({
    type: "TARGETED_APPLY",
    repoInput: "https://github.com/Invoice-Liquidity-Network/ILN-Smart-Contract",
    issueNumbers: [200, 201, 202, 203, 999],
    message: "Hello maintainer, I can implement this cleanly.",
    maxPerRepo: 4,
    programId: pid,
    dryRun: true,
  });
  assert.equal(preview.ok, true);
  assert.equal(refreshedOnce, true, "Expected single-flight 401 token refresh");
  assert.equal(appliedPosts.length, 0, "Dry run must never POST applications");
  assert.equal(preview.summary.ready, 2);
  assert.equal(preview.summary.skipped, 3);
  assert.equal(preview.items[2].status, "repo_cap_reached");
  assert.equal(preview.items[3].status, "already_assigned");
  assert.equal(preview.items[4].status, "not_found");

  // 2. Live apply sends exactly 2 POSTs (#200 and #201) and stops #202 at 4/4 repo cap
  const live = await send({
    type: "TARGETED_APPLY",
    repoInput: "Invoice-Liquidity-Network/ILN-Smart-Contract",
    issueNumbers: [200, 201, 202, 203, 999],
    message: "Hello maintainer, I can implement this cleanly.",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(live.ok, true);
  assert.equal(live.summary.applied, 2);
  assert.equal(live.summary.skipped, 3);
  assert.equal(live.summary.failed, 0);
  assert.deepEqual(appliedPosts, [
    "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaa200",
    "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaa201",
  ]);
  assert.ok(localStore.lastTargetedReport, "Expected report persisted for sidebar reopen");
  assert.equal(localStore.lastTargetedReport.summary.applied, 2);
});

test("background Favorites auto-scanner queries favorite repos directly by repoId and respects per-repo cap", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const requestedUrls = [];
  const postedIds = [];

  const { send, syncStore } = bootMockWorker(async (url, opts = {}) => {
    requestedUrls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith("/quotas/applications/details")) {
      return jsonResponse({ used: 0, limit: 15, remaining: 15, applications: [] });
    }
    if (u.pathname === "/api/issues") {
      assert.equal(
        u.searchParams.get("repoId"),
        "repo-fav-1",
        "Favorites scan must query favorite repo directly via repoId",
      );
      return jsonResponse({
        data: [1, 2, 3, 4, 5].map((n) => ({
          id: `bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbb0${n}`,
          gitHubIssueNumber: n,
          title: `Issue #${n}`,
          state: "open",
          pendingApplicationsCount: 0,
          assignedApplicant: null,
          prLink: null,
          repo: {
            id: "repo-fav-1",
            gitHubRepoFullName: "Invoice-Liquidity-Network/ILN-Smart-Contract",
          },
        })),
      });
    }
    if (u.pathname.endsWith("/applications") && opts.method === "POST") {
      const m = u.pathname.match(/\/issues\/([^/]+)\/applications$/);
      postedIds.push(m[1]);
      return jsonResponse({ id: "app-" + postedIds.length }, 201);
    }
    return jsonResponse({}, 404);
  });

  syncStore.autoApply.scope = "favorites";
  syncStore.autoApply.maxPerRepo = 4;

  const res = await send({ type: "SCAN_NOW" });
  assert.equal(res.ok, true);
  assert.equal(res.applied, 4, "Should apply to at most 4 issues in one repo (per-repo cap)");
  assert.equal(res.skipped, 1, "5th issue in same repo should be deferred by per-repo cap");
  assert.equal(postedIds.length, 4);
});

test("background Maintainer APIs cover repos/budget, applicant metrics, assign/reject, and bulk add to Wave", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const repoId = "repo-own-1";
  const issue1 = "cccccccc-cccc-cccc-cccc-cccccccc0001";
  const issue2 = "cccccccc-cccc-cccc-cccc-cccccccc0002";
  const backlog1 = "dddddddd-dddd-dddd-dddd-dddddddd0010";
  let metricsFetches = 0;
  const waveAdds = [];
  const actionsTaken = [];

  const { send, syncStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === "/api/wave-program-repos") {
      return jsonResponse({
        data: [
          {
            id: "wpr-own",
            waveProgramId: pid,
            status: "approved",
            issueCount: 6,
            pointsUsed: 1200,
            pointsBudget: 20000,
            pointsRemaining: 18800,
            orgPointsRemaining: 50000,
            repo: {
              id: repoId,
              gitHubRepoName: "my-stellar-app",
              gitHubRepoFullName: "dimka90/my-stellar-app",
            },
          },
        ],
      });
    }
    if (p === "/api/issues") {
      if (u.searchParams.get("search") === "10") {
        return jsonResponse({
          data: [
            {
              id: backlog1,
              gitHubIssueNumber: 10,
              title: "Backlog issue 10",
              state: "open",
              waveProgramId: null,
            },
          ],
          pagination: { hasNextPage: false },
        });
      }
      if (u.searchParams.get("isInWaveProgram") === "false") {
        return jsonResponse({
          data: [
            {
              id: backlog1,
              gitHubIssueNumber: 10,
              title: "Backlog issue 10",
              state: "open",
              waveProgramId: null,
              labels: [{ name: "enhancement" }],
            },
          ],
          pagination: { total: 1 },
        });
      }
      return jsonResponse({
        data: [
          {
            id: issue1,
            gitHubIssueNumber: 5,
            title: "Build dashboard",
            state: "open",
            complexity: "large",
            points: 200,
            pendingApplicationsCount: 2,
            assignedApplicant: null,
          },
        ],
        pagination: { total: 1 },
      });
    }
    if (p === `/api/wave-programs/${pid}/issues/${issue1}/applications`) {
      return jsonResponse({
        data: [
          {
            id: "app-1",
            status: "pending",
            applicationText: "I have built Soroban contracts before.",
            appliedAt: "2026-12-15T10:00:00Z",
            applicant: {
              id: "user-1",
              gitHubUsername: "alice",
              verified: true,
              currentWaveIssuesResolved: 3,
            },
          },
        ],
      });
    }
    if (p === "/api/users/user-1/code-metrics") {
      metricsFetches++;
      return jsonResponse({
        metrics: {
          oss_composite: { bin: "Very High" },
          total_merged_prs: { value: 42, bin: "High" },
          pr_merge_rate: { value: 0.91, bin: "High" },
        },
      });
    }
    if (p.endsWith("/accept") || p.endsWith("/reject") || p.endsWith("/unassign")) {
      actionsTaken.push(p.split("/").pop());
      return jsonResponse({ ok: true });
    }
    if (p === `/api/wave-programs/${pid}/issues` && opts.method === "POST") {
      const body = JSON.parse(opts.body);
      waveAdds.push(body);
      return jsonResponse({ id: body.issueId, complexity: body.complexity }, 201);
    }
    if (p.endsWith("/complexity") && opts.method === "PATCH") {
      actionsTaken.push("complexity:" + JSON.parse(opts.body).complexity);
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ error: "Unhandled " + p }, 404);
  });

  // 1. Maintainer repos & budget
  const repos = await send({ type: "MAINTAINER_REPOS", programId: pid });
  assert.equal(repos.ok, true);
  assert.equal(repos.repos[0].pointsRemaining, 18800);

  // 2. Pending review issues + applicant triage with cached OSS metrics
  const pending = await send({
    type: "MAINTAINER_ISSUES",
    programId: pid,
    repoId,
    mode: "pending",
  });
  assert.equal(pending.ok, true);
  assert.equal(pending.issues.length, 1);

  const apps1 = await send({
    type: "ISSUE_APPLICANTS",
    programId: pid,
    issueId: issue1,
  });
  assert.equal(apps1.ok, true);
  assert.equal(apps1.applications[0].codeMetrics.ossScoreBin, "Very High");
  assert.equal(apps1.applications[0].codeMetrics.mergedPrsValue, 42);
  assert.equal(apps1.applications[0].codeMetrics.mergeRateValue, 91);

  // Second call uses 5-min in-memory metrics cache
  await send({ type: "ISSUE_APPLICANTS", programId: pid, issueId: issue1 });
  assert.equal(metricsFetches, 1, "Expected code-metrics cache hit");

  // 3. Assign, Reject, Complexity update
  assert.equal(
    (await send({ type: "ACCEPT_APPLICATION", programId: pid, issueId: issue1, applicationId: "app-1" })).ok,
    true,
  );
  assert.equal(
    (await send({ type: "REJECT_APPLICATION", programId: pid, issueId: issue1, applicationId: "app-2" })).ok,
    true,
  );
  assert.equal(
    (await send({ type: "UPDATE_COMPLEXITY", programId: pid, issueId: issue1, complexity: "medium" })).ok,
    true,
  );
  assert.deepEqual(actionsTaken, ["accept", "reject", "complexity:medium"]);

  // 4. Bulk Add Issues to Wave (by direct selection + pasted issue number)
  const addRes = await send({
    type: "ADD_ISSUES_TO_WAVE",
    programId: pid,
    repoId,
    issues: [{ id: issue2, gitHubIssueNumber: 6, title: "Second issue" }],
    issueNumbers: [10, 999],
    complexity: "large",
  });
  assert.equal(addRes.ok, true);
  assert.equal(addRes.summary.added, 2);
  assert.equal(addRes.summary.skipped, 1);
  assert.equal(waveAdds.length, 2);
  assert.equal(waveAdds[0].complexity, "large");
});

test("vetting hardening: sender isolation, https-only OPEN_TAB, backlog mine=true params, max-2000 check, and shared fallback paging", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const repoId = "repo-own-2";
  const seenIssueUrls = [];
  let pageFallbackCalls = 0;

  const { send, openedTabs } = bootMockWorker(async (url) => {
    const u = new URL(url);
    if (u.pathname === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-2",
            waveProgramId: pid,
            status: "approved",
            repo: {
              id: repoId,
              gitHubRepoName: "demo",
              gitHubRepoFullName: "dimka90/demo",
            },
          },
        ],
      });
    }
    if (u.pathname.endsWith("/quotas/applications/details")) {
      return jsonResponse({ used: 0, limit: 15, remaining: 15, applications: [] });
    }
    if (u.pathname === "/api/issues") {
      seenIssueUrls.push(u.search);
      // Simulate search returning empty so shared page fallback kicks in ONCE for multiple missing numbers
      if (!u.searchParams.get("search")) {
        pageFallbackCalls++;
        return jsonResponse({
          data: [
            { id: "eeeeeeee-eeee-eeee-eeee-eeeeeeee0501", gitHubIssueNumber: 501, title: "Issue 501", state: "open", points: 100 },
            { id: "eeeeeeee-eeee-eeee-eeee-eeeeeeee0502", gitHubIssueNumber: 502, title: "Issue 502", state: "open", points: 150 },
          ],
          pagination: { hasNextPage: false },
        });
      }
      return jsonResponse({ data: [], pagination: { hasNextPage: false } });
    }
    return jsonResponse({}, 404);
  });

  // 1. Content script sender must be rejected on privileged maintainer & tab actions
  const contentSender = {
    id: "ext-test-id",
    url: "https://www.drips.network/wave/contributors/issues",
  };
  const blockedAccept = await send(
    { type: "ACCEPT_APPLICATION", programId: pid, issueId: "i1", applicationId: "a1" },
    contentSender,
  );
  assert.equal(blockedAccept.ok, false);
  assert.equal(blockedAccept.status, 403);

  const blockedTab = await send(
    { type: "OPEN_TAB", url: "https://www.drips.network/wave" },
    contentSender,
  );
  assert.equal(blockedTab.ok, false);
  assert.equal(blockedTab.status, 403);

  // 2. OPEN_TAB blocks javascript: and http:, allows https:
  const badUrl = await send({ type: "OPEN_TAB", url: "javascript:alert(1)" });
  assert.equal(badUrl.ok, false);
  const badProto = await send({ type: "OPEN_TAB", url: "http://example.com" });
  assert.equal(badProto.ok, false);
  const goodUrl = await send({ type: "OPEN_TAB", url: "https://www.drips.network/wave" });
  assert.equal(goodUrl.ok, true);
  assert.equal(openedTabs.length, 1);

  // 3. Over-2000-char application message rejected cleanly before network POST
  const tooLong = await send({
    type: "TARGETED_APPLY",
    repoInput: "dimka90/demo",
    issueNumbers: [501],
    message: "x".repeat(2005),
    programId: pid,
    dryRun: false,
  });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.error.includes("2,000"));

  // 4. Shared fallback page scan runs ONCE (not 3*4 = 12 times!) for [501, 502, 503]
  const preview = await send({
    type: "TARGETED_APPLY",
    repoInput: "dimka90/demo",
    issueNumbers: [501, 502, 503],
    programId: pid,
    dryRun: true,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.summary.ready, 2);
  assert.equal(preview.summary.skipped, 1);
  assert.equal(pageFallbackCalls, 1, "Expected 1 shared page fallback call for entire batch");

  // 5. Maintainer backlog query includes mine=true and eligibleForWaveProgram=true
  seenIssueUrls.length = 0;
  await send({ type: "MAINTAINER_ISSUES", programId: pid, repoId, mode: "backlog" });
  assert.ok(
    seenIssueUrls.some(
      (q) =>
        q.includes("mine=true") &&
        q.includes("eligibleForWaveProgram=true") &&
        q.includes("isInWaveProgram=false"),
    ),
    "Expected mine=true&eligibleForWaveProgram=true&isInWaveProgram=false on backlog query",
  );
});

test("pass-2 vetting: server org cap, top-level org mapping, failed-history retry, and options XSS cleanliness", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const optJs = fs.readFileSync(path.join(ROOT, "src/options.js"), "utf8");
  assert.ok(!optJs.includes(".innerHTML"), "Expected zero innerHTML in src/options.js");
  const uiJs = fs.readFileSync(path.join(ROOT, "src/ui.js"), "utf8");
  assert.ok(uiJs.includes("mntViewSeq"), "Expected race-condition sequence guard in Maintainer view");
  assert.ok(uiJs.includes("chrome.storage?.onChanged"), "Expected live settings sync in Side Panel");

  // 1. Server orgApplicationsRemaining=1 caps TARGETED_APPLY after 1 issue even when repo cap is 4
  const { send, localStore, syncStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-orgcap",
            waveProgramId: pid,
            status: "approved",
            userApplicationsUsed: 0,
            userApplicationsLimit: 4,
            userApplicationsRemaining: 4,
            orgApplicationsUsed: 3,
            orgApplicationsLimit: 4,
            orgApplicationsRemaining: 1,
            org: { id: "org-1", gitHubOrgLogin: "acme-org" },
            repo: {
              id: "repo-org-1",
              gitHubRepoName: "alpha",
              gitHubRepoFullName: "acme-org/alpha",
            },
          },
        ],
      });
    }
    if (u.pathname.endsWith("/quotas/applications/details")) {
      return jsonResponse({ used: 3, limit: 15, remaining: 12, applications: [] });
    }
    if (u.pathname === "/api/issues") {
      if (u.searchParams.get("search") === "11") {
        return jsonResponse({
          data: [{ id: "ffffffff-ffff-ffff-ffff-ffffffff0011", gitHubIssueNumber: 11, title: "Issue 11", state: "open", points: 100 }],
        });
      }
      if (u.searchParams.get("search") === "12") {
        return jsonResponse({
          data: [{ id: "ffffffff-ffff-ffff-ffff-ffffffff0012", gitHubIssueNumber: 12, title: "Issue 12", state: "open", points: 100 }],
        });
      }
      return jsonResponse({
        data: [
          {
            id: "ffffffff-ffff-ffff-ffff-ffffffff0099",
            gitHubIssueNumber: 99,
            title: "Previously failed transient issue",
            state: "open",
            pendingApplicationsCount: 0,
            assignedApplicant: null,
            prLink: null,
            repo: { id: "repo-fav-1", gitHubRepoFullName: "Invoice-Liquidity-Network/ILN-Smart-Contract" },
          },
        ],
      });
    }
    if (u.pathname.endsWith("/applications") && opts.method === "POST") {
      return jsonResponse({ id: "app-ok" }, 201);
    }
    return jsonResponse({}, 404);
  });

  const preview = await send({
    type: "TARGETED_APPLY",
    repoInput: "acme-org/alpha",
    issueNumbers: [11, 12],
    programId: pid,
    dryRun: true,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.repo.orgLogin, "acme-org", "Expected top-level r.org mapped cleanly");
  assert.equal(preview.summary.ready, 1);
  assert.equal(preview.summary.skipped, 1);
  assert.equal(preview.items[1].status, "repo_cap_reached");
  assert.ok(preview.items[1].reason.includes("Per-org"));

  // 2. A previously failed history entry (ok: false) must NOT permanently block runScan() from retrying
  localStore.history.push({
    issueId: "ffffffff-ffff-ffff-ffff-ffffffff0099",
    ok: false,
    status: 429,
  });
  syncStore.autoApply.scope = "favorites";
  const scanRes = await send({ type: "SCAN_NOW" });
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.applied, 1, "Expected transient failed issue to be retried in SCAN_NOW");
});

test("council fixes: replyAsync rejection safety, repo approval check, narrowed sender gate, serialized storage, Turnstile/403 messages, and Bulk/UI guards", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";

  // Static checks for Bulk.mount idempotency, Unset complexity option, and adaptive polling
  const contentJs = fs.readFileSync(path.join(ROOT, "src/content.js"), "utf8");
  assert.ok(contentJs.includes("if (bar && bar.isConnected)"), "Expected idempotent guard in Bulk.mount()");
  const uiJs = fs.readFileSync(path.join(ROOT, "src/ui.js"), "utf8");
  assert.ok(uiJs.includes('unsetOpt.textContent = "Unset"'), "Expected explicit Unset option for null complexity");
  const optJs = fs.readFileSync(path.join(ROOT, "src/options.js"), "utf8");
  assert.ok(optJs.includes("isRunning ? 4000 : 30000"), "Expected adaptive polling in options.js");

  // 1. Concurrent pushHistory calls must NOT lose entries
  const mockLocal = { history: [] };
  globalThis.chrome = {
    storage: {
      local: {
        get: (defaults, cb) =>
          setTimeout(() => cb({ history: [...mockLocal.history] }), 2),
        set: (partial, cb) =>
          setTimeout(() => {
            if (partial.history) mockLocal.history = [...partial.history];
            cb && cb();
          }, 2),
      },
    },
  };
  await Promise.all([
    S.pushHistory({ issueId: "id-1", ok: true }),
    S.pushHistory({ issueId: "id-2", ok: true }),
    S.pushHistory({ issueId: "id-3", ok: true }),
  ]);
  delete globalThis.chrome;
  assert.equal(mockLocal.history.length, 3, "Serialized storage queue must preserve all concurrent writes");

  // 2. Worker behavioral checks: replyAsync catch, non-approved repo rejection, narrowed content-script gate, Turnstile/restricted errors
  const { send, syncStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    if (u.pathname === "/api/wave-programs/stellar") {
      return jsonResponse({ error: "API offline" }, 503);
    }
    if (u.pathname === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-rej",
            waveProgramId: pid,
            status: "rejected",
            repo: {
              id: "repo-rej-1",
              gitHubRepoName: "nope",
              gitHubRepoFullName: "acme/nope",
            },
          },
        ],
      });
    }
    if (u.pathname.endsWith("/applications") && opts.method === "POST") {
      if (u.pathname.includes("11111111-1111-1111-1111-111111111111")) {
        return jsonResponse({ error: "Turnstile verification failed" }, 403);
      }
      return jsonResponse({ error: "Account restricted" }, 403);
    }
    return jsonResponse({}, 404);
  });

  // Content script blocked on newly-restricted QUOTA_DETAILS & SEARCH_REPOS
  const contentSender = {
    id: "ext-test-id",
    url: "https://www.drips.network/wave/stellar/issues",
  };
  const blockedQuota = await send({ type: "QUOTA_DETAILS", programId: pid }, contentSender);
  assert.equal(blockedQuota.ok, false);
  assert.equal(blockedQuota.status, 403);
  const blockedSearch = await send({ type: "SEARCH_REPOS", programId: pid, query: "a" }, contentSender);
  assert.equal(blockedSearch.ok, false);
  assert.equal(blockedSearch.status, 403);

  // Rejected repo must NOT resolve as approved
  const rejRepo = await send({ type: "RESOLVE_REPO", programId: pid, repoInput: "acme/nope" });
  assert.equal(rejRepo.ok, false);
  assert.ok(rejRepo.error.includes("rejected"), "Expected explicit rejected repo message");

  // Turnstile & restricted 403 error specificity
  const turnstileRes = await send({
    type: "APPLY",
    programId: pid,
    issueId: "11111111-1111-1111-1111-111111111111",
    message: "Hello maintainer, I would like to work on this.",
  });
  assert.equal(turnstileRes.ok, false);
  assert.ok(turnstileRes.error.includes("Turnstile"));

  const restrictedRes = await send({
    type: "APPLY",
    programId: pid,
    issueId: "22222222-2222-2222-2222-222222222222",
    message: "Hello maintainer, I would like to work on this.",
  });
  assert.equal(restrictedRes.ok, false);
  assert.ok(restrictedRes.error.includes("restricted"));

  // Unhandled ensureProgramId() failure must resolve cleanly via replyAsync instead of hanging
  syncStore.autoApply.programId = null;
  const offlineRes = await send({ type: "QUOTA_DETAILS" });
  assert.equal(offlineRes.ok, false);
  assert.ok(offlineRes.error.includes("Wave program"), "Expected clean error reply on thrown ensureProgramId");
});

test("repo-only Auto-Pick prioritizes 200->150->100 pts (fewest applicants first), falls back when no 200-pt exist, and guards invalid #s", async () => {
  // 1. Pure ranking helper
  const ranked = S.rankRepoIssuesByPriority([
    { gitHubIssueNumber: 1, points: 100, pendingApplicationsCount: 0, createdAt: "2026-12-15T10:00:00Z" },
    { gitHubIssueNumber: 2, points: 200, pendingApplicationsCount: 3, createdAt: "2026-12-15T12:00:00Z" },
    { gitHubIssueNumber: 3, points: null, complexity: "large", pendingApplicationsCount: 0, createdAt: "2026-12-15T09:00:00Z" },
    { gitHubIssueNumber: 4, points: 150, pendingApplicationsCount: 0, createdAt: "2026-12-15T11:00:00Z" },
    { gitHubIssueNumber: 5, points: 200, pendingApplicationsCount: 0, createdAt: "2026-12-15T13:00:00Z" },
  ]);
  assert.deepEqual(
    ranked.map((i) => i.gitHubIssueNumber),
    [5, 3, 2, 4, 1],
    "Expected 200(0 apps, newest) -> 200(0 apps) -> 200(3 apps) -> 150 -> 100",
  );

  // 2. End-to-end Auto-Pick with mixed 200/150/100 pool + mid-batch 409 fallthrough
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const repoId = "repo-auto-pick-1";
  let lastQueryParams = null;
  let currentMode = "mixed"; // "mixed" | "no200" | "fullcap"
  const postedIds = [];

  const mixedPool = [
    // Ineligible rows that must be filtered out
    { id: "10000000-0000-0000-0000-000000000090", gitHubIssueNumber: 90, title: "Already applied", state: "open", points: 200, pendingApplicationsCount: 0, assignedApplicant: null, prLink: null },
    { id: "10000000-0000-0000-0000-000000000091", gitHubIssueNumber: 91, title: "Assigned 200", state: "open", points: 200, pendingApplicationsCount: 0, assignedApplicant: { gitHubUsername: "bob" }, prLink: null },
    { id: "10000000-0000-0000-0000-000000000092", gitHubIssueNumber: 92, title: "Has PR 200", state: "open", points: 200, pendingApplicationsCount: 0, assignedApplicant: null, hasPr: true },
    // Eligible pool: 2x200, 1x150, 3x100
    { id: "10000000-0000-0000-0000-000000000201", gitHubIssueNumber: 201, title: "High contested", state: "open", points: 200, complexity: "large", pendingApplicationsCount: 2, assignedApplicant: null, prLink: null },
    { id: "10000000-0000-0000-0000-000000000200", gitHubIssueNumber: 200, title: "High fresh", state: "open", points: 200, complexity: "large", pendingApplicationsCount: 0, assignedApplicant: null, prLink: null },
    { id: "10000000-0000-0000-0000-000000000150", gitHubIssueNumber: 150, title: "Medium fresh", state: "open", points: 150, complexity: "medium", pendingApplicationsCount: 0, assignedApplicant: null, prLink: null },
    { id: "10000000-0000-0000-0000-000000000101", gitHubIssueNumber: 101, title: "Small contested", state: "open", points: 100, complexity: "small", pendingApplicationsCount: 4, assignedApplicant: null, prLink: null },
    { id: "10000000-0000-0000-0000-000000000100", gitHubIssueNumber: 100, title: "Small fresh", state: "open", points: 100, complexity: "small", pendingApplicationsCount: 0, assignedApplicant: null, prLink: null },
    { id: "10000000-0000-0000-0000-000000000102", gitHubIssueNumber: 102, title: "Small 1-app", state: "open", points: 100, complexity: "small", pendingApplicationsCount: 1, assignedApplicant: null, prLink: null },
  ];

  const no200Pool = [
    { id: "20000000-0000-0000-0000-000000000151", gitHubIssueNumber: 151, title: "Med 1", state: "open", points: 150, complexity: "medium", pendingApplicationsCount: 0, assignedApplicant: null, prLink: null },
    { id: "20000000-0000-0000-0000-000000000101", gitHubIssueNumber: 101, title: "Small A", state: "open", points: 100, complexity: "small", pendingApplicationsCount: 0, assignedApplicant: null, prLink: null },
    { id: "20000000-0000-0000-0000-000000000102", gitHubIssueNumber: 102, title: "Small B", state: "open", points: 100, complexity: "small", pendingApplicationsCount: 1, assignedApplicant: null, prLink: null },
    { id: "20000000-0000-0000-0000-000000000103", gitHubIssueNumber: 103, title: "Small C", state: "open", points: 100, complexity: "small", pendingApplicationsCount: 3, assignedApplicant: null, prLink: null },
  ];

  const { send, localStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-ap",
            waveProgramId: pid,
            status: "approved",
            issueCount: 12,
            pointsUsed: 400,
            pointsBudget: 20000,
            pointsRemaining: 19600,
            userApplicationsUsed: currentMode === "fullcap" ? 4 : currentMode === "no200" ? 1 : 0,
            userApplicationsLimit: 4,
            userApplicationsRemaining: currentMode === "fullcap" ? 0 : currentMode === "no200" ? 3 : 4,
            repo: {
              id: repoId,
              gitHubRepoName: "open-wave-repo",
              gitHubRepoFullName: "stellar-org/open-wave-repo",
            },
          },
        ],
      });
    }
    if (p === `/api/wave-programs/${pid}/quotas/applications/details`) {
      const existingApps =
        currentMode === "mixed"
          ? [
              {
                id: "app-90",
                countsTowardQuota: false,
                issue: {
                  id: "10000000-0000-0000-0000-000000000090",
                  repo: { gitHubRepoFullName: "stellar-org/open-wave-repo" },
                },
              },
            ]
          : [];
      return jsonResponse({
        used: postedIds.length,
        limit: 15,
        remaining: 15 - postedIds.length,
        applications: existingApps,
      });
    }
    if (p === "/api/issues") {
      lastQueryParams = Object.fromEntries(u.searchParams.entries());
      return jsonResponse({
        data: currentMode === "no200" ? no200Pool : mixedPool,
        pagination: { hasNextPage: false },
      });
    }
    if (p.endsWith("/applications") && opts.method === "POST") {
      const m = p.match(/\/issues\/([^/]+)\/applications$/);
      const id = m[1];
      // Simulate 409 conflict on #201 so auto-pick must fall through to fill all 4 slots!
      if (id === "10000000-0000-0000-0000-000000000201") {
        return jsonResponse({ error: "Already applied" }, 409);
      }
      postedIds.push(id);
      return jsonResponse({ id: "ap-" + postedIds.length, status: "pending" }, 201);
    }
    return jsonResponse({}, 404);
  });

  // Invalid non-empty text must NOT trigger auto-pick
  const invalidRes = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/open-wave-repo",
    issueNumbers: "not-a-number",
    message: "Hello maintainer, please assign me.",
    programId: pid,
    dryRun: true,
  });
  assert.equal(invalidRes.ok, false);
  assert.ok(invalidRes.error.includes("No valid issue numbers"));

  // Dry-run Preview with empty issueNumbers picks top 4: #200 (200), #201 (200), #150 (150), #100 (100)
  const preview = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/open-wave-repo",
    issueNumbers: [],
    message: "Hello maintainer, please assign me.",
    maxPerRepo: 4,
    programId: pid,
    dryRun: true,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.autoPick, true);
  assert.equal(lastQueryParams.sortBy, "points");
  assert.equal(lastQueryParams.sortOrder, "desc");
  assert.equal(preview.summary.ready, 4);
  assert.deepEqual(
    Array.from(preview.items, (i) => i.issueNumber),
    [200, 201, 150, 100],
    "Expected Preview to prioritize 200(0 apps) -> 200(2 apps) -> 150 -> 100(0 apps)",
  );
  assert.equal(postedIds.length, 0);

  // Live Auto-Pick: #201 returns 409, so it seamlessly advances to #102 to fill all 4 slots!
  const live = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/open-wave-repo",
    issueNumbers: "",
    message: "Hello maintainer, please assign me.",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(live.ok, true);
  assert.equal(live.autoPick, true);
  assert.equal(live.summary.applied, 4);
  assert.equal(live.summary.skipped, 1);
  assert.deepEqual(
    Array.from(live.items.filter((i) => i.status === "applied"), (i) => i.issueNumber),
    [200, 150, 100, 102],
  );
  assert.ok(localStore.lastTargetedReport?.autoPick);
  const txt = S.formatApplyReportText(live);
  assert.ok(txt.includes("Auto-Pick Report"));
  assert.ok(txt.includes("2×200, 1×150, 3×100 pts"));

  // Case B: Repo with ZERO 200-pt issues + 1 existing pending app -> falls back to 150 then 100 (3 slots)
  currentMode = "no200";
  postedIds.length = 0;
  const fallbackRes = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/open-wave-repo",
    message: "Hello maintainer, please assign me.",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.summary.applied, 3);
  assert.deepEqual(
    Array.from(fallbackRes.items, (i) => i.issueNumber),
    [151, 101, 102],
    "Expected fallback to 150 first, then 100 (fewest applicants first), respecting 1/4 already used",
  );

  // Case D: Repo cap already 4/4 -> returns clean informative note and 0 posts
  currentMode = "fullcap";
  postedIds.length = 0;
  const cappedRes = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/open-wave-repo",
    message: "Hello maintainer, please assign me.",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(cappedRes.ok, true);
  assert.equal(cappedRes.summary.applied, 0);
  assert.ok(cappedRes.autoPickNote.includes("4/4"));
  assert.equal(postedIds.length, 0);
});

test("auto-pick vetting: 150-pt pagination, resolvedInWave filter, 409 cap, terminal 400 stop, and scan mutual exclusion", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const repoId = "repo-vet-1";
  let scenario = "page150"; // "page150" | "terminal400" | "conflictStorm" | "race"
  let pagesFetched = 0;
  let postAttempts = 0;
  let lastQuery = null;
  let releaseApplyGate = null;

  const { send, syncStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-vet",
            waveProgramId: pid,
            status: "approved",
            repo: {
              id: repoId,
              gitHubRepoName: "vet-repo",
              gitHubRepoFullName: "stellar-org/vet-repo",
            },
          },
        ],
      });
    }
    if (p === `/api/wave-programs/${pid}/quotas/applications/details`) {
      return jsonResponse({ used: 0, limit: 15, remaining: 15, applications: [] });
    }
    if (p === "/api/issues") {
      lastQuery = Object.fromEntries(u.searchParams.entries());
      const page = Number(u.searchParams.get("page") || 1);
      pagesFetched++;
      if (scenario === "page150") {
        if (page === 1) {
          // 25 contested 150-pt issues + 1 resolved 200-pt issue that must be skipped
          const rows = Array.from({ length: 25 }, (_, idx) => ({
            id: `30000000-0000-0000-0000-000000000${String(idx + 1).padStart(3, "0")}`,
            gitHubIssueNumber: idx + 1,
            title: `Contested 150 #${idx + 1}`,
            state: "open",
            points: 150,
            complexity: "medium",
            pendingApplicationsCount: 3,
            assignedApplicant: null,
            prLink: null,
          }));
          rows.unshift({
            id: "30000000-0000-0000-0000-000000009999",
            gitHubIssueNumber: 999,
            title: "Already resolved 200",
            state: "open",
            points: 200,
            complexity: "large",
            pendingApplicationsCount: 0,
            assignedApplicant: null,
            resolvedInWave: { id: "wave-11" },
          });
          return jsonResponse({ data: rows, pagination: { hasNextPage: true } });
        }
        // Page 2 holds a 0-applicant 150-pt issue!
        return jsonResponse({
          data: [
            {
              id: "30000000-0000-0000-0000-000000000888",
              gitHubIssueNumber: 888,
              title: "Fresh 0-app 150 on page 2",
              state: "open",
              points: 150,
              complexity: "medium",
              pendingApplicationsCount: 0,
              assignedApplicant: null,
              prLink: null,
            },
          ],
          pagination: { hasNextPage: false },
        });
      }
      // 20 open 200-pt issues for terminal400 / conflictStorm / race
      const rows = Array.from({ length: 20 }, (_, idx) => ({
        id: `40000000-0000-0000-0000-000000000${String(idx + 1).padStart(3, "0")}`,
        gitHubIssueNumber: idx + 1,
        title: `Issue #${idx + 1}`,
        state: "open",
        points: 200,
        complexity: "large",
        pendingApplicationsCount: 0,
        assignedApplicant: null,
        prLink: null,
      }));
      return jsonResponse({ data: rows, pagination: { hasNextPage: false } });
    }
    if (p.endsWith("/applications") && opts.method === "POST") {
      postAttempts++;
      if (scenario === "terminal400") {
        return jsonResponse({ error: "No active wave for this wave program" }, 400);
      }
      if (scenario === "conflictStorm") {
        return jsonResponse({ error: "Already applied" }, 409);
      }
      if (scenario === "race") {
        if (!releaseApplyGate) {
          await new Promise((r) => {
            releaseApplyGate = r;
          });
        }
        return jsonResponse({ id: "race-app-" + postAttempts }, 201);
      }
      return jsonResponse({ id: "app-" + postAttempts }, 201);
    }
    return jsonResponse({}, 404);
  });

  syncStore.bulkDelayMs = 1;
  // 1. 150-pt top-tier repo paginates into page 2 and finds 0-applicant #888 while filtering out resolved #999
  const prev150 = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/vet-repo",
    issueNumbers: "",
    maxPerRepo: 2,
    programId: pid,
    dryRun: true,
  });
  assert.equal(prev150.ok, true);
  assert.equal(lastQuery.appliedToByUserCurrentWave, "false");
  assert.equal(pagesFetched, 2, "Expected page 2 fetch since top tier (150) continued across page boundary");
  assert.equal(prev150.items[0].issueNumber, 888, "Expected 0-app 150-pt issue #888 from page 2 to rank #1");
  assert.ok(!prev150.items.some((i) => i.issueNumber === 999), "Resolved wave issue #999 must be excluded");

  // 2. Terminal 400 ("No active wave") stops after 1 attempt (does not waste a 2nd POST)
  scenario = "terminal400";
  postAttempts = 0;
  const termRes = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/vet-repo",
    message: "Hello maintainer, please can I take this?",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(termRes.ok, true);
  assert.equal(postAttempts, 1, "Terminal 400 error should stop immediately after 1st failure");
  assert.equal(termRes.summary.failed, 1);

  // 3. 409 conflict storm caps at 12 POST attempts (out of 20 candidates)
  scenario = "conflictStorm";
  postAttempts = 0;
  const stormRes = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/vet-repo",
    message: "Hello maintainer, please can I take this?",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(stormRes.ok, true);
  assert.equal(postAttempts, 12, "409 conflict fallthrough must cap at 12 attempts");
  assert.equal(stormRes.summary.skipped, 12);

  // 4. Concurrent SCAN_NOW defers cleanly while live TARGETED_APPLY is in flight
  scenario = "race";
  postAttempts = 0;
  const livePromise = send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/vet-repo",
    message: "Hello maintainer, please can I take this?",
    maxPerRepo: 1,
    programId: pid,
    dryRun: false,
  });
  // Yield until applyToIssue reaches the gate
  while (!releaseApplyGate) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const scanDuringTargeted = await send({ type: "SCAN_NOW" });
  assert.equal(scanDuringTargeted.ok, true);
  assert.equal(scanDuringTargeted.queued, true, "runScan must defer cleanly while targeted apply is running");
  releaseApplyGate();
  const raceRes = await livePromise;
  assert.equal(raceRes.ok, true);
  assert.equal(raceRes.summary.applied, 1);
});

test("council pass-2 fixes: TOCTOU lock, explicit batch stop, 409 limit break, partial pool note, extractError scope, and UI/options guards", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  const repoId = "repo-c2-1";
  let mode = "partial"; // "partial" | "limit409" | "explicit429" | "echoSuspended"
  let postCount = 0;

  const { send, syncStore } = bootMockWorker(async (url, opts = {}) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === `/api/wave-programs/${pid}/repos/applications`) {
      return jsonResponse({
        data: [
          {
            id: "wpr-c2",
            waveProgramId: pid,
            status: "approved",
            repo: {
              id: repoId,
              gitHubRepoName: "c2-repo",
              gitHubRepoFullName: "stellar-org/c2-repo",
            },
          },
        ],
      });
    }
    if (p === `/api/wave-programs/${pid}/quotas/applications/details`) {
      return jsonResponse({ used: 0, limit: 15, remaining: 15, applications: [] });
    }
    if (p === "/api/issues") {
      const search = u.searchParams.get("search");
      if (search) {
        const n = Number(search);
        return jsonResponse({
          data: [
            {
              id: `50000000-0000-0000-0000-000000000${String(n).padStart(3, "0")}`,
              gitHubIssueNumber: n,
              title: `Explicit #${n}`,
              state: "open",
              points: 200,
              complexity: "large",
              pendingApplicationsCount: 0,
              assignedApplicant: null,
              prLink: null,
            },
          ],
          pagination: { hasNextPage: false },
        });
      }
      const page = Number(u.searchParams.get("page") || 1);
      if (mode === "partial" && page === 2) {
        return jsonResponse({ error: "Upstream timeout" }, 502);
      }
      return jsonResponse({
        data: [1, 2, 3].map((n) => ({
          id: `60000000-0000-0000-0000-00000000000${n}`,
          gitHubIssueNumber: n,
          title: `Open #${n}`,
          state: "open",
          points: 200,
          complexity: "large",
          pendingApplicationsCount: 0,
          assignedApplicant: null,
          prLink: null,
        })),
        pagination: { hasNextPage: mode === "partial" && page === 1 },
      });
    }
    if (p.endsWith("/applications") && opts.method === "POST") {
      postCount++;
      if (mode === "limit409") {
        return jsonResponse({ error: "Per-repo application limit reached" }, 409);
      }
      if (mode === "explicit429") {
        return jsonResponse({ error: "Too many requests" }, 429);
      }
      if (mode === "echoSuspended") {
        return jsonResponse(
          { error: "Invalid payload", details: { issueTitle: "Fix suspended user badge and captcha form" } },
          403,
        );
      }
      return jsonResponse({ id: "ok-" + postCount }, 201);
    }
    return jsonResponse({}, 404);
  });
  syncStore.bulkDelayMs = 1;

  // 1. TOCTOU fix: firing two live TARGETED_APPLY calls synchronously (same tick, before getSettings resolves)
  // must reject the second immediately with "already running"
  mode = "ok";
  postCount = 0;
  const p1 = send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/c2-repo",
    issueNumbers: [1],
    message: "Hello maintainer, please can I take this?",
    programId: pid,
    dryRun: false,
  });
  const p2 = send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/c2-repo",
    issueNumbers: [2],
    message: "Hello maintainer, please can I take this?",
    programId: pid,
    dryRun: false,
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.ok(r2.error.includes("already running"), "Synchronous second targeted apply must be blocked immediately");

  // 2. Partial pool surfaced when page 2 fails in fetchRepoOpenIssues
  mode = "partial";
  const partRes = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/c2-repo",
    issueNumbers: "",
    maxPerRepo: 4,
    programId: pid,
    dryRun: true,
  });
  assert.equal(partRes.ok, true);
  assert.equal(partRes.poolStats.partial, true);
  assert.ok(partRes.autoPickNote.includes("partial pool"), "Expected partial pool warning in autoPickNote");

  // 3. 409 carrying a limit error breaks immediately instead of retrying 12 issues
  mode = "limit409";
  postCount = 0;
  const lim409 = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/c2-repo",
    issueNumbers: "",
    message: "Hello maintainer, please can I take this?",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(lim409.ok, true);
  assert.equal(postCount, 1, "Limit-conflict 409 must halt immediately after 1 attempt");
  assert.equal(lim409.summary.failed, 1);

  // 4. Explicit issue-# batch halts immediately on 429 (does not fire POSTs for #2 and #3)
  mode = "explicit429";
  postCount = 0;
  const exp429 = await send({
    type: "TARGETED_APPLY",
    repoInput: "stellar-org/c2-repo",
    issueNumbers: [1, 2, 3],
    message: "Hello maintainer, please can I take this?",
    maxPerRepo: 4,
    programId: pid,
    dryRun: false,
  });
  assert.equal(exp429.ok, true);
  assert.equal(postCount, 1, "Explicit batch must stop on 429 via isTerminalApplyError");
  assert.equal(exp429.summary.failed, 3);
  assert.ok(exp429.items[1].reason.startsWith("Stopped:"));

  // 5. extractError only inspects code/error/message, not echoed details fields
  mode = "echoSuspended";
  const echoRes = await send({
    type: "APPLY",
    programId: pid,
    issueId: "60000000-0000-0000-0000-000000000001",
    message: "Hello maintainer, please can I take this?",
  });
  assert.equal(echoRes.ok, false);
  assert.equal(echoRes.error, "Invalid payload", "Should not misclassify echoed issueTitle words as Turnstile/suspended");

  // 6. Static checks for options.js try/finally polling & ui.js pre-await button disable + queued scan + issue URL split
  const optsSrc = fs.readFileSync(path.join(ROOT, "src/options.js"), "utf8");
  assert.ok(optsSrc.includes("finally {\n      schedulePoll(isRunning);"), "options.js refresh() must always reschedule in finally");
  const uiSrc = fs.readFileSync(path.join(ROOT, "src/ui.js"), "utf8");
  assert.ok(
    uiSrc.indexOf("targetPreviewBtn.disabled = true") < uiSrc.indexOf("await resolveProgram();\n        await S.saveSettings"),
    "runTargeted must disable buttons before async awaits",
  );
  assert.ok(uiSrc.includes("r.queued"), "autoScan UI must handle queued scan status");
  assert.ok(uiSrc.includes("targetRepoEl?.addEventListener(\"input\""), "ui.js must split single GitHub issue URLs pasted into Repository");
  const libSrc = fs.readFileSync(path.join(ROOT, "src/lib.js"), "utf8");
  assert.ok(libSrc.includes("navigator.locks.request"), "lib.js enqueueStorageWrite should use Web Locks when available");
  assert.ok(libSrc.includes(".catch(() => {})"), "lib.js enqueueStorageWrite cleanup must suppress unhandled rejections");
});

test("bare project name resolution (predinex-stellar), authenticated cap enrichment, and ambiguous candidate suggestions", async () => {
  const pid = "fdc01c95-806f-4b6a-998b-a6ed37e0d81b";
  let enrichedCalled = false;

  const { send } = bootMockWorker(async (url) => {
    const u = new URL(url);
    const p = u.pathname;
    if (p === `/api/wave-programs/${pid}/repos`) {
      const q = (u.searchParams.get("search") || "").toLowerCase();
      if (q.includes("predinex")) {
        return jsonResponse({
          data: [
            {
              id: "wpr-pred",
              waveProgramId: pid,
              status: "approved",
              issueCount: 3,
              pointsMultiplier: 2,
              repo: {
                id: "repo-pred-1",
                gitHubRepoName: "predinex-stellar",
                gitHubRepoFullName: "chunks-labz/predinex-stellar",
              },
            },
          ],
        });
      }
      if (q.includes("safetrust")) {
        return jsonResponse({
          data: [
            {
              id: "wpr-st-1",
              waveProgramId: pid,
              status: "approved",
              issueCount: 0,
              repo: { id: "st-1", gitHubRepoName: "frontend-SafeTrust", gitHubRepoFullName: "safetrustcr/frontend-SafeTrust" },
            },
            {
              id: "wpr-st-2",
              waveProgramId: pid,
              status: "approved",
              issueCount: 6,
              repo: { id: "st-2", gitHubRepoName: "backend-SafeTrust", gitHubRepoFullName: "safetrustcr/backend-SafeTrust" },
            },
          ],
        });
      }
      return jsonResponse({ data: [] });
    }
    if (p === `/api/wave-programs/${pid}/repos/applications`) {
      if (u.searchParams.get("repoFullNames") === "chunks-labz/predinex-stellar") {
        enrichedCalled = true;
        return jsonResponse({
          data: [
            {
              id: "wpr-pred",
              waveProgramId: pid,
              status: "approved",
              issueCount: 3,
              pointsMultiplier: 2,
              userApplicationsUsed: 1,
              userApplicationsLimit: 4,
              orgApplicationsRemaining: 3,
              repo: {
                id: "repo-pred-1",
                gitHubRepoName: "predinex-stellar",
                gitHubRepoFullName: "chunks-labz/predinex-stellar",
              },
            },
          ],
        });
      }
      return jsonResponse({ data: [] });
    }
    return jsonResponse({}, 404);
  });

  // 1. Bare project name "predinex-stellar" resolves to full repo & enriches server limits
  const res = await send({
    type: "RESOLVE_REPO",
    programId: pid,
    repoInput: "predinex-stellar",
  });
  assert.equal(res.ok, true);
  assert.equal(res.repo.fullName, "chunks-labz/predinex-stellar");
  assert.equal(res.repo.pointsMultiplier, 2);
  assert.equal(enrichedCalled, true, "Bare project name should enrich with authenticated application limits");
  assert.equal(res.repo.userApplicationsUsed, 1);
  assert.equal(res.repo.orgApplicationsRemaining, 3);

  // 2. Ambiguous bare name returns sorted candidates (more issues first)
  const ambig = await send({
    type: "RESOLVE_REPO",
    programId: pid,
    repoInput: "SafeTrust",
  });
  assert.equal(ambig.ok, false);
  assert.equal(ambig.candidates.length, 2);
  assert.equal(ambig.candidates[0].fullName, "safetrustcr/backend-SafeTrust");
});

console.log("Running Drips Wave Apply test suite...\n");
for (const { name, fn } of queue) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}
console.log(`\nAll ${passed} tests passed!`);
