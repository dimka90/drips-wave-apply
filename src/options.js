(function () {
  "use strict";
  const S = window.DripsShared;
  const $ = (id) => document.getElementById(id);

  let auto = null;

  function fmtTime(ts) {
    if (!ts) return "never";
    const d = new Date(ts);
    return d.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function setMsg(text, isErr) {
    const el = $("finderMsg");
    el.textContent = text || "";
    el.className = "finder-msg" + (isErr ? " err" : "");
  }

  function updateBadge(st) {
    const badge = $("statusBadge");
    if (st && st.running) {
      badge.textContent = "Scanning…";
      badge.className = "badge busy";
    } else if (auto && auto.enabled) {
      badge.textContent = `On · every ${auto.intervalMinutes}m`;
      badge.className = "badge on";
    } else {
      badge.textContent = "Off";
      badge.className = "badge";
    }
  }

  async function load() {
    const settings = await S.getSettings();
    auto = settings.autoApply;

    $("enabled").checked = auto.enabled;
    $("scope").value = auto.scope;
    $("interval").value = String(auto.intervalMinutes);
    $("maxPerScan").value = auto.maxPerScan;
    $("maxPerRepo").value = auto.maxPerRepo || settings.maxPerRepo || 4;
    $("programSlug").value = auto.programSlug || "stellar";
    $("programIdLabel").textContent =
      "Program id: " + (auto.programId || "not resolved");
    $("message").value = settings.message;

    renderFavorites();
    await refresh();
  }

  async function persist() {
    const cap = Math.max(1, Math.min(20, Number($("maxPerRepo").value) || 4));
    await S.saveSettings({ message: $("message").value, maxPerRepo: cap });
    await S.saveAutoSettings({
      enabled: $("enabled").checked,
      scope: $("scope").value,
      intervalMinutes: Number($("interval").value) || 5,
      maxPerScan: Math.max(1, Math.min(200, Number($("maxPerScan").value) || 20)),
      maxPerRepo: cap,
      programSlug: $("programSlug").value.trim() || "stellar",
    });
    auto = await S.getAutoSettings();
    updateBadge();
  }

  [
    "enabled",
    "scope",
    "interval",
    "maxPerScan",
    "maxPerRepo",
    "programSlug",
    "message",
  ].forEach((id) => {
    $(id).addEventListener("change", persist);
  });

  $("resolveBtn").addEventListener("click", async () => {
    const slug = $("programSlug").value.trim() || "stellar";
    const r = await S.resolveProgramId(slug);
    if (!r.ok) return setMsg("Could not resolve program: " + r.error, true);
    await S.saveAutoSettings({ programSlug: slug, programId: r.programId });
    auto = await S.getAutoSettings();
    $("programIdLabel").textContent = "Program id: " + r.programId;
    setMsg("Program resolved and saved.");
  });

  // ---- repo finder ---------------------------------------------------------
  function setEmptyMessage(el, text) {
    el.textContent = "";
    const div = document.createElement("div");
    div.className = "empty";
    div.textContent = text;
    el.appendChild(div);
  }

  async function doSearch(query) {
    if (!auto.programId) {
      setMsg("Resolve the Wave program first.", true);
      return;
    }
    $("repoSearchBtn").disabled = true;
    const r = await S.searchRepos(auto.programId, query);
    $("repoSearchBtn").disabled = false;

    const results = $("repoResults");
    results.textContent = "";
    if (!r.ok) {
      setMsg("Search failed: " + r.error, true);
      return;
    }
    if (!r.repos.length) {
      setEmptyMessage(results, "No repos found.");
      setMsg("No repos matched that search.");
      return;
    }
    setMsg(`${r.repos.length} of ${r.total} repo(s) shown.`);
    r.repos.forEach((repo) => results.appendChild(repoRow(repo, true)));
  }

  function repoRow(repo, withAdd) {
    const row = document.createElement("div");
    row.className = "repo-row";

    const main = document.createElement("div");
    main.className = "repo-main";
    const name = document.createElement("div");
    name.className = "repo-name";
    name.textContent = repo.fullName || repo.name;
    const desc = document.createElement("div");
    desc.className = "repo-desc";
    desc.textContent = repo.description || "No description";
    main.appendChild(name);
    main.appendChild(desc);

    const meta = document.createElement("div");
    meta.className = "repo-meta";
    meta.textContent = `${repo.issueCount || 0} issues · ★ ${repo.stars || 0}`;

    row.appendChild(main);
    row.appendChild(meta);

    if (withAdd) {
      const btn = document.createElement("button");
      btn.className = "btn";
      const already = (auto.favorites || []).some(
        (f) => f.repoId === repo.repoId,
      );
      btn.textContent = already ? "Added" : "Add";
      btn.disabled = already;
      btn.addEventListener("click", () => addFavorite(repo));
      row.appendChild(btn);
    } else {
      const btn = document.createElement("button");
      btn.className = "btn ghost";
      btn.textContent = "Remove";
      btn.addEventListener("click", () => removeFavorite(repo.repoId));
      row.appendChild(btn);
    }
    return row;
  }

  async function addFavorite(repo) {
    auto.favorites = auto.favorites || [];
    if (auto.favorites.some((f) => f.repoId === repo.repoId)) {
      setMsg("Already in favorites.");
      return;
    }
    auto.favorites.push({ ...repo, addedAt: Date.now() });
    await S.saveAutoSettings({ favorites: auto.favorites });
    setMsg(`Added ${repo.fullName}.`);
    renderFavorites();
    $("repoResults").querySelectorAll(".repo-row").forEach((row) => {
      const name = row.querySelector(".repo-name")?.textContent;
      if (name === repo.fullName) {
        const btn = row.querySelector("button");
        if (btn) {
          btn.textContent = "Added";
          btn.disabled = true;
        }
      }
    });
  }

  async function removeFavorite(repoId) {
    auto.favorites = (auto.favorites || []).filter((f) => f.repoId !== repoId);
    await S.saveAutoSettings({ favorites: auto.favorites });
    setMsg("Removed from favorites.");
    renderFavorites();
  }

  function renderFavorites() {
    const list = $("favorites");
    list.textContent = "";
    const favs = auto.favorites || [];
    $("favCount").textContent = `${favs.length} repo${favs.length === 1 ? "" : "s"}`;
    if (!favs.length) {
      setEmptyMessage(
        list,
        "No favorites yet. Search above or paste a GitHub repo URL.",
      );
      return;
    }
    favs.forEach((f) => list.appendChild(repoRow(f, false)));
  }

  $("repoSearchBtn").addEventListener("click", () =>
    doSearch($("repoSearch").value.trim()),
  );
  $("repoSearch").addEventListener("keydown", (e) => {
    if (e.key === "Enter") doSearch($("repoSearch").value.trim());
  });

  $("repoAddPaste").addEventListener("click", async () => {
    const raw = $("repoPaste").value.trim();
    if (!raw) {
      setMsg("Paste a GitHub repo URL or owner/repo.", true);
      return;
    }
    if (!auto.programId) {
      setMsg("Resolve the Wave program first.", true);
      return;
    }
    const r = await S.resolveRepo(auto.programId, raw);
    if (!r.ok || !r.repo) {
      return setMsg(r.error || "Repo not found in approved repos for this Wave.", true);
    }
    await addFavorite(r.repo);
    $("repoPaste").value = "";
    setMsg(`Added ${r.repo.fullName}.`);
  });

  // ---- scan + log ----------------------------------------------------------
  $("scanNow").addEventListener("click", async () => {
    const btn = $("scanNow");
    btn.disabled = true;
    btn.textContent = "Scanning…";
    const r = await S.scanNow();
    btn.disabled = false;
    btn.textContent = "Scan now";
    if (r.ok) {
      setMsg(
        `Applied ${r.applied}, failed ${r.failed}, deferred ${r.skipped}.`,
      );
    } else {
      setMsg("Scan failed: " + r.error, true);
    }
    await refresh();
  });

  $("clearLog").addEventListener("click", async () => {
    await S.clearAutoLog();
    renderLog();
  });

  async function renderLog() {
    const log = await S.getAutoLog();
    const el = $("log");
    el.textContent = "";
    if (!log.length) {
      setEmptyMessage(el, "No automation activity yet.");
      return;
    }
    log.slice(0, 100).forEach((e) => {
      const row = document.createElement("div");
      row.className =
        "log-row " +
        (e.kind === "applied" ? "applied" : e.kind === "error" ? "error" : "");

      const time = document.createElement("span");
      time.className = "log-time";
      time.textContent = fmtTime(e.at);

      const kind = document.createElement("span");
      kind.className = "log-kind";
      kind.textContent =
        e.kind === "applied"
          ? "APPLIED"
          : e.kind === "error"
            ? "ERROR"
            : "INFO";

      const text = document.createElement("span");
      text.className = "log-text";
      if (e.issueId) {
        const link = document.createElement("a");
        link.href = S.buildIssueUrl(e.issueId, "contributors");
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = e.title || e.issueId.slice(0, 8);
        text.appendChild(link);
        text.appendChild(document.createTextNode(` — ${e.repo || ""}`));
        if (e.error) {
          text.appendChild(document.createTextNode(` · ${e.error}`));
        }
      } else {
        text.textContent = e.text || "";
      }

      row.appendChild(time);
      row.appendChild(kind);
      row.appendChild(text);
      el.appendChild(row);
    });
  }

  let pollTimer = null;
  function schedulePoll(isRunning) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if (!document.hidden) await refresh();
      else schedulePoll(false);
    }, isRunning ? 4000 : 30000);
  }

  async function refresh() {
    let isRunning = false;
    try {
      const st = await S.getAutoStatus();
      if (!st.ok) return;
      isRunning = Boolean(st.running);
      auto = { ...auto, ...st };
      updateBadge(st);
      $("lastScan").textContent = fmtTime(st.lastScanAt);
      $("totalApplied").textContent = String(st.totalApplied || 0);
      $("errWrap").hidden = !st.lastError;
      $("lastError").textContent = st.lastError || "";
      await renderLog();
    } catch (_) {
      // Keep polling alive even if status fetch or log rendering throws transiently
    } finally {
      schedulePoll(isRunning);
    }
  }

  if (chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (document.hidden) return;
      if (
        (area === "local" && changes.autoLog) ||
        (area === "sync" && changes.autoApply)
      ) {
        refresh();
      }
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
  load();
})();
