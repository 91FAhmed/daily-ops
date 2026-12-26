// Cloudflare Pages Function: /api/*
// Works on Cloudflare Pages free tier with an optional D1 database bound as `env.DB`.
// When `env.DB` is not bound, returns 404 for /api/config so the frontend gracefully runs
// in browser-storage mode with JSON backup/restore.

const SESSION_COOKIE = "opsquest_session";
const VALID_TRACKS = new Set(["cloud-support", "noc", "devops", "app-support"]);

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const arr = new Uint8Array(32);
  crypto.getRandomValues(arr);
  return btoa(String.fromCharCode(...arr)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hashPassword(password, saltHex) {
  const salt = saltHex
    ? new Uint8Array(saltHex.match(/.{1,2}/g).map((h) => parseInt(h, 16)))
    : crypto.getRandomValues(new Uint8Array(16));
  const keyMat = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    keyMat,
    256
  );
  const sHex = [...salt].map((b) => b.toString(16).padStart(2, "0")).join("");
  const dHex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `pbkdf2$${sHex}$${dHex}`;
}

async function verifyPassword(password, stored) {
  const [scheme, saltHex, expected] = (stored || "").split("$");
  if (scheme !== "pbkdf2" || !saltHex || !expected) return false;
  const candidate = (await hashPassword(password, saltHex)).split("$")[2];
  return candidate === expected;
}

function defaultState() {
  const today = new Date().toISOString().slice(0, 10);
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
    startDate: today,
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

function sanitizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object") return base;
  for (const key of Object.keys(base)) {
    if (key in raw) base[key] = raw[key];
  }
  if (!VALID_TRACKS.has(base.activeTrack)) base.activeTrack = "cloud-support";
  base.xp = Math.max(0, Number(base.xp) || 0);
  base.freezes = Math.max(0, Math.min(3, Number(base.freezes) || 0));
  if (!base.srs || typeof base.srs !== "object") base.srs = {};
  if (!base.domainStats || typeof base.domainStats !== "object") base.domainStats = {};
  if (!Array.isArray(base.mockHistory)) base.mockHistory = [];
  if (!Array.isArray(base.completedCoding)) base.completedCoding = [];
  if (!Array.isArray(base.reviewLessons)) base.reviewLessons = [];
  return base;
}

async function getSessionUser(env, request) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.auth_provider, u.picture_url, s.expires_at
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
  )
    .bind(tokenHash)
    .first();
  if (!row || row.expires_at < now) return null;
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    authProvider: row.auth_provider,
    pictureUrl: row.picture_url,
  };
}

async function createSessionCookie(env, userId) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const exp = new Date(now.getTime() + 30 * 86400 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)"
  )
    .bind(tokenHash, userId, exp, now.toISOString())
    .run();
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`;
}

async function verifyGoogleToken(idToken, clientId) {
  if (!clientId) throw new Error("GOOGLE_CLIENT_ID is not configured.");
  const resp = await fetch(
    "https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(idToken)
  );
  if (!resp.ok) throw new Error("Google token rejected.");
  const data = await resp.json();
  if (data.aud !== clientId) throw new Error("Google client ID mismatch.");
  if (String(data.email_verified).toLowerCase() !== "true") {
    throw new Error("Google email not verified.");
  }
  return {
    email: String(data.email).toLowerCase(),
    name: data.name || String(data.email).split("@")[0],
    picture: data.picture || "",
  };
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const sub = Array.isArray(params.path) ? params.path.join("/") : String(params.path || "");
  const route = "/" + sub;

  if (!env.DB) {
    return json({ error: "D1 database not bound; running in browser-storage mode." }, 404);
  }

  try {
    if (request.method === "GET" && route === "/health") {
      return json({ ok: true, mode: "cloudflare-d1" });
    }

    if (request.method === "GET" && route === "/config") {
      return json({
        backend: "cloudflare-d1",
        googleClientId: env.GOOGLE_CLIENT_ID || null,
        googleOAuthEnabled: Boolean(env.GOOGLE_CLIENT_ID),
        localEmailAuthEnabled: true,
      });
    }

    if (request.method === "GET" && route === "/auth/me") {
      const user = await getSessionUser(env, request);
      if (!user) return json({ authenticated: false, user: null, state: null });
      const row = await env.DB.prepare("SELECT state_json FROM progress WHERE user_id = ?")
        .bind(user.id)
        .first();
      const state = row ? sanitizeState(JSON.parse(row.state_json)) : defaultState();
      return json({ authenticated: true, user, state });
    }

    if (request.method === "POST" && route === "/auth/register") {
      const body = await request.json();
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const name = String(body.name || email.split("@")[0]).trim().slice(0, 60);
      if (!email.includes("@")) return json({ error: "Valid email required." }, 400);
      if (password.length < 6) return json({ error: "Password must be at least 6 characters." }, 400);
      const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ error: "Account exists. Please sign in." }, 400);
      const now = new Date().toISOString();
      const pwHash = await hashPassword(password);
      const res = await env.DB.prepare(
        "INSERT INTO users (email, name, password_hash, auth_provider, created_at) VALUES (?, ?, ?, 'local', ?)"
      )
        .bind(email, name, pwHash, now)
        .run();
      const userId = res.meta.last_row_id;
      const state = defaultState();
      await env.DB.prepare(
        "INSERT INTO progress (user_id, state_json, xp, streak, best_streak, reminder_time, updated_at) VALUES (?, ?, 0, 0, 0, '20:00', ?)"
      )
        .bind(userId, JSON.stringify(state), now)
        .run();
      const cookie = await createSessionCookie(env, userId);
      return json(
        { user: { id: userId, email, name, authProvider: "local" }, state },
        201,
        { "Set-Cookie": cookie }
      );
    }

    if (request.method === "POST" && route === "/auth/login") {
      const body = await request.json();
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const row = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
      if (!row || !(await verifyPassword(password, row.password_hash))) {
        return json({ error: "Invalid email or password." }, 400);
      }
      const prog = await env.DB.prepare("SELECT state_json FROM progress WHERE user_id = ?")
        .bind(row.id)
        .first();
      const state = prog ? sanitizeState(JSON.parse(prog.state_json)) : defaultState();
      const cookie = await createSessionCookie(env, row.id);
      return json(
        {
          user: { id: row.id, email: row.email, name: row.name, authProvider: row.auth_provider },
          state,
        },
        200,
        { "Set-Cookie": cookie }
      );
    }

    if (request.method === "POST" && route === "/auth/google") {
      const body = await request.json();
      const profile = await verifyGoogleToken(body.idToken || "", env.GOOGLE_CLIENT_ID);
      const now = new Date().toISOString();
      let row = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
        .bind(profile.email)
        .first();
      let userId;
      if (row) {
        userId = row.id;
        await env.DB.prepare(
          "UPDATE users SET name = ?, picture_url = ?, auth_provider = 'google' WHERE id = ?"
        )
          .bind(profile.name, profile.picture, userId)
          .run();
      } else {
        const res = await env.DB.prepare(
          "INSERT INTO users (email, name, password_hash, auth_provider, picture_url, created_at) VALUES (?, ?, NULL, 'google', ?, ?)"
        )
          .bind(profile.email, profile.name, profile.picture, now)
          .run();
        userId = res.meta.last_row_id;
        await env.DB.prepare(
          "INSERT INTO progress (user_id, state_json, xp, streak, best_streak, reminder_time, updated_at) VALUES (?, ?, 0, 0, 0, '20:00', ?)"
        )
          .bind(userId, JSON.stringify(defaultState()), now)
          .run();
      }
      const prog = await env.DB.prepare("SELECT state_json FROM progress WHERE user_id = ?")
        .bind(userId)
        .first();
      const state = prog ? sanitizeState(JSON.parse(prog.state_json)) : defaultState();
      const cookie = await createSessionCookie(env, userId);
      return json(
        {
          user: {
            id: userId,
            email: profile.email,
            name: profile.name,
            authProvider: "google",
            pictureUrl: profile.picture,
          },
          state,
        },
        200,
        { "Set-Cookie": cookie }
      );
    }

    if (request.method === "POST" && route === "/auth/logout") {
      const token = getCookie(request, SESSION_COOKIE);
      if (token) {
        const tokenHash = await sha256Hex(token);
        await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
      }
      return json(
        { ok: true },
        200,
        { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` }
      );
    }

    if ((request.method === "POST" || request.method === "PUT") && route === "/state") {
      const user = await getSessionUser(env, request);
      if (!user) return json({ error: "Not signed in." }, 401);
      const body = await request.json();
      const state = sanitizeState(body.state);
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO progress (user_id, state_json, xp, streak, best_streak, last_active_date, reminder_time, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           state_json = excluded.state_json,
           xp = excluded.xp,
           streak = excluded.streak,
           best_streak = excluded.best_streak,
           last_active_date = excluded.last_active_date,
           reminder_time = excluded.reminder_time,
           updated_at = excluded.updated_at`
      )
        .bind(
          user.id,
          JSON.stringify(state),
          state.xp,
          state.streak,
          state.bestStreak,
          state.lastActiveDate,
          state.reminderTime,
          now
        )
        .run();
      return json({ state });
    }

    return json({ error: "Not found" }, 404);
  } catch (err) {
    return json({ error: err.message || "Function error" }, 400);
  }
}
