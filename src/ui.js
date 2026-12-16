// Shared controller for the popup and the side panel.
// Popup exposes compact current-issue apply + auto-apply controls.
// Side panel exposes the full Contributor (Targeted Repo + Issue # Apply,
// Live Report Card, Quota) and Maintainer (Points Budget, Applicant Triage,
// Bulk Add to Wave) workspace.

(function () {
  "use strict";
  const S = window.DripsShared;

  function safeHttpUrl(raw) {
    try {
      const u = new URL(String(raw || ""));
      if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
    } catch (_) {}
    return "#";
  }

  function formatNum(n) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
    return Number(n).toLocaleString();
  }

  function statusTagLabel(st) {
    const map = {
      applied: "Applied",
      ready: "Ready",
      added: "Added",
      already_applied: "Already Applied",
      already_in_wave: "In Wave",
      already_assigned: "Assigned",
      closed: "Closed",
      has_pr: "Has PR",
      not_found: "Not Found",
      repo_cap_reached: "Repo Cap",
      quota_full: "Quota Full",
      failed: "Failed",
    };
    return map[st] || st;
  }

  function metricTone(bin) {
    const b = String(bin || "").toLowerCase();
    if (b.includes("extremely") || b.includes("very high") || b === "high") return "high";
    if (b.includes("medium") || b.includes("moderate")) return "med";
    return "";
  }

  // Non-blocking inline 2-click confirmation (replaces modal window.confirm in Side Panel)
  function wireInlineConfirm(btn, confirmLabel, action) {
    let armed = false;
    let timer = null;
    const origLabel = btn.textContent;

    function reset() {
      armed = false;
      clearTimeout(timer);
      timer = null;
      if (btn.isConnected && !btn.disabled) {
        btn.textContent = origLabel;
      }
    }

    btn.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        btn.textContent = confirmLabel;
        clearTimeout(timer);
        timer = setTimeout(reset, 3500);
        return;
      }
      clearTimeout(timer);
      timer = null;
      armed = false;
      await action(reset);
    });
  }

  function init({ quota = false } = {}) {
    const $ = (id) => document.getElementById(id);
    const messageEl = $("message");
    const statusEl = $("status");
    const applyBtn = $("applyBtn");
    const ctxTitle = $("ctxTitle");
    const ctxSub = $("ctxSub");

    let settings = { ...S.DEFAULTS };
    let activeTab = null;
    let ctx = null;
    let programId = null;
    let lastReport = null;

    let activeRole = "contributor";

    // Maintainer state
    const mnt = {
      loaded: false,
      repos: [],
      selectedRepoId: "",
      mode: "pending", // "pending" | "open" | "backlog"
      issues: [],
      backlogIssues: [],
      backlogTotal: 0,
      selectedBacklogIds: new Set(),
      expandedIssueId: null,
      applicantsByIssue: new Map(),
    };

    function setStatus(text, kind) {
      if (!statusEl) return;
      statusEl.textContent = text || "";
      statusEl.className = "status " + (kind || "");
    }

    function updateMsgCharHint() {
      const hint = $("msgCharHint");
      if (!hint || !messageEl) return;
      const len = messageEl.value.trim().length;
      if (len < 10) {
        hint.textContent = `${len}/10 min`;
      } else if (len > 2000) {
        hint.textContent = `${len}/2000 max`;
      } else {
        hint.textContent = `${len} chars`;
      }
      hint.classList.toggle("warn", len < 10 || len > 2000);
    }

    async function resolveProgram() {
      if (programId) return programId;
      if (ctx?.programSlug) {
        const r = await S.resolveProgramId(ctx.programSlug);
        if (r.ok) programId = r.programId;
      }
      if (!programId) {
        programId = settings.autoApply?.programId || null;
      }
      if (!programId) {
        const r = await S.resolveProgramId("stellar");
        if (r.ok) programId = r.programId;
      }
      return programId;
    }

    function describeError(res) {
      const status = res && res.status;
      const err = (res && res.error) || "Unknown error";
      if (status === 401)
        return "Not logged in — open drips.network/wave and sign in.";
      if (status === 403)
        return err || "Not authorized (403) — check your Drips account status.";
      if (status === 409) return "You already applied to this issue.";
      if (status === 429) return "Rate limited by Drips — retry shortly.";
      return err;
    }

    // ---- Role Tabs (Side Panel) -------------------------------------------
    const tabContributor = $("tabContributor");
    const tabMaintainer = $("tabMaintainer");
    const viewContributor = $("viewContributor");
    const viewMaintainer = $("viewMaintainer");

    function switchRoleTab(role) {
      const isMnt = role === "maintainer";
      activeRole = isMnt ? "maintainer" : "contributor";
      if (tabContributor) {
        tabContributor.classList.toggle("active", !isMnt);
        tabContributor.setAttribute("aria-selected", String(!isMnt));
      }
      if (tabMaintainer) {
        tabMaintainer.classList.toggle("active", isMnt);
        tabMaintainer.setAttribute("aria-selected", String(isMnt));
      }
      if (viewContributor) viewContributor.classList.toggle("hidden", isMnt);
      if (viewMaintainer) viewMaintainer.classList.toggle("hidden", !isMnt);
      S.setLocal({ activeRoleTab: activeRole }).catch?.(() => {});
      if (isMnt && !mnt.loaded) {
        loadMaintainerRepos();
      }
    }

    tabContributor?.addEventListener("click", () => switchRoleTab("contributor"));
    tabMaintainer?.addEventListener("click", () => switchRoleTab("maintainer"));

    // ---- Targeted Repo + Issue # Apply (Side Panel) -----------------------
    const targetRepoEl = $("targetRepo");
    const repoSuggestEl = $("repoSuggest");
    const targetIssuesEl = $("targetIssues");
    const targetMaxPerRepoEl = $("targetMaxPerRepo");
    const parsedCountPill = $("parsedCountPill");
    const targetPreviewBtn = $("targetPreviewBtn");
    const targetApplyBtn = $("targetApplyBtn");
    const favChipsEl = $("favChips");
    const reportCard = $("reportCard");
    const reportRepoTitle = $("reportRepoTitle");
    const reportRepoMeta = $("reportRepoMeta");
    const reportBadges = $("reportBadges");
    const reportList = $("reportList");

    let repoSuggestTimer = null;
    let repoSearchSeq = 0;
    let suggestItems = [];
    let suggestIdx = -1;

    function hideRepoSuggest() {
      clearTimeout(repoSuggestTimer);
      repoSuggestTimer = null;
      suggestItems = [];
      suggestIdx = -1;
      if (repoSuggestEl) {
        repoSuggestEl.textContent = "";
        repoSuggestEl.classList.add("hidden");
      }
    }

    function selectRepoSuggestion(repo) {
      if (!repo?.fullName || !targetRepoEl) return;
      targetRepoEl.value = repo.fullName;
      hideRepoSuggest();
      updateParsedIssueCount();
    }

    function updateSuggestHighlight() {
      if (!repoSuggestEl) return;
      const rows = repoSuggestEl.querySelectorAll(".repo-suggest-item");
      rows.forEach((row, idx) => {
        row.classList.toggle("active", idx === suggestIdx);
        row.setAttribute("aria-selected", String(idx === suggestIdx));
      });
    }

    function renderRepoSuggest(repos) {
      if (!repoSuggestEl) return;
      const list = (repos || []).filter((r) => r?.fullName).slice(0, 6);
      suggestItems = list;
      suggestIdx = -1;
      repoSuggestEl.textContent = "";
      if (!list.length) {
        repoSuggestEl.classList.add("hidden");
        return;
      }
      list.forEach((repo) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "repo-suggest-item";
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", "false");

        const name = document.createElement("span");
        name.className = "repo-suggest-name";
        name.textContent = repo.fullName;
        item.appendChild(name);

        const meta = document.createElement("span");
        meta.className = "repo-suggest-meta";
        if (repo.pointsMultiplier && Number(repo.pointsMultiplier) > 1) {
          const mult = document.createElement("span");
          mult.className = "repo-mult-badge";
          mult.textContent = `${repo.pointsMultiplier}x`;
          meta.appendChild(mult);
        }
        if (repo.issueCount !== undefined && repo.issueCount !== null) {
          const cnt = document.createElement("span");
          cnt.textContent = `${repo.issueCount} issue${repo.issueCount === 1 ? "" : "s"}`;
          meta.appendChild(cnt);
        }
        item.appendChild(meta);

        item.addEventListener("mousedown", (e) => {
          e.preventDefault();
          selectRepoSuggestion(repo);
        });
        repoSuggestEl.appendChild(item);
      });
      repoSuggestEl.classList.remove("hidden");
    }

    function scheduleRepoSuggest() {
      if (!targetRepoEl || !repoSuggestEl) return;
      clearTimeout(repoSuggestTimer);
      const q = targetRepoEl.value.trim();
      if (q.length < 2 || /^https?:\/\//i.test(q) || q.includes("github.com/")) {
        hideRepoSuggest();
        return;
      }
      const seq = ++repoSearchSeq;
      repoSuggestTimer = setTimeout(async () => {
        try {
          const pid = await resolveProgram();
          if (!pid || seq !== repoSearchSeq) return;
          const res = await S.searchRepos(pid, q);
          if (seq !== repoSearchSeq) return;
          if (!res.ok || !Array.isArray(res.repos) || !res.repos.length) {
            hideRepoSuggest();
            return;
          }
          const lower = q.toLowerCase();
          // If the user already typed the exact owner/repo and it's the only match, don't clutter with a 1-row popup
          if (
            res.repos.length === 1 &&
            res.repos[0].fullName.toLowerCase() === lower
          ) {
            hideRepoSuggest();
            return;
          }
          renderRepoSuggest(res.repos);
        } catch (_) {
          // Non-fatal autocomplete error
        }
      }, 250);
    }

    function updateParsedIssueCount() {
      if (!targetIssuesEl || !parsedCountPill) return;
      const raw = targetIssuesEl.value;
      const trimmed = raw.trim();
      const cap = Math.max(
        1,
        Math.min(20, Number(targetMaxPerRepoEl?.value) || 4),
      );

      if (!trimmed) {
        parsedCountPill.textContent = "Auto-pick · 200→150→100";
        parsedCountPill.classList.add("auto-pick");
        parsedCountPill.classList.remove("warn");
        if (targetPreviewBtn) targetPreviewBtn.textContent = `Preview Top ${cap}`;
        if (targetApplyBtn) targetApplyBtn.textContent = `Auto-Apply Top ${cap}`;
        return;
      }

      parsedCountPill.classList.remove("auto-pick");
      const nums = S.parseIssueNumbers(raw);
      parsedCountPill.classList.toggle("warn", nums.length === 0);
      parsedCountPill.textContent = nums.length
        ? `${nums.length} issue${nums.length === 1 ? "" : "s"}`
        : "Invalid #s";
      if (targetPreviewBtn) targetPreviewBtn.textContent = "Preview";
      if (targetApplyBtn) targetApplyBtn.textContent = "Apply Issues";

      // Auto-fill Repo if user pasted full GitHub issue URLs and Repo field is empty
      if (targetRepoEl && !targetRepoEl.value.trim()) {
        const inferred = S.extractRepoFromText(raw);
        if (inferred) {
          targetRepoEl.value = inferred.displayFullName;
        }
      }
    }

    function renderFavoriteChips() {
      if (!favChipsEl) return;
      favChipsEl.textContent = "";
      const favs = settings.autoApply?.favorites || [];
      favs.slice(0, 8).forEach((fav) => {
        if (!fav?.fullName) return;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "fav-chip";
        chip.textContent = fav.fullName;
        chip.title = `Use ${fav.fullName}`;
        chip.addEventListener("click", () => {
          if (targetRepoEl) {
            targetRepoEl.value = fav.fullName;
            hideRepoSuggest();
            updateParsedIssueCount();
          }
        });
        favChipsEl.appendChild(chip);
      });
    }

    function renderTargetedReport(report) {
      if (!reportCard || !report) return;
      lastReport = report;
      reportCard.classList.remove("hidden");

      const repoName = report.repo?.fullName || report.repoInput || "Repository";
      const prefix = report.dryRun
        ? report.autoPick
          ? "Auto-Pick Preview · "
          : "Preview · "
        : report.autoPick
          ? "Auto-Pick · "
          : "";
      reportRepoTitle.textContent = prefix + repoName;

      const metaParts = [];
      if (report.repo?.pointsRemaining !== null && report.repo?.pointsRemaining !== undefined) {
        metaParts.push(`${formatNum(report.repo.pointsRemaining)} repo pts left`);
      }
      if (report.quotaAfter) {
        metaParts.push(
          `Quota ${report.quotaAfter.used}/${report.quotaAfter.limit}`,
        );
      }
      if (report.completedAt) {
        metaParts.push(
          new Date(report.completedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
        );
      }
      reportRepoMeta.textContent = metaParts.join(" · ");

      reportBadges.textContent = "";
      const s = report.summary || {};
      const addBadge = (label, cls) => {
        const b = document.createElement("span");
        b.className = `r-badge ${cls}`;
        b.textContent = label;
        reportBadges.appendChild(b);
      };
      if (report.autoPick) {
        addBadge("200→150→100", "info");
      }
      if (report.dryRun) {
        addBadge(`${s.ready || 0} Ready`, "info");
      } else {
        addBadge(`${s.applied || 0} Applied`, "ok");
      }
      if (s.skipped) addBadge(`${s.skipped} Skipped`, "warn");
      if (s.failed) addBadge(`${s.failed} Failed`, "err");
      if (report.maxPerRepo) {
        addBadge(
          `Repo cap ${Math.min(report.repoPendingAfter ?? 0, report.maxPerRepo)}/${report.maxPerRepo}`,
          "",
        );
      }

      reportList.textContent = "";
      if (report.autoPickNote) {
        const noteEl = document.createElement("div");
        noteEl.className = "report-note";
        noteEl.textContent = report.autoPickNote;
        reportList.appendChild(noteEl);
      }
      for (const item of report.items || []) {
        const row = document.createElement("div");
        row.className = "report-row";

        const top = document.createElement("div");
        top.className = "report-row-top";

        const tag = document.createElement("span");
        tag.className = `st-tag ${item.status || ""}`;
        tag.textContent = statusTagLabel(item.status);
        top.appendChild(tag);

        if (item.issueId) {
          const a = document.createElement("a");
          a.className = "report-link";
          a.href = safeHttpUrl(S.buildIssueUrl(item.issueId, "contributors"));
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.textContent = `#${item.issueNumber} ${item.title || ""}`.trim();
          top.appendChild(a);
        } else {
          const span = document.createElement("span");
          span.className = "report-link";
          span.textContent = `#${item.issueNumber}${item.title ? " " + item.title : ""}`;
          top.appendChild(span);
        }

        if (item.points) {
          const pts = document.createElement("span");
          pts.className = "pts-tag";
          pts.textContent = `${item.points} pts`;
          top.appendChild(pts);
        }

        row.appendChild(top);

        if (item.reason) {
          const rsn = document.createElement("div");
          rsn.className = "report-reason";
          rsn.textContent = item.reason;
          row.appendChild(rsn);
        }
        reportList.appendChild(row);
      }
    }

    async function runTargeted(dryRun) {
      if (!targetRepoEl || !targetIssuesEl) return;
      const repoInput = targetRepoEl.value.trim();
      const rawNums = targetIssuesEl.value.trim();
      const autoPick = !rawNums;
      const issueNumbers = autoPick ? [] : S.parseIssueNumbers(rawNums);
      const maxPerRepo = Math.max(
        1,
        Math.min(20, Number(targetMaxPerRepoEl?.value) || 4),
      );
      const message = (messageEl?.value || "").trim();

      if (!repoInput) {
        return setStatus("Enter a repository (owner/repo or GitHub URL).", "err");
      }
      if (!autoPick && !issueNumbers.length) {
        return setStatus(
          "No valid issue numbers found. Enter numbers (e.g. 200, 300) or clear the field to auto-pick top-point issues.",
          "err",
        );
      }
      if (!dryRun && message.length < 10) {
        return setStatus(
          "Application message must be at least 10 characters.",
          "err",
        );
      }
      if (!dryRun && message.length > 2000) {
        return setStatus(
          "Application message must be 2,000 characters or fewer.",
          "err",
        );
      }

      hideRepoSuggest();
      if (targetPreviewBtn) targetPreviewBtn.disabled = true;
      if (targetApplyBtn) targetApplyBtn.disabled = true;
      let res;
      try {
        await resolveProgram();
        await S.saveSettings({ message, maxPerRepo });
        await S.setLocal({ lastTargetRepo: repoInput });

        setStatus(
          autoPick
            ? dryRun
              ? `Finding top-point issues (200→150→100) on ${repoInput}…`
              : `Auto-applying to up to ${maxPerRepo} top-point issues on ${repoInput}…`
            : dryRun
              ? `Checking ${issueNumbers.length} issue(s) on ${repoInput}…`
              : `Applying to ${issueNumbers.length} issue(s) on ${repoInput}…`,
          "info",
        );

        res = await S.applyTargetedIssues({
          repoInput,
          issueNumbers,
          message,
          maxPerRepo,
          programId,
          dryRun,
        });
      } catch (err) {
        setStatus(err?.message || "Targeted apply failed.", "err");
        return;
      } finally {
        if (targetPreviewBtn) targetPreviewBtn.disabled = false;
        if (targetApplyBtn) targetApplyBtn.disabled = false;
      }

      if (!res.ok) {
        setStatus(res.error || "Targeted apply failed.", "err");
        if (Array.isArray(res.candidates) && res.candidates.length) {
          renderRepoSuggest(res.candidates);
        }
        return;
      }

      renderTargetedReport(res);
      const s = res.summary || {};
      if (dryRun) {
        setStatus(
          res.autoPick && !(s.ready > 0) && res.autoPickNote
            ? res.autoPickNote
            : `Preview done: ${s.ready || 0} ready, ${s.skipped || 0} skipped.`,
          "info",
        );
      } else {
        setStatus(
          res.autoPick && !(s.applied > 0) && !s.failed && res.autoPickNote
            ? res.autoPickNote
            : `Finished: ${s.applied || 0} applied, ${s.skipped || 0} skipped, ${s.failed || 0} failed.`,
          s.failed ? "err" : "ok",
        );
        await Promise.all([renderQuota(), renderHistory(), renderAuto()]);
      }
    }

    targetRepoEl?.addEventListener("input", () => {
      const raw = targetRepoEl.value.trim();
      if (targetIssuesEl && !targetIssuesEl.value.trim()) {
        const m = raw.match(
          /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i,
        );
        if (m) {
          targetRepoEl.value = `${m[1]}/${m[2]}`;
          targetIssuesEl.value = m[3];
          hideRepoSuggest();
          updateParsedIssueCount();
          return;
        }
      }
      scheduleRepoSuggest();
    });
    targetRepoEl?.addEventListener("keydown", (e) => {
      if (!suggestItems.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        suggestIdx = (suggestIdx + 1) % suggestItems.length;
        updateSuggestHighlight();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        suggestIdx = (suggestIdx - 1 + suggestItems.length) % suggestItems.length;
        updateSuggestHighlight();
      } else if (e.key === "Enter" && suggestIdx >= 0) {
        e.preventDefault();
        selectRepoSuggestion(suggestItems[suggestIdx]);
      } else if (e.key === "Escape") {
        hideRepoSuggest();
      }
    });
    targetRepoEl?.addEventListener("blur", () => {
      setTimeout(() => {
        if (document.activeElement !== targetRepoEl) hideRepoSuggest();
      }, 150);
    });
    document.addEventListener("click", (e) => {
      if (
        repoSuggestEl &&
        !repoSuggestEl.classList.contains("hidden") &&
        !e.target.closest(".repo-input-wrap")
      ) {
        hideRepoSuggest();
      }
    });
    targetIssuesEl?.addEventListener("input", updateParsedIssueCount);
    targetMaxPerRepoEl?.addEventListener("input", updateParsedIssueCount);
    targetMaxPerRepoEl?.addEventListener("change", () => {
      const clamped = Math.max(
        1,
        Math.min(20, Number(targetMaxPerRepoEl.value) || 4),
      );
      targetMaxPerRepoEl.value = String(clamped);
      updateParsedIssueCount();
    });
    targetPreviewBtn?.addEventListener("click", () => runTargeted(true));
    targetApplyBtn?.addEventListener("click", () => runTargeted(false));

    $("copyReportBtn")?.addEventListener("click", async () => {
      if (!lastReport) return;
      const text = S.formatApplyReportText(lastReport);
      try {
        await navigator.clipboard.writeText(text);
        setStatus("Report summary copied to clipboard.", "ok");
      } catch (_) {
        setStatus("Could not access clipboard.", "err");
      }
    });

    $("clearReportBtn")?.addEventListener("click", async () => {
      lastReport = null;
      reportCard?.classList.add("hidden");
      await S.setLastTargetedReport(null);
    });

    // ---- Current page + base controls -------------------------------------
    async function refreshActiveTabContext() {
      const tabs = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      activeTab = tabs[0] || null;
      ctx = activeTab ? S.parseWaveContext(activeTab.url) : null;
      await resolveProgram();

      if (ctxTitle && ctxSub && applyBtn) {
        if (!ctx) {
          ctxTitle.textContent = "Not on a Drips Wave page";
          ctxSub.textContent = "Use Targeted Apply above or open a Wave issue.";
          applyBtn.disabled = true;
        } else if (ctx.isIssueDetail) {
          ctxTitle.textContent = "Ready to apply to current issue";
          ctxSub.textContent = ctx.issueId;
          applyBtn.disabled = false;
        } else {
          ctxTitle.textContent = `On Drips Wave (${ctx.viewRole || "issues"} list)`;
          ctxSub.textContent =
            "Open an issue, use checkboxes on the list, or use Targeted Apply above.";
          applyBtn.disabled = true;
        }
      }
    }

    async function initPage() {
      settings = await S.getSettings();
      if (messageEl) {
        messageEl.value = settings.message;
        updateMsgCharHint();
      }
      if (targetMaxPerRepoEl) {
        targetMaxPerRepoEl.value = String(settings.maxPerRepo || 4);
      }
      updateParsedIssueCount();

      await refreshActiveTabContext();
      renderFavoriteChips();

      if (quota) {
        const [savedRepo, savedReport, savedRoleTab] = await Promise.all([
          S.getLocal("lastTargetRepo", ""),
          S.getLastTargetedReport(),
          S.getLocal("activeRoleTab", "contributor"),
        ]);
        if (targetRepoEl && savedRepo && !targetRepoEl.value) {
          targetRepoEl.value = savedRepo;
        }
        if (savedReport) {
          renderTargetedReport(savedReport);
        }
        if (ctx?.viewRole === "maintainers") {
          switchRoleTab("maintainer");
        } else if (savedRoleTab === "maintainer") {
          switchRoleTab("maintainer");
        }
      }

      await Promise.all([
        renderAuto(),
        quota ? renderQuota() : Promise.resolve(),
      ]);
    }

    messageEl?.addEventListener("input", () => {
      settings.message = messageEl.value;
      updateMsgCharHint();
    });

    $("saveBtn")?.addEventListener("click", async () => {
      const msg = messageEl ? messageEl.value : settings.message;
      settings.message = msg;
      const cap = targetMaxPerRepoEl
        ? Math.max(1, Math.min(20, Number(targetMaxPerRepoEl.value) || 4))
        : settings.maxPerRepo || 4;
      await S.saveSettings({ message: msg, maxPerRepo: cap });
      setStatus("Saved default message & settings.", "ok");
    });

    $("openBtn")?.addEventListener("click", () => {
      if (activeTab?.id && activeTab?.url) {
        chrome.tabs.update(activeTab.id, { url: activeTab.url });
      }
    });

    const sidebarBtn = $("openSidebar");
    if (sidebarBtn) {
      sidebarBtn.addEventListener("click", async () => {
        if (!chrome.sidePanel?.open) return;
        try {
          let windowId = activeTab?.windowId;
          if (!windowId && chrome.windows?.getCurrent) {
            const win = await chrome.windows.getCurrent();
            windowId = win?.id;
          }
          await chrome.sidePanel.open({ windowId });
        } catch (err) {
          setStatus("Could not open sidebar: " + (err?.message || err), "err");
        }
      });
    }

    applyBtn?.addEventListener("click", async () => {
      if (!ctx || !ctx.issueId) return;
      const message = (messageEl?.value || "").trim();
      if (message.length < 10) {
        return setStatus(
          "Application message must be at least 10 characters.",
          "err",
        );
      }
      if (message.length > 2000) {
        return setStatus(
          "Application message must be 2,000 characters or fewer.",
          "err",
        );
      }
      await resolveProgram();

      applyBtn.disabled = true;
      setStatus("Applying…", "info");
      const res = await S.applyToIssue(ctx.issueId, message, programId);
      applyBtn.disabled = false;

      if (res.ok) {
        setStatus("Application sent.", "ok");
        await S.pushHistory({
          issueId: ctx.issueId,
          programId,
          message,
          source: "manual",
          ok: true,
          status: res.status,
        });
      } else {
        setStatus(describeError(res), "err");
        await S.pushHistory({
          issueId: ctx.issueId,
          programId,
          message,
          source: "manual",
          ok: false,
          status: res.status,
          error: describeError(res),
        });
      }
      await renderHistory();
      if (quota) await renderQuota();
    });

    // ---- Auto-apply --------------------------------------------------------
    async function renderAuto() {
      const st = await S.getAutoStatus();
      if (!st.ok) return;
      const dot = $("autoDot");
      const titleEl = $("autoTitle");
      const toggleEl = $("autoToggle");
      const subEl = $("autoSub");
      if (!dot || !titleEl || !toggleEl || !subEl) return;

      titleEl.textContent = st.running
        ? "Auto-apply: Scanning…"
        : st.enabled
          ? "Auto-apply: On"
          : "Auto-apply: Off";
      dot.className =
        "auto-dot" + (st.running ? " busy" : st.enabled ? " on" : "");
      toggleEl.textContent = st.enabled ? "Disable" : "Enable";
      const when = st.lastScanAt
        ? new Date(st.lastScanAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "never";
      const scopeLabel =
        st.scope === "favorites"
          ? `Favorites (${(st.favorites || []).length})`
          : "All repos";
      subEl.textContent =
        `${scopeLabel} · Last scan: ${when} · ${st.totalApplied || 0} applied` +
        (st.lastError ? " · " + st.lastError : "");
    }

    $("autoToggle")?.addEventListener("click", async () => {
      const st = await S.getAutoStatus();
      if (!st.ok) return;
      await S.saveAutoSettings({ enabled: !st.enabled });
      await renderAuto();
      setStatus(
        st.enabled ? "Auto-apply disabled." : "Auto-apply enabled.",
        "ok",
      );
    });

    $("autoScan")?.addEventListener("click", async () => {
      const btn = $("autoScan");
      btn.disabled = true;
      btn.textContent = "Scanning…";
      let r;
      try {
        r = await S.scanNow();
      } catch (err) {
        setStatus("Scan failed: " + (err?.message || err), "err");
        return;
      } finally {
        btn.disabled = false;
        btn.textContent = "Scan now";
      }
      setStatus(
        r.ok
          ? r.queued
            ? "Scan queued — will run once Repo Apply finishes."
            : r.limited
              ? "Limit reached — waiting for a free slot."
              : `Auto-scan: ${r.applied} applied, ${r.failed} failed.`
          : "Scan failed: " + r.error,
        r.ok ? (r.queued ? "info" : "ok") : "err",
      );
      await renderAuto();
      if (quota) await renderQuota();
    });

    $("autoSettings")?.addEventListener("click", () => {
      chrome.runtime.openOptionsPage();
    });

    // ---- Quota (Side Panel) -----------------------------------------------
    async function renderQuota() {
      const pid = await resolveProgram();
      if (!pid || !$("quotaList")) return;
      let data = await S.getQuotaDetails(pid);
      let fromCache = false;
      const liveErr = !data.ok ? data.error : null;
      if (!data.ok) {
        const cached = await S.getAutoQuota();
        if (cached) {
          data = { ok: true, ...cached };
          fromCache = true;
        } else {
          $("quotaNote").textContent =
            liveErr || "Sign in to drips.network/wave to view quota.";
          return;
        }
      } else {
        await S.setAutoQuota({ ...data, at: Date.now() });
      }

      const used = Number(data.used ?? 0);
      const limit = Number(data.limit ?? 15);
      const remaining = Number(data.remaining ?? Math.max(0, limit - used));
      $("quotaUsed").textContent = String(used);
      $("quotaLimit").textContent = String(limit);
      $("quotaRemaining").textContent = `${remaining} left`;
      $("quotaBar").style.width = `${Math.min(100, (used / Math.max(1, limit)) * 100)}%`;
      $("quotaBar").classList.toggle("full", used >= limit);
      $("quotaNote").textContent = fromCache
        ? `Cached · ${liveErr || "Could not refresh live quota."}`
        : remaining === 0
          ? "Limit reached — a slot frees when an application is assigned or withdrawn."
          : `${remaining} global slot${remaining === 1 ? "" : "s"} available.`;

      const apps = Array.isArray(data.applications) ? data.applications : [];
      const counting = apps.filter((a) => a.countsTowardQuota !== false);

      // Per-repo pending breakdown chips
      const repoCapEl = $("repoCapSummary");
      if (repoCapEl) {
        repoCapEl.textContent = "";
        const perRepoMap = new Map();
        const cap = Number(settings.maxPerRepo) || 4;
        for (const a of counting) {
          const full = a.issue?.repo?.gitHubRepoFullName;
          if (!full) continue;
          perRepoMap.set(full, (perRepoMap.get(full) || 0) + 1);
        }
        perRepoMap.forEach((cnt, full) => {
          const chip = document.createElement("span");
          chip.className = "repo-cap-chip" + (cnt >= cap ? " at-cap" : "");
          const shortName = full.split("/")[1] || full;
          chip.textContent = `${shortName}: ${cnt}/${cap}`;
          chip.title = `${full} — ${cnt} active out of ${cap} per-repo cap`;
          repoCapEl.appendChild(chip);
        });
      }

      const list = $("quotaList");
      list.textContent = "";
      if (!counting.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = "No active applications.";
        list.appendChild(empty);
        return;
      }
      counting.forEach((app) => {
        const row = document.createElement("div");
        row.className = "quota-app";

        const main = document.createElement("div");
        main.className = "qa-main";
        const title = document.createElement("a");
        title.className = "qa-title";
        title.href = safeHttpUrl(S.buildIssueUrl(app.issue?.id, "contributors"));
        title.target = "_blank";
        title.rel = "noopener noreferrer";
        title.textContent =
          `#${app.issue?.gitHubIssueNumber ?? "?"} ` +
          (app.issue?.title || `Issue ${(app.issue?.id || "").slice(0, 8)}`);

        const meta = document.createElement("div");
        meta.className = "qa-meta";
        const repoShort = app.issue?.repo?.gitHubRepoFullName || "";
        meta.textContent = `${repoShort ? repoShort + " · " : ""}${
          app.status || "pending"
        } · ${new Date(app.appliedAt).toLocaleDateString()}`;
        main.append(title, meta);

        const withdraw = document.createElement("button");
        withdraw.type = "button";
        withdraw.className = "btn tiny";
        withdraw.textContent = "Withdraw";
        const accepted = app.status === "accepted";
        wireInlineConfirm(
          withdraw,
          accepted ? "Unassign?" : "Confirm?",
          async (reset) => {
            withdraw.disabled = true;
            withdraw.textContent = "…";
            const res = await S.withdrawApplication(pid, app.issue?.id, app.id);
            if (res.ok) {
              setStatus("Application withdrawn — slot freed.", "ok");
            } else {
              withdraw.disabled = false;
              reset();
              setStatus("Withdraw failed: " + (res.error || res.status), "err");
            }
            await renderQuota();
            await renderAuto();
          },
        );

        row.append(main, withdraw);
        list.appendChild(row);
      });
    }

    $("quotaRefresh")?.addEventListener("click", async () => {
      await renderQuota();
      setStatus("Quota refreshed.", "ok");
    });

    // ---- History -----------------------------------------------------------
    const historyPanel = $("historyPanel");
    $("historyBtn")?.addEventListener("click", () => {
      if (!historyPanel) return;
      const nowHidden = historyPanel.classList.toggle("hidden");
      const btn = $("historyBtn");
      if (btn && btn.classList.contains("link")) {
        btn.textContent = nowHidden ? "Show" : "Hide";
      }
      if (!nowHidden) renderHistory();
    });

    $("clearHistory")?.addEventListener("click", async () => {
      await S.setLocal({ history: [] });
      renderHistory();
    });

    async function renderHistory() {
      const list = $("historyList");
      if (!list) return;
      const items = await S.getHistory();
      list.textContent = "";
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = "No applications yet.";
        list.appendChild(empty);
        return;
      }
      items.slice(0, 50).forEach((it) => {
        const row = document.createElement("div");
        row.className = "history-item";
        const st = document.createElement("span");
        st.className = "hi-state " + (it.ok ? "ok" : "err");
        st.textContent = it.ok ? "ok" : "fail";
        const meta = document.createElement("span");
        meta.className = "hi-meta";
        const when = new Date(it.at).toLocaleString([], {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        const label = it.issueNumber
          ? `#${it.issueNumber}${it.repo ? " · " + it.repo.split("/")[1] : ""}`
          : (it.issueId || "").slice(0, 8) + "…";
        meta.textContent = `${label} · ${when}${it.source ? " · " + it.source : ""}`;
        if (it.error) meta.title = it.error;
        row.append(st, meta);
        list.appendChild(row);
      });
    }

    // ==================== MAINTAINER WORKSPACE (Side Panel) =================
    const mntRepoSelect = $("mntRepoSelect");
    const mntBudgetBox = $("mntBudgetBox");
    const mntRepoEmpty = $("mntRepoEmpty");
    const mntIssuesCard = $("mntIssuesCard");
    const mntBulkCard = $("mntBulkCard");
    const mntIssuesList = $("mntIssuesList");
    const mntIssuesTitle = $("mntIssuesTitle");
    const mntIssuesCount = $("mntIssuesCount");
    const mntBacklogList = $("mntBacklogList");
    const mntBulkNumbers = $("mntBulkNumbers");
    const mntComplexity = $("mntComplexity");
    const mntProjectedCost = $("mntProjectedCost");
    const mntAddToWaveBtn = $("mntAddToWaveBtn");
    const mntBulkCount = $("mntBulkCount");
    const mntBacklogFilter = $("mntBacklogFilter");

    function getSelectedMaintainerRepo() {
      return mnt.repos.find((r) => r.repoId === mnt.selectedRepoId) || null;
    }

    function renderMaintainerBudget() {
      const repo = getSelectedMaintainerRepo();
      if (!mntBudgetBox) return;
      if (!repo) {
        mntBudgetBox.classList.add("hidden");
        return;
      }
      mntBudgetBox.classList.remove("hidden");
      const used = Number(repo.pointsUsed ?? 0);
      const budget = Number(repo.pointsBudget ?? 20000);
      const remaining =
        repo.pointsRemaining !== null && repo.pointsRemaining !== undefined
          ? Number(repo.pointsRemaining)
          : Math.max(0, budget - used);

      $("mntPointsRemaining").textContent = formatNum(remaining);
      $("mntPointsFrac").textContent = `${formatNum(used)} / ${formatNum(budget)} used`;
      const pct = budget > 0 ? Math.min(100, (used / budget) * 100) : 0;
      const bar = $("mntBudgetBar");
      bar.style.width = `${pct}%`;
      bar.classList.toggle("full", remaining <= 0);
      $("mntIssueCount").textContent = `${repo.issueCount || 0} wave issue${repo.issueCount === 1 ? "" : "s"}`;
      $("mntOrgPoints").textContent =
        repo.orgPointsRemaining !== null && repo.orgPointsRemaining !== undefined
          ? `Org left: ${formatNum(repo.orgPointsRemaining)} pts`
          : "";
      updateBulkAddEstimate();
    }

    async function loadMaintainerRepos() {
      if (!mntRepoSelect) return;
      mnt.loaded = true;
      await resolveProgram();

      mntRepoSelect.textContent = "";
      const loadingOpt = document.createElement("option");
      loadingOpt.value = "";
      loadingOpt.textContent = "Loading your approved repos…";
      mntRepoSelect.appendChild(loadingOpt);

      const res = await S.getMaintainerRepos(programId);
      mntRepoSelect.textContent = "";

      if (!res.ok) {
        mntBudgetBox?.classList.add("hidden");
        if (mntRepoEmpty) {
          mntRepoEmpty.classList.remove("hidden");
          mntRepoEmpty.textContent =
            res.error || "Sign in to drips.network/wave to load maintainer repos.";
        }
        return;
      }

      mnt.repos = res.repos || [];
      if (!mnt.repos.length) {
        mntBudgetBox?.classList.add("hidden");
        if (mntRepoEmpty) {
          mntRepoEmpty.classList.remove("hidden");
          mntRepoEmpty.textContent =
            "No approved maintainer repos found for your account in this Wave.";
        }
        return;
      }

      mntRepoEmpty?.classList.add("hidden");
      const savedRepoId = await S.getLocal("lastMaintainerRepoId", "");
      if (
        !mnt.selectedRepoId ||
        !mnt.repos.some((r) => r.repoId === mnt.selectedRepoId)
      ) {
        mnt.selectedRepoId = mnt.repos.some((r) => r.repoId === savedRepoId)
          ? savedRepoId
          : mnt.repos[0].repoId;
      }

      for (const r of mnt.repos) {
        const opt = document.createElement("option");
        opt.value = r.repoId;
        opt.textContent = `${r.fullName} (${formatNum(r.pointsRemaining)} pts left)`;
        if (r.repoId === mnt.selectedRepoId) opt.selected = true;
        mntRepoSelect.appendChild(opt);
      }

      renderMaintainerBudget();
      await loadMaintainerCurrentView();
    }

    function setMaintainerMode(mode) {
      mnt.mode = mode;
      document.querySelectorAll("[data-mnt-mode]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.mntMode === mode);
      });
      const isBulk = mode === "backlog";
      mntIssuesCard?.classList.toggle("hidden", isBulk);
      mntBulkCard?.classList.toggle("hidden", !isBulk);
      if (mnt.selectedRepoId) {
        loadMaintainerCurrentView();
      }
    }

    document.querySelectorAll("[data-mnt-mode]").forEach((btn) => {
      btn.addEventListener("click", () => setMaintainerMode(btn.dataset.mntMode));
    });

    mntRepoSelect?.addEventListener("change", async () => {
      mnt.selectedRepoId = mntRepoSelect.value;
      mnt.expandedIssueId = null;
      mnt.applicantsByIssue.clear();
      mnt.selectedBacklogIds.clear();
      await S.setLocal({ lastMaintainerRepoId: mnt.selectedRepoId });
      renderMaintainerBudget();
      await loadMaintainerCurrentView();
    });

    $("mntRefreshBtn")?.addEventListener("click", async () => {
      mnt.applicantsByIssue.clear();
      await loadMaintainerRepos();
      setStatus("Maintainer data refreshed.", "ok");
    });

    let mntViewSeq = 0;
    async function loadMaintainerCurrentView() {
      if (!mnt.selectedRepoId) return;
      const seq = ++mntViewSeq;
      const reqRepoId = mnt.selectedRepoId;
      const reqMode = mnt.mode;
      await resolveProgram();
      if (seq !== mntViewSeq) return;

      if (reqMode === "backlog") {
        if (mntBacklogList) {
          mntBacklogList.textContent = "";
          const el = document.createElement("div");
          el.className = "empty";
          el.textContent = "Loading eligible backlog issues…";
          mntBacklogList.appendChild(el);
        }
        const res = await S.getMaintainerRepoIssues(
          programId,
          reqRepoId,
          "backlog",
        );
        if (seq !== mntViewSeq) return;
        if (!res.ok) {
          mntBacklogList.textContent = "";
          const err = document.createElement("div");
          err.className = "empty";
          err.textContent = res.error || "Could not load backlog issues.";
          mntBacklogList.appendChild(err);
          return;
        }
        mnt.backlogIssues = res.issues || [];
        mnt.backlogTotal = Number(res.total ?? mnt.backlogIssues.length);
        mnt.selectedBacklogIds.clear();
        renderBacklogList();
        return;
      }

      if (mntIssuesTitle) {
        mntIssuesTitle.textContent =
          reqMode === "pending"
            ? "Issues waiting for review"
            : "All open Wave issues";
      }
      if (mntIssuesList) {
        mntIssuesList.textContent = "";
        const loading = document.createElement("div");
        loading.className = "empty";
        loading.textContent = "Loading issues…";
        mntIssuesList.appendChild(loading);
      }

      const res = await S.getMaintainerRepoIssues(
        programId,
        reqRepoId,
        reqMode,
      );
      if (seq !== mntViewSeq) return;
      if (!res.ok) {
        mntIssuesList.textContent = "";
        const err = document.createElement("div");
        err.className = "empty";
        err.textContent = res.error || "Could not load issues.";
        mntIssuesList.appendChild(err);
        return;
      }
      mnt.issues = res.issues || [];
      if (mntIssuesCount) mntIssuesCount.textContent = String(res.total ?? mnt.issues.length);
      renderMaintainerIssues();
    }

    function renderMaintainerIssues() {
      if (!mntIssuesList) return;
      mntIssuesList.textContent = "";
      if (!mnt.issues.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent =
          mnt.mode === "pending"
            ? "No unassigned issues with pending applicants right now."
            : "No open issues in this Wave yet. Use 'Bulk Add to Wave' to add some.";
        mntIssuesList.appendChild(empty);
        return;
      }

      for (const issue of mnt.issues) {
        const card = document.createElement("div");
        card.className = "mnt-issue";

        const top = document.createElement("div");
        top.className = "mnt-issue-top";

        const titleLink = document.createElement("a");
        titleLink.className = "mnt-issue-title";
        titleLink.href = safeHttpUrl(S.buildIssueUrl(issue.id, "maintainers"));
        titleLink.target = "_blank";
        titleLink.rel = "noopener noreferrer";
        titleLink.textContent = `#${issue.gitHubIssueNumber} ${issue.title}`;
        top.appendChild(titleLink);

        if (issue.points) {
          const pts = document.createElement("span");
          pts.className = "pts-tag";
          pts.textContent = `${issue.points} pts`;
          top.appendChild(pts);
        }
        card.appendChild(top);

        const meta = document.createElement("div");
        meta.className = "mnt-issue-meta";
        const appBadge = document.createElement("span");
        appBadge.className =
          "r-badge " + (issue.pendingApplicationsCount > 0 ? "info" : "");
        appBadge.textContent = `${issue.pendingApplicationsCount} pending`;
        meta.appendChild(appBadge);

        if (issue.assignedApplicant) {
          const asg = document.createElement("span");
          asg.className = "r-badge ok";
          asg.textContent = `Assigned: @${issue.assignedApplicant.gitHubUsername}`;
          meta.appendChild(asg);
        }

        // Inline complexity selector
        const cplxSel = document.createElement("select");
        cplxSel.className = "cplx-select";
        cplxSel.title = "Change issue complexity / points";
        if (!issue.complexity) {
          const unsetOpt = document.createElement("option");
          unsetOpt.value = "";
          unsetOpt.textContent = "Unset";
          unsetOpt.disabled = true;
          unsetOpt.selected = true;
          cplxSel.appendChild(unsetOpt);
        }
        [
          ["small", "Trivial (100)"],
          ["medium", "Medium (150)"],
          ["large", "High (200)"],
        ].forEach(([val, lbl]) => {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = lbl;
          if (issue.complexity === val) opt.selected = true;
          cplxSel.appendChild(opt);
        });
        cplxSel.addEventListener("change", async () => {
          const nextCplx = cplxSel.value;
          if (!nextCplx) return;
          cplxSel.disabled = true;
          const r = await S.updateIssueComplexity(programId, issue.id, nextCplx);
          cplxSel.disabled = false;
          if (r.ok) {
            issue.complexity = nextCplx;
            issue.points = S.complexityToPoints(nextCplx);
            setStatus(
              `Updated #${issue.gitHubIssueNumber} to ${S.complexityLabel(nextCplx)} (${issue.points} pts).`,
              "ok",
            );
            await loadMaintainerRepos();
          } else {
            setStatus(r.error || "Could not update complexity.", "err");
          }
        });
        meta.appendChild(cplxSel);
        card.appendChild(meta);

        const actions = document.createElement("div");
        actions.className = "mnt-issue-actions";

        const isExpanded = mnt.expandedIssueId === issue.id;
        const reviewBtn = document.createElement("button");
        reviewBtn.type = "button";
        reviewBtn.className = "btn tiny" + (isExpanded ? "" : " primary");
        reviewBtn.textContent = isExpanded
          ? "Hide Applicants"
          : issue.assignedApplicant
            ? "View Applicants"
            : `Review Applicants (${issue.pendingApplicationsCount})`;
        reviewBtn.addEventListener("click", async () => {
          if (mnt.expandedIssueId === issue.id) {
            mnt.expandedIssueId = null;
            renderMaintainerIssues();
            return;
          }
          mnt.expandedIssueId = issue.id;
          renderMaintainerIssues();
          if (!mnt.applicantsByIssue.has(issue.id)) {
            const r = await S.getIssueApplicants(programId, issue.id);
            if (r.ok) {
              mnt.applicantsByIssue.set(issue.id, r.applications || []);
            } else {
              mnt.applicantsByIssue.set(issue.id, { error: r.error || "Failed to load" });
            }
            renderMaintainerIssues();
          }
        });
        actions.appendChild(reviewBtn);

        if (!issue.assignedApplicant) {
          const rmBtn = document.createElement("button");
          rmBtn.type = "button";
          rmBtn.className = "btn tiny";
          rmBtn.textContent = "Remove";
          rmBtn.title = "Remove issue from this Wave";
          wireInlineConfirm(rmBtn, "Remove?", async (reset) => {
            rmBtn.disabled = true;
            rmBtn.textContent = "…";
            const r = await S.removeIssueFromWave(programId, issue.id);
            if (r.ok) {
              setStatus(`Removed #${issue.gitHubIssueNumber} from Wave.`, "ok");
              await loadMaintainerRepos();
            } else {
              rmBtn.disabled = false;
              reset();
              setStatus(r.error || "Could not remove issue.", "err");
            }
          });
          actions.appendChild(rmBtn);
        }

        card.appendChild(actions);

        if (isExpanded) {
          const box = document.createElement("div");
          box.className = "applicants-box";
          const cached = mnt.applicantsByIssue.get(issue.id);

          if (!cached) {
            const l = document.createElement("div");
            l.className = "empty";
            l.textContent = "Loading applicants & OSS metrics…";
            box.appendChild(l);
          } else if (cached.error) {
            const err = document.createElement("div");
            err.className = "empty";
            err.textContent = cached.error;
            box.appendChild(err);
          } else if (!cached.length) {
            const none = document.createElement("div");
            none.className = "empty";
            none.textContent = "No applicants yet.";
            box.appendChild(none);
          } else {
            cached.forEach((app) => {
              box.appendChild(buildApplicantCard(issue, app));
            });
          }
          card.appendChild(box);
        }

        mntIssuesList.appendChild(card);
      }
    }

    function buildApplicantCard(issue, app) {
      const el = document.createElement("div");
      el.className = "applicant-card";

      const head = document.createElement("div");
      head.className = "applicant-head";

      if (app.applicant?.gitHubAvatarUrl) {
        const img = document.createElement("img");
        img.className = "applicant-avatar";
        img.src = safeHttpUrl(app.applicant.gitHubAvatarUrl);
        img.alt = "";
        head.appendChild(img);
      }

      const nameLink = document.createElement("a");
      nameLink.className = "applicant-name";
      const uname = app.applicant?.gitHubUsername || "unknown";
      nameLink.href = safeHttpUrl(`https://github.com/${encodeURIComponent(uname)}`);
      nameLink.target = "_blank";
      nameLink.rel = "noopener noreferrer";
      nameLink.textContent = `@${uname}`;
      head.appendChild(nameLink);

      if (app.applicant?.verified) {
        const v = document.createElement("span");
        v.className = "verified-dot";
        v.title = "Verified Drips contributor";
        v.textContent = "✓";
        head.appendChild(v);
      }

      const statusBadge = document.createElement("span");
      statusBadge.className =
        "r-badge " +
        (app.status === "accepted"
          ? "ok"
          : app.status === "rejected"
            ? "err"
            : "");
      statusBadge.textContent = app.status;
      head.appendChild(statusBadge);

      const dateEl = document.createElement("span");
      dateEl.className = "applicant-date";
      dateEl.textContent = app.appliedAt
        ? new Date(app.appliedAt).toLocaleDateString()
        : "";
      head.appendChild(dateEl);
      el.appendChild(head);

      if (app.applicationText) {
        const txt = document.createElement("div");
        txt.className = "applicant-text";
        txt.textContent = app.applicationText;
        el.appendChild(txt);
      }

      // Drips OSS Code Metrics + Wave stats
      const mRow = document.createElement("div");
      mRow.className = "metrics-row";
      const cm = app.codeMetrics;
      const addPill = (text, tone) => {
        const p = document.createElement("span");
        p.className = "metric-pill" + (tone ? " " + tone : "");
        p.textContent = text;
        mRow.appendChild(p);
      };
      if (cm?.ossScoreBin) {
        addPill(`OSS: ${cm.ossScoreBin}`, metricTone(cm.ossScoreBin));
      }
      if (cm?.mergedPrsValue !== null && cm?.mergedPrsValue !== undefined) {
        addPill(
          `Merged PRs: ${cm.mergedPrsValue}`,
          metricTone(cm.mergedPrsBin),
        );
      }
      if (cm?.mergeRateValue !== null && cm?.mergeRateValue !== undefined) {
        addPill(
          `Merge Rate: ${cm.mergeRateValue}%`,
          metricTone(cm.mergeRateBin),
        );
      }
      if (app.applicant?.currentWaveIssuesResolved != null) {
        addPill(`Wave resolved: ${app.applicant.currentWaveIssuesResolved}`, "");
      }
      if (app.applicant?.currentWaveSameOrgQuotaRemaining != null) {
        addPill(
          `Org quota left: ${app.applicant.currentWaveSameOrgQuotaRemaining}`,
          "",
        );
      }
      if (mRow.childElementCount > 0) el.appendChild(mRow);

      const actRow = document.createElement("div");
      actRow.className = "applicant-actions";

      if (app.status === "pending" && !issue.assignedApplicant) {
        const assignBtn = document.createElement("button");
        assignBtn.type = "button";
        assignBtn.className = "btn tiny ok-btn";
        assignBtn.textContent = `Assign @${uname}`;
        wireInlineConfirm(assignBtn, "Confirm Assign?", async (reset) => {
          assignBtn.disabled = true;
          assignBtn.textContent = "Assigning…";
          const r = await S.acceptApplication(programId, issue.id, app.id);
          if (r.ok) {
            setStatus(
              `Assigned @${uname} to #${issue.gitHubIssueNumber}.`,
              "ok",
            );
            mnt.expandedIssueId = null;
            mnt.applicantsByIssue.delete(issue.id);
            await loadMaintainerRepos();
          } else {
            assignBtn.disabled = false;
            reset();
            setStatus(r.error || "Assign failed.", "err");
          }
        });
        actRow.appendChild(assignBtn);

        const rejectBtn = document.createElement("button");
        rejectBtn.type = "button";
        rejectBtn.className = "btn tiny danger-btn";
        rejectBtn.textContent = "Reject";
        wireInlineConfirm(rejectBtn, "Confirm Reject?", async (reset) => {
          rejectBtn.disabled = true;
          rejectBtn.textContent = "…";
          const r = await S.rejectApplication(programId, issue.id, app.id);
          if (r.ok) {
            setStatus(`Rejected @${uname}.`, "ok");
            mnt.applicantsByIssue.delete(issue.id);
            const refreshed = await S.getIssueApplicants(programId, issue.id);
            if (refreshed.ok) {
              mnt.applicantsByIssue.set(issue.id, refreshed.applications || []);
            }
            renderMaintainerIssues();
          } else {
            rejectBtn.disabled = false;
            reset();
            setStatus(r.error || "Reject failed.", "err");
          }
        });
        actRow.appendChild(rejectBtn);
      } else if (app.status === "accepted") {
        const unassignBtn = document.createElement("button");
        unassignBtn.type = "button";
        unassignBtn.className = "btn tiny danger-btn";
        unassignBtn.textContent = "Unassign";
        wireInlineConfirm(unassignBtn, "Confirm Unassign?", async (reset) => {
          unassignBtn.disabled = true;
          unassignBtn.textContent = "…";
          const r = await S.unassignApplication(programId, issue.id, app.id);
          if (r.ok) {
            setStatus(`Unassigned @${uname}.`, "ok");
            mnt.applicantsByIssue.delete(issue.id);
            await loadMaintainerRepos();
          } else {
            unassignBtn.disabled = false;
            reset();
            setStatus(r.error || "Unassign failed.", "err");
          }
        });
        actRow.appendChild(unassignBtn);
      }

      if (actRow.childElementCount > 0) el.appendChild(actRow);
      return el;
    }

    // ---- Maintainer Bulk Add to Wave ---------------------------------------
    function getFilteredBacklog() {
      const q = (mntBacklogFilter?.value || "").trim().toLowerCase();
      if (!q) return mnt.backlogIssues;
      return mnt.backlogIssues.filter(
        (i) =>
          String(i.gitHubIssueNumber).includes(q) ||
          (i.title || "").toLowerCase().includes(q),
      );
    }

    function updateBulkAddEstimate() {
      if (!mntBulkCount || !mntProjectedCost || !mntAddToWaveBtn) return;
      const pastedNums = S.parseIssueNumbers(mntBulkNumbers?.value || "");
      const checkedCount = mnt.selectedBacklogIds.size;
      const checkedNums = new Set(
        mnt.backlogIssues
          .filter((i) => mnt.selectedBacklogIds.has(i.id))
          .map((i) => Number(i.gitHubIssueNumber)),
      );
      const extraPasted = pastedNums.filter((n) => !checkedNums.has(n)).length;
      const totalSelected = checkedCount + extraPasted;

      const cplx = mntComplexity?.value || "medium";
      const cost = totalSelected * S.complexityToPoints(cplx);
      const repo = getSelectedMaintainerRepo();
      const remaining =
        repo?.pointsRemaining !== null && repo?.pointsRemaining !== undefined
          ? Number(repo.pointsRemaining)
          : null;

      mntBulkCount.textContent = `${totalSelected} selected`;
      mntProjectedCost.textContent = `${formatNum(cost)} pts`;
      mntProjectedCost.classList.toggle(
        "over",
        remaining !== null && cost > remaining,
      );
      mntAddToWaveBtn.disabled = totalSelected === 0 || !mnt.selectedRepoId;
      mntAddToWaveBtn.textContent =
        totalSelected > 0
          ? `Add ${totalSelected} Issue${totalSelected === 1 ? "" : "s"} to Wave`
          : "Add Selected to Wave";
    }

    function renderBacklogList() {
      if (!mntBacklogList) return;
      mntBacklogList.textContent = "";
      const list = getFilteredBacklog();
      if (!list.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = mnt.backlogIssues.length
          ? "No backlog issues match that filter."
          : "No unadded open GitHub issues found in Drips for this repo. You can still paste issue #s above.";
        mntBacklogList.appendChild(empty);
        updateBulkAddEstimate();
        return;
      }

      for (const issue of list) {
        const row = document.createElement("label");
        row.className = "backlog-row";

        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = mnt.selectedBacklogIds.has(issue.id);
        cb.addEventListener("change", () => {
          if (cb.checked) mnt.selectedBacklogIds.add(issue.id);
          else mnt.selectedBacklogIds.delete(issue.id);
          updateBulkAddEstimate();
        });

        const main = document.createElement("div");
        main.className = "backlog-main";

        const title = document.createElement("div");
        title.className = "backlog-title";
        title.textContent = `#${issue.gitHubIssueNumber} ${issue.title}`;
        main.appendChild(title);

        if (issue.labels?.length) {
          const meta = document.createElement("div");
          meta.className = "backlog-meta";
          meta.textContent = issue.labels.join(" · ");
          main.appendChild(meta);
        }

        row.append(cb, main);
        mntBacklogList.appendChild(row);
      }
      if (mnt.backlogTotal > mnt.backlogIssues.length) {
        const note = document.createElement("div");
        note.className = "empty";
        note.textContent = `Showing latest ${mnt.backlogIssues.length} of ${mnt.backlogTotal} backlog issues — paste any older issue # above.`;
        mntBacklogList.appendChild(note);
      }
      updateBulkAddEstimate();
    }

    mntBacklogFilter?.addEventListener("input", renderBacklogList);
    mntBulkNumbers?.addEventListener("input", updateBulkAddEstimate);
    mntComplexity?.addEventListener("change", updateBulkAddEstimate);

    $("mntSelectAllBtn")?.addEventListener("click", () => {
      const visible = getFilteredBacklog();
      const allChecked =
        visible.length > 0 &&
        visible.every((i) => mnt.selectedBacklogIds.has(i.id));
      visible.forEach((i) => {
        if (allChecked) mnt.selectedBacklogIds.delete(i.id);
        else mnt.selectedBacklogIds.add(i.id);
      });
      renderBacklogList();
    });

    mntAddToWaveBtn?.addEventListener("click", async () => {
      if (!mnt.selectedRepoId) return;
      const directIssues = mnt.backlogIssues.filter((i) =>
        mnt.selectedBacklogIds.has(i.id),
      );
      const issueNumbers = S.parseIssueNumbers(mntBulkNumbers?.value || "");
      const complexity = mntComplexity?.value || "medium";

      if (!directIssues.length && !issueNumbers.length) return;

      mntAddToWaveBtn.disabled = true;
      setStatus("Adding issues to Wave…", "info");
      await resolveProgram();

      const res = await S.addIssuesToWave({
        programId,
        repoId: mnt.selectedRepoId,
        issues: directIssues,
        issueNumbers,
        complexity,
      });

      if (!res.ok) {
        mntAddToWaveBtn.disabled = false;
        return setStatus(res.error || "Failed to add issues to Wave.", "err");
      }

      const s = res.summary || {};
      setStatus(
        `Added ${s.added || 0} issue(s) to Wave (${s.skipped || 0} skipped, ${s.failed || 0} failed).`,
        s.failed ? "err" : "ok",
      );

      const addReport = $("mntAddReport");
      const addList = $("mntAddReportList");
      if (addReport && addList) {
        addReport.classList.remove("hidden");
        addList.textContent = "";
        for (const it of res.items || []) {
          const row = document.createElement("div");
          row.className = "report-row";
          const top = document.createElement("div");
          top.className = "report-row-top";
          const tag = document.createElement("span");
          tag.className = `st-tag ${it.status || ""}`;
          tag.textContent = statusTagLabel(it.status);
          const lbl = document.createElement("span");
          lbl.className = "report-link";
          lbl.textContent = `#${it.issueNumber ?? "?"} ${it.title || ""}`.trim();
          top.append(tag, lbl);
          if (it.points) {
            const pts = document.createElement("span");
            pts.className = "pts-tag";
            pts.textContent = `${it.points} pts`;
            top.appendChild(pts);
          }
          row.appendChild(top);
          if (it.reason) {
            const rsn = document.createElement("div");
            rsn.className = "report-reason";
            rsn.textContent = it.reason;
            row.appendChild(rsn);
          }
          addList.appendChild(row);
        }
      }

      if (mntBulkNumbers) mntBulkNumbers.value = "";
      mnt.selectedBacklogIds.clear();
      await loadMaintainerRepos();
    });

    $("mntClearAddReport")?.addEventListener("click", () => {
      $("mntAddReport")?.classList.add("hidden");
    });

    // Keep "Current Drips Page" fresh as the user navigates tabs in the Side Panel
    if (quota && chrome.tabs) {
      chrome.tabs.onActivated?.addListener(() => {
        if (!document.hidden) refreshActiveTabContext();
      });
      chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
        if (
          !document.hidden &&
          activeTab?.id === tabId &&
          (changeInfo.url || changeInfo.status === "complete")
        ) {
          refreshActiveTabContext();
        }
      });
    }

    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      renderAuto();
      if (quota && activeRole === "contributor") {
        renderQuota();
        refreshActiveTabContext();
      }
    });

    // Live-sync favorites, default message, and per-repo cap when updated in Settings
    if (chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync") return;
        if (changes.autoApply?.newValue) {
          settings.autoApply = {
            ...S.AUTO_DEFAULTS,
            ...changes.autoApply.newValue,
          };
          renderFavoriteChips();
          renderAuto();
        }
        if (changes.message?.newValue !== undefined && document.activeElement !== messageEl) {
          settings.message = changes.message.newValue;
          if (messageEl) {
            messageEl.value = settings.message;
            updateMsgCharHint();
          }
        }
        if (changes.maxPerRepo?.newValue !== undefined) {
          settings.maxPerRepo = changes.maxPerRepo.newValue;
          if (targetMaxPerRepoEl && document.activeElement !== targetMaxPerRepoEl) {
            targetMaxPerRepoEl.value = String(settings.maxPerRepo);
          }
        }
      });
    }

    setInterval(() => {
      if (document.hidden) return;
      renderAuto();
      if (quota && activeRole === "contributor") renderQuota();
    }, 60000);

    initPage();
  }

  window.DripsUI = { init };
})();
