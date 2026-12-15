// Injected content script. Works on every Drips Wave page (list + detail).
//   * Detail pages -> a floating "Apply" panel with the saved message.
//   * List pages   -> per-row checkboxes + a bulk-apply toolbar.

(function () {
  "use strict";
  const S = window.DripsShared;
  if (!S) return;
  if (window.__dripsWaveApplyLoaded) return;
  window.__dripsWaveApplyLoaded = true;

  const panel = new Panel();
  let settings = { ...S.DEFAULTS };
  let lastKey = null;
  let currentProgramId = null;

  S.getSettings().then((s) => {
    settings = s;
    panel.setMessage(s.message);
  });

  function currentContext() {
    return S.parseWaveContext(location.href);
  }

  function issueKey() {
    const ctx = currentContext();
    if (!ctx) return null;
    return (ctx.programSlug || ctx.viewRole || "wave") + "|" + (ctx.issueId || "list");
  }

  async function tick() {
    const key = issueKey();
    if (!key) {
      panel.hide();
      Bulk.teardown();
      return;
    }
    if (key === lastKey) {
      Bulk.refresh();
      return;
    }
    lastKey = key;
    currentProgramId = null;

    const ctx = currentContext();
    if (ctx.viewRole === "maintainers") {
      panel.hide();
      Bulk.teardown();
      return;
    }
    const slug = ctx?.programSlug || settings.autoApply?.programSlug || "stellar";
    const resolved = await S.resolveProgramId(slug);
    if (resolved.ok) currentProgramId = resolved.programId;
    if (ctx.isIssueDetail) {
      Bulk.teardown();
      panel.show(ctx.issueId);
    } else {
      panel.hide();
      Bulk.mount(slug);
    }
  }

  // ---- Floating apply panel (issue detail) --------------------------------
  function Panel() {
    const el = document.createElement("div");
    el.className = "dwa-panel";
    el.style.display = "none";
    el.innerHTML = `
      <div class="dwa-panel-header">
        <span class="dwa-dot"></span>
        <span class="dwa-panel-title">Apply to this issue</span>
        <button class="dwa-close" title="Hide">&times;</button>
      </div>
      <div class="dwa-panel-body">
        <div class="dwa-meta"></div>
        <label class="dwa-label">Application message</label>
        <textarea class="dwa-input" spellcheck="false"></textarea>
        <div class="dwa-row">
          <button class="dwa-btn dwa-btn-primary dwa-apply">Apply</button>
          <button class="dwa-btn dwa-btn-ghost dwa-save" title="Save as default message">Save</button>
        </div>
        <div class="dwa-status"></div>
      </div>`;
    document.documentElement.appendChild(el);

    const meta = el.querySelector(".dwa-meta");
    const textarea = el.querySelector("textarea");
    const status = el.querySelector(".dwa-status");
    const applyBtn = el.querySelector(".dwa-apply");
    const saveBtn = el.querySelector(".dwa-save");

    let issueId = null;
    let countFetched = false;

    el.querySelector(".dwa-close").addEventListener("click", () => {
      el.style.display = "none";
    });

    textarea.addEventListener("input", () => {
      settings.message = textarea.value;
    });

    saveBtn.addEventListener("click", async () => {
      settings.message = textarea.value;
      await S.saveSettings({ message: textarea.value });
      setStatus("Saved as default message.", "ok");
    });

    applyBtn.addEventListener("click", async () => {
      if (!issueId) return;
      const message = textarea.value.trim();
      if (message.length < 10) {
        setStatus("Application message must be at least 10 characters.", "err");
        return;
      }
      applyBtn.disabled = true;
      setStatus("Applying…", "info");
      const res = await S.applyToIssue(issueId, message, currentProgramId);
      applyBtn.disabled = false;

      if (res.ok) {
        setStatus("Application sent.", "ok");
        S.pushHistory({
          issueId,
          programSlug: currentContext()?.programSlug,
          message,
          ok: true,
          status: res.status,
        });
        showToast("Application sent to Drips.", "ok");
      } else {
        const text = describeError(res);
        setStatus(text, "err");
        S.pushHistory({
          issueId,
          programSlug: currentContext()?.programSlug,
          message,
          ok: false,
          status: res.status,
          error: text,
        });
        showToast(text, "err");
      }
    });

    function setStatus(text, kind) {
      status.textContent = text;
      status.className = "dwa-status " + (kind || "");
    }

    function show(id) {
      const changed = issueId !== id;
      issueId = id;
      el.style.display = "";
      meta.textContent = "Issue " + id;
      if (changed || !countFetched) {
        countFetched = true;
        loadCount(id);
      }
    }

    async function loadCount(id) {
      const ctx = currentContext();
      if (!ctx) return;
      const slug = ctx.programSlug || settings.autoApply?.programSlug || "stellar";
      const prog = await S.resolveProgramId(slug);
      if (!prog.ok) return;
      const counts = await S.fetchApplierCount(prog.programId, id);
      if (counts.ok && id === issueId) {
        meta.textContent =
          "Issue " + id + " · " + counts.count + " application(s) so far";
      }
    }

    function setMessage(msg) {
      if (document.activeElement === textarea) return;
      textarea.value = msg;
    }

    function hide() {
      el.style.display = "none";
    }

    return { show, hide, setMessage, el };
  }

  function describeError(res) {
    const status = res && res.status;
    const err = (res && res.error) || "Unknown error";
    if (status === 401 || status === 403) {
      return "Not authorized — make sure you are logged in to Drips in this browser.";
    }
    if (status === 409) return "You have already applied to this issue.";
    if (status === 429) return "Rate limited by Drips — slow down and retry.";
    return err;
  }

  // ---- Bulk apply (issues list) -------------------------------------------
  const Bulk = (function () {
    let bar = null;
    let selected = new Map(); // issueId -> {title, el}
    let scanning = false;

    function mount(programSlug) {
      if (bar && bar.isConnected) {
        refresh();
        return;
      }
      if (bar) teardown();
      scanRows();
      observeRows();

      bar = document.createElement("div");
      bar.className = "dwa-bulk-bar";
      bar.innerHTML = `
        <span class="dwa-count">0 selected</span>
        <button class="dwa-btn dwa-clear">Clear</button>
        <button class="dwa-btn dwa-btn-primary dwa-bulk">Apply to selected</button>`;
      document.documentElement.appendChild(bar);

      bar
        .querySelector(".dwa-clear")
        .addEventListener("click", () => clearSelection());
      bar
        .querySelector(".dwa-bulk")
        .addEventListener("click", () => openBulkModal());
      bar.querySelector(".dwa-bulk").disabled = true;
      updateCount();
    }

    function teardown() {
      if (bar) {
        bar.remove();
        bar = null;
      }
      document
        .querySelectorAll(".dwa-checkbox-wrap, .dwa-fold-btn")
        .forEach((n) => n.remove());
      document
        .querySelectorAll(".dwa-has-fold")
        .forEach((n) => n.classList.remove("dwa-has-fold"));
      selected.clear();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
    }

    function refresh() {
      if (bar) scanRows();
    }

    function scanRows() {
      const rows = document.querySelectorAll("a.issue-list-item[href*='/issues/']");
      rows.forEach((row) => {
        if (row.dataset.dwaScanned) return;
        row.dataset.dwaScanned = "1";

        const href = row.getAttribute("href") || "";
        const m = href.match(/\/issues\/([0-9a-f-]{36})/i);
        if (!m) return;
        const issueId = m[1].toLowerCase();

        const titleEl = row.querySelector("h3");
        const title = (titleEl?.textContent || "Issue").trim().slice(0, 120);

        row.classList.add("dwa-has-fold");
        row.style.position = row.style.position || "relative";

        const addBtn = document.createElement("button");
        addBtn.className = "dwa-fold-btn";
        addBtn.textContent = "+ Add";
        addBtn.title = "Add to bulk apply selection";
        addBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (selected.has(issueId)) {
            removeIssue(issueId, row);
          } else {
            addIssue(issueId, title, row);
          }
        });

        const checkWrap = document.createElement("div");
        checkWrap.className = "dwa-checkbox-wrap";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.title = "Include in bulk apply";
        checkbox.addEventListener("click", (ev) => ev.stopPropagation());
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) addIssue(issueId, title, row);
          else removeIssue(issueId, row);
        });
        checkWrap.appendChild(checkbox);

        row.appendChild(checkWrap);
        row.appendChild(addBtn);
      });
    }

    let observer = null;
    let scanRaf = null;
    function scheduleScan() {
      if (scanRaf !== null) return;
      scanRaf = requestAnimationFrame(() => {
        scanRaf = null;
        if (!document.hidden) scanRows();
      });
    }
    function observeRows() {
      if (observer) return;
      observer = new MutationObserver(scheduleScan);
      observer.observe(document.body, { childList: true, subtree: true });
    }

    function addIssue(issueId, title, row) {
      selected.set(issueId, { title, el: row });
      row.classList.add("dwa-selected");
      const cb = row.querySelector(".dwa-checkbox-wrap input");
      if (cb) cb.checked = true;
      const btn = row.querySelector(".dwa-fold-btn");
      if (btn) {
        btn.textContent = "\u2713 Added";
        btn.classList.add("dwa-folded");
      }
      updateCount();
    }

    function removeIssue(issueId, row) {
      selected.delete(issueId);
      row?.classList.remove("dwa-selected");
      const cb = row?.querySelector(".dwa-checkbox-wrap input");
      if (cb) cb.checked = false;
      const btn = row?.querySelector(".dwa-fold-btn");
      if (btn) {
        btn.textContent = "+ Add";
        btn.classList.remove("dwa-folded");
      }
      updateCount();
    }

    function clearSelection() {
      Array.from(selected.keys()).forEach((id) =>
        removeIssue(id, selected.get(id)?.el),
      );
      selected.clear();
      updateCount();
    }

    function updateCount() {
      if (!bar) return;
      bar.querySelector(".dwa-count").textContent =
        selected.size + " selected";
      bar.querySelector(".dwa-bulk").disabled = selected.size === 0;
    }

    function getSelected() {
      return Array.from(selected.entries()).map(([id, v]) => ({
        id,
        title: v.title,
      }));
    }

    return { mount, teardown, refresh, getSelected, clearSelection };
  })();

  // ---- Bulk modal ----------------------------------------------------------
  function openBulkModal() {
    const items = Bulk.getSelected();
    if (!items.length) return;

    const backdrop = document.createElement("div");
    backdrop.className = "dwa-modal-backdrop";
    backdrop.innerHTML = `
      <div class="dwa-modal">
        <h3>Bulk apply to ${items.length} issue(s)</h3>
        <label class="dwa-label">Application message</label>
        <textarea class="dwa-input" spellcheck="false"></textarea>
        <div class="dwa-status info">
          Drips limits pending applications per repo, so some may be skipped automatically.
        </div>
        <div class="dwa-progress-list"></div>
        <div class="dwa-row" style="justify-content:flex-end">
          <button class="dwa-btn dwa-cancel">Cancel</button>
          <button class="dwa-btn dwa-btn-primary dwa-run">Apply to all</button>
        </div>
      </div>`;

    const textarea = backdrop.querySelector("textarea");
    textarea.value = settings.message;

    const list = backdrop.querySelector(".dwa-progress-list");
    const runBtn = backdrop.querySelector(".dwa-run");
    const cancelBtn = backdrop.querySelector(".dwa-cancel");
    const statusEl = backdrop.querySelector(".dwa-status");

    const rowEls = new Map();
    items.forEach((it) => {
      const row = document.createElement("div");
      row.className = "dwa-progress-item";
      row.innerHTML = `<span class="dwa-pi-title"></span><span class="dwa-pi-state skip">queued</span>`;
      row.querySelector(".dwa-pi-title").textContent = it.title;
      list.appendChild(row);
      rowEls.set(it.id, row.querySelector(".dwa-pi-state"));
    });

    function close() {
      backdrop.remove();
    }

    cancelBtn.addEventListener("click", close);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });

    let finished = false;
    runBtn.addEventListener("click", async () => {
      if (finished) {
        close();
        return;
      }
      const message = textarea.value.trim();
      if (message.length < 10) {
        statusEl.textContent = "Application message must be at least 10 characters.";
        statusEl.className = "dwa-status err";
        return;
      }
      if (message.length > 2000) {
        statusEl.textContent = "Application message must be 2,000 characters or fewer.";
        statusEl.className = "dwa-status err";
        return;
      }
      await S.saveSettings({ message });

      runBtn.disabled = true;
      cancelBtn.textContent = "Run in background";
      let ok = 0;
      let fail = 0;

      for (const it of items) {
        const stateEl = rowEls.get(it.id);
        stateEl.textContent = "applying…";
        stateEl.className = "dwa-pi-state run";

        const res = await S.applyToIssue(it.id, message, currentProgramId);
        if (res.ok) {
          ok++;
          stateEl.textContent = "applied";
          stateEl.className = "dwa-pi-state ok";
        } else if (res.status === 409) {
          stateEl.textContent = "already applied";
          stateEl.className = "dwa-pi-state skip";
        } else {
          fail++;
          stateEl.textContent = res.status ? "failed " + res.status : "failed";
          stateEl.className = "dwa-pi-state err";
          stateEl.title = describeError(res);
        }

        S.pushHistory({
          issueId: it.id,
          programSlug: currentContext()?.programSlug,
          message,
          ok: res.ok,
          status: res.status,
          error: res.ok ? null : describeError(res),
        });

        if (settings.bulkDelayMs) {
          await new Promise((r) => setTimeout(r, settings.bulkDelayMs));
        }
      }

      finished = true;
      statusEl.textContent = `Done — ${ok} applied, ${fail} failed.`;
      statusEl.className = "dwa-status " + (fail ? "info" : "ok");
      runBtn.disabled = false;
      runBtn.textContent = "Close";
      Bulk.clearSelection();
    });

    document.documentElement.appendChild(backdrop);
    textarea.focus();
  }

  // ---- Toast ---------------------------------------------------------------
  let toastEl = null;
  let toastTimer = null;
  function showToast(text, kind) {
    if (toastEl) toastEl.remove();
    toastEl = document.createElement("div");
    toastEl.className = "dwa-toast " + (kind || "");
    toastEl.textContent = text;
    document.documentElement.appendChild(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl?.remove();
      toastEl = null;
    }, 3200);
  }

  // Watch for SvelteKit client-side navigation (URL changes without reload).
  ["pushState", "replaceState"].forEach((fn) => {
    const orig = history[fn];
    history[fn] = function () {
      const r = orig.apply(this, arguments);
      setTimeout(tick, 60);
      return r;
    };
  });
  window.addEventListener("popstate", () => setTimeout(tick, 60));
  window.addEventListener("drips-wave-apply:tick", tick);

  // Persist settings changes from the popup live.
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "sync" && changes.message) {
        settings.message = changes.message.newValue;
        panel.setMessage(settings.message);
      }
    });
  }

  tick();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) tick();
  });
  setInterval(() => {
    if (!document.hidden) tick();
  }, 1500);
})();
