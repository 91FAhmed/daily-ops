# OpsQuest — One Daily Quest to Cloud & Ops Jobs

A **gamified, low-pressure daily prep web app** built around a calm rule: **one small quest per day (2–15 minutes), then stop.** No piling aptitude + Python + Bash + theory into every single day.

Tailored to four entry-level target roles:
- **Cloud Support Associate** (Primary Fit)
- **NOC Engineer**
- **Junior DevOps Engineer**
- **Application & Web Support**

## What’s Inside

- **One-Quest/Day Weekly Rotation:**
  - Mon: 3-min concept card + 1 check
  - Tue: 3-question aptitude sprint (with hints, rules, step-by-step walkthrough & exam trick)
  - Wed: Small Bash/CLI step from this week's mini-project
  - Thu: 3-question aptitude sprint (Quant, Logic, Data/Verbal & Ops math)
  - Fri: Small Python step from this week's mini-project
  - Sat: Ship & verify the weekly mini-project (15 min)
  - Sun: Light 2-min recap + bonus chest (+50 XP & +1 Streak Freeze)
- **30-Day Interactive Roadmap + 90-Day Plan:** Clickable day nodes, missed-day calendar, streak freezes, and **Month 1 Capstone** (Days 29–30) consolidating all 4 weekly mini-projects into one flagship GitHub repo — aligned to **roadmap.sh** pillars (`devops`, `linux`, `aws`, `kubernetes`, `sql`) with curated free project hubs and official wikis/docs.
- **Aptitude Lab & Spaced Repetition:** 30 questions across Quant, Logical, Data/Verbal, and Ops/Cloud (CIDR, SLA, MTTR, HTTP), with hints, formulas, step-by-step walkthroughs, fast tricks, **per-option distractor notes**, **official doc links**, **domain mastery bars**, **spaced repetition (`1d → 3d → 7d → 14d`)**, and an opt-in **Timed Mock (10 Qs · 10 min)**.
- **Role-Based Projects (`public/data/projects.json`):** 16 weekly Python/Bash mini-projects + 4 Month-1 capstones (4 weeks + capstone per role) with copyable verification commands and resume bullets.
- **Streaks, XP, Levels & Badges:** Animated flame, 30-day Done / Frozen / Missed tracker, optional confetti + gentle chime, and 8 unlockable badges.
- **Account & Progress Tracking:**
  - Anti-flash session hydration, local SQLite (`server.py`) or Cloudflare D1 (`functions/api/[[path]].js`) email/password accounts right out of the box.
  - Real **Google Sign-In (Gmail)** activates automatically once you set `GOOGLE_CLIENT_ID`.
  - Pure static hosting on Vercel / Cloudflare Pages (without D1) works seamlessly via browser storage + JSON Export/Import backup. *(Alternatively, you can plug in Supabase Auth + Postgres for free OAuth/magic-link sync on either host.)*
- **Notifications:** Browser Web Notifications + optional Linux desktop `notify-send` reminders via `systemd --user` timer.

## Run Locally (Zero Dependencies)

```bash
cd /home/fahmed/Documents/daily
python3 server.py
```

Open [http://127.0.0.1:8080](http://127.0.0.1:8080).

To enable **real Google Sign-In** locally:
1. In Google Cloud Console → **APIs & Services → Credentials**, create an OAuth 2.0 Client ID (Web application).
2. Add `http://127.0.0.1:8080` (and your deployed HTTPS URL) to **Authorized JavaScript origins**.
3. Run:
   ```bash
   GOOGLE_CLIENT_ID="your-client-id.apps.googleusercontent.com" python3 server.py
   ```

## Linux Desktop Streak Reminders (Even When Browser Is Closed)

Test without sending a popup:
```bash
python3 scripts/remind.py --dry-run --force
```

Install the optional 30-minute `systemd --user` timer:
```bash
./scripts/install_reminder.sh
```

Remove it anytime:
```bash
systemctl --user disable --now opsquest-reminder.timer
```

## Deploy for Free

### Option A: Cloudflare Pages (Recommended — Free D1 Cloud Sync + Gmail Login)
1. Push this folder to a GitHub repo.
2. In Cloudflare Dashboard → **Workers & Pages → Create → Pages**, connect the repo:
   - Framework preset: `None`
   - Build command: *(leave empty)*
   - Build output directory: `public`
3. For **cross-device progress sync & Gmail login ($0 free tier)**:
   - Run `npx wrangler d1 create opsquest-db`
   - Apply schema: `npx wrangler d1 execute opsquest-db --remote --file=./deploy/cloudflare-d1-schema.sql`
   - Uncomment the `[[d1_databases]]` block in `wrangler.toml` with your database ID (or bind `DB` in the Cloudflare Pages dashboard).
   - Add secret `GOOGLE_CLIENT_ID` in Pages → Settings → Environment Variables to enable "Continue with Google".

### Option B: Vercel (Static Free Tier)
1. Import the GitHub repo on Vercel — `vercel.json` is already configured with `outputDirectory: "public"`.
2. Progress saves cleanly in browser storage with Export/Import JSON backups.

## Project Layout

```text
public/               # Deployable zero-build PWA (Cloudflare Pages / Vercel)
  data/               # tracks, roadmap, aptitude (30 Qs), lessons (12), projects (20)
  index.html
  styles.css
  app.js
  manifest.json
  sw.js
  icon.svg
server.py             # Local zero-dep Python server + SQLite API
db.py                 # Auth (scrypt), sessions, streak/freeze engine
functions/api/        # Cloudflare Pages Functions API (D1 + Google OAuth)
deploy/               # Cloudflare D1 schema
scripts/              # Linux notify-send checker & optional systemd installer
systemd/              # User service + timer units
tests/                # Unit + API smoke tests
```

## Run Tests

```bash
python3 -m unittest discover -s tests -v
```
