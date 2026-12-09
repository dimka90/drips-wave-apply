// Shared controller for the popup and the side panel. Both pages expose the
// same base controls; the side panel additionally shows the application quota.

(function () {
  "use strict";
  const S = window.DripsShared;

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

    function setStatus(text, kind) {
      if (!statusEl) return;
      statusEl.textContent = text || "";
      statusEl.className = "status " + (kind || "");
    }

    async function resolveProgram() {
      if (programId) return programId;
      if (ctx?.programSlug) {
        const r = await S.resolveProgramId(ctx.programSlug);
        if (r.ok) programId = r.programId;
      }
      if (!programId) programId = settings.autoApply?.programId || null;
      return programId;
    }

    async function initPage() {
      settings = await S.getSettings();
      messageEl.value = settings.message;

      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      activeTab = tabs[0];
      ctx = activeTab ? S.parseWaveContext(activeTab.url) : null;
      await resolveProgram();

      if (!ctx) {
        ctxTitle.textContent = "Not on a Drips Wave page";
        ctxSub.textContent = "Open a Wave issue to apply.";
        applyBtn.disabled = true;
      } else if (ctx.isIssueDetail) {
        ctxTitle.textContent = "Ready to apply";
        ctxSub.textContent = ctx.issueId;
        applyBtn.disabled = false;
      } else {
        ctxTitle.textContent = "On the issues list";
        ctxSub.textContent =
          "Open an issue (or use the checkboxes on the list for bulk apply).";
        applyBtn.disabled = true;
      }

      await Promise.all([renderAuto(), quota ? renderQuota() : Promise.resolve()]);
    }

    messageEl.addEventListener("input", () => {
      settings.message = messageEl.value;
    });

    $("saveBtn").addEventListener("click", async () => {
      settings.message = messageEl.value;
      await S.saveSettings({ message: messageEl.value });
      setStatus("Saved as default message.", "ok");
    });

    $("openBtn").addEventListener("click", () => {
      if (ctx && activeTab) chrome.tabs.update(activeTab.id, { url: activeTab.url });
    });

    const sidebarBtn = $("openSidebar");
    if (sidebarBtn) {
      sidebarBtn.addEventListener("click", async () => {
        if (!chrome.sidePanel?.open) return;
        try {
          await chrome.sidePanel.open({ windowId: activeTab?.windowId });
        } catch (err) {
          setStatus("Could not open sidebar: " + (err?.message || err), "err");
        }
      });
    }

    applyBtn.addEventListener("click", async () => {
      if (!ctx || !ctx.issueId) return;
      const message = messageEl.value.trim();
      if (!message) return setStatus("Write a message first.", "err");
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
          programSlug: ctx.programSlug,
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
          programSlug: ctx.programSlug,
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

    function describeError(res) {
      const status = res && res.status;
      const err = (res && res.error) || "Unknown error";
      if (status === 401 || status === 403)
        return "Not authorized — log in to Drips in this browser.";
      if (status === 409) return "You already applied to this issue.";
      if (status === 429) return "Rate limited — retry shortly.";
      return err;
    }

    // ---- Auto-apply ----
    async function renderAuto() {
      const st = await S.getAutoStatus();
      if (!st.ok) return;
      const dot = $("autoDot");
      $("autoTitle").textContent = st.running
        ? "Auto-apply: Scanning…"
        : st.enabled
          ? "Auto-apply: On"
          : "Auto-apply: Off";
      dot.className = "auto-dot" + (st.running ? " busy" : st.enabled ? " on" : "");
      $("autoToggle").textContent = st.enabled ? "Disable" : "Enable";
      const when = st.lastScanAt
        ? new Date(st.lastScanAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "never";
      $("autoSub").textContent =
        `Last scan: ${when} · ${st.totalApplied || 0} applied` +
        (st.lastError ? " · " + st.lastError : "");
    }

    $("autoToggle").addEventListener("click", async () => {
      const st = await S.getAutoStatus();
      if (!st.ok) return;
      await S.saveAutoSettings({ enabled: !st.enabled });
      await renderAuto();
      setStatus(st.enabled ? "Auto-apply disabled." : "Auto-apply enabled.", "ok");
    });

    $("autoScan").addEventListener("click", async () => {
      const btn = $("autoScan");
      btn.disabled = true;
      btn.textContent = "Scanning…";
      const r = await S.scanNow();
      btn.disabled = false;
      btn.textContent = "Scan now";
      setStatus(
        r.ok
          ? r.limited
            ? "Limit reached — waiting for a free slot."
            : `Auto-scan: ${r.applied} applied, ${r.failed} failed.`
          : "Scan failed: " + r.error,
        r.ok ? "ok" : "err",
      );
      await renderAuto();
      if (quota) await renderQuota();
    });

    $("autoSettings").addEventListener("click", () => {
      chrome.runtime.openOptionsPage();
    });

    // ---- Quota (side panel only) ----
    async function renderQuota() {
      const pid = await resolveProgram();
      if (!pid) return;
      let data = await S.getQuotaDetails(pid);
      if (!data.ok) {
        const cached = await S.getAutoQuota();
        if (cached) data = { ok: true, ...cached };
        else return;
      }
      await S.setAutoQuota({ ...data, at: Date.now() });

      const used = Number(data.used ?? 0);
      const limit = Number(data.limit ?? 15);
      const remaining = Number(data.remaining ?? Math.max(0, limit - used));
      $("quotaUsed").textContent = String(used);
      $("quotaLimit").textContent = String(limit);
      $("quotaRemaining").textContent = String(remaining);
      $("quotaBar").style.width = `${Math.min(100, (used / limit) * 100)}%`;
      $("quotaBar").classList.toggle("full", used >= limit);
      $("quotaNote").textContent =
        remaining === 0
          ? "Limit reached — a slot frees when an application is assigned or withdrawn."
          : `${remaining} slot${remaining === 1 ? "" : "s"} available.`;

      const list = $("quotaList");
      list.innerHTML = "";
      const apps = Array.isArray(data.applications) ? data.applications : [];
      const counting = apps.filter((a) => a.countsTowardQuota !== false);
      if (!counting.length) {
        list.innerHTML = '<div class="empty">No active applications.</div>';
        return;
      }
      counting.forEach((app) => {
        const row = document.createElement("div");
        row.className = "quota-app";

        const main = document.createElement("div");
        main.className = "qa-main";
        const title = document.createElement("a");
        title.className = "qa-title";
        title.href = `https://www.drips.network/wave/${
          ctx?.programSlug || "stellar"
        }/issues/${app.issue?.id}`;
        title.target = "_blank";
        title.rel = "noopener";
        title.textContent =
          app.issue?.title || `Issue ${(app.issue?.id || "").slice(0, 8)}`;
        const meta = document.createElement("div");
        meta.className = "qa-meta";
        meta.textContent = `#${app.issue?.gitHubIssueNumber ?? "?"} · ${
          app.status || "pending"
        } · ${new Date(app.appliedAt).toLocaleDateString()}`;
        main.appendChild(title);
        main.appendChild(meta);

        const withdraw = document.createElement("button");
        withdraw.className = "btn tiny";
        withdraw.textContent = "Withdraw";
        withdraw.addEventListener("click", async () => {
          const accepted = app.status === "accepted";
          const msg = accepted
            ? "Withdraw this application? You will be unassigned from the issue."
            : "Withdraw this application? This frees a slot.";
          if (!window.confirm(msg)) return;
          withdraw.disabled = true;
          withdraw.textContent = "…";
          const res = await S.withdrawApplication(
            pid,
            app.issue?.id,
            app.id,
          );
          if (res.ok) {
            setStatus("Application withdrawn — slot freed.", "ok");
          } else {
            setStatus("Withdraw failed: " + (res.error || res.status), "err");
          }
          await renderQuota();
          await renderAuto();
        });

        row.appendChild(main);
        row.appendChild(withdraw);
        list.appendChild(row);
      });
    }

    const quotaRefresh = $("quotaRefresh");
    if (quotaRefresh) {
      quotaRefresh.addEventListener("click", async () => {
        await renderQuota();
        setStatus("Quota refreshed.", "ok");
      });
    }

    // ---- History ----
    const historyPanel = $("historyPanel");
    $("historyBtn").addEventListener("click", () => {
      historyPanel.classList.toggle("hidden");
      renderHistory();
    });
    $("clearHistory").addEventListener("click", async () => {
      await new Promise((r) => chrome.storage.local.set({ history: [] }, r));
      renderHistory();
    });

    async function renderHistory() {
      const list = $("historyList");
      const items = await S.getHistory();
      list.innerHTML = "";
      if (!items.length) {
        list.innerHTML = '<div class="empty">No applications yet.</div>';
        return;
      }
      items.slice(0, 50).forEach((it) => {
        const row = document.createElement("div");
        row.className = "history-item";
        const state = document.createElement("span");
        state.className = "hi-state " + (it.ok ? "ok" : "err");
        state.textContent = it.ok ? "ok" : "fail";
        const meta = document.createElement("span");
        meta.className = "hi-meta";
        const when = new Date(it.at).toLocaleString();
        meta.textContent = (it.issueId || "").slice(0, 8) + "… · " + when;
        if (it.source === "auto") meta.textContent += " · auto";
        if (it.error) meta.title = it.error;
        row.appendChild(state);
        row.appendChild(meta);
        list.appendChild(row);
      });
    }

    setInterval(() => {
      renderAuto();
      if (quota) renderQuota();
    }, 15000);

    initPage();
  }

  window.DripsUI = { init };
})();
