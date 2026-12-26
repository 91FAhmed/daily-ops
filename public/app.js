/* OpsQuest — Simple, Guided Gamified Learning Client
 * Duolingo mental model: one winding path, one pulsing START node, one 3-card side rail,
 * and a full-screen 1-step-at-a-time lesson player. Zero build step.
 */
(() => {
  "use strict";

  const LS_STATE_KEY = "opsquest_state_v1";
  const LS_THEME_KEY = "opsquest_theme_v1";
  const LS_LAST_NOTIF_KEY = "opsquest_last_notif_date";
  const LS_HAS_USER_KEY = "opsquest_has_user";
  const SRS_INTERVALS = [1, 3, 7, 14];
  const CURVE_OFFSETS = [0, 52, 74, 48, -14, -64, -34];

  const LEVELS = [
    [0, "Intern"],
    [120, "Triage Scout"],
    [300, "Log Detective"],
    [600, "Incident Responder"],
    [1000, "Cloud Guardian"],
    [1550, "SRE Apprentice"],
    [2250, "Ops Commander"],
  ];

  const KIND_META = {
    lesson: { sym: "01", label: "Concept" },
    aptitude: { sym: "Q", label: "Aptitude" },
    bash: { sym: "$", label: "Bash" },
    sql: { sym: "DB", label: "Live SQL" },
    python: { sym: "py", label: "Python" },
    "project-wrap": { sym: "W", label: "Ship" },
    recap: { sym: "★", label: "Chest" },
    "capstone-step": { sym: "C1", label: "Build" },
    "capstone-ship": { sym: "★", label: "Capstone" },
  };

  const BADGE_DEFS = [
    { id: "first-day", ico: "I", name: "First Spark", desc: "Finish your first quest" },
    { id: "streak-3", ico: "3", name: "3-Day Run", desc: "Reach a 3-day streak" },
    { id: "streak-7", ico: "7", name: "Week Warrior", desc: "Reach a 7-day streak" },
    { id: "apt-ace", ico: "A+", name: "Aptitude Ace", desc: "100% on a sprint" },
    { id: "first-project", ico: "SH", name: "First Ship", desc: "Finish 1 weekly project" },
    { id: "polyglot", ico: "2x", name: "Bash + Python", desc: "Ship both languages" },
    { id: "capstone", ico: "CP", name: "Capstone", desc: "Ship a Month-1 project" },
    { id: "all-rounder", ico: "W1", name: "Unit 1 Done", desc: "Complete 7 roadmap days" },
  ];

  const app = {
    tab: "learn",
    content: { tracks: [], aptitude: [], lessons: [], projects: [], roadmap: null, coding: [] },
    backend: { mode: "local-browser", googleClientId: null, googleOAuthEnabled: false },
    user: null,
    state: null,
    aptFilter: "All",
    authMode: "login",
    openProjId: null,
    notifTimer: null,
    playerTimer: null,
    playerKeyHandler: null,
  };

  // --- Helpers ---
  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function localIsoDate(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function parseIsoDate(iso) {
    const [y, m, d] = iso.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function addDays(iso, delta) {
    const d = parseIsoDate(iso);
    d.setDate(d.getDate() + delta);
    return localIsoDate(d);
  }

  function daysBetween(startIso, endIso) {
    return Math.round((parseIsoDate(endIso) - parseIsoDate(startIso)) / 86400000);
  }

  function defaultState() {
    return {
      activeTrack: "cloud-support",
      reminderTime: "20:00",
      notificationsEnabled: false,
      soundEnabled: true,
      xp: 0,
      streak: 0,
      bestStreak: 0,
      freezes: 1,
      lastFreezeAwardStreak: 0,
      lastActiveDate: null,
      startDate: localIsoDate(),
      frozenDates: [],
      dailyLogs: {},
      completedDays: [],
      completedLessons: [],
      aptitudeHistory: [],
      missedQuestionIds: [],
      projectChecklist: {},
      completedProjects: [],
      projectLinks: {},
      claimedChests: [],
      badges: [],
      capstonePreviewUnlocked: {},
      srs: {},
      domainStats: {},
      mockHistory: [],
      completedCoding: [],
      reviewLessons: [],
    };
  }

  function computeLevel(xp) {
    let idx = 0;
    for (let i = 0; i < LEVELS.length; i++) if (xp >= LEVELS[i][0]) idx = i;
    const [cur, title] = LEVELS[idx];
    const next = idx + 1 < LEVELS.length ? LEVELS[idx + 1][0] : cur + 500;
    return {
      level: idx + 1,
      title,
      next,
      pct: Math.min(100, Math.max(0, Math.round(((xp - cur) / Math.max(1, next - cur)) * 100))),
    };
  }

  function recomputeStreak(state) {
    const today = localIsoDate();
    const logs = state.dailyLogs || {};
    const frozen = new Set(state.frozenDates || []);
    const doneDates = Object.keys(logs).filter((k) => logs[k]?.done).sort();

    if (!doneDates.length) {
      state.streak = 0;
      state.lastActiveDate = null;
      state.frozenDates = [...frozen].sort();
      return state;
    }

    const lastDone = doneDates[doneDates.length - 1];
    state.lastActiveDate = lastDone;

    let freezes = Number(state.freezes) || 0;
    const gap = daysBetween(lastDone, today);
    if (gap >= 2 && gap - 1 <= freezes) {
      for (let i = 1; i < gap; i++) {
        const missedIso = addDays(lastDone, i);
        if (!frozen.has(missedIso) && freezes > 0) {
          frozen.add(missedIso);
          freezes -= 1;
        }
      }
    }
    state.freezes = freezes;

    let cursor = logs[today]?.done ? today : addDays(today, -1);
    let streak = 0;
    for (let i = 0; i < 1000; i++) {
      if (logs[cursor]?.done) {
        streak += 1;
        cursor = addDays(cursor, -1);
      } else if (frozen.has(cursor)) {
        cursor = addDays(cursor, -1);
      } else {
        break;
      }
    }
    state.streak = streak;
    state.bestStreak = Math.max(Number(state.bestStreak) || 0, streak);

    const lastAward = Number(state.lastFreezeAwardStreak) || 0;
    if (streak >= 7 && Math.floor(streak / 7) * 7 > lastAward) {
      state.freezes = Math.min(3, state.freezes + 1);
      state.lastFreezeAwardStreak = Math.floor(streak / 7) * 7;
    }
    state.frozenDates = [...frozen].sort();
    return state;
  }

  function recordQuestionResult(question, isCorrect) {
    const today = localIsoDate();
    if (!app.state.srs || typeof app.state.srs !== "object") app.state.srs = {};
    if (!app.state.domainStats || typeof app.state.domainStats !== "object") app.state.domainStats = {};

    const cat = question.category || "General";
    const ds = app.state.domainStats[cat] || { correct: 0, total: 0 };
    ds.total += 1;
    if (isCorrect) ds.correct += 1;
    app.state.domainStats[cat] = ds;

    const prev = app.state.srs[question.id] || { intervalDays: 0, dueDate: today, streak: 0 };
    if (isCorrect) {
      const nextStreak = (prev.streak || 0) + 1;
      const interval = SRS_INTERVALS[Math.min(SRS_INTERVALS.length - 1, nextStreak - 1)];
      app.state.srs[question.id] = {
        intervalDays: interval,
        dueDate: addDays(today, interval),
        streak: nextStreak,
        lastWrongDate: prev.lastWrongDate || null,
      };
    } else {
      app.state.srs[question.id] = {
        intervalDays: 1,
        dueDate: addDays(today, 1),
        streak: 0,
        lastWrongDate: today,
      };
    }
  }

  function getSrsDueQuestions() {
    const today = localIsoDate();
    const srs = app.state?.srs || {};
    const missed = new Set(app.state?.missedQuestionIds || []);
    return app.content.aptitude.filter((q) => {
      const entry = srs[q.id];
      if (entry && entry.streak === 0 && entry.dueDate <= today) return true;
      if (entry && entry.dueDate <= today && entry.lastWrongDate) return true;
      if (!entry && missed.has(q.id)) return true;
      return false;
    });
  }

  function evaluateBadges(state) {
    const owned = new Set(state.badges || []);
    const earned = [];
    const grant = (id) => {
      if (!owned.has(id)) {
        owned.add(id);
        const def = BADGE_DEFS.find((b) => b.id === id);
        if (def) earned.push(def);
      }
    };
    const doneDays = Object.values(state.dailyLogs || {}).filter((x) => x?.done).length;
    if (doneDays >= 1) grant("first-day");
    if ((state.bestStreak || 0) >= 3) grant("streak-3");
    if ((state.bestStreak || 0) >= 7) grant("streak-7");
    if ((state.aptitudeHistory || []).some((h) => h.total > 0 && h.correct === h.total)) grant("apt-ace");
    if ((state.completedDays || []).length >= 7) grant("all-rounder");

    const doneProjs = (state.completedProjects || [])
      .map((id) => app.content.projects.find((p) => p.id === id))
      .filter(Boolean);
    if (doneProjs.some((p) => p.type === "weekly")) grant("first-project");
    if (doneProjs.some((p) => p.language === "Bash") && doneProjs.some((p) => p.language === "Python")) grant("polyglot");
    if (doneProjs.some((p) => p.type === "capstone")) grant("capstone");
    state.badges = [...owned];
    return earned;
  }

  // --- Feedback FX ---
  function playChime() {
    if (!app.state?.soundEnabled) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.001, ctx.currentTime + i * 0.08);
        gain.gain.exponentialRampToValueAtTime(0.1, ctx.currentTime + i * 0.08 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.08 + 0.24);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.08);
        osc.stop(ctx.currentTime + i * 0.08 + 0.26);
      });
    } catch {
      // ignore autoplay blocks
    }
  }

  function fireConfetti() {
    const canvas = document.getElementById("confetti-canvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    const colors = ["#cc785c", "#e8a55a", "#5db872", "#5db8a6", "#181715"];
    const pieces = Array.from({ length: 70 }, () => ({
      x: canvas.width * (0.25 + Math.random() * 0.5),
      y: canvas.height * 0.35,
      vx: (Math.random() - 0.5) * 11,
      vy: -Math.random() * 10 - 4,
      size: 6 + Math.random() * 6,
      rot: Math.random() * 360,
      vr: (Math.random() - 0.5) * 12,
      color: colors[Math.floor(Math.random() * colors.length)],
      life: 90 + Math.floor(Math.random() * 30),
    }));
    let frame = 0;
    const tick = () => {
      frame += 1;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      let alive = false;
      for (const p of pieces) {
        if (p.life <= 0) continue;
        alive = true;
        p.life -= 1;
        p.vy += 0.32;
        p.x += p.vx;
        p.y += p.vy;
        p.rot += p.vr;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate((p.rot * Math.PI) / 180);
        ctx.globalAlpha = Math.max(0, p.life / 95);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.65);
        ctx.restore();
      }
      if (alive && frame < 150) requestAnimationFrame(tick);
      else ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
    requestAnimationFrame(tick);
  }

  function toast(msg, kind = "ok") {
    const root = document.getElementById("toast-root");
    const el = document.createElement("div");
    el.className = `toast ${kind === "warn" ? "warn" : kind === "error" ? "error" : ""}`;
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  // --- Persistence ---
  function loadLocalState() {
    try {
      const raw = localStorage.getItem(LS_STATE_KEY);
      if (!raw) return defaultState();
      return recomputeStreak({ ...defaultState(), ...JSON.parse(raw) });
    } catch {
      return defaultState();
    }
  }

  async function persistState() {
    recomputeStreak(app.state);
    const newlyEarned = evaluateBadges(app.state);
    try {
      localStorage.setItem(LS_STATE_KEY, JSON.stringify(app.state));
    } catch {
      // ignore
    }
    if (app.backend.mode !== "local-browser" && app.user) {
      try {
        const res = await fetch("/api/state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ state: app.state }),
        });
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (data.state) {
          app.state = recomputeStreak({ ...defaultState(), ...data.state });
          localStorage.setItem(LS_STATE_KEY, JSON.stringify(app.state));
        }
      } catch {
        toast("Saved locally (sync unavailable)", "warn");
      }
    }
    newlyEarned.forEach((b) => toast(`Badge unlocked: ${b.name}`));
    renderTopbar();
  }

  // --- Domain Helpers ---
  function getAllDays() {
    const out = [];
    for (const w of app.content.roadmap?.weeks || []) {
      for (const d of w.days) out.push({ ...d, week: w.week, weekTitle: w.title });
    }
    return out;
  }

  function getCurrentDayNumber() {
    const diff = daysBetween(app.state.startDate || localIsoDate(), localIsoDate());
    return Math.min(30, Math.max(1, diff + 1));
  }

  function getDayPlan(dayNum) {
    const all = getAllDays();
    return all.find((d) => d.day === dayNum) || all[0];
  }

  function getActiveTrack() {
    return app.content.tracks.find((t) => t.id === app.state.activeTrack) || app.content.tracks[0];
  }

  function getTrackProjects(trackId) {
    const list = app.content.projects.filter((p) => p.trackId === trackId);
    return {
      weekly: list.filter((p) => p.type === "weekly").sort((a, b) => a.week - b.week),
      capstone: list.find((p) => p.type === "capstone") || null,
    };
  }

  function getTrackLessons(trackId) {
    return app.content.lessons.filter((l) => l.trackId === trackId);
  }

  function getSprintQuestions(seedKey, count = 3) {
    const pool = app.content.aptitude;
    if (!pool.length) return [];
    let hash = 0;
    for (let i = 0; i < seedKey.length; i++) hash = (hash * 31 + seedKey.charCodeAt(i)) >>> 0;
    const chosen = [];
    const seen = new Set();
    const cats = ["Quantitative", "Logical", "Ops & Cloud", "Data & Verbal"];
    for (let c = 0; c < cats.length && chosen.length < count; c++) {
      const catPool = pool.filter((q) => q.category === cats[(hash + c) % cats.length]);
      if (catPool.length) {
        const pick = catPool[(hash + c * 7) % catPool.length];
        if (!seen.has(pick.id)) {
          seen.add(pick.id);
          chosen.push(pick);
        }
      }
    }
    let idx = hash % pool.length;
    while (chosen.length < count && seen.size < pool.length) {
      const q = pool[idx % pool.length];
      if (!seen.has(q.id)) {
        seen.add(q.id);
        chosen.push(q);
      }
      idx += 1;
    }
    return chosen;
  }

  function isTodayDone() {
    return Boolean(app.state.dailyLogs?.[localIsoDate()]?.done);
  }

  async function recordDailyCompletion({ dayNum, xpGain, questKind, label }) {
    const today = localIsoDate();
    app.state.xp = (Number(app.state.xp) || 0) + xpGain;
    if (!isTodayDone()) {
      app.state.dailyLogs[today] = {
        xp: xpGain,
        done: true,
        questKind,
        label,
        at: new Date().toISOString(),
      };
    } else {
      app.state.dailyLogs[today].xp = (app.state.dailyLogs[today].xp || 0) + xpGain;
    }
    if (dayNum && !app.state.completedDays.includes(dayNum)) {
      app.state.completedDays.push(dayNum);
      app.state.completedDays.sort((a, b) => a - b);
    }
    await persistState();
  }

  // --- Notifications ---
  async function requestBrowserNotifications() {
    if (!("Notification" in window)) {
      toast("Browser notifications not supported here.", "warn");
      return;
    }
    const perm = await Notification.requestPermission();
    app.state.notificationsEnabled = perm === "granted";
    await persistState();
    if (perm === "granted") {
      sendNotification("OpsQuest reminders on", "We'll gently nudge you before your streak slips.");
      toast("Daily reminders enabled!");
    } else {
      toast("Permission blocked by browser.", "warn");
    }
    render();
  }

  function sendNotification(title, body) {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.ready
        .then((reg) => reg.showNotification(title, { body, icon: "/icon.svg", badge: "/icon.svg", tag: "opsquest-daily" }))
        .catch(() => new Notification(title, { body, icon: "/icon.svg" }));
    } else {
      new Notification(title, { body, icon: "/icon.svg" });
    }
  }

  function startReminderLoop() {
    if (app.notifTimer) clearInterval(app.notifTimer);
    app.notifTimer = setInterval(() => {
      if (!app.state?.notificationsEnabled || isTodayDone()) return;
      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const today = localIsoDate(now);
      if (hhmm >= (app.state.reminderTime || "20:00") && localStorage.getItem(LS_LAST_NOTIF_KEY) !== today) {
        localStorage.setItem(LS_LAST_NOTIF_KEY, today);
        const s = app.state.streak;
        sendNotification(
          s > 0 ? `Keep your ${s}-day streak alive` : "Today's quest is ready",
          `Just 1 quick step today: ${getDayPlan(getCurrentDayNumber()).title}.`
        );
      }
    }, 30000);
  }

  // --- Header ---
  function renderTopbar() {
    document.getElementById("topbar-streak").textContent = app.state.streak;
    document.getElementById("topbar-xp").textContent = app.state.xp;
    const streakBtn = document.getElementById("topbar-streak-btn");
    streakBtn.classList.toggle("active", isTodayDone() || app.state.streak > 0);
    document.getElementById("topbar-avatar").textContent = app.user
      ? (app.user.name || app.user.email)[0].toUpperCase()
      : "U";
    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === app.tab);
    });
  }

  // ========================================================
  // FULL-SCREEN FOCUSED LESSON / QUIZ PLAYER
  // ========================================================
  function closePlayer() {
    if (app.playerTimer) {
      clearInterval(app.playerTimer);
      app.playerTimer = null;
    }
    if (app.playerKeyHandler) {
      document.removeEventListener("keydown", app.playerKeyHandler);
      app.playerKeyHandler = null;
    }
    document.getElementById("player-screen").classList.add("hidden");
    document.getElementById("player-footer").className = "player-footer";
    document.body.style.overflow = "";
    render();
  }

  function showPlayer() {
    document.getElementById("player-screen").classList.remove("hidden");
    document.body.style.overflow = "hidden";
  }

  function setPlayerProgress(pct, metaText = "", isLow = false) {
    document.getElementById("player-progress-fill").style.width = `${Math.min(100, Math.max(0, pct))}%`;
    const meta = document.getElementById("player-top-meta");
    meta.textContent = metaText;
    meta.classList.toggle("low", isLow);
  }

  function setPlayerFooter(toneClass, html) {
    const footer = document.getElementById("player-footer");
    footer.className = `player-footer ${toneClass || ""}`;
    document.getElementById("player-footer-inner").innerHTML = html;
  }

  function showFinishScreen({ title, subtitle, xpEarned, accuracyText = null }) {
    if (app.playerTimer) {
      clearInterval(app.playerTimer);
      app.playerTimer = null;
    }
    if (app.playerKeyHandler) {
      document.removeEventListener("keydown", app.playerKeyHandler);
      app.playerKeyHandler = null;
    }
    setPlayerProgress(100, "Complete");
    fireConfetti();
    playChime();

    document.getElementById("player-body").innerHTML = `
      <div style="text-align:center">
        <span class="pill emerald" style="margin-bottom:14px">Streak saved</span>
        <h1 style="margin-bottom:10px">${esc(title)}</h1>
        <p class="muted" style="font-size:1rem">${esc(subtitle)}</p>
        <div class="finish-stats">
          <div class="finish-stat"><strong>+${xpEarned}</strong><span>XP earned</span></div>
          <div class="finish-stat"><strong>${accuracyText || "Done"}</strong><span>${accuracyText ? "Accuracy" : "Status"}</span></div>
          <div class="finish-stat"><strong>${app.state.streak}</strong><span>Day streak</span></div>
        </div>
      </div>
    `;
    setPlayerFooter("", `
      <div class="feedback-copy"><p class="muted">You're free to close the app for today — see you tomorrow.</p></div>
      <button class="btn btn-primary" id="player-finish-btn" type="button">Back to path</button>
    `);
    document.getElementById("player-finish-btn").addEventListener("click", closePlayer);
  }

  function renderSqlOutput(res) {
    if (!res) return "";
    if (!res.ok) {
      return `
        <div class="sql-output-box">
          <div class="sql-output-head"><span class="err">SQL Error</span><span>sandbox</span></div>
          <div class="sql-error-msg">${esc(res.error)}</div>
        </div>`;
    }
    const tableHtml = res.columns && res.columns.length
      ? `<div class="sql-table-wrap">
          <table class="sql-table">
            <thead><tr>${res.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
            <tbody>${res.rows.map((r) => `<tr>${r.map((v) => `<td>${esc(v === null ? "NULL" : v)}</td>`).join("")}</tr>`).join("")}</tbody>
          </table>
        </div>`
      : `<div class="sql-error-msg" style="color:var(--on-dark-soft)">${esc(res.message || "Statement executed.")}</div>`;
    const planHtml = res.plan
      ? `<div style="padding:8px 12px;border-top:1px solid #2a2824;font-family:var(--font-mono);font-size:0.78rem;color:#84d697">EXPLAIN QUERY PLAN: ${esc(res.plan)}</div>`
      : "";
    return `
      <div class="sql-output-box">
        <div class="sql-output-head">
          <span class="${res.passed === false ? "err" : "ok"}">${esc(res.message || "OK")}${res.passed === true ? " · matches expected" : res.passed === false ? " · output mismatch" : ""}</span>
          <span>${esc(res.elapsedMs)} ms</span>
        </div>
        ${tableHtml}
        ${planHtml}
      </div>`;
  }

  function startSqlPlayground() {
    showPlayer();
    setPlayerProgress(50, "Live SQL");
    let lastRes = null;
    const starter = "-- Free SQL playground! Tables: servers, incidents, http_logs\nSELECT * FROM servers;\n";

    const draw = (val) => {
      document.getElementById("player-body").innerHTML = `
        <div class="player-kicker">Interactive SQLite Terminal</div>
        <h2 class="player-prompt">Type any SELECT query and see live output</h2>
        <div class="sql-schema-bar">
          <span class="schema-chip">servers(id, hostname, region, role, status, cpu_pct)</span>
          <span class="schema-chip">incidents(id, server_id, severity, summary, duration_min, status, created_at)</span>
          <span class="schema-chip">http_logs(id, server_id, path, status_code, latency_ms, logged_at)</span>
        </div>
        <div class="editor-shell">
          <div class="editor-chrome">
            <span>opsquest.sqlite (:memory:)</span>
            <div class="editor-actions">
              <button class="editor-mini-btn" id="sql-sample-join" type="button">JOIN sample</button>
              <button class="editor-mini-btn" id="sql-sample-5xx" type="button">5xx sample</button>
            </div>
          </div>
          <textarea class="editor-textarea" id="sql-play-input" spellcheck="false" autocomplete="off" aria-label="SQL query editor">${esc(val)}</textarea>
        </div>
        <p class="editor-note">Runs against a fresh read-only in-memory SQLite DB via /api/sql/run (Ctrl+Enter to execute).</p>
        ${renderSqlOutput(lastRes)}
      `;
      const ta = document.getElementById("sql-play-input");
      const runIt = async () => {
        try {
          const resp = await fetch("/api/sql/run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ query: ta.value }),
          });
          if (!resp.ok) throw new Error("SQL sandbox requires local server (python3 server.py).");
          lastRes = await resp.json();
        } catch (err) {
          lastRes = { ok: false, error: err.message || "SQL engine unavailable on static hosting." };
        }
        draw(ta.value);
      };
      ta.addEventListener("keydown", (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runIt(); }
      });
      document.getElementById("sql-sample-join").addEventListener("click", () => {
        ta.value = "SELECT s.hostname, i.severity, i.summary\nFROM incidents i\nJOIN servers s ON i.server_id = s.id\nORDER BY i.duration_min DESC;";
        runIt();
      });
      document.getElementById("sql-sample-5xx").addEventListener("click", () => {
        ta.value = "SELECT path, COUNT(*) AS errors, ROUND(AVG(latency_ms)) AS avg_ms\nFROM http_logs\nWHERE status_code >= 500\nGROUP BY path\nORDER BY errors DESC;";
        runIt();
      });
      setPlayerFooter("", `
        <button class="btn btn-ghost btn-sm" id="sql-play-close" type="button">Done</button>
        <button class="btn btn-primary" id="sql-play-run" type="button">Run SQL</button>
      `);
      document.getElementById("sql-play-close").addEventListener("click", closePlayer);
      document.getElementById("sql-play-run").addEventListener("click", runIt);
    };
    draw(starter);
  }

  function startCodingPlayer(challenge, { dayNum = null, xpGain = 35 } = {}) {
    if (!challenge) {
      toast("No coding challenge found.", "warn");
      return;
    }
    showPlayer();
    const isSql = challenge.language === "SQL";
    const supportsLiveSql = isSql && app.backend.mode === "sqlite";
    setPlayerProgress(45, supportsLiveSql ? "Live SQL" : `${challenge.language} drill`);
    let passedAll = false;
    let lastSqlRes = null;

    const draw = (codeVal, results = null) => {
      const checksHtml = results
        ? `<div class="check-results">${results
            .map((r) => `<div class="check-res-row ${r.ok ? "pass" : "fail"}"><span>${r.ok ? "✓" : "×"}</span><span>${esc(r.label)}</span></div>`)
            .join("")}</div>`
        : "";
      const schemaBar = isSql
        ? `<div class="sql-schema-bar">
            <span class="schema-chip">servers(id, hostname, region, role, status, cpu_pct)</span>
            <span class="schema-chip">incidents(id, server_id, severity, summary, duration_min, status, created_at)</span>
            <span class="schema-chip">http_logs(id, server_id, path, status_code, latency_ms, logged_at)</span>
          </div>`
        : "";

      document.getElementById("player-body").innerHTML = `
        <div class="player-kicker">${esc(challenge.language)} · ${esc(challenge.topic)} · ${esc(challenge.difficulty)}</div>
        <h2 class="player-prompt">${esc(challenge.prompt)}</h2>
        <div id="code-hint-slot"></div>
        ${schemaBar}
        <div class="editor-shell">
          <div class="editor-chrome">
            <span>${esc(challenge.id)}.${challenge.language === "Python" ? "py" : isSql ? "sql" : "sh"}</span>
            <div class="editor-actions">
              <button class="editor-mini-btn" id="code-hint-btn" type="button">Hint</button>
              <button class="editor-mini-btn" id="code-sol-btn" type="button">Solution</button>
              <button class="editor-mini-btn" id="code-reset-btn" type="button">Reset</button>
            </div>
          </div>
          <textarea class="editor-textarea" id="code-editor-input" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" aria-label="Code editor">${esc(codeVal)}</textarea>
        </div>
        <p class="editor-note">${supportsLiveSql ? "Executes live against an ephemeral in-memory SQLite DB with real table output (Ctrl+Enter to run)." : "Instant browser pattern check — also try running it in your real terminal (Ctrl+Enter to check)."}</p>
        ${isSql && lastSqlRes ? renderSqlOutput(lastSqlRes) : ""}
        ${checksHtml}
      `;

      const ta = document.getElementById("code-editor-input");
      ta.addEventListener("keydown", (e) => {
        if (e.key === "Tab") {
          e.preventDefault();
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          ta.value = ta.value.slice(0, start) + "    " + ta.value.slice(end);
          ta.selectionStart = ta.selectionEnd = start + 4;
        } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
          e.preventDefault();
          runChecks();
        }
      });

      document.getElementById("code-hint-btn").addEventListener("click", () => {
        document.getElementById("code-hint-slot").innerHTML = `<div class="player-hint-box">${esc(challenge.hint)}</div>`;
      });
      document.getElementById("code-reset-btn").addEventListener("click", () => {
        passedAll = false;
        lastSqlRes = null;
        draw(challenge.starter, null);
      });
      document.getElementById("code-sol-btn").addEventListener("click", () => {
        ta.value = challenge.solution;
        toast("Solution loaded — press Run to inspect its real output.");
      });

      const runChecks = async () => {
        const val = ta.value;
        if (supportsLiveSql) {
          try {
            const resp = await fetch("/api/sql/run", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                query: val,
                verifySelect: challenge.verifySelect || null,
                expectedRows: challenge.expectedRows || null,
                ordered: Boolean(challenge.ordered),
              }),
            });
            lastSqlRes = await resp.json();
          } catch (err) {
            lastSqlRes = { ok: false, error: err.message || "Could not reach SQL sandbox." };
          }
          const evalRes = [];
          if (lastSqlRes.ok) {
            if (challenge.expectedRows) {
              evalRes.push({ label: "Query returned exact expected rows", ok: Boolean(lastSqlRes.passed) });
            }
            if (challenge.expectPlanContains) {
              evalRes.push({
                label: `EXPLAIN QUERY PLAN contains "${challenge.expectPlanContains}"`,
                ok: String(lastSqlRes.plan || "").toUpperCase().includes(challenge.expectPlanContains.toUpperCase()),
              });
            }
          } else {
            evalRes.push({ label: lastSqlRes.error || "SQL failed", ok: false });
          }
          passedAll = evalRes.length > 0 && evalRes.every((r) => r.ok);
          setPlayerProgress(passedAll ? 90 : 55, passedAll ? "Query matched" : "Check output");
          draw(val, evalRes);
          return;
        }

        const evalRes = challenge.checks.map((c) => {
          let ok = false;
          try {
            ok = new RegExp(c.pattern, "im").test(val);
          } catch {
            ok = false;
          }
          return { label: c.label, ok };
        });
        passedAll = evalRes.every((r) => r.ok);
        setPlayerProgress(passedAll ? 90 : 55, `${evalRes.filter((r) => r.ok).length}/${evalRes.length} checks`);
        draw(val, evalRes);
      };

      if (passedAll) {
        setPlayerFooter(
          "is-correct",
          `
            <div class="feedback-copy">
              <h4>${supportsLiveSql ? "Real SQL query verified!" : "All checks passed"}</h4>
              <p>${esc(challenge.explanation)}</p>
              ${challenge.docUrl ? `<a class="doc-link" href="${esc(challenge.docUrl)}" target="_blank" rel="noopener noreferrer">Docs: ${esc(challenge.docLabel || "Reference")} ↗</a>` : ""}
            </div>
            <button class="btn btn-success" id="code-finish-btn" type="button">Finish (+${xpGain} XP)</button>
          `
        );
        document.getElementById("code-finish-btn").addEventListener("click", async () => {
          if (!Array.isArray(app.state.completedCoding)) app.state.completedCoding = [];
          if (!app.state.completedCoding.includes(challenge.id)) app.state.completedCoding.push(challenge.id);
          await recordDailyCompletion({
            dayNum,
            xpGain,
            questKind: challenge.language.toLowerCase(),
            label: `${challenge.language}: ${challenge.topic}`,
          });
          showFinishScreen({
            title: isSql ? "SQL drill solved!" : "Code challenge solved!",
            subtitle: supportsLiveSql ? "Verified against live SQLite output." : "Try pasting it into your local terminal next time too.",
            xpEarned: xpGain,
          });
        });
      } else {
        setPlayerFooter(
          results ? "is-wrong" : "",
          `
            <div class="feedback-copy"><p>${results ? "Compare the table output above and adjust your query." : supportsLiveSql ? "Write your SQL query above and run it." : "Write your answer above, then run checks."}</p></div>
            <button class="btn btn-primary" id="code-run-btn" type="button">${supportsLiveSql ? "Run SQL" : "Run checks"}</button>
          `
        );
        document.getElementById("code-run-btn").addEventListener("click", runChecks);
      }
    };

    draw(challenge.starter, null);
  }

  function startQuizPlayer(questions, { title, dayNum = null, baseXp = 40, timeLimitSec = 0, isMock = false }) {
    if (!questions.length) {
      toast("No questions in this set yet.", "warn");
      return;
    }
    showPlayer();
    // In-session mastery loop (CloudCertPrep + Duolingo style):
    // In untimed sessions, missed questions re-queue to the end until answered correctly!
    const queue = questions.map((q) => ({ q, isRetry: false }));
    const masteredIds = new Set();
    const firstTryMissedIds = new Set();
    let totalAttempts = 0;
    let firstTryCorrect = 0;
    let selected = null;
    let checked = false;
    let remainingSec = timeLimitSec;
    const allowRequeue = !isMock;

    const fmtClock = (s) => `${String(Math.floor(Math.max(0, s) / 60)).padStart(2, "0")}:${String(Math.max(0, s) % 60).padStart(2, "0")}`;

    const finalize = async (timedOut = false) => {
      if (app.playerTimer) {
        clearInterval(app.playerTimer);
        app.playerTimer = null;
      }
      if (timedOut) {
        queue.forEach(({ q }) => {
          if (!masteredIds.has(q.id)) {
            firstTryMissedIds.add(q.id);
            recordQuestionResult(q, false);
          }
        });
      }
      const xpTotal = baseXp + firstTryCorrect * 10;
      const missedSet = new Set(app.state.missedQuestionIds || []);
      questions.forEach((item) => {
        if (firstTryMissedIds.has(item.id)) missedSet.add(item.id);
        else missedSet.delete(item.id);
      });
      app.state.missedQuestionIds = [...missedSet];
      const rec = {
        date: localIsoDate(),
        correct: firstTryCorrect,
        total: questions.length,
        xp: xpTotal,
        missedIds: [...firstTryMissedIds],
        timedOut,
      };
      app.state.aptitudeHistory.push(rec);
      if (isMock) {
        if (!Array.isArray(app.state.mockHistory)) app.state.mockHistory = [];
        app.state.mockHistory.push(rec);
      }
      await recordDailyCompletion({
        dayNum,
        xpGain: xpTotal,
        questKind: "aptitude",
        label: `${title} (${firstTryCorrect}/${questions.length})`,
      });
      showFinishScreen({
        title: timedOut ? "Time's up!" : firstTryMissedIds.size ? "Mastered through practice!" : "Perfect run!",
        subtitle: firstTryMissedIds.size
          ? `You fixed ${firstTryMissedIds.size} mistake(s) and queued them for spaced repetition review (1d → 3d → 7d → 14d).`
          : "Every answer is locked in and your streak is safe.",
        xpEarned: xpTotal,
        accuracyText: `${Math.round((firstTryCorrect / questions.length) * 100)}%`,
      });
    };

    if (timeLimitSec > 0) {
      app.playerTimer = setInterval(() => {
        remainingSec -= 1;
        setPlayerProgress((masteredIds.size / questions.length) * 100, fmtClock(remainingSec), remainingSec <= 60);
        if (remainingSec <= 0) finalize(true);
      }, 1000);
    }

    const drawStep = () => {
      if (!queue.length) {
        finalize(false);
        return;
      }
      selected = null;
      checked = false;
      const current = queue[0];
      const q = current.q;
      setPlayerProgress(
        (masteredIds.size / questions.length) * 100,
        timeLimitSec > 0 ? fmtClock(remainingSec) : `${masteredIds.size} / ${questions.length} mastered`,
        timeLimitSec > 0 && remainingSec <= 60
      );

      document.getElementById("player-body").innerHTML = `
        ${current.isRetry ? `<span class="retry-pill">Previous mistake — try again</span>` : ""}
        <div class="player-kicker">${esc(q.category)} · ${esc(q.topic)}</div>
        <h2 class="player-prompt">${esc(q.prompt)}</h2>
        <div id="player-hint-slot">
          <button class="chip" id="player-hint-btn" type="button" style="margin-bottom:14px;padding-left:0">Need a hint?</button>
        </div>
        <div id="player-choices">
          ${q.options
            .map(
              (o, i) => `
            <button class="player-choice" data-i="${i}" type="button">
              <span class="choice-num">${i + 1}</span>
              <span>${esc(o)}</span>
            </button>`
            )
            .join("")}
        </div>
      `;

      const renderCheckFooter = () => {
        setPlayerFooter("", `
          <div class="feedback-copy"><p class="muted">Keys 1–4 to pick · Enter to check</p></div>
          <button class="btn btn-primary" id="player-action-btn" type="button" ${selected === null ? "disabled" : ""}>Check</button>
        `);
        document.getElementById("player-action-btn").addEventListener("click", checkAnswer);
      };

      const checkAnswer = () => {
        if (checked || selected === null) return;
        checked = true;
        totalAttempts += 1;
        const isOk = selected === q.correctIndex;
        queue.shift();

        if (!current.isRetry) {
          recordQuestionResult(q, isOk);
          if (isOk) firstTryCorrect += 1;
          else firstTryMissedIds.add(q.id);
        }

        if (isOk) {
          masteredIds.add(q.id);
        } else if (allowRequeue) {
          // Push back to end so the user MUST get this concept right before finishing
          queue.push({ q, isRetry: true });
        }

        const buttons = [...document.querySelectorAll(".player-choice")];
        buttons.forEach((b, bi) => {
          b.disabled = true;
          b.classList.remove("selected");
          if (bi === q.correctIndex) b.classList.add("correct");
          else if (bi === selected && !isOk) b.classList.add("wrong");
        });

        const distractor = Array.isArray(q.optionNotes) ? q.optionNotes[selected] : "";
        setPlayerFooter(
          isOk ? "is-correct" : "is-wrong",
          `
            <div class="feedback-copy">
              <h4>${isOk ? (current.isRetry ? "Nailed it on retry" : "Correct") : allowRequeue ? "Wrong — we'll ask this again shortly" : "Not quite — here's the trick"}</h4>
              ${distractor && !isOk ? `<p>${esc(distractor)}</p>` : `<p><strong>Rule:</strong> ${esc(q.formula)}</p>`}
              ${!isOk ? `<ol>${q.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : `<p>${esc(q.shortcut)}</p>`}
              ${q.docUrl ? `<a class="doc-link" href="${esc(q.docUrl)}" target="_blank" rel="noopener noreferrer">Docs: ${esc(q.docLabel || "Reference")} ↗</a>` : ""}
            </div>
            <button class="btn ${isOk ? "btn-success" : "btn-danger"}" id="player-action-btn" type="button">
              ${queue.length > 0 ? "Continue" : "Finish"}
            </button>
          `
        );
        document.getElementById("player-action-btn").addEventListener("click", goNext);
      };

      const goNext = () => {
        if (queue.length > 0) drawStep();
        else finalize(false);
      };

      document.getElementById("player-hint-btn").addEventListener("click", () => {
        document.getElementById("player-hint-slot").innerHTML = `<div class="player-hint-box">${esc(q.hint)}</div>`;
      });

      document.querySelectorAll(".player-choice").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (checked) return;
          selected = Number(btn.dataset.i);
          document.querySelectorAll(".player-choice").forEach((b, bi) => b.classList.toggle("selected", bi === selected));
          renderCheckFooter();
        });
      });

      if (app.playerKeyHandler) document.removeEventListener("keydown", app.playerKeyHandler);
      app.playerKeyHandler = (e) => {
        if (e.key === "Escape") { closePlayer(); return; }
        if (!checked && ["1", "2", "3", "4"].includes(e.key)) {
          selected = Number(e.key) - 1;
          document.querySelectorAll(".player-choice").forEach((b, bi) => b.classList.toggle("selected", bi === selected));
          renderCheckFooter();
        } else if (e.key === "Enter") {
          if (checked) goNext();
          else if (selected !== null) checkAnswer();
        }
      };
      document.addEventListener("keydown", app.playerKeyHandler);
      renderCheckFooter();
    };

    drawStep();
  }

  function startDayQuest(dayNum) {
    const plan = getDayPlan(dayNum);
    const track = getActiveTrack();
    const { weekly, capstone } = getTrackProjects(track.id);
    const weekProj = weekly[Math.min(Math.max(0, plan.week - 1), weekly.length - 1)];

    if (plan.kind === "lesson") {
      const lessons = getTrackLessons(track.id);
      const lesson = lessons[(plan.week - 1) % lessons.length];
      if (!lesson) return;
      showPlayer();
      setPlayerProgress(35, `Day ${plan.day} · 1/2`);

      document.getElementById("player-body").innerHTML = `
        <div class="player-kicker">Day ${plan.day} · ${lesson.minutes} min read</div>
        <h2 class="player-prompt">${esc(lesson.title)}</h2>
        <p class="muted" style="font-size:1rem">${esc(lesson.summary)}</p>
        <div class="player-teach-list">
          <ul>${lesson.points.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>
          ${lesson.docUrl ? `<a class="doc-link" href="${esc(lesson.docUrl)}" target="_blank" rel="noopener noreferrer">Official docs: ${esc(lesson.docLabel || "Read more")} ↗</a>` : ""}
        </div>
      `;
      setPlayerFooter("", `
        <div class="feedback-copy"><p class="muted">Next: 1 quick check question to finish today.</p></div>
        <button class="btn btn-primary" id="lesson-next" type="button">Got it →</button>
      `);
      document.getElementById("lesson-next").addEventListener("click", () => {
        const drawLessonCheck = (isRetry = false) => {
          setPlayerProgress(75, `Day ${plan.day} · 2/2`);
          let picked = null;
          let doneCheck = false;
          document.getElementById("player-body").innerHTML = `
            ${isRetry ? `<span class="retry-pill">Concept marked for review — retry until you nail it</span>` : ""}
            <div class="player-kicker">Quick check</div>
            <h2 class="player-prompt">${esc(lesson.checkQuestion)}</h2>
            <div>
              ${lesson.checkOptions
                .map(
                  (o, i) => `
                <button class="player-choice" data-i="${i}" type="button">
                  <span class="choice-num">${i + 1}</span>
                  <span>${esc(o)}</span>
                </button>`
                )
                .join("")}
            </div>
          `;
          const renderBtn = () => {
            setPlayerFooter("", `
              <div class="feedback-copy"><p class="muted">Pick an answer to complete Day ${plan.day}.</p></div>
              <button class="btn btn-primary" id="lesson-check" type="button" ${picked === null ? "disabled" : ""}>Check</button>
            `);
            document.getElementById("lesson-check").addEventListener("click", () => {
              if (doneCheck || picked === null) return;
              doneCheck = true;
              const ok = picked === lesson.checkAnswer;
              if (!Array.isArray(app.state.reviewLessons)) app.state.reviewLessons = [];
              if (!ok && !app.state.reviewLessons.includes(lesson.id)) {
                app.state.reviewLessons.push(lesson.id);
              } else if (ok && !isRetry) {
                app.state.reviewLessons = app.state.reviewLessons.filter((id) => id !== lesson.id);
              }
              document.querySelectorAll(".player-choice").forEach((b, bi) => {
                b.disabled = true;
                b.classList.remove("selected");
                if (bi === lesson.checkAnswer) b.classList.add("correct");
                else if (bi === picked && !ok) b.classList.add("wrong");
              });
              if (!ok) {
                setPlayerFooter(
                  "is-wrong",
                  `
                    <div class="feedback-copy">
                      <h4>Marked for review — try again</h4>
                      <p>${esc(lesson.checkExplanation)}</p>
                    </div>
                    <button class="btn btn-danger" id="lesson-retry" type="button">Retry concept</button>
                  `
                );
                document.getElementById("lesson-retry").addEventListener("click", () => drawLessonCheck(true));
              } else {
                setPlayerFooter(
                  "is-correct",
                  `
                    <div class="feedback-copy">
                      <h4>${isRetry ? "Got it on retry" : "Spot on"}</h4>
                      <p>${esc(lesson.checkExplanation)}</p>
                    </div>
                    <button class="btn btn-success" id="lesson-done" type="button">Finish Day ${plan.day}</button>
                  `
                );
                document.getElementById("lesson-done").addEventListener("click", async () => {
                  if (!app.state.completedLessons.includes(lesson.id)) app.state.completedLessons.push(lesson.id);
                  await recordDailyCompletion({ dayNum: plan.day, xpGain: plan.xp, questKind: "lesson", label: lesson.title });
                  showFinishScreen({
                    title: "Day " + plan.day + " complete!",
                    subtitle: isRetry
                      ? "Marked in Practice → Weak concepts so it resurfaces again."
                      : "That's it for today. Tomorrow is a 5-minute aptitude sprint.",
                    xpEarned: plan.xp,
                  });
                });
              }
            });
          };
          document.querySelectorAll(".player-choice").forEach((btn) => {
            btn.addEventListener("click", () => {
              if (doneCheck) return;
              picked = Number(btn.dataset.i);
              document.querySelectorAll(".player-choice").forEach((b, bi) => b.classList.toggle("selected", bi === picked));
              renderBtn();
            });
          });
          renderBtn();
        };
        drawLessonCheck(false);
      });
      return;
    }

    if (plan.kind === "aptitude") {
      startQuizPlayer(getSprintQuestions(`${track.id}-day-${plan.day}`, 3), {
        title: `Day ${plan.day} Sprint`,
        dayNum: plan.day,
        baseXp: plan.xp,
      });
      return;
    }

    if (plan.kind === "sql") {
      const sqlDrills = app.content.coding.filter((c) => c.language === "SQL");
      const dayToSql = {
        4: "sql-unhealthy",
        11: "sql-slowest",
        18: "sql-count-sev",
        25: "sql-having",
        26: "sql-idx",
      };
      const drill = sqlDrills.find((c) => c.id === dayToSql[plan.day]) || sqlDrills[(plan.week - 1) % sqlDrills.length];
      startCodingPlayer(drill, { dayNum: plan.day, xpGain: plan.xp });
      return;
    }

    if (plan.kind === "bash" || plan.kind === "python") {
      const isBash = plan.kind === "bash";
      const dayToDrill = {
        3: "code-dns",
        10: "code-journal",
        17: "code-ports",
        24: "code-disk",
        5: "code-py-mttr",
        12: "code-py-5xx",
        19: "code-py-redact",
      };
      const langWant = isBash ? "Bash" : "Python";
      const matchingDrills = app.content.coding.filter((c) => c.language === langWant);
      const drill = matchingDrills.find((c) => c.id === dayToDrill[plan.day]) || matchingDrills[0];
      if (drill) {
        startCodingPlayer(drill, { dayNum: plan.day, xpGain: plan.xp });
        return;
      }
      return;
    }

    if (plan.kind === "project-wrap") {
      const checked = new Set(app.state.projectChecklist[weekProj.id] || []);
      showPlayer();
      setPlayerProgress(70, `Day ${plan.day} · Ship`);
      document.getElementById("player-body").innerHTML = `
        <div class="player-kicker">Day ${plan.day} · Week ${weekProj.week} check-in</div>
        <h2 class="player-prompt">Ship: ${esc(weekProj.title)}</h2>
        <p class="muted" style="margin-bottom:14px">Tick off what you finished — you can revisit unchecked items anytime in Projects.</p>
        <div>
          ${weekProj.deliverables
            .map(
              (d, i) => `
            <label class="check-item ${checked.has(i) ? "checked" : ""}">
              <input type="checkbox" data-i="${i}" ${checked.has(i) ? "checked" : ""} />
              <span>${esc(d)}</span>
            </label>`
            )
            .join("")}
        </div>
        <div class="field" style="margin-top:16px">
          <label for="p-repo-link">GitHub repo link (optional)</label>
          <input class="input" id="p-repo-link" placeholder="https://github.com/91FAhmed/..." value="${esc(app.state.projectLinks[weekProj.id] || "")}" />
        </div>
      `;
      document.querySelectorAll("#player-body input[type=checkbox]").forEach((cb) => {
        cb.addEventListener("change", () => {
          const i = Number(cb.dataset.i);
          if (cb.checked) checked.add(i);
          else checked.delete(i);
          cb.closest(".check-item").classList.toggle("checked", cb.checked);
        });
      });
      setPlayerFooter("", `
        <div class="feedback-copy"><p class="muted">Shipping unlocks +40 bonus XP.</p></div>
        <button class="btn btn-primary" id="wrap-done" type="button">Ship Week ${weekProj.week}</button>
      `);
      document.getElementById("wrap-done").addEventListener("click", async () => {
        app.state.projectChecklist[weekProj.id] = [...checked];
        const link = document.getElementById("p-repo-link").value.trim();
        if (link) app.state.projectLinks[weekProj.id] = link;
        let bonus = 0;
        if (!app.state.completedProjects.includes(weekProj.id)) {
          app.state.completedProjects.push(weekProj.id);
          bonus = 40;
        }
        await recordDailyCompletion({ dayNum: plan.day, xpGain: plan.xp + bonus, questKind: "project-wrap", label: `Shipped ${weekProj.title}` });
        showFinishScreen({
          title: `Week ${weekProj.week} shipped!`,
          subtitle: "Tomorrow is a 2-minute Sunday recap and bonus chest.",
          xpEarned: plan.xp + bonus,
        });
      });
      return;
    }

    if (plan.kind === "recap") {
      const chestKey = `week-${plan.week}`;
      const claimed = (app.state.claimedChests || []).includes(chestKey);
      const q = track.interviewPrompts?.[(plan.week - 1) % track.interviewPrompts.length] || "Explain one bug you debugged this week.";
      showPlayer();
      setPlayerProgress(80, `Day ${plan.day} · Rest`);
      document.getElementById("player-body").innerHTML = `
        <div class="player-kicker">Sunday light check-in · 2 min</div>
        <h2 class="player-prompt">Rest day &amp; weekly chest</h2>
        <p class="muted">Think through one interview prompt in your head, then claim your reward:</p>
        <div class="player-teach-list"><p style="font-size:1.05rem;font-weight:600;color:var(--ink)">${esc(q)}</p></div>
        <p class="muted">${claimed ? "Bonus chest already opened this week." : "Opening this chest awards +50 XP and +1 Streak Freeze (cap 3)."}</p>
      `;
      setPlayerFooter("", `
        <div class="feedback-copy"><p class="muted">No heavy coding today.</p></div>
        <button class="btn btn-primary" id="recap-done" type="button">${claimed ? "Finish Day " + plan.day : "Open chest & finish"}</button>
      `);
      document.getElementById("recap-done").addEventListener("click", async () => {
        let bonus = 0;
        if (!claimed) {
          app.state.claimedChests.push(chestKey);
          app.state.freezes = Math.min(3, (app.state.freezes || 0) + 1);
          bonus = 50;
        }
        await recordDailyCompletion({ dayNum: plan.day, xpGain: plan.xp + bonus, questKind: "recap", label: `Week ${plan.week} chest` });
        showFinishScreen({
          title: claimed ? "Recap complete!" : "Chest opened!",
          subtitle: "Your streak and next week are ready to roll.",
          xpEarned: plan.xp + bonus,
        });
      });
      return;
    }

    if (capstone) {
      showPlayer();
      setPlayerProgress(85, `Day ${plan.day} · Capstone`);
      document.getElementById("player-body").innerHTML = `
        <div class="player-kicker">Month-1 Capstone · Consolidates Weeks 1–4</div>
        <h2 class="player-prompt">${esc(capstone.title)}</h2>
        <p class="muted">${esc(capstone.summary)}</p>
        <div class="player-teach-list">
          <ul>${capstone.deliverables.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>
        </div>
        <div class="player-hint-box">Resume bullet: ${esc(capstone.resumeBullet)}</div>
      `;
      setPlayerFooter("", `
        <button class="btn btn-ghost btn-sm" id="cap-open-list" type="button">View in Projects</button>
        <button class="btn btn-primary" id="cap-done" type="button">Complete Day ${plan.day}</button>
      `);
      document.getElementById("cap-open-list").addEventListener("click", () => {
        app.openProjId = capstone.id;
        app.tab = "projects";
        closePlayer();
      });
      document.getElementById("cap-done").addEventListener("click", async () => {
        if (plan.kind === "capstone-ship" && !app.state.completedProjects.includes(capstone.id)) {
          app.state.completedProjects.push(capstone.id);
        }
        await recordDailyCompletion({ dayNum: plan.day, xpGain: plan.xp, questKind: plan.kind, label: capstone.title });
        showFinishScreen({
          title: "Month 1 shipped!",
          subtitle: "You combined 4 weekly mini-projects into a real portfolio piece.",
          xpEarned: plan.xp,
        });
      });
    }
  }

  // ========================================================
  // TAB 1: LEARN (Duolingo-style winding path + 3-card rail)
  // ========================================================
  function renderLearn(root) {
    const dayNum = getCurrentDayNumber();
    const todayPlan = getDayPlan(dayNum);
    const doneToday = isTodayDone();
    const track = getActiveTrack();
    const { weekly, capstone } = getTrackProjects(track.id);
    const shippedWeekly = weekly.filter((w) => app.state.completedProjects.includes(w.id)).length;
    const isFreshUser = app.state.xp === 0 && app.state.completedDays.length === 0;
    const weekStart = Math.floor((dayNum - 1) / 7) * 7 + 1;
    const letters = ["M", "T", "W", "T", "F", "S", "S"];

    const unitsHtml = app.content.roadmap.weeks
      .map((w) => {
        const doneInUnit = w.days.filter((d) => app.state.completedDays.includes(d.day)).length;
        const isCapUnit = w.week === 5;
        const nodesHtml = w.days
          .map((d, idx) => {
            const isDone = app.state.completedDays.includes(d.day);
            const isCur = d.day === dayNum && !isDone;
            const isMissed = d.day < dayNum && !isDone;
            const km = KIND_META[d.kind] || KIND_META.lesson;
            const offset = isCapUnit ? 0 : CURVE_OFFSETS[idx % CURVE_OFFSETS.length];
            const cls = isDone ? "done" : isCur ? "current" : isMissed ? "missed" : "";
            return `
              <div class="path-step" style="--offset:${offset}px">
                ${isCur ? `<span class="start-callout">Start</span>` : ""}
                <button class="path-node-btn ${cls} ${isCapUnit ? "capstone" : ""}" data-day="${d.day}" type="button" aria-label="Day ${d.day}: ${esc(d.title)}">
                  ${isDone ? "✓" : esc(km.sym)}
                </button>
                <span class="path-node-label">${esc(d.title)}</span>
                <span class="path-node-meta">Day ${d.day} · ${esc(km.label)} · ${d.minutes}m</span>
              </div>`;
          })
          .join("");

        return `
          <div class="unit-banner ${isCapUnit ? "capstone-banner" : ""}">
            <div>
              <div class="unit-kicker">${isCapUnit ? "Month 1 Finale" : `Unit ${w.week}`} · ${esc(track.shortName)}</div>
              <h2>${esc(w.title.replace(/^Week \d+ · /, ""))}</h2>
            </div>
            <span class="unit-count">${doneInUnit}/${w.days.length}</span>
          </div>
          <div class="path-column">${nodesHtml}</div>
        `;
      })
      .join("");

    root.innerHTML = `
      <div class="learn-layout">
        <div>
          ${
            isFreshUser
              ? `
            <div class="welcome-strip">
              <strong>Just tap Start once a day — no tab hopping.</strong>
              <p>Pick your role below. Each node on this path is your one daily task (Concept, Aptitude, Bash, live SQL, Python, or Ship).</p>
              <div class="role-chip-row">
                ${app.content.tracks
                  .map((t) => `<button class="role-chip ${t.id === track.id ? "active" : ""}" data-track="${esc(t.id)}" type="button">${esc(t.shortName)}</button>`)
                  .join("")}
              </div>
            </div>`
              : `<p class="muted" style="margin-bottom:14px">One node per day right here — Practice and Projects are optional extras.</p>`
          }
          ${unitsHtml}
          <div class="future-grid">
            ${app.content.roadmap.futureMonths
              .map(
                (m) => `
              <div class="card-outline">
                <span class="pill amber" style="margin-bottom:8px">Month ${m.month} · ${esc(m.status)}</span>
                <h3>${esc(m.title)}</h3>
                <p class="muted" style="margin-top:6px">${esc(m.summary)}</p>
              </div>`
              )
              .join("")}
          </div>
        </div>

        <aside class="side-rail">
          <div class="rail-card highlight">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong style="font-size:0.9rem">Today's 1 quest</strong>
              <span class="pill ${doneToday ? "emerald" : "coral"}">${doneToday ? "Done" : `${todayPlan.minutes} min`}</span>
            </div>
            <div style="font-family:var(--font-display);font-size:1.35rem;color:var(--ink);line-height:1.2">
              ${doneToday ? "You're done for today." : esc(todayPlan.title)}
            </div>
            <button class="btn ${doneToday ? "btn-ghost" : "btn-primary"} btn-block" id="rail-start-btn" type="button">
              ${doneToday ? "Replay today" : "Start"}
            </button>
          </div>

          <div class="rail-card">
            <div style="display:flex;justify-content:space-between;align-items:baseline">
              <div>
                <div class="rail-big-num">${app.state.streak}</div>
                <span class="muted">day streak · ${app.state.freezes} freeze${app.state.freezes === 1 ? "" : "s"}</span>
              </div>
              <button class="chip" id="rail-cal-btn" type="button">History</button>
            </div>
            <div class="week-dots">
              ${letters
                .map((l, i) => {
                  const dn = weekStart + i;
                  const isD = app.state.completedDays.includes(dn);
                  const isT = dn === dayNum;
                  return `<div class="week-dot ${isD ? "done" : isT ? "today" : ""}"><i>${isD ? "✓" : l}</i></div>`;
                })
                .join("")}
            </div>
          </div>

          <div class="rail-card">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong style="font-size:0.9rem">${esc(track.shortName)}</strong>
              <span class="muted" style="font-size:0.8rem">${shippedWeekly}/4 wks</span>
            </div>
            <div class="progress-track"><div class="progress-fill emerald" style="width:${Math.round((shippedWeekly / 4) * 100)}%"></div></div>
            <p class="muted" style="font-size:0.8125rem">Finish 4 weekly mini-projects to unlock ${capstone ? esc(capstone.title) : "Month-1 Capstone"}.</p>
            <div class="role-chip-row">
              ${app.content.tracks
                .map((t) => `<button class="role-chip ${t.id === track.id ? "active" : ""}" data-track="${esc(t.id)}" type="button" style="font-size:0.75rem;padding:5px 10px">${esc(t.shortName)}</button>`)
                .join("")}
            </div>
          </div>
        </aside>
      </div>
    `;

    root.querySelectorAll(".path-node-btn").forEach((btn) => {
      btn.addEventListener("click", () => startDayQuest(Number(btn.dataset.day)));
    });
    root.querySelector("#rail-start-btn").addEventListener("click", () => startDayQuest(dayNum));
    root.querySelector("#rail-cal-btn").addEventListener("click", () => { app.tab = "you"; render(); });
    root.querySelectorAll(".role-chip").forEach((chip) => {
      chip.addEventListener("click", async () => {
        app.state.activeTrack = chip.dataset.track;
        await persistState();
        toast(`Switched to ${getActiveTrack().shortName}`);
        render();
      });
    });
  }

  // ========================================================
  // TAB 2: PRACTICE (Aptitude, SRS due, optional Timed Mock)
  // ========================================================
  function renderPractice(root) {
    const cats = ["All", "Quantitative", "Logical", "Data & Verbal", "Ops & Cloud"];
    const dueQs = getSrsDueQuestions();
    const missedCount = (app.state.missedQuestionIds || []).length;
    const filtered =
      app.aptFilter === "All"
        ? app.content.aptitude
        : app.aptFilter === "Missed"
        ? app.content.aptitude.filter((q) => (app.state.missedQuestionIds || []).includes(q.id))
        : app.content.aptitude.filter((q) => q.category === app.aptFilter);
    const ds = app.state.domainStats || {};

    root.innerHTML = `
      <div class="content-narrow">
        <div>
          <h1>Practice</h1>
          <p class="muted" style="margin-top:6px">Optional extra reps — never required to keep your streak.</p>
        </div>

        <div class="mode-triple">
          <button class="mode-card accent" id="prac-sprint-btn" type="button">
            <span class="pill coral" style="align-self:flex-start">5 min · Untimed</span>
            <h3>3-Q sprint</h3>
            <p class="muted">Wrong answers repeat until you nail them.</p>
          </button>
          <button class="mode-card" id="prac-code-btn" type="button">
            <span class="pill teal" style="align-self:flex-start">Editor · ${app.content.coding.length} drills</span>
            <h3>Code &amp; CLI</h3>
            <p class="muted">Write real Bash, Python, and SQL checks.</p>
          </button>
          <button class="mode-card" id="prac-mock-btn" type="button">
            <span class="pill" style="align-self:flex-start">10 min · Timed</span>
            <h3>Placement mock</h3>
            <p class="muted">10 questions under a countdown timer.</p>
          </button>
        </div>

        ${
          (app.state.reviewLessons || []).length > 0
            ? `<div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap">
                <div>
                  <strong>${app.state.reviewLessons.length} concept${app.state.reviewLessons.length === 1 ? "" : "s"} marked for review</strong>
                  <p class="muted">You missed a quick check earlier — revisit to clear it.</p>
                </div>
                <button class="btn btn-primary btn-sm" id="prac-rev-lesson-btn" type="button">Revisit concept</button>
              </div>`
            : ""
        }

        <section class="card-outline">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:10px">
            <div>
              <h4 style="margin-bottom:2px">Live SQL terminal lab (${app.content.coding.filter((c) => c.language === "SQL" && (app.state.completedCoding || []).includes(c.id)).length}/${app.content.coding.filter((c) => c.language === "SQL").length} solved)</h4>
              <p class="muted" style="font-size:0.8125rem">Real SQLite queries returning real tables against <code>servers</code>, <code>incidents</code>, and <code>http_logs</code>.</p>
            </div>
            <button class="btn btn-primary btn-sm" id="prac-sql-play-btn" type="button">Open SQL terminal</button>
          </div>
          <div>
            ${app.content.coding
              .filter((c) => c.language === "SQL")
              .map((c) => {
                const solved = (app.state.completedCoding || []).includes(c.id);
                return `
                  <div class="q-list-item">
                    <div>
                      <div class="muted" style="font-size:0.78rem;margin-bottom:3px">SQL · ${esc(c.topic)}${solved ? " · Solved" : ""}</div>
                      <div style="font-weight:500;color:var(--ink)">${esc(c.prompt)}</div>
                    </div>
                    <button class="btn ${solved ? "btn-ghost" : "btn-primary"} btn-sm code-one" data-cid="${esc(c.id)}" type="button">${solved ? "Redo" : "Run"}</button>
                  </div>`;
              })
              .join("")}
          </div>
        </section>

        <section class="card-outline">
          <h4 style="margin-bottom:8px">Bash &amp; Python drills (${app.content.coding.filter((c) => c.language !== "SQL" && (app.state.completedCoding || []).includes(c.id)).length}/${app.content.coding.filter((c) => c.language !== "SQL").length} solved)</h4>
          <div>
            ${app.content.coding
              .filter((c) => c.language !== "SQL")
              .map((c) => {
                const solved = (app.state.completedCoding || []).includes(c.id);
                return `
                  <div class="q-list-item">
                    <div>
                      <div class="muted" style="font-size:0.78rem;margin-bottom:3px">${esc(c.language)} · ${esc(c.topic)}${solved ? " · Solved" : ""}</div>
                      <div style="font-weight:500;color:var(--ink)">${esc(c.prompt)}</div>
                    </div>
                    <button class="btn ${solved ? "btn-ghost" : "btn-primary"} btn-sm code-one" data-cid="${esc(c.id)}" type="button">${solved ? "Redo" : "Code"}</button>
                  </div>`;
              })
              .join("")}
          </div>
        </section>

        ${
          dueQs.length > 0
            ? `<div class="card" style="display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap">
                <div>
                  <strong>${dueQs.length} question${dueQs.length === 1 ? "" : "s"} due for review</strong>
                  <p class="muted">Scheduled via spaced repetition (1d → 3d → 7d → 14d).</p>
                </div>
                <button class="btn btn-danger btn-sm" id="prac-due-btn" type="button">Review now</button>
              </div>`
            : ""
        }

        <section class="card-outline">
          <h4 style="margin-bottom:8px">Mastery by topic</h4>
          ${["Quantitative", "Logical", "Data & Verbal", "Ops & Cloud"]
            .map((cat) => {
              const st = ds[cat] || { correct: 0, total: 0 };
              const pct = st.total ? Math.round((st.correct / st.total) * 100) : 0;
              const tone = !st.total ? "" : pct >= 80 ? "emerald" : pct >= 50 ? "amber" : "rose";
              return `
                <div class="domain-row">
                  <span>${esc(cat)}</span>
                  <div class="progress-track"><div class="progress-fill ${tone}" style="width:${pct}%"></div></div>
                  <span class="domain-pct">${st.total ? `${pct}%` : "—"}</span>
                </div>`;
            })
            .join("")}
        </section>

        <section>
          <div class="chip-row">
            ${cats.map((c) => `<button class="chip ${app.aptFilter === c ? "active" : ""}" data-cat="${esc(c)}" type="button">${esc(c)}</button>`).join("")}
            <button class="chip ${app.aptFilter === "Missed" ? "active" : ""}" data-cat="Missed" type="button">Missed (${missedCount})</button>
          </div>
          <div>
            ${
              filtered.length
                ? filtered
                    .map(
                      (q) => `
                <div class="q-list-item">
                  <div>
                    <div class="muted" style="font-size:0.78rem;margin-bottom:3px">${esc(q.category)} · ${esc(q.topic)}</div>
                    <div style="font-weight:500;color:var(--ink)">${esc(q.prompt)}</div>
                  </div>
                  <button class="btn btn-ghost btn-sm apt-one" data-id="${esc(q.id)}" type="button">Try</button>
                </div>`
                    )
                    .join("")
                : `<p class="muted" style="padding:16px 0">Nothing missed yet — nice work.</p>`
            }
          </div>
        </section>
      </div>
    `;

    root.querySelector("#prac-sprint-btn").addEventListener("click", () => {
      startQuizPlayer(getSprintQuestions(`prac-${Date.now()}`, 3), { title: "Quick Sprint", baseXp: 30 });
    });
    root.querySelector("#prac-code-btn").addEventListener("click", () => {
      const next = app.content.coding.find((c) => !(app.state.completedCoding || []).includes(c.id)) || app.content.coding[0];
      startCodingPlayer(next, { xpGain: 35 });
    });
    root.querySelector("#prac-mock-btn").addEventListener("click", () => {
      startQuizPlayer(getSprintQuestions(`mock-${Date.now()}`, 10), { title: "Timed Mock", baseXp: 60, timeLimitSec: 600, isMock: true });
    });
    const sqlPlayBtn = root.querySelector("#prac-sql-play-btn");
    if (sqlPlayBtn) sqlPlayBtn.addEventListener("click", startSqlPlayground);
    const revLesBtn = root.querySelector("#prac-rev-lesson-btn");
    if (revLesBtn) {
      revLesBtn.addEventListener("click", () => {
        const lid = app.state.reviewLessons[0];
        const les = app.content.lessons.find((l) => l.id === lid);
        if (les) {
          startQuizPlayer(
            [{
              id: `lescheck-${les.id}`,
              category: "Concept Review",
              topic: les.title,
              prompt: les.checkQuestion,
              options: les.checkOptions.length === 4 ? les.checkOptions : [...les.checkOptions, "None of the above"],
              correctIndex: les.checkAnswer,
              hint: les.summary,
              formula: les.points[0] || les.summary,
              steps: les.points,
              shortcut: les.checkExplanation,
              docUrl: les.docUrl,
              docLabel: les.docLabel,
            }],
            { title: "Concept Review", baseXp: 25 }
          );
          app.state.reviewLessons = app.state.reviewLessons.filter((id) => id !== lid);
        }
      });
    }
    root.querySelectorAll(".code-one").forEach((b) => {
      b.addEventListener("click", () => {
        const c = app.content.coding.find((x) => x.id === b.dataset.cid);
        if (c) startCodingPlayer(c, { xpGain: 35 });
      });
    });
    const dueBtn = root.querySelector("#prac-due-btn");
    if (dueBtn) {
      dueBtn.addEventListener("click", () => {
        startQuizPlayer(dueQs.slice(0, 5), { title: "Spaced Review", baseXp: 35 });
      });
    }
    root.querySelectorAll(".chip").forEach((c) => {
      c.addEventListener("click", () => { app.aptFilter = c.dataset.cat; render(); });
    });
    root.querySelectorAll(".apt-one").forEach((b) => {
      b.addEventListener("click", () => {
        const q = app.content.aptitude.find((x) => x.id === b.dataset.id);
        if (q) startQuizPlayer([q], q.topic, { baseXp: 15 });
      });
    });
  }

  // ========================================================
  // TAB 3: PROJECTS (Calm accordion + roadmap.sh resources)
  // ========================================================
  function renderProjects(root) {
    const track = getActiveTrack();
    const { weekly, capstone } = getTrackProjects(track.id);
    const allItems = capstone ? [...weekly, capstone] : weekly;
    const shippedWeekly = weekly.filter((w) => app.state.completedProjects.includes(w.id)).length;

    if (!app.openProjId || !allItems.some((p) => p.id === app.openProjId)) {
      const nextOpen = weekly.find((w) => !app.state.completedProjects.includes(w.id)) || capstone || weekly[0];
      app.openProjId = nextOpen?.id || null;
    }

    root.innerHTML = `
      <div class="content-narrow">
        <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:14px;flex-wrap:wrap">
          <div>
            <h1>${esc(track.shortName)} projects</h1>
            <p class="muted" style="margin-top:6px">One small Bash or Python project per week, combined into one big Month-1 capstone.</p>
          </div>
          <span class="pill coral">${shippedWeekly} / 4 weeks shipped</span>
        </div>

        <div style="display:flex;flex-direction:column;gap:12px">
          ${allItems
            .map((p) => {
              const isCap = p.type === "capstone";
              const isDone = app.state.completedProjects.includes(p.id);
              const isOpen = app.openProjId === p.id;
              const checked = new Set(app.state.projectChecklist[p.id] || []);
              return `
                <article class="proj-acc ${isCap ? "capstone" : ""}">
                  <button class="proj-acc-head" data-pid="${esc(p.id)}" type="button" aria-expanded="${isOpen}">
                    <div>
                      <div style="display:flex;gap:8px;align-items:center;margin-bottom:4px;flex-wrap:wrap">
                        <span class="pill ${isDone ? "emerald" : isCap ? "coral" : ""}">${isCap ? "Month-1 Capstone" : `Week ${p.week} · ${esc(p.language)}`}</span>
                        <span class="muted" style="font-size:0.78rem">${p.estimatedHours}h · +${p.xp} XP</span>
                      </div>
                      <h3>${esc(p.title)}</h3>
                    </div>
                    <span class="muted" style="font-size:1.1rem">${isOpen ? "−" : "+"}</span>
                  </button>
                  ${
                    isOpen
                      ? `
                    <div class="proj-acc-body">
                      <p class="muted" style="margin:14px 0">${esc(p.summary)}</p>
                      ${p.deliverables
                        .map(
                          (d, i) => `
                        <label class="check-item ${checked.has(i) ? "checked" : ""}">
                          <input class="p-cb" type="checkbox" data-pid="${esc(p.id)}" data-idx="${i}" ${checked.has(i) ? "checked" : ""} />
                          <span>${esc(d)}</span>
                        </label>`
                        )
                        .join("")}
                      <div style="margin-top:12px">
                        ${p.verificationCmds.map((cmd) => `<div class="code-box"><code>${esc(cmd)}</code></div>`).join("")}
                      </div>
                      <p class="muted" style="font-size:0.84rem;margin:12px 0"><strong>Resume bullet:</strong> ${esc(p.resumeBullet)}</p>
                      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:14px">
                        <input class="input" id="plink-${esc(p.id)}" style="flex:1;min-width:200px" placeholder="GitHub repo link (optional)" value="${esc(app.state.projectLinks[p.id] || "")}" />
                        <button class="btn ${isCap ? "btn-on-dark" : "btn-ghost"} btn-sm p-save" data-pid="${esc(p.id)}" type="button">Save link</button>
                        <button class="btn ${isDone ? "btn-ghost" : "btn-primary"} btn-sm p-ship" data-pid="${esc(p.id)}" type="button">${isDone ? "Mark undone" : "Mark shipped"}</button>
                      </div>
                    </div>`
                      : ""
                  }
                </article>`;
            })
            .join("")}
        </div>

        <section class="card-outline">
          <h4>Reference roadmaps &amp; wikis (roadmap.sh + official docs)</h4>
          <p class="muted" style="margin-bottom:12px">${esc((track.roadmapPillars || []).join(" · "))}</p>
          <div style="display:flex;flex-wrap:wrap;gap:8px">
            ${(track.referenceLinks || [])
              .map((ref) => `<a class="link-chip" href="${esc(ref.url)}" target="_blank" rel="noopener noreferrer">${esc(ref.label)} ↗</a>`)
              .join("")}
          </div>
        </section>
      </div>
    `;

    root.querySelectorAll(".proj-acc-head").forEach((b) => {
      b.addEventListener("click", () => {
        app.openProjId = app.openProjId === b.dataset.pid ? null : b.dataset.pid;
        render();
      });
    });
    root.querySelectorAll(".p-cb").forEach((cb) => {
      cb.addEventListener("change", async () => {
        const pid = cb.dataset.pid;
        const set = new Set(app.state.projectChecklist[pid] || []);
        if (cb.checked) set.add(Number(cb.dataset.idx));
        else set.delete(Number(cb.dataset.idx));
        app.state.projectChecklist[pid] = [...set];
        cb.closest(".check-item").classList.toggle("checked", cb.checked);
        await persistState();
      });
    });
    root.querySelectorAll(".p-save").forEach((b) => {
      b.addEventListener("click", async () => {
        const pid = b.dataset.pid;
        app.state.projectLinks[pid] = root.querySelector(`#plink-${pid}`).value.trim();
        await persistState();
        toast("Repo link saved.");
      });
    });
    root.querySelectorAll(".p-ship").forEach((b) => {
      b.addEventListener("click", async () => {
        const pid = b.dataset.pid;
        const proj = app.content.projects.find((x) => x.id === pid);
        if (app.state.completedProjects.includes(pid)) {
          app.state.completedProjects = app.state.completedProjects.filter((x) => x !== pid);
          await persistState();
        } else {
          app.state.completedProjects.push(pid);
          await recordDailyCompletion({ dayNum: null, xpGain: proj ? proj.xp : 120, questKind: "project-wrap", label: proj?.title || "Shipped" });
          fireConfetti();
          playChime();
          toast(`Shipped! +${proj?.xp || 120} XP`);
        }
        render();
      });
    });
  }

  // ========================================================
  // TAB 4: YOU (Calendar, Reminders, Account, Badges)
  // ========================================================
  function renderYou(root) {
    const lvl = computeLevel(app.state.xp);
    const todayIso = localIsoDate();
    let calHtml = "";
    let doneCount = 0;
    let missedCount = 0;
    for (let i = 0; i < 30; i++) {
      const iso = addDays(app.state.startDate, i);
      const d = Boolean(app.state.dailyLogs?.[iso]?.done);
      const f = (app.state.frozenDates || []).includes(iso);
      const past = iso < todayIso;
      if (d) doneCount += 1;
      else if (past && !f) missedCount += 1;
      calHtml += `<div class="cal-cell ${d ? "done" : f ? "frozen" : past ? "missed" : ""} ${iso === todayIso ? "today" : ""}" title="${iso}">${d ? "✓" : f ? "*" : past ? "×" : i + 1}</div>`;
    }

    const syncLabel =
      app.backend.mode === "sqlite" ? "Local SQLite" : app.backend.mode === "cloudflare-d1" ? "Cloudflare D1" : "Browser Storage";
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";

    root.innerHTML = `
      <div class="content-narrow">
        <div style="display:flex;justify-content:space-between;align-items:flex-end;gap:14px;flex-wrap:wrap">
          <div>
            <h1>${app.user ? esc(app.user.name) : "Your progress"}</h1>
            <p class="muted" style="margin-top:4px">Lv ${lvl.level} ${esc(lvl.title)} · ${app.state.xp} XP · ${esc(syncLabel)}</p>
          </div>
          <span class="pill coral">${app.state.streak} day streak</span>
        </div>

        <section class="card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <h3>30-day streak calendar</h3>
            <span class="muted">${doneCount} done · ${missedCount} missed · ${app.state.freezes} freeze(s)</span>
          </div>
          <div class="calendar-grid">${calHtml}</div>
          <div class="cal-legend">
            <span><i class="legend-dot" style="background:var(--success-fill)"></i>Done</span>
            <span><i class="legend-dot" style="background:var(--teal-tint)"></i>Freeze saved</span>
            <span><i class="legend-dot" style="background:var(--error-tint)"></i>Missed</span>
          </div>
        </section>

        <section class="card-outline">
          <h3>Daily reminders</h3>
          <p class="muted" style="margin:4px 0 14px">One gentle nudge before you lose a streak.</p>
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <input class="input" id="rem-time" type="time" value="${esc(app.state.reminderTime || "20:00")}" style="width:150px" />
            <button class="btn ${app.state.notificationsEnabled ? "btn-ghost" : "btn-primary"} btn-sm" id="rem-toggle" type="button">
              ${app.state.notificationsEnabled ? "Turn off alerts" : "Enable browser alerts"}
            </button>
            <button class="btn btn-ghost btn-sm" id="rem-test" type="button">Send test</button>
          </div>
          <p class="muted" style="margin-top:12px;font-size:0.8125rem">Linux desktop popup even when closed: <code>./scripts/install_reminder.sh</code></p>
        </section>

        <section class="card-outline">
          <h3>Account &amp; backup</h3>
          ${
            app.user
              ? `<p class="muted" style="margin:6px 0 14px">Signed in as <strong>${esc(app.user.email)}</strong> (${esc(app.user.authProvider)}).</p>
                 <button class="btn btn-ghost btn-sm" id="logout-btn" type="button">Sign out</button>`
              : app.backend.mode === "local-browser"
              ? `<p class="muted" style="margin:6px 0 14px">Static free-tier mode saves progress in this browser. Attach Cloudflare D1 + <code>GOOGLE_CLIENT_ID</code> for cross-device Gmail sign-in.</p>`
              : `
                <div class="chip-row" style="margin:10px 0">
                  <button class="chip ${app.authMode === "login" ? "active" : ""}" id="auth-tab-in" type="button">Sign in</button>
                  <button class="chip ${app.authMode === "register" ? "active" : ""}" id="auth-tab-up" type="button">Create account</button>
                </div>
                ${
                  app.backend.googleOAuthEnabled
                    ? `<div id="google-btn-slot" style="margin-bottom:12px"></div>`
                    : `<p class="muted" style="margin-bottom:12px;font-size:0.84rem">Use your Gmail with a password below. Set <code>GOOGLE_CLIENT_ID</code> to enable one-tap Google Sign-In.</p>`
                }
                <form id="auth-form" style="max-width:420px">
                  ${app.authMode === "register" ? `<div class="field"><label>Name</label><input class="input" name="name" placeholder="Faraz Ahmed" /></div>` : ""}
                  <div class="field"><label>Email</label><input class="input" type="email" name="email" required placeholder="you@gmail.com" /></div>
                  <div class="field"><label>Password</label><input class="input" type="password" name="password" required minlength="6" placeholder="Min 6 characters" /></div>
                  <button class="btn btn-primary btn-sm" type="submit">${app.authMode === "register" ? "Create account" : "Sign in"}</button>
                </form>`
          }
          <hr class="sep" />
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn btn-ghost btn-sm" id="export-btn" type="button">Export JSON backup</button>
            <label class="btn btn-ghost btn-sm" style="cursor:pointer">Import JSON<input id="import-in" type="file" accept="application/json" class="hidden" /></label>
          </div>
        </section>

        <section>
          <h3 style="margin-bottom:12px">Badges (${(app.state.badges || []).length} / ${BADGE_DEFS.length})</h3>
          <div class="badge-grid">
            ${BADGE_DEFS.map(
              (b) => `
              <div class="badge-card ${(app.state.badges || []).includes(b.id) ? "earned" : ""}">
                <span class="pill coral" style="align-self:flex-start">${esc(b.ico)}</span>
                <strong>${esc(b.name)}</strong>
                <small>${esc(b.desc)}</small>
              </div>`
            ).join("")}
          </div>
        </section>

        <div style="display:flex;gap:8px;justify-content:space-between;flex-wrap:wrap;padding-top:12px;border-top:1px solid var(--hairline)">
          <div style="display:flex;gap:8px">
            <button class="btn btn-ghost btn-sm" id="theme-btn" type="button">${isDark ? "Light mode" : "Dark mode"}</button>
            <button class="btn btn-ghost btn-sm" id="sound-btn" type="button">${app.state.soundEnabled ? "Sound on" : "Sound off"}</button>
          </div>
          <button class="btn btn-danger btn-sm" id="reset-btn" type="button">Reset progress</button>
        </div>
      </div>
    `;

    root.querySelector("#rem-time").addEventListener("change", async (e) => {
      app.state.reminderTime = e.target.value || "20:00";
      await persistState();
      toast(`Reminder set for ${app.state.reminderTime}`);
    });
    root.querySelector("#rem-toggle").addEventListener("click", async () => {
      if (app.state.notificationsEnabled) {
        app.state.notificationsEnabled = false;
        await persistState();
        render();
      } else {
        await requestBrowserNotifications();
      }
    });
    root.querySelector("#rem-test").addEventListener("click", async () => {
      if ("Notification" in window && Notification.permission !== "granted") await Notification.requestPermission();
      sendNotification("OpsQuest test alert", "Your streak reminders are working.");
      toast("Test alert sent.");
    });

    const tabIn = root.querySelector("#auth-tab-in");
    const tabUp = root.querySelector("#auth-tab-up");
    if (tabIn) tabIn.addEventListener("click", () => { app.authMode = "login"; render(); });
    if (tabUp) tabUp.addEventListener("click", () => { app.authMode = "register"; render(); });

    const authForm = root.querySelector("#auth-form");
    if (authForm) {
      authForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const fd = new FormData(authForm);
        try {
          const res = await fetch(app.authMode === "register" ? "/api/auth/register" : "/api/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              email: String(fd.get("email") || "").trim(),
              password: String(fd.get("password") || ""),
              name: String(fd.get("name") || "").trim(),
            }),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "Sign in failed");
          app.user = data.user;
          app.state = recomputeStreak({ ...defaultState(), ...(data.state || {}) });
          localStorage.setItem(LS_STATE_KEY, JSON.stringify(app.state));
          localStorage.setItem(LS_HAS_USER_KEY, "1");
          toast(`Welcome, ${app.user.name}`);
          render();
        } catch (err) {
          toast(err.message || "Error signing in", "error");
        }
      });
    }

    if (app.backend.googleOAuthEnabled && root.querySelector("#google-btn-slot")) {
      mountGoogleButton(root.querySelector("#google-btn-slot"));
    }

    const logoutBtn = root.querySelector("#logout-btn");
    if (logoutBtn) {
      logoutBtn.addEventListener("click", async () => {
        await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
        app.user = null;
        localStorage.removeItem(LS_HAS_USER_KEY);
        app.state = loadLocalState();
        toast("Signed out.");
        render();
      });
    }

    root.querySelector("#export-btn").addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(app.state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `opsquest-backup-${localIsoDate()}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });
    root.querySelector("#import-in").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        app.state = recomputeStreak({ ...defaultState(), ...JSON.parse(await file.text()) });
        await persistState();
        toast("Backup imported.");
        render();
      } catch {
        toast("Invalid JSON file.", "error");
      }
    });
    root.querySelector("#theme-btn").addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem(LS_THEME_KEY, next);
      render();
    });
    root.querySelector("#sound-btn").addEventListener("click", async () => {
      app.state.soundEnabled = !app.state.soundEnabled;
      await persistState();
      render();
    });
    root.querySelector("#reset-btn").addEventListener("click", async () => {
      if (!confirm("Reset all XP, streaks, and checklists?")) return;
      app.state = defaultState();
      await persistState();
      toast("Progress reset.");
      render();
    });
  }

  function mountGoogleButton(container) {
    const draw = () => {
      if (!window.google?.accounts?.id) return;
      window.google.accounts.id.initialize({
        client_id: app.backend.googleClientId,
        callback: async (resp) => {
          try {
            const res = await fetch("/api/auth/google", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ idToken: resp.credential }),
            });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || "Google login failed");
            app.user = data.user;
            app.state = recomputeStreak({ ...defaultState(), ...(data.state || {}) });
            localStorage.setItem(LS_STATE_KEY, JSON.stringify(app.state));
            localStorage.setItem(LS_HAS_USER_KEY, "1");
            toast(`Signed in as ${app.user.email}`);
            render();
          } catch (err) {
            toast(err.message || "Google sign-in error", "error");
          }
        },
      });
      window.google.accounts.id.renderButton(container, { theme: "outline", size: "large", width: 240 });
    };
    if (window.google?.accounts?.id) draw();
    else {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.onload = draw;
      document.head.appendChild(s);
    }
  }

  function render() {
    renderTopbar();
    const root = document.getElementById("app-content");
    if (app.tab === "learn") renderLearn(root);
    else if (app.tab === "practice") renderPractice(root);
    else if (app.tab === "projects") renderProjects(root);
    else if (app.tab === "you") renderYou(root);
  }

  async function init() {
    const savedTheme = localStorage.getItem(LS_THEME_KEY) || "light";
    document.documentElement.setAttribute("data-theme", savedTheme);

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        app.tab = btn.dataset.tab;
        render();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
    document.getElementById("brand-btn").addEventListener("click", () => { app.tab = "learn"; render(); });
    document.getElementById("topbar-streak-btn").addEventListener("click", () => { app.tab = "you"; render(); });
    document.getElementById("topbar-account-btn").addEventListener("click", () => { app.tab = "you"; render(); });
    document.getElementById("player-close").addEventListener("click", closePlayer);

    try {
      const [tracks, aptitude, lessons, projects, roadmap, coding] = await Promise.all([
        fetch("/data/tracks.json").then((r) => r.json()),
        fetch("/data/aptitude.json").then((r) => r.json()),
        fetch("/data/lessons.json").then((r) => r.json()),
        fetch("/data/projects.json").then((r) => r.json()),
        fetch("/data/roadmap.json").then((r) => r.json()),
        fetch("/data/coding.json").then((r) => r.json()),
      ]);
      app.content = { tracks, aptitude, lessons, projects, roadmap, coding };
    } catch {
      document.getElementById("app-content").innerHTML = `<div class="loading-card">Could not load OpsQuest data.</div>`;
      return;
    }

    app.state = loadLocalState();
    try {
      const cfgRes = await fetch("/api/config", { cache: "no-store" });
      const ct = cfgRes.headers.get("content-type") || "";
      if (cfgRes.ok && ct.includes("application/json")) {
        const cfg = await cfgRes.json();
        app.backend = {
          mode: cfg.backend || "sqlite",
          googleClientId: cfg.googleClientId || null,
          googleOAuthEnabled: Boolean(cfg.googleOAuthEnabled),
        };
        const meRes = await fetch("/api/auth/me", { cache: "no-store" });
        if (meRes.ok) {
          const me = await meRes.json();
          if (me.authenticated && me.user) {
            app.user = me.user;
            app.state = recomputeStreak({ ...defaultState(), ...(me.state || {}) });
            localStorage.setItem(LS_STATE_KEY, JSON.stringify(app.state));
            localStorage.setItem(LS_HAS_USER_KEY, "1");
          } else {
            localStorage.removeItem(LS_HAS_USER_KEY);
          }
        }
      }
    } catch {
      // Static fallback
    }

    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
    startReminderLoop();
    render();
  }

  init();
})();
