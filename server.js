// Load a local .env for development; on Railway the variables are set in the dashboard and
// dotenv never overrides variables that already exist, so this is a no-op there.
require('dotenv').config({ quiet: true });
const express  = require('express');
const { Pool } = require('pg');
const path     = require('path');
const cron     = require('node-cron');
const crypto   = require('crypto');
const compression = require('compression');
const ExcelJS  = require('exceljs');
const bcrypt   = require('bcryptjs');

const app  = express();
// Deployed behind a reverse proxy (Railway) — without this, req.ip is always the proxy's
// address, which would make the login rate limiter key on one constant IP for everyone.
app.set('trust proxy', true);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

// SSE live-update clients
const sseClients = new Set();
function broadcast(type) {
  const msg = `data: ${JSON.stringify({ type })}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

async function logStudentHistory(studentId, actor, actorRole, action, details = {}) {
  try {
    const id = 'sh_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    await pool.query(
      `INSERT INTO student_history(id, student_id, actor, actor_role, action, details) VALUES($1,$2,$3,$4,$5,$6)`,
      [id, studentId, actor || 'System', actorRole || '', action, JSON.stringify(details)]
    );
  } catch(e) { console.warn('[history]', e.message); }
}

app.use(compression());
// Default 100kb is too small for a base64-encoded profile photo upload (see
// POST /api/student/account/photo) — everything else on the app sends far less than this.
app.use(express.json({ limit: '2mb' }));

/* ══════════════════════════════════════
   PERMISSIONS
══════════════════════════════════════ */
// Page permissions: having one = full see + manage of that section.
const PAGE_PERMISSIONS = ['dashboard','leads','students','groups','finance','teachers','staff','actions','archived','support','vocab'];
// finance_view_only restricts Finance to read (no recording/editing).
const ALL_PERMISSIONS = [...PAGE_PERMISSIONS, 'finance_view_only'];

// Fixed roles → permission sets. These are the only assignable titles.
const ROLE_PERMS = {
  'CEO':        [...PAGE_PERMISSIONS, 'statistics', 'manreminders', 'feedback'],
  'Head Admin': ['dashboard','leads','students','groups','finance','finance_view_only','teachers','staff','archived','support','vocab','reminders','manreminders'],
  'Manager':    ['dashboard','leads','students','groups','finance','teachers','staff','archived','support','vocab','reminders','manreminders'],
  'Admin':      ['dashboard','leads','students','groups','teachers','support','vocab','reminders'],
  'Teacher':    ['dashboard','groups','vocab','reminders'],
  'Support Teacher': ['dashboard','support','reminders','vocab'],
};
function isSupportTitle(t) { return String(t||'').trim().toLowerCase() === 'support teacher'; }
const ROLES = Object.keys(ROLE_PERMS);
function permsForRole(title) { return (ROLE_PERMS[title] || ['dashboard']).slice(); }
function permsForRoles(roles) {
  const set = new Set();
  (roles||[]).forEach(r => (ROLE_PERMS[r]||[]).forEach(p => set.add(p)));
  if (!set.size) set.add('dashboard');
  return [...set];
}
function isTeacherTitle(t) { return String(t||'').trim().toLowerCase() === 'teacher'; }

// "Pack" assignees (task can be assigned to a whole role group instead of one person).
// CEO sees/can claim every pack — same "full access" treatment CEO gets everywhere else.
const TASK_PACKS = {
  administration: { label: 'Administration', match: rolesLower => rolesLower.includes('ceo') || rolesLower.some(r => ['admin','head admin','manager'].includes(r)) },
  teachers:        { label: 'Teachers',       match: rolesLower => rolesLower.includes('ceo') || rolesLower.includes('teacher') },
  support:         { label: 'Support Teachers', match: rolesLower => rolesLower.includes('ceo') || rolesLower.includes('support teacher') },
};
function rolesLowerOf(user) { return (user.roles||[user.title||'']).map(r=>String(r).trim().toLowerCase()); }

// Password rules. Creation: at least 8 digits (repetition allowed).
function validateCreatePassword(pw) {
  if (((String(pw||'').match(/\d/g))||[]).length < 8) return 'Password must contain at least 8 digits.';
  return null;
}
// First-login change: at least 8 digits, not all the same, not sequential, not too simple.
function validateNewPassword(pw) {
  const digits = String(pw||'').replace(/\D/g, '');
  if (digits.length < 8) return 'Password must contain at least 8 digits.';
  if (new Set(digits.split('')).size < 3) return 'Too simple — use at least 3 different digits.';
  let up = true, down = true;
  for (let i = 1; i < digits.length; i++) {
    if (+digits[i] !== +digits[i-1] + 1) up = false;
    if (+digits[i] !== +digits[i-1] - 1) down = false;
  }
  if (up || down) return 'Too simple — avoid sequential numbers.';
  return null;
}

/* ══════════════════════════════════════
   AUTH TOKENS  (HMAC-signed identity token)
══════════════════════════════════════ */
let APP_SECRET = null;
async function loadAppSecret() {
  if (process.env.APP_SECRET) { APP_SECRET = process.env.APP_SECRET; return; }
  const r = await pool.query(`SELECT value FROM app_config WHERE key='auth_secret'`);
  if (r.rows[0]) { APP_SECRET = r.rows[0].value; return; }
  APP_SECRET = crypto.randomBytes(32).toString('hex');
  await pool.query(`INSERT INTO app_config(key,value) VALUES('auth_secret',$1) ON CONFLICT(key) DO NOTHING`, [APP_SECRET]);
  const check = await pool.query(`SELECT value FROM app_config WHERE key='auth_secret'`);
  if (check.rows[0]) APP_SECRET = check.rows[0].value;
}
function signToken(userId) {
  const sig = crypto.createHmac('sha256', APP_SECRET).update(String(userId)).digest('hex');
  return Buffer.from(userId + '.' + sig).toString('base64');
}
// Simple in-memory brute-force guard for public, unauthenticated auth endpoints (login,
// registration-code redemption) — this is a single-process app, so an in-memory map is
// enough; no external store needed. Keyed by caller + target so one abusive IP guessing
// one account can't lock everyone else out, but repeated guesses against the same
// account/IP pair get slowed down hard.
const rateLimitHits = new Map();
const RATE_LIMIT_MAX = 8;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_LOCKOUT_MS = 15 * 60 * 1000;
function rateLimited(key) {
  const rec = rateLimitHits.get(key);
  if (!rec) return false;
  const now = Date.now();
  if (rec.lockedUntil) return rec.lockedUntil > now;
  return false;
}
function recordFailure(key) {
  const now = Date.now();
  let rec = rateLimitHits.get(key);
  if (!rec || now - rec.firstAt > RATE_LIMIT_WINDOW_MS) rec = { count: 0, firstAt: now };
  rec.count++;
  if (rec.count >= RATE_LIMIT_MAX) rec.lockedUntil = now + RATE_LIMIT_LOCKOUT_MS;
  rateLimitHits.set(key, rec);
}
function clearFailures(key) { rateLimitHits.delete(key); }
// Bounds the map's memory: sweep expired entries every so often instead of on every hit.
setInterval(() => {
  const now = Date.now();
  for (const [k, rec] of rateLimitHits) {
    if ((rec.lockedUntil && rec.lockedUntil < now) || (!rec.lockedUntil && now - rec.firstAt > RATE_LIMIT_WINDOW_MS)) rateLimitHits.delete(k);
  }
}, 5 * 60 * 1000).unref();

function verifyToken(token) {
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    const idx = decoded.lastIndexOf('.');
    if (idx < 0) return null;
    const userId = decoded.slice(0, idx), sig = decoded.slice(idx + 1);
    const expected = crypto.createHmac('sha256', APP_SECRET).update(userId).digest('hex');
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    return userId;
  } catch { return null; }
}

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders(res, fp) {
    // Fonts/images rarely change → cache hard. HTML/CSS/JS → revalidate (ETag) so deploys show instantly.
    if (/sw\.js$/.test(fp)) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(woff2?|ttf|png|jpg|jpeg|svg|ico)$/.test(fp)) res.setHeader('Cache-Control', 'public, max-age=86400');
    else res.setHeader('Cache-Control', 'no-cache');
  }
}));

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id          TEXT PRIMARY KEY,
      first_name  TEXT NOT NULL,
      last_name   TEXT NOT NULL,
      phone       TEXT NOT NULL UNIQUE,
      password    TEXT NOT NULL,
      role        TEXT NOT NULL DEFAULT 'Admin',
      avatar      TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS students (
      id          TEXT PRIMARY KEY,
      first_name  TEXT NOT NULL,
      last_name   TEXT NOT NULL,
      phone       TEXT,
      phone_parent TEXT,
      level       TEXT,
      status      TEXT DEFAULT 'Active',
      balance     NUMERIC DEFAULT 0,
      exam        TEXT,
      exam_date   DATE,
      notes       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS student_comments (
      id          SERIAL PRIMARY KEY,
      student_id  TEXT NOT NULL,
      text        TEXT NOT NULL,
      actor       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS student_calls (
      id          SERIAL PRIMARY KEY,
      student_id  TEXT NOT NULL,
      note        TEXT NOT NULL,
      actor       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS teachers (
      id          TEXT PRIMARY KEY,
      first_name  TEXT NOT NULL,
      last_name   TEXT NOT NULL,
      phone       TEXT,
      password    TEXT,
      status      TEXT DEFAULT 'Active',
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS reminders (
      id            TEXT PRIMARY KEY,
      title         TEXT NOT NULL,
      note          TEXT,
      due_date      DATE,
      due_time      TIME,
      priority      TEXT DEFAULT 'medium',
      created_by_id TEXT NOT NULL,
      assigned_to_id TEXT NOT NULL,
      done          BOOLEAN DEFAULT FALSE,
      status        TEXT DEFAULT 'pending',
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );
    ALTER TABLE reminders ADD COLUMN IF NOT EXISTS due_time TIME;
    ALTER TABLE reminders ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
    ALTER TABLE reminders ADD COLUMN IF NOT EXISTS repeat_every TEXT DEFAULT NULL;
    -- Migrate existing done=true rows to completed
    UPDATE reminders SET status='completed' WHERE done=TRUE AND (status IS NULL OR status='pending');
    -- Auto-mark overdue: past due date+time and not completed
    UPDATE reminders SET status='overdue'
      WHERE status IN ('pending','in_process')
        AND due_date IS NOT NULL
        AND (due_date + COALESCE(due_time, '23:59:59'::time)) < NOW() AT TIME ZONE 'Asia/Tashkent';

    CREATE TABLE IF NOT EXISTS notifications (
      id          TEXT PRIMARY KEY,
      recipient_id TEXT NOT NULL,
      type        TEXT NOT NULL,
      title       TEXT NOT NULL,
      body        TEXT,
      link        TEXT,
      read        BOOLEAN DEFAULT FALSE,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    -- Suggestions/complaints students send from the student portal. Always routed to the
    -- CEO (via a notification, see notifyCEOs) — no other staff role can read these.
    CREATE TABLE IF NOT EXISTS student_feedback (
      id           TEXT PRIMARY KEY,
      student_id   TEXT NOT NULL,
      student_name TEXT NOT NULL,
      type         TEXT NOT NULL DEFAULT 'suggestion',
      message      TEXT NOT NULL,
      read         BOOLEAN DEFAULT FALSE,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS groups (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      teacher      TEXT,
      room         TEXT,
      level        TEXT,
      lang         TEXT DEFAULT 'UZ',
      max_students INTEGER,
      sched_type   TEXT DEFAULT 'odd',
      custom_days  JSONB DEFAULT '[]',
      time         TEXT,
      duration     INTEGER DEFAULT 90,
      start_date   DATE,
      notes        TEXT,
      student_ids  JSONB DEFAULT '[]',
      current_unit TEXT DEFAULT '1A',
      price        NUMERIC DEFAULT 0,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS custom_levels (
      level TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS pricing (
      level       TEXT PRIMARY KEY,
      price       NUMERIC NOT NULL DEFAULT 0,
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO pricing (level, price) VALUES
      ('RoundUp', 0),('Beginner', 0),('Elementary', 0),
      ('Pre-Intermediate', 0),('Intermediate', 0),('CEFR', 0),('IELTS', 0)
    ON CONFLICT DO NOTHING;

    CREATE TABLE IF NOT EXISTS invoices (
      id           TEXT PRIMARY KEY,
      number       TEXT,
      student_id   TEXT,
      group_id     TEXT,
      level        TEXT,
      month        TEXT,
      description  TEXT,
      total        NUMERIC DEFAULT 0,
      due_date     DATE,
      status       TEXT DEFAULT 'Pending',
      payment_type TEXT DEFAULT 'Cash',
      notes        TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id          SERIAL PRIMARY KEY,
      group_id    TEXT NOT NULL,
      date        DATE NOT NULL,
      student_id  TEXT NOT NULL,
      status      TEXT NOT NULL,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(group_id, date, student_id)
    );

    CREATE TABLE IF NOT EXISTS leads (
      id            TEXT PRIMARY KEY,
      first_name    TEXT NOT NULL,
      last_name     TEXT NOT NULL,
      phone_student TEXT,
      phone_father  TEXT,
      phone_mother  TEXT,
      phone_other   TEXT,
      current_level TEXT,
      test_result   TEXT,
      status        TEXT DEFAULT 'Registration',
      group_id      TEXT,
      is_trial      BOOLEAN DEFAULT FALSE,
      notes         TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS group_comments (
      id          SERIAL PRIMARY KEY,
      group_id    TEXT NOT NULL,
      text        TEXT NOT NULL,
      actor       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS activity (
      id          SERIAL PRIMARY KEY,
      text        TEXT NOT NULL,
      color       TEXT,
      actor       TEXT,
      role        TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    -- Vocabulary test: units of words (a theme), plus one-time admin-granted access codes
    -- students use to take a test, plus a record of completed attempts.
    -- Each word carries all 3 languages (en/ru/uz); which pair a given test quizzes
    -- (RU-ENG or ENG-UZ) is chosen per grant, not baked into the unit.
    CREATE TABLE IF NOT EXISTS vocab_units (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      level         TEXT NOT NULL DEFAULT 'Elementary',
      words         JSONB NOT NULL DEFAULT '[]',
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS vocab_access (
      id            TEXT PRIMARY KEY,
      code          TEXT UNIQUE NOT NULL,
      student_id    TEXT NOT NULL,
      unit_ids      JSONB NOT NULL DEFAULT '[]',
      language_pair TEXT NOT NULL DEFAULT 'RU-ENG',
      granted_by    TEXT,
      question_set  JSONB,
      used          BOOLEAN DEFAULT FALSE,
      used_at       TIMESTAMPTZ,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS vocab_attempts (
      id          TEXT PRIMARY KEY,
      access_id   TEXT NOT NULL,
      student_id  TEXT NOT NULL,
      unit_ids    JSONB NOT NULL DEFAULT '[]',
      score       INT NOT NULL,
      total       INT NOT NULL,
      passed      BOOLEAN,
      answers     JSONB,
      completed_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Vocab tests can now cover multiple units per grant — migrate the old single unit_id
  // column to a unit_ids array (no real data existed under the old single-unit schema).
  await pool.query(`
    ALTER TABLE vocab_access  ADD COLUMN IF NOT EXISTS unit_ids JSONB NOT NULL DEFAULT '[]';
    ALTER TABLE vocab_attempts ADD COLUMN IF NOT EXISTS unit_ids JSONB NOT NULL DEFAULT '[]';
  `).catch(() => {});
  await pool.query(`
    UPDATE vocab_access SET unit_ids = jsonb_build_array(unit_id) WHERE unit_id IS NOT NULL AND unit_ids = '[]'::jsonb
  `).catch(() => {});
  await pool.query(`
    UPDATE vocab_attempts SET unit_ids = jsonb_build_array(unit_id) WHERE unit_id IS NOT NULL AND unit_ids = '[]'::jsonb
  `).catch(() => {});
  await pool.query(`ALTER TABLE vocab_access DROP COLUMN IF EXISTS unit_id`).catch(() => {});
  await pool.query(`ALTER TABLE vocab_attempts DROP COLUMN IF EXISTS unit_id`).catch(() => {});

  // Units are now trilingual (en/ru/uz per word); the RU-ENG/ENG-UZ pair moved from the
  // unit to the access grant instead. No real unit data existed under the old shape.
  await pool.query(`ALTER TABLE vocab_units DROP COLUMN IF EXISTS language_pair`).catch(() => {});
  await pool.query(`ALTER TABLE vocab_access ADD COLUMN IF NOT EXISTS language_pair TEXT NOT NULL DEFAULT 'RU-ENG'`).catch(() => {});

  // Units are tagged with a course level (e.g. "Elementary") so Grant Access only offers
  // units matching the student's group level.
  await pool.query(`ALTER TABLE vocab_units ADD COLUMN IF NOT EXISTS level TEXT NOT NULL DEFAULT 'Elementary'`).catch(() => {});
  await pool.query(`ALTER TABLE vocab_attempts ADD COLUMN IF NOT EXISTS passed BOOLEAN`).catch(() => {});
  // Set when the graded test (vocab-test.html) was auto-failed by the anti-cheat guard
  // (student switched tabs / left the page) rather than actually completed — lets admins
  // tell an auto-fail apart from a genuine attempt in the history views.
  await pool.query(`ALTER TABLE vocab_attempts ADD COLUMN IF NOT EXISTS terminated_reason TEXT`).catch(() => {});

  // student_history table (added as separate migration for safety)
  await pool.query(`CREATE TABLE IF NOT EXISTS student_history (
    id TEXT PRIMARY KEY,
    student_id TEXT NOT NULL,
    actor TEXT,
    actor_role TEXT,
    action TEXT NOT NULL,
    details JSONB DEFAULT '{}',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
  )`).catch(() => {});
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_student_history_student ON student_history(student_id)`).catch(() => {});

  // Safe ALTER TABLE calls — only add missing columns
  const alters = [
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS lang         TEXT DEFAULT 'UZ'`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS current_unit TEXT DEFAULT '1A'`,
    `ALTER TABLE groups ADD COLUMN IF NOT EXISTS price        NUMERIC DEFAULT 0`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS group_id     TEXT`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS level        TEXT`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS month        TEXT`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payment_type TEXT DEFAULT 'Cash'`,
    `ALTER TABLE invoices ADD COLUMN IF NOT EXISTS creator      TEXT`,
    `ALTER TABLE teachers ADD COLUMN IF NOT EXISTS password TEXT`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS sub_container TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS balance NUMERIC DEFAULT 0`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS balance_frozen BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS frozen_comment TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS freeze_periods JSONB DEFAULT '[]'`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS phone_parent TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS phone_mother TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS phone_other  TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS archive_reason TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS school TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS grade TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS address TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions JSONB DEFAULT '[]'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS title TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_start TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_end TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_days TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_odd_start TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_odd_end TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_even_start TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_even_end TEXT`,
    // Which language(s) a support teacher can take sessions in — 'UZ', 'RU', or 'UZ/RU'
    // (bilingual, available to any group). Defaults to bilingual so existing support
    // teachers stay bookable by everyone until an admin narrows it.
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS support_lang TEXT DEFAULT 'UZ/RU'`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS roles JSONB DEFAULT '[]'`,
    `ALTER TABLE support_sessions ADD COLUMN IF NOT EXISTS attended BOOLEAN`,
    `ALTER TABLE support_sessions ADD COLUMN IF NOT EXISTS theme TEXT`,
    // Distinguishes a student's own self-booking (student portal) from one an
    // admin/teacher scheduled for them on the staff side.
    `ALTER TABLE support_sessions ADD COLUMN IF NOT EXISTS booked_by TEXT NOT NULL DEFAULT 'admin'`,
    `CREATE TABLE IF NOT EXISTS support_fines (id TEXT PRIMARY KEY, student_id TEXT NOT NULL, issued_at TIMESTAMPTZ DEFAULT NOW(), blocked_until TIMESTAMPTZ NOT NULL)`,
    // A student who leaves/closes a graded vocab test mid-attempt (anti-cheat violation)
    // is locked out of starting another one for an hour. Same self-expiring shape as
    // support_fines — no cleanup job needed, just filter on blocked_until > NOW().
    `CREATE TABLE IF NOT EXISTS vocab_bans (id TEXT PRIMARY KEY, student_id TEXT NOT NULL, reason TEXT, issued_at TIMESTAMPTZ DEFAULT NOW(), blocked_until TIMESTAMPTZ NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS app_config (key TEXT PRIMARY KEY, value TEXT)`,
    `CREATE TABLE IF NOT EXISTS support_sessions (id TEXT PRIMARY KEY, date DATE, time TEXT, duration INT DEFAULT 30, teacher TEXT, student_id TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE INDEX IF NOT EXISTS idx_invoices_student ON invoices(student_id)`,
    `CREATE INDEX IF NOT EXISTS idx_comments_student ON student_comments(student_id)`,
    `CREATE INDEX IF NOT EXISTS idx_calls_student ON student_calls(student_id)`,
    `CREATE TABLE IF NOT EXISTS lead_calls (id SERIAL PRIMARY KEY, lead_id TEXT NOT NULL, note TEXT NOT NULL, actor TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS lead_containers (id TEXT PRIMARY KEY, status TEXT NOT NULL, name TEXT NOT NULL, collapsed BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE INDEX IF NOT EXISTS idx_lead_calls ON lead_calls(lead_id)`,
    `CREATE TABLE IF NOT EXISTS lead_conversions (id SERIAL PRIMARY KEY, lead_id TEXT NOT NULL, student_id TEXT, converted_by TEXT, converted_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE INDEX IF NOT EXISTS idx_attendance_grp_date ON attendance(group_id, date)`,
    `CREATE INDEX IF NOT EXISTS idx_groups_student_ids ON groups USING gin (student_ids)`,
    `CREATE TABLE IF NOT EXISTS archive_reasons (id SERIAL PRIMARY KEY, label TEXT NOT NULL UNIQUE, is_blacklist BOOLEAN DEFAULT FALSE, created_at TIMESTAMPTZ DEFAULT NOW())`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS archive_comment TEXT`,
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS pre_archive_status TEXT`,
    // A single hidden test student (student portal QA) that must never count toward
    // real rosters/stats — see is_test filters on the admin student-list/dashboard/
    // statistics queries below.
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS is_test BOOLEAN DEFAULT FALSE`,
    // Student-uploaded profile picture, self-service from the portal. Stored as a data
    // URL (base64) directly in Postgres — there's no object-storage service configured
    // for this app and Railway's disk isn't guaranteed to survive a redeploy, so this is
    // the only storage that's actually safe without adding new infra/credentials. Photos
    // are resized/compressed client-side first (see student-account.html) to keep rows small.
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS photo_data TEXT`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS archived BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS archive_reason TEXT`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS archive_comment TEXT`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`,
    `ALTER TABLE leads ADD COLUMN IF NOT EXISTS pre_archive_status TEXT`,
    `CREATE TABLE IF NOT EXISTS spendings (
      id TEXT PRIMARY KEY,
      amount NUMERIC NOT NULL,
      category TEXT,
      description TEXT,
      month TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`,

    // ── Student portal: self-service registration, vocab practice, support booking ──
    `CREATE TABLE IF NOT EXISTS student_portal_codes (
      id          TEXT PRIMARY KEY,
      code        TEXT UNIQUE NOT NULL,
      student_id  TEXT NOT NULL,
      used        BOOLEAN DEFAULT FALSE,
      used_at     TIMESTAMPTZ,
      granted_by  TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS student_logins (
      student_id  TEXT PRIMARY KEY,
      username    TEXT NOT NULL UNIQUE,
      password    TEXT NOT NULL,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Ephemeral holder for a generated practice question set (correct answers included) —
    // deleted once the student submits, so answers never sit around longer than needed.
    `CREATE TABLE IF NOT EXISTS vocab_practice_sessions (
      id            TEXT PRIMARY KEY,
      student_id    TEXT NOT NULL,
      unit_ids      JSONB NOT NULL DEFAULT '[]',
      language_pair TEXT NOT NULL DEFAULT 'RU-ENG',
      question_set  JSONB NOT NULL,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    )`,
    // Free-practice history — separate from admin-graded vocab_attempts so it never
    // affects admin reporting on formal (code-granted) tests.
    `CREATE TABLE IF NOT EXISTS vocab_practice_attempts (
      id            TEXT PRIMARY KEY,
      student_id    TEXT NOT NULL,
      unit_ids      JSONB NOT NULL DEFAULT '[]',
      language_pair TEXT NOT NULL DEFAULT 'RU-ENG',
      score         INT NOT NULL,
      total         INT NOT NULL,
      passed        BOOLEAN,
      completed_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_student_portal_codes_student ON student_portal_codes(student_id)`,
    `CREATE INDEX IF NOT EXISTS idx_vocab_practice_attempts_student ON vocab_practice_attempts(student_id)`,
    // Login moved from phone number to a student-chosen username — rename in place for
    // any database that already created the table under the old shape.
    `ALTER TABLE student_logins RENAME COLUMN phone TO username`,
    `ALTER TABLE student_logins ADD CONSTRAINT student_logins_username_key UNIQUE (username)`,
    // Session invalidation: any token signed before this timestamp is rejected. Bumped on
    // password change or a staff-issued reset, so a stolen/old token stops working the
    // moment the password actually changes (tokens themselves never expired before this).
    `ALTER TABLE student_logins ADD COLUMN IF NOT EXISTS token_valid_from TIMESTAMPTZ DEFAULT NOW()`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS token_valid_from TIMESTAMPTZ DEFAULT NOW()`,
    // When a student last stopped being 'Active' (went Inactive/Frozen/archived). Statistics keep
    // counting such a student until the end of that calendar month. A trigger maintains it so every
    // code path that changes status (group removal, archive, manual edit) is covered.
    `ALTER TABLE students ADD COLUMN IF NOT EXISTS left_active_at TIMESTAMPTZ`,
    `CREATE OR REPLACE FUNCTION students_track_left_active() RETURNS trigger AS $$
     BEGIN
       IF NEW.status = 'Active' THEN NEW.left_active_at := NULL;
       ELSIF OLD.status = 'Active' THEN NEW.left_active_at := NOW();
       END IF;
       RETURN NEW;
     END $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS trg_students_left_active ON students`,
    `CREATE TRIGGER trg_students_left_active BEFORE UPDATE OF status ON students FOR EACH ROW EXECUTE FUNCTION students_track_left_active()`,
    // One-time best-effort backfill for students who are already not Active: archive date, else last group removal.
    `UPDATE students s SET left_active_at = COALESCE(s.archived_at, (SELECT MAX(h.created_at) FROM student_history h WHERE h.student_id=s.id AND h.action='group_removed'))
     WHERE s.status <> 'Active' AND s.left_active_at IS NULL`,
    // Points ledger — CEFR-only gamification. One row per point-earning/losing event.
    // `ref_id` identifies the source record (attendance row id, vocab attempt id, or a
    // plain date string for daily login) so every award path can be idempotent via the
    // unique constraint below instead of tracking "already awarded" state elsewhere.
    `CREATE TABLE IF NOT EXISTS student_points (
      id          SERIAL PRIMARY KEY,
      student_id  TEXT NOT NULL,
      type        TEXT NOT NULL,
      points      INT NOT NULL,
      ref_id      TEXT NOT NULL,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(student_id, type, ref_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_student_points_student ON student_points(student_id)`,
    // Keeps a vocab_pass ledger row dated to when the test was actually passed, not
    // whenever it happened to be (re-)recorded. Idempotent — matches nothing once correct.
    `UPDATE student_points sp SET created_at = v.completed_at
     FROM vocab_attempts v WHERE sp.type='vocab_pass' AND sp.ref_id = v.id AND sp.created_at <> v.completed_at`,
    // Learning Mode's per-word "revised" tracking (self-study only — separate from the
    // scored Practice Mode / graded tests). word_key is 'unitId::en' since individual
    // words have no id of their own; see wordKey() below.
    `CREATE TABLE IF NOT EXISTS vocab_learn_progress (
      student_id  TEXT NOT NULL,
      word_key    TEXT NOT NULL,
      revised_at  TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (student_id, word_key)
    )`,
    // CEO replies to student feedback; reply_seen flips to FALSE on each new/edited reply so
    // the student portal can show an unread dot until they open it.
    `ALTER TABLE student_feedback ADD COLUMN IF NOT EXISTS reply TEXT`,
    `ALTER TABLE student_feedback ADD COLUMN IF NOT EXISTS replied_at TIMESTAMPTZ`,
    `ALTER TABLE student_feedback ADD COLUMN IF NOT EXISTS reply_seen BOOLEAN DEFAULT TRUE`,
    // Words a student got wrong in Learning Mode (Fill / Multiple Choice / "Still learning"
    // flashcards); a later correct answer clears the word. Feeds "Practise my mistakes".
    `CREATE TABLE IF NOT EXISTS vocab_learn_weak (
      student_id  TEXT NOT NULL,
      word_key    TEXT NOT NULL,
      missed_at   TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (student_id, word_key)
    )`,
    // The points shop — one-time-unlock items (currently just the VIP theme) a CEFR
    // student can buy with their points. Ownership is permanent once bought, tracked
    // separately from the points ledger itself (whose balance can move independently
    // afterward as they earn more).
    `CREATE TABLE IF NOT EXISTS student_shop_purchases (
      student_id   TEXT NOT NULL,
      item_key     TEXT NOT NULL,
      purchased_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (student_id, item_key)
    )`,
  ];
  for (const sql of alters) {
    await pool.query(sql).catch(() => {});
  }

  // Grant 'statistics' permission to all existing CEO users who don't have it yet.
  try {
    const ceos = await pool.query(`SELECT id, permissions FROM users WHERE title='CEO' OR roles @> '["CEO"]'::jsonb`);
    for (const u of ceos.rows) {
      const perms = Array.isArray(u.permissions) ? u.permissions : [];
      if (!perms.includes('statistics')) {
        await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify([...perms,'statistics']), u.id]);
      }
    }
  } catch(e) { console.warn('Statistics permission migration skipped:', e.message); }

  // Grant 'manreminders' to existing CEO and Manager users.
  try {
    const mgrs = await pool.query(`SELECT id, permissions FROM users WHERE title IN ('CEO','Manager') OR roles @> '["CEO"]'::jsonb OR roles @> '["Manager"]'::jsonb`);
    for (const u of mgrs.rows) {
      const perms = Array.isArray(u.permissions) ? u.permissions : [];
      if (!perms.includes('manreminders')) {
        await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify([...perms,'manreminders']), u.id]);
      }
    }
  } catch(e) { console.warn('manreminders permission migration skipped:', e.message); }

  // Sync Head Admin permissions: finance view-only, staff, support, manreminders — remove full finance write.
  try {
    const headAdmins = await pool.query(`SELECT id, permissions FROM users WHERE title='Head Admin' OR roles @> '["Head Admin"]'::jsonb`);
    for (const u of headAdmins.rows) {
      let perms = Array.isArray(u.permissions) ? u.permissions : [];
      // Remove actions/statistics (not for Head Admin); ensure finance is present but view-only
      perms = perms.filter(p => !['actions','statistics'].includes(p));
      for (const p of ['finance','finance_view_only','staff','support','manreminders','reminders']) {
        if (!perms.includes(p)) perms.push(p);
      }
      await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify(perms), u.id]);
    }
  } catch(e) { console.warn('Head Admin permission migration skipped:', e.message); }

  // Sync Manager permissions: ensure support and manreminders are present.
  try {
    const managers = await pool.query(`SELECT id, permissions FROM users WHERE title='Manager' OR roles @> '["Manager"]'::jsonb`);
    for (const u of managers.rows) {
      let perms = Array.isArray(u.permissions) ? u.permissions : [];
      perms = perms.filter(p => !['actions','statistics'].includes(p));
      for (const p of ['support','manreminders','reminders','finance','staff','archived']) {
        if (!perms.includes(p)) perms.push(p);
      }
      await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify(perms), u.id]);
    }
  } catch(e) { console.warn('Manager permission migration skipped:', e.message); }

  // Grant 'support' to existing Admin users so they can assign support lessons too.
  try {
    const admins = await pool.query(`SELECT id, permissions FROM users WHERE title='Admin' OR roles @> '["Admin"]'::jsonb`);
    for (const u of admins.rows) {
      const perms = Array.isArray(u.permissions) ? u.permissions : [];
      if (!perms.includes('support')) {
        await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify([...perms,'support']), u.id]);
      }
    }
  } catch(e) { console.warn('Admin support-permission migration skipped:', e.message); }

  // Strip 'students' permission from all Teacher accounts (teachers access students via group page only).
  try {
    const teachers = await pool.query(`SELECT id, permissions FROM users WHERE title='Teacher' OR roles @> '["Teacher"]'::jsonb`);
    for (const u of teachers.rows) {
      const perms = Array.isArray(u.permissions) ? u.permissions : [];
      if (perms.includes('students')) {
        await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify(perms.filter(p => p !== 'students')), u.id]);
      }
    }
  } catch(e) { console.warn('Teacher students-permission strip skipped:', e.message); }

  // One-time: migrate old single support shift → separate odd/even shifts.
  try {
    await pool.query(`
      UPDATE users SET
        support_odd_start  = CASE WHEN COALESCE(support_days,'daily') IN ('odd','daily')  THEN COALESCE(support_start,'09:00') END,
        support_odd_end    = CASE WHEN COALESCE(support_days,'daily') IN ('odd','daily')  THEN COALESCE(support_end,'18:00')  END,
        support_even_start = CASE WHEN COALESCE(support_days,'daily') IN ('even','daily') THEN COALESCE(support_start,'09:00') END,
        support_even_end   = CASE WHEN COALESCE(support_days,'daily') IN ('even','daily') THEN COALESCE(support_end,'18:00')  END
      WHERE title='Support Teacher' AND support_odd_start IS NULL AND support_even_start IS NULL`);
  } catch(e) { console.warn('Support shift migration skipped:', e.message); }

  // One-time migration: give existing users a permission list derived from their old role.
  // Runs only for users whose permissions are still empty (NULL or []).
  try {
    // Permissions are derived from the user's fixed role (title, falling back to role column).
    const all = await pool.query('SELECT id, role, title FROM users');
    for (const u of all.rows) {
      const roleName = ROLE_PERMS[u.title] ? u.title : (ROLE_PERMS[u.role] ? u.role : 'Admin');
      await pool.query('UPDATE users SET permissions=$1, title=$2, role=$2 WHERE id=$3',
        [JSON.stringify(permsForRole(roleName)), roleName, u.id]);
    }
  } catch(e) { console.warn('Permission migration skipped:', e.message); }

  // Re-sync permissions from roles[] for all users (runs every startup to pick up new role perms).
  try {
    const all = await pool.query('SELECT id, roles, title FROM users');
    for (const u of all.rows) {
      const roles = Array.isArray(u.roles) && u.roles.length ? u.roles : [u.title||'Admin'];
      const perms = permsForRoles(roles);
      await pool.query('UPDATE users SET permissions=$1 WHERE id=$2', [JSON.stringify(perms), u.id]);
    }
  } catch(e) { console.warn('Permissions re-sync skipped:', e.message); }

  // One-time migration: populate roles[] from title for existing users.
  try {
    await pool.query(`UPDATE users SET roles=$1 WHERE roles IS NULL OR roles='[]'::jsonb`, [JSON.stringify([])]);
    const all = await pool.query('SELECT id, title FROM users WHERE roles=\'[]\'::jsonb OR roles IS NULL');
    for (const u of all.rows) {
      const t = ROLE_PERMS[u.title] ? u.title : 'Admin';
      await pool.query('UPDATE users SET roles=$1 WHERE id=$2', [JSON.stringify([t]), u.id]);
    }
  } catch(e) { console.warn('Roles migration skipped:', e.message); }

  // Remove trial lead IDs from group student_ids (they should never be in there)
  try {
    const trialLeads = await pool.query(`SELECT id FROM leads WHERE status='Trial'`);
    const trialIds = new Set(trialLeads.rows.map(r => r.id));
    if (trialIds.size > 0) {
      const grps = await pool.query('SELECT id, student_ids FROM groups');
      for (const grp of grps.rows) {
        const ids = grp.student_ids || [];
        const cleaned = ids.filter(id => !trialIds.has(id));
        if (cleaned.length !== ids.length) {
          await pool.query('UPDATE groups SET student_ids=$1 WHERE id=$2', [JSON.stringify(cleaned), grp.id]);
          console.log(`Cleaned trial IDs from group ${grp.id}: ${ids.length} -> ${cleaned.length}`);
        }
      }
    }
  } catch(e) { console.warn('Trial cleanup skipped:', e.message); }

  // Merge legacy teachers into staff (users) as 'Teacher' accounts, then drain the table.
  try {
    const ts = await pool.query('SELECT * FROM teachers');
    for (const t of ts.rows) {
      const phone = t.phone || ('temp-'+t.id);
      const dup = await pool.query("SELECT 1 FROM users WHERE REPLACE(phone,' ','')=REPLACE($1,' ','') LIMIT 1", [phone]);
      let ok = dup.rows.length > 0;
      if (!ok) {
        const avatar = ((t.first_name||'?')[0]+((t.last_name||'')[0]||'')).toUpperCase();
        try {
          await pool.query(
            "INSERT INTO users(id,first_name,last_name,phone,password,role,title,avatar,permissions,must_change_password) VALUES($1,$2,$3,$4,$5,'Teacher','Teacher',$6,$7,TRUE)",
            [t.id, t.first_name, t.last_name, phone, t.password||'00000000', avatar, JSON.stringify(ROLE_PERMS['Teacher'])]
          );
          ok = true;
        } catch(e) { ok = false; }
      }
      if (ok) await pool.query('DELETE FROM teachers WHERE id=$1', [t.id]);
    }
  } catch(e) { console.warn('Teacher→staff merge skipped:', e.message); }

  // Null out group teacher names that no longer match a Teacher staff member
  try {
    await pool.query(`
      UPDATE groups SET teacher = NULL
      WHERE teacher IS NOT NULL
      AND teacher NOT IN (SELECT first_name || ' ' || last_name FROM users WHERE title='Teacher' OR title='CEO')
    `);
  } catch(e) { console.warn('Teacher orphan cleanup skipped:', e.message); }

  // Remove previously seeded 101e data
  try {
    const seedIds = ['seed_101e_s01','seed_101e_s02','seed_101e_s03','seed_101e_s04','seed_101e_s05',
      'seed_101e_s06','seed_101e_s07','seed_101e_s08','seed_101e_s09','seed_101e_s10',
      'seed_101e_s11','seed_101e_s12','seed_101e_s13','seed_101e_s14','seed_101e_s15',
      'seed_101e_s16','seed_101e_s17','seed_101e_s18'];
    await pool.query(`DELETE FROM students WHERE id = ANY($1)`, [seedIds]);
    await pool.query(`DELETE FROM groups WHERE id = 'seed_grp_101e'`);
    await pool.query(`DELETE FROM teachers WHERE id = 'seed_raxmatov_asadbek'`);
  } catch(e) { console.warn('Seed cleanup skipped:', e.message); }

  const { rows } = await pool.query('SELECT COUNT(*) FROM users');
  if (parseInt(rows[0].count) === 0) {
    await pool.query(
      `INSERT INTO users (id, first_name, last_name, phone, password, role, avatar, title, permissions)
       VALUES ('u1','Admin','TommyLC','90 000 00 01','admin123','CEO','AT','CEO',$1)
       ON CONFLICT DO NOTHING`,
      [JSON.stringify(ROLE_PERMS['CEO'])]
    );
    console.log('Seeded default CEO: phone=90 000 00 01  password=admin123');
  }

  // Grant 'reminders' to all existing users who don't have it yet
  await pool.query(`
    UPDATE users SET permissions = permissions || '["reminders"]'::jsonb
    WHERE NOT (permissions @> '["reminders"]'::jsonb)
  `).catch(() => {});

  // Grant 'vocab' to existing users whose role should have it (new permission)
  await pool.query(`
    UPDATE users SET permissions = permissions || '["vocab"]'::jsonb
    WHERE NOT (permissions @> '["vocab"]'::jsonb)
      AND (role = ANY($1::text[]) OR roles ?| $1::text[])
  `, [['CEO','Head Admin','Manager','Admin','Teacher']]).catch(() => {});

  await loadAppSecret();
  await backfillStudentPoints();
  await hashLegacyStudentPasswords();
  await hashLegacyStaffPasswords();
  console.log('Database ready');
}

// One-time reset: wipes the entire points ledger (fresh start at 0 for everyone — the
// old attendance/login/practice sources no longer count at all) and re-awards +200 for
// every graded vocab test a CEFR student has already passed, dated to when it was
// actually passed. Guarded by app_config so this only runs once.
async function backfillStudentPoints() {
  const done = await pool.query(`SELECT 1 FROM app_config WHERE key='student_points_reset_vocab_only'`);
  if (done.rows.length) return;
  try {
    await pool.query('DELETE FROM student_points');
    const cefrGroupsR = await pool.query(`SELECT student_ids FROM groups WHERE level='CEFR'`);
    const studentIds = [...new Set(cefrGroupsR.rows.flatMap(g => g.student_ids || []))];
    for (const studentId of studentIds) {
      const passedR = await pool.query('SELECT id, completed_at FROM vocab_attempts WHERE student_id=$1 AND passed IS TRUE', [studentId]);
      for (const v of passedR.rows) await awardPoints(studentId, 'vocab_pass', POINTS.VOCAB_PASS, v.id, v.completed_at);
    }
    await pool.query(`INSERT INTO app_config(key,value) VALUES('student_points_reset_vocab_only','done') ON CONFLICT(key) DO NOTHING`);
    console.log(`Points reset: re-scored graded-pass history for ${studentIds.length} CEFR student(s)`);
  } catch(e) { console.warn('Points reset skipped:', e.message); }
}

// Student portal passwords used to be stored as plain text. bcrypt hashes always start
// with '$2' — anything else is a legacy plaintext row, hashed in place here so it never
// has to be a one-time migration someone remembers to run by hand. Self-guarding: once a
// row is hashed this WHERE clause no longer matches it.
async function hashLegacyStudentPasswords() {
  try {
    const { rows } = await pool.query(`SELECT student_id, password FROM student_logins WHERE password NOT LIKE '$2%'`);
    for (const r of rows) {
      const hash = await bcrypt.hash(r.password, 10);
      await pool.query('UPDATE student_logins SET password=$1 WHERE student_id=$2', [hash, r.student_id]);
    }
    if (rows.length) console.log(`Hashed ${rows.length} legacy plaintext student password(s)`);
  } catch(e) { console.warn('Legacy password hashing skipped:', e.message); }
}

// Staff passwords: same scheme as students — bcrypt, with legacy plaintext rows upgraded
// in place at startup and (for any stragglers) on first successful login.
async function hashLegacyStaffPasswords() {
  try {
    const { rows } = await pool.query(`SELECT id, password FROM users WHERE password NOT LIKE '$2%'`);
    for (const r of rows) {
      await pool.query('UPDATE users SET password=$1 WHERE id=$2', [await bcrypt.hash(r.password, 10), r.id]);
    }
    if (rows.length) console.log(`Hashed ${rows.length} legacy plaintext staff password(s)`);
  } catch(e) { console.warn('Legacy staff password hashing skipped:', e.message); }
}
async function staffPasswordMatches(plain, stored, userId) {
  if (!stored) return false;
  if (stored.startsWith('$2')) return bcrypt.compare(plain, stored);
  if (plain !== stored) return false;
  await pool.query('UPDATE users SET password=$1 WHERE id=$2', [await bcrypt.hash(plain, 10), userId]);
  return true;
}

// True if `plain` is the student's current password, hashed or (for a row that predates
// hashing and hasn't logged in yet since) still plaintext — upgrading it to a hash the
// moment it's confirmed correct, so every row converges to hashed without a forced reset.
async function studentPasswordMatches(plain, storedHash, studentId) {
  if (storedHash.startsWith('$2')) return bcrypt.compare(plain, storedHash);
  if (plain !== storedHash) return false;
  const hash = await bcrypt.hash(plain, 10);
  await pool.query('UPDATE student_logins SET password=$1 WHERE student_id=$2', [hash, studentId]);
  return true;
}

// Notification helpers
async function createNotif(recipientId, type, title, body, link) {
  const id = 'n_' + Date.now() + '_' + Math.random().toString(36).slice(2,6);
  await pool.query(
    `INSERT INTO notifications(id,recipient_id,type,title,body,link) VALUES($1,$2,$3,$4,$5,$6)`,
    [id, recipientId, type, title, body||null, link||null]
  ).catch(()=>{});
}

async function notifyRole(perm, type, title, body, link, excludeId) {
  const { rows } = await pool.query(
    `SELECT id FROM users WHERE permissions @> $1::jsonb${excludeId ? ' AND id<>$2' : ''}`,
    excludeId ? [JSON.stringify([perm]), excludeId] : [JSON.stringify([perm])]
  ).catch(()=>({rows:[]}));
  for (const u of rows) await createNotif(u.id, type, title, body, link);
}
async function notifyCEOs(type, title, body, link) {
  const { rows } = await pool.query(`SELECT id FROM users WHERE title='CEO' OR roles @> '["CEO"]'::jsonb`).catch(()=>({rows:[]}));
  for (const u of rows) await createNotif(u.id, type, title, body, link);
}

/* ══════════════════════════════════════
   AUTH MIDDLEWARE — gate every /api route
══════════════════════════════════════ */
// Page permission a write requires (page perm = see + manage). null = any logged-in user.
// Reads stay open except the sensitive staff list + activity log.
function requiredPerm(method, p) {
  const seg = p.split('/').filter(Boolean);
  const top = seg[0];
  const write = method !== 'GET';

  if (top === 'auth') return null;
  if (top === 'activity') return method === 'GET' ? 'actions' : null;
  if (top === 'users') return write ? 'staff' : 'staff';

  if (top === 'students') {
    if (seg[2] === 'payment')  return 'finance';
    if (seg[2] === 'comments' || seg[2] === 'calls') return null;
    if (seg[1] === 'comments' || seg[1] === 'calls') return null;
    if (write) return 'students';
    return null;
  }
  if (top === 'groups') {
    if (seg[2] === 'comments' || seg[1] === 'comments') return null;
    if (write) return 'groups';
    return null;
  }
  if (top === 'spendings')  return 'finance';
  if (top === 'invoices')   return write ? 'finance'    : null;
  if (top === 'teachers')   return write ? 'teachers'   : null;
  if (top === 'leads')      return write ? 'leads'      : null;
  if (top === 'lead-containers') return write ? 'leads' : null;
  if (top === 'pricing')    return write ? 'finance'    : null;
  if (top === 'levels')     return write ? 'groups'     : null;
  if (top === 'attendance') return write ? 'groups'     : null;
  if (top === 'support')    return write ? 'support'    : null;
  if (top === 'vocab')      return write ? 'vocab'      : null;
  if (top === 'party')      return write ? 'students'   : null;
  if (top === 'student-codes') return write ? 'students' : null;
  if (top === 'admin')      return 'finance';
  if (top === 'feedback')   return 'feedback'; // CEO-only, reads included — these are students' private complaints/suggestions
  return null;
}

// Finance write routes — blocked when the user is finance view-only.
function isFinanceWrite(method, p) {
  if (method === 'GET') return false;
  const seg = p.split('/').filter(Boolean);
  if (seg[0] === 'invoices' || seg[0] === 'pricing' || seg[0] === 'admin' || seg[0] === 'spendings') return true;
  if (seg[0] === 'students' && seg[2] === 'payment') return true;
  return false;
}

app.use('/api', async (req, res, next) => {
  try {
    if (req.path.startsWith('/auth/')) return next();
    if (req.path === '/public/lead-signup' && req.method === 'POST') return next();
    if (req.path.startsWith('/public/lead-test/') && req.method === 'PUT') return next();
    if (req.path.startsWith('/public/vocab/')) return next();
    if (req.path.startsWith('/public/student/')) return next();
    if (req.path.startsWith('/student/')) return next(); // handled by studentAuthMiddleware below
    const hdr = req.headers.authorization || '';
    const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : (req.headers['x-auth-token'] || req.query.token || '');
    const signed = token && verifyToken(token);
    const tp = signed && signed.startsWith('u:') ? signed.split(':') : null;
    if (!tp || tp.length !== 3) return res.status(401).json({ error: 'Not authenticated' });
    const userId = tp[1], issuedAt = Number(tp[2]);
    if (!issuedAt) return res.status(401).json({ error: 'Not authenticated' });
    const r = await pool.query('SELECT id, first_name, last_name, role, title, roles, permissions, token_valid_from FROM users WHERE id=$1', [userId]);
    if (!r.rows[0]) return res.status(401).json({ error: 'Session no longer valid' });
    if (r.rows[0].token_valid_from && issuedAt < new Date(r.rows[0].token_valid_from).getTime()) return res.status(401).json({ error: 'Session expired — please sign in again.' });
    req.user = r.rows[0];
    const perms = req.user.permissions || [];
    const p = req.path.replace(/^\//, '');
    const write = req.method !== 'GET';
    const top = p.split('/').filter(Boolean)[0];

    // Pure Teacher accounts (Teacher is their only role): read-only everywhere; only attendance,
    // activity log, reminders/tasks, and their own account (e.g. first-login password change) may be written.
    const userRoles = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
    const isPureTeacher = userRoles.every(r => isTeacherTitle(r));
    if (isPureTeacher) {
      const seg = p.split('/').filter(Boolean);
      const isGroupUnitWrite = top === 'groups' && seg[2] === 'unit';
      const teacherWriteOk = top === 'attendance' || isGroupUnitWrite || top === 'activity' || top === 'account' || top === 'reminders' || top === 'vocab';
      if (write && !teacherWriteOk) {
        return res.status(403).json({ error: 'Teachers can only mark attendance, update their group\'s unit, grant vocab access, and manage reminders.' });
      }
      return next();
    }
    // Finance view-only: block finance writes.
    if (isFinanceWrite(req.method, p) && perms.includes('finance_view_only')) {
      return res.status(403).json({ error: 'Your Finance access is view-only.' });
    }
    const need = requiredPerm(req.method, p);
    if (need && !perms.includes(need)) {
      return res.status(403).json({ error: 'You do not have permission for this action.' });
    }
    next();
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Student portal auth — fully separate from the staff `users` token/permission system above.
// Student tokens sign 'stu:'+studentId+':'+issuedAt so they can never be confused with a
// staff token, carry their own issue time (for absolute expiry), and can be invalidated
// server-side (see token_valid_from) — plain HMAC-of-an-id tokens never expired and
// couldn't be revoked at all.
const STUDENT_TOKEN_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 days
// Staff tokens: 'u:<id>:<issuedAt>' — never expire by age, but die when an admin resets the
// user's password (users.token_valid_from). Old id-only tokens are no longer honored.
function signStaffToken(userId) { return signToken(`u:${userId}:${Date.now()}`); }
function signStudentToken(studentId) { return signToken(`stu:${studentId}:${Date.now()}`); }
// Portal access requires being enrolled in a group: students in no group are banned
// (automatically lifted once they're added to one). Hidden test accounts are exempt.
const NO_GROUP_MSG = 'Your account is inactive because you are not enrolled in a group. Please contact the office.';
const IN_GROUP_SQL = `EXISTS (SELECT 1 FROM groups g WHERE g.student_ids @> to_jsonb(s.id::text))`;

app.use('/api/student', async (req, res, next) => {
  try {
    const hdr = req.headers.authorization || '';
    const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : (req.headers['x-auth-token'] || req.query.token || '');
    const signed = token && verifyToken(token);
    if (!signed || !signed.startsWith('stu:')) return res.status(401).json({ error: 'Not authenticated' });
    const parts = signed.split(':');
    // Reject the old 2-part 'stu:<id>' format (no issued-at) — it predates expiry
    // support and can't be checked against it, so it's just no longer honored.
    if (parts.length !== 3) return res.status(401).json({ error: 'Session expired — please sign in again.' });
    const studentId = parts[1];
    const issuedAt = Number(parts[2]);
    if (!issuedAt || Date.now() - issuedAt > STUDENT_TOKEN_MAX_AGE_MS) {
      return res.status(401).json({ error: 'Session expired — please sign in again.' });
    }
    const [r, loginR] = await Promise.all([
      pool.query(`SELECT s.*, ${IN_GROUP_SQL} AS in_group FROM students s WHERE s.id=$1`, [studentId]),
      pool.query('SELECT token_valid_from FROM student_logins WHERE student_id=$1', [studentId]),
    ]);
    if (!r.rows[0]) return res.status(401).json({ error: 'Session no longer valid' });
    const validFrom = loginR.rows[0]?.token_valid_from;
    if (validFrom && issuedAt < new Date(validFrom).getTime()) {
      return res.status(401).json({ error: 'Session expired — please sign in again.' });
    }
    if (!r.rows[0].in_group && !r.rows[0].is_test) return res.status(401).json({ error: NO_GROUP_MSG, code: 'no_group' });
    req.student = r.rows[0];
    next();
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.add(res);
  const hb = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(hb); sseClients.delete(res); }
  }, 25000);
  req.on('close', () => { clearInterval(hb); sseClients.delete(res); });
});

/* AUTH */
app.post('/api/auth/login', async (req, res) => {
  try {
    const phone = String(req.body.phone || '').replace(/\s/g, '');
    const password = String(req.body.password || '');
    if (!phone || !password) return res.status(400).json({ error: 'Phone and password are required.' });
    const rlKey = `staff-login:${req.ip}:${phone}`;
    if (rateLimited(rlKey)) return res.status(429).json({ error: 'Too many attempts — try again in 15 minutes.' });
    const { rows } = await pool.query(`SELECT * FROM users WHERE REPLACE(phone,' ','')=$1`, [phone]);
    const u = rows[0];
    if (!u || !(await staffPasswordMatches(password, u.password, u.id))) {
      recordFailure(rlKey);
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    clearFailures(rlKey);
    res.json({
      id: u.id, name: u.first_name+' '+u.last_name,
      role: u.role, title: u.title || u.role, avatar: u.avatar, phone: u.phone,
      roles: Array.isArray(u.roles) && u.roles.length ? u.roles : [u.title || u.role],
      permissions: u.permissions || [],
      mustChangePassword: !!u.must_change_password,
      token: signStaffToken(u.id)
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Force-change password (first login). Authenticated via token (middleware sets req.user).
app.post('/api/account/change-password', async (req, res) => {
  try {
    const err = validateNewPassword(req.body.newPassword);
    if (err) return res.status(400).json({ error: err });
    await pool.query('UPDATE users SET password=$1, must_change_password=FALSE WHERE id=$2', [await bcrypt.hash(req.body.newPassword, 10), req.user.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* USERS */
function cleanPerms(permissions) {
  return Array.isArray(permissions) ? permissions.filter(p => ALL_PERMISSIONS.includes(p)) : [];
}
// A support teacher's language ('UZ'/'RU'/'UZ/RU') gates which students can book them:
// UZ-only and RU-only teachers only show up for students in a matching-language group;
// UZ/RU (bilingual) teachers show up for everyone. A student with no group (or a group
// with no lang set) falls back permissively and sees every teacher.
function teacherLangMatches(teacherLang, studentLang) {
  if (!teacherLang || teacherLang === 'UZ/RU') return true;
  if (!studentLang) return true;
  return teacherLang === studentLang;
}
// Support-teacher shifts (separate odd/even), only meaningful for Support Teacher.
// A null start means the teacher does NOT work that day type.
function supportShift(body, title) {
  if (!isSupportTitle(title)) return { oddStart:null, oddEnd:null, evenStart:null, evenEnd:null, lang:null };
  const v = t => /^\d{2}:\d{2}$/.test(t) ? t : null;
  const lang = ['UZ','RU','UZ/RU'].includes(body.supportLang) ? body.supportLang : 'UZ/RU';
  return {
    oddStart:  body.oddStart  ? v(body.oddStart)  : null,
    oddEnd:    body.oddStart  ? (v(body.oddEnd)  || '18:00') : null,
    evenStart: body.evenStart ? v(body.evenStart) : null,
    evenEnd:   body.evenStart ? (v(body.evenEnd) || '18:00') : null,
    lang,
  };
}

app.get('/api/users', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM users ORDER BY created_at');
    res.json(rows.map(u => ({
      id: u.id, firstName: u.first_name, lastName: u.last_name,
      name: u.first_name+' '+u.last_name, phone: u.phone,
      role: u.role, title: u.title || u.role, avatar: u.avatar,
      roles: Array.isArray(u.roles) && u.roles.length ? u.roles : [u.title || u.role],
      permissions: u.permissions || [],
      oddStart: u.support_odd_start, oddEnd: u.support_odd_end,
      evenStart: u.support_even_start, evenEnd: u.support_even_end,
      supportLang: u.support_lang
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

const HEAD_ADMIN_ALLOWED = ['Teacher','Support Teacher','Admin'];
function callerRoles(req) { return Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title]; }
function isHeadAdminOnly(req) { const r = callerRoles(req); return r.includes('Head Admin') && !r.includes('CEO'); }
function headAdminCanTarget(targetRoles) { return targetRoles.every(r => HEAD_ADMIN_ALLOWED.includes(r)); }

app.post('/api/users', async (req, res) => {
  try {
    const { id, firstName, lastName, phone, password } = req.body;
    const roles = Array.isArray(req.body.roles) && req.body.roles.length ? req.body.roles : [req.body.title];
    if (!roles.every(r => ROLE_PERMS[r])) return res.status(400).json({ error: 'Invalid role' });
    if (isHeadAdminOnly(req) && !headAdminCanTarget(roles)) return res.status(403).json({ error: 'Head Admin can only create Teacher, Support Teacher, or Admin accounts.' });
    const title = roles[0];
    const pwErr = validateCreatePassword(password);
    if (pwErr) return res.status(400).json({ error: pwErr });
    if (!firstName) return res.status(400).json({ error: 'First name is required.' });
    const avatar = (firstName[0]+((lastName||'')[0]||'')).toUpperCase();
    const perms = permsForRoles(roles);
    const sh = supportShift(req.body, roles.includes('Support Teacher') ? 'Support Teacher' : title);
    await pool.query(
      'INSERT INTO users(id,first_name,last_name,phone,password,role,title,roles,avatar,permissions,must_change_password,support_odd_start,support_odd_end,support_even_start,support_even_end,support_lang) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,$11,$12,$13,$14,$15)',
      [id, firstName, lastName, phone, await bcrypt.hash(password, 10), title, title, JSON.stringify(roles), avatar, JSON.stringify(perms), sh.oddStart, sh.oddEnd, sh.evenStart, sh.evenEnd, sh.lang]
    );
    broadcast('users');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/users/:id', async (req, res) => {
  try {
    const { firstName, lastName, phone, password } = req.body;
    const roles = Array.isArray(req.body.roles) && req.body.roles.length ? req.body.roles : [req.body.title];
    if (!roles.every(r => ROLE_PERMS[r])) return res.status(400).json({ error: 'Invalid role' });
    if (isHeadAdminOnly(req)) {
      const target = await pool.query('SELECT roles, title FROM users WHERE id=$1', [req.params.id]);
      const targetRoles = target.rows[0] ? (Array.isArray(target.rows[0].roles) && target.rows[0].roles.length ? target.rows[0].roles : [target.rows[0].title]) : [];
      if (!headAdminCanTarget(targetRoles) || !headAdminCanTarget(roles)) return res.status(403).json({ error: 'Head Admin can only manage Teacher, Support Teacher, or Admin accounts.' });
    }
    const title = roles[0];
    const avatar = (firstName[0]+(lastName[0]||'')).toUpperCase();
    const perms = permsForRoles(roles);
    const sh = supportShift(req.body, roles.includes('Support Teacher') ? 'Support Teacher' : title);
    if (password) {
      const pwErr = validateCreatePassword(password);
      if (pwErr) return res.status(400).json({ error: pwErr });
      await pool.query(
        'UPDATE users SET first_name=$1,last_name=$2,phone=$3,password=$4,role=$5,title=$5,roles=$6,avatar=$7,permissions=$8,must_change_password=TRUE,token_valid_from=NOW(),support_odd_start=$9,support_odd_end=$10,support_even_start=$11,support_even_end=$12,support_lang=$13 WHERE id=$14',
        [firstName, lastName, phone, await bcrypt.hash(password, 10), title, JSON.stringify(roles), avatar, JSON.stringify(perms), sh.oddStart, sh.oddEnd, sh.evenStart, sh.evenEnd, sh.lang, req.params.id]
      );
    } else {
      await pool.query(
        'UPDATE users SET first_name=$1,last_name=$2,phone=$3,role=$4,title=$4,roles=$5,avatar=$6,permissions=$7,support_odd_start=$8,support_odd_end=$9,support_even_start=$10,support_even_end=$11,support_lang=$12 WHERE id=$13',
        [firstName, lastName, phone, title, JSON.stringify(roles), avatar, JSON.stringify(perms), sh.oddStart, sh.oddEnd, sh.evenStart, sh.evenEnd, sh.lang, req.params.id]
      );
    }
    broadcast('users');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    if (isHeadAdminOnly(req)) {
      const target = await pool.query('SELECT roles, title FROM users WHERE id=$1', [req.params.id]);
      const targetRoles = target.rows[0] ? (Array.isArray(target.rows[0].roles) && target.rows[0].roles.length ? target.rows[0].roles : [target.rows[0].title]) : [];
      if (!headAdminCanTarget(targetRoles)) return res.status(403).json({ error: 'Head Admin can only delete Teacher, Support Teacher, or Admin accounts.' });
    }
    await pool.query('DELETE FROM users WHERE id=$1', [req.params.id]);
    broadcast('users');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* STUDENTS */
app.get('/api/students', async (req, res) => {
  try {
    const [studRes, grpRes, cmtRes, loginRes] = await Promise.all([
      pool.query("SELECT * FROM students WHERE archived IS NOT TRUE AND status NOT IN ('Lead','Trial') AND is_test IS NOT TRUE ORDER BY created_at DESC"),
      pool.query('SELECT id,name,teacher,level,time,start_date,student_ids FROM groups'),
      pool.query(`SELECT DISTINCT ON (student_id) student_id, text, actor, created_at
                  FROM student_comments ORDER BY student_id, created_at DESC`),
      pool.query('SELECT student_id FROM student_logins'),
    ]);
    const groups = grpRes.rows;
    const studentGroups = {};
    for (const g of groups) {
      for (const sid of (g.student_ids || [])) {
        if (!studentGroups[sid]) studentGroups[sid] = [];
        studentGroups[sid].push(g);
      }
    }
    const lastComment = {};
    for (const c of cmtRes.rows) lastComment[c.student_id] = c;
    const enrolled = new Set(groups.flatMap(g => g.student_ids || []));
    const hasAccount = new Set(loginRes.rows.map(r => r.student_id));
    res.json(studRes.rows.map(s => {
      const lc = lastComment[s.id];
      return {
        id: s.id, firstName: s.first_name, lastName: s.last_name,
        phone: s.phone, phoneParent: s.phone_parent, phoneMother: s.phone_mother, phoneOther: s.phone_other,
        level: s.level,
        status: enrolled.has(s.id) ? (s.status === 'Frozen' ? 'Frozen' : 'Active') : 'Inactive',
        hasPortalAccount: hasAccount.has(s.id),
        balance: Number(s.balance || 0),
        balance_frozen: s.balance_frozen || false,
        frozen_comment: s.frozen_comment || null,
        freezePeriods: s.freeze_periods || [],
        exam: s.exam, examDate: s.exam_date, notes: s.notes, createdAt: s.created_at,
        school: s.school, grade: s.grade, address: s.address,
        groups: (studentGroups[s.id] || []).map(g => ({
          id: g.id, name: g.name, level: g.level, teacher: g.teacher,
          time: g.time, startDate: g.start_date
        })),
        lastComment: lc ? {
          text: lc.text, actor: lc.actor,
          time: new Date(lc.created_at).toLocaleString('en-GB', {
            timeZone: 'Asia/Tashkent', day:'2-digit', month:'2-digit', year:'numeric',
            hour:'2-digit', minute:'2-digit', hour12: false
          })
        } : null
      };
    }));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/students', async (req, res) => {
  try {
    const { firstName, lastName, phone, phoneParent, phoneMother, phoneOther, level, status, exam, examDate, notes, school, grade, address } = req.body;
    let id;
    do {
      id = String(Math.floor(10000 + Math.random() * 90000));
      var existing = await pool.query('SELECT 1 FROM students WHERE id=$1', [id]);
    } while (existing.rows.length > 0);
    await pool.query(
      'INSERT INTO students(id,first_name,last_name,phone,phone_parent,phone_mother,phone_other,level,status,exam,exam_date,notes,school,grade,address) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
      [id, firstName, lastName, phone||null, phoneParent||null, phoneMother||null, phoneOther||null, level||null, status||'Active', exam||null, examDate||null, notes||null, school||null, grade||null, address||null]
    );
    const actor = req.user ? req.user.first_name+' '+req.user.last_name : 'Someone';
    await logStudentHistory(id, actor, req.user?.title||req.user?.role, 'created', { firstName, lastName, phone: phone||null, level: level||null });
    const actorDisplay = req.user ? req.user.last_name+' '+req.user.first_name : 'Someone';
    await notifyRole('staff', 'new_student', 'New student enrolled',
      `${lastName} ${firstName} was added by ${actorDisplay}`, 'students.html', req.user?.id);
    broadcast('students');
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/students/:id', async (req, res) => {
  try {
    const { rows: old } = await pool.query('SELECT * FROM students WHERE id=$1', [req.params.id]);
    const prev = old[0];
    if (!prev) return res.status(404).json({ error: 'Not found' });
    // Only overwrite fields the caller actually sent — different edit forms (students list,
    // profile page, group quick-actions) each know about a subset of fields, and a blind
    // full-row overwrite would silently null out whatever fields that form doesn't have.
    const has = k => Object.prototype.hasOwnProperty.call(req.body, k);
    const fieldMap = [
      ['firstName','first_name'], ['lastName','last_name'], ['phone','phone'],
      ['phoneParent','phone_parent'], ['phoneMother','phone_mother'], ['phoneOther','phone_other'],
      ['level','level'], ['status','status'], ['exam','exam'], ['examDate','exam_date'],
      ['notes','notes'], ['school','school'], ['grade','grade'], ['address','address'],
      ['balance_frozen','balance_frozen'], ['frozen_comment','frozen_comment'],
    ];
    const newVals = {};
    for (const [bodyKey, col] of fieldMap) {
      if (!has(bodyKey)) { newVals[col] = prev[col]; continue; }
      const v = req.body[bodyKey];
      newVals[col] = col === 'status' ? (v || 'Active') : col === 'balance_frozen' ? !!v : (v ?? null);
    }
    // Track freeze start/end dates so the attendance table can shade the days a student
    // was frozen once they're reactivated, without touching their actual attendance marks.
    const todayStr = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' })).toISOString().slice(0,10);
    let freezePeriods = Array.isArray(prev.freeze_periods) ? prev.freeze_periods : [];
    if (prev.status !== 'Frozen' && newVals.status === 'Frozen') {
      freezePeriods = [...freezePeriods, { start: todayStr, end: null }];
    } else if (prev.status === 'Frozen' && newVals.status !== 'Frozen') {
      const last = freezePeriods[freezePeriods.length - 1];
      if (last && last.end === null) freezePeriods = [...freezePeriods.slice(0,-1), { ...last, end: todayStr }];
    }
    await pool.query(
      'UPDATE students SET first_name=$1,last_name=$2,phone=$3,phone_parent=$4,phone_mother=$5,phone_other=$6,level=$7,status=$8,exam=$9,exam_date=$10,notes=$11,school=$12,grade=$13,address=$14,balance_frozen=$15,frozen_comment=$16,freeze_periods=$17 WHERE id=$18',
      [newVals.first_name, newVals.last_name, newVals.phone, newVals.phone_parent, newVals.phone_mother, newVals.phone_other,
       newVals.level, newVals.status, newVals.exam, newVals.exam_date, newVals.notes, newVals.school, newVals.grade,
       newVals.address, newVals.balance_frozen, newVals.frozen_comment, JSON.stringify(freezePeriods), req.params.id]
    );
    const actor = req.user ? req.user.first_name+' '+req.user.last_name : 'System';
    const changes = {};
    const keyMap = { first_name:'firstName', last_name:'lastName', phone:'phone', phone_parent:'phoneParent', phone_mother:'phoneMother', phone_other:'phoneOther', level:'level', status:'status', exam:'exam', exam_date:'examDate', notes:'notes', school:'school', grade:'grade', address:'address', balance_frozen:'balanceFrozen', frozen_comment:'frozenComment' };
    for (const [col, key] of Object.entries(keyMap)) {
      const oldVal = prev[col] ?? null;
      const newVal = newVals[col] ?? null;
      if (String(oldVal||'') !== String(newVal||'')) changes[key] = { from: oldVal, to: newVal };
    }
    if (Object.keys(changes).length) await logStudentHistory(req.params.id, actor, req.user?.title||req.user?.role, 'profile_updated', changes);
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/students/:id', async (req, res) => {
  try {
    const { reason, comment } = req.body || {};
    const sid = req.params.id;
    // Save current status before overwriting it
    const { rows: cur } = await pool.query('SELECT status FROM students WHERE id=$1', [sid]);
    const preStatus = cur[0]?.status || null;
    await pool.query(
      `UPDATE students SET archived=TRUE, archive_reason=$1, archive_comment=$2, archived_at=NOW(), status='Inactive', pre_archive_status=$3 WHERE id=$4`,
      [reason||null, comment||null, preStatus, sid]
    );
    // Remove from all groups' student_ids
    const { rows: grps } = await pool.query(
      `SELECT id, student_ids FROM groups WHERE student_ids @> $1::jsonb`,
      [JSON.stringify([sid])]
    );
    for (const g of grps) {
      const updated = (g.student_ids || []).filter(id => id !== sid);
      await pool.query('UPDATE groups SET student_ids=$1 WHERE id=$2', [JSON.stringify(updated), g.id]);
    }
    await logStudentHistory(sid, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'archived', { reason: reason||null, comment: comment||null });
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/students/archived', async (req, res) => {
  try {
    const [{ rows: students }, { rows: leads }] = await Promise.all([
      pool.query(`SELECT * FROM students WHERE archived=TRUE ORDER BY archived_at DESC`),
      pool.query(`SELECT * FROM leads WHERE archived=TRUE ORDER BY archived_at DESC`)
    ]);
    const result = [
      ...students.map(s => ({
        id: s.id, firstName: s.first_name, lastName: s.last_name,
        phone: s.phone, level: s.level,
        archiveReason: s.archive_reason,
        archiveComment: s.archive_comment,
        archivedAt: s.archived_at,
        preArchiveStatus: s.pre_archive_status,
        sourceType: 'student'
      })),
      ...leads.map(l => ({
        id: l.id, firstName: l.first_name, lastName: l.last_name,
        phone: l.phone_student || l.phone_father || l.phone_mother || l.phone_other,
        level: l.current_level,
        archiveReason: l.archive_reason,
        archiveComment: l.archive_comment,
        archivedAt: l.archived_at,
        preArchiveStatus: l.pre_archive_status,
        sourceType: 'lead'
      }))
    ];
    result.sort((a,b) => new Date(b.archivedAt||0) - new Date(a.archivedAt||0));
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Archive reasons management
app.get('/api/archive-reasons', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM archive_reasons ORDER BY label');
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/archive-reasons', async (req, res) => {
  try {
    const { label, isBlacklist } = req.body;
    if (!label?.trim()) return res.status(400).json({ error: 'Label required' });
    if (label.trim().toLowerCase() === 'blacklist') return res.status(400).json({ error: 'Blacklist is a fixed reason and cannot be added as custom' });
    const { rows } = await pool.query(
      'INSERT INTO archive_reasons(label, is_blacklist) VALUES($1,$2) ON CONFLICT(label) DO NOTHING RETURNING *',
      [label.trim(), isBlacklist || false]
    );
    res.json(rows[0] || { error: 'Already exists' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/archive-reasons/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM archive_reasons WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Blacklist check — used during new student registration
app.get('/api/students/blacklist-check', async (req, res) => {
  try {
    const { name, phone } = req.query;
    // 'Blacklist' is a fixed built-in reason — always included regardless of the archive_reasons table
    const blacklistLabels = ['Blacklist'];

    const conditions = [];
    const params = [blacklistLabels];
    let idx = 2;
    if (name && name.trim()) {
      // Match first+last name fuzzy: both parts present in full name
      const parts = name.trim().toLowerCase().split(/\s+/);
      parts.forEach(p => {
        conditions.push(`LOWER(first_name || ' ' || last_name) LIKE $${idx}`);
        params.push('%' + p + '%');
        idx++;
      });
    }
    if (phone && phone.trim().length >= 7) {
      conditions.push(`phone LIKE $${idx}`);
      params.push('%' + phone.trim().replace(/\s/g,'').slice(-7) + '%');
      idx++;
    }
    if (!conditions.length) return res.json([]);

    const where = `archived=TRUE AND archive_reason = ANY($1) AND (${conditions.join(' OR ')})`;

    const [{ rows: students }, { rows: leads }] = await Promise.all([
      pool.query(
        `SELECT id, first_name, last_name, phone, archive_reason, archive_comment, archived_at FROM students WHERE ${where}`,
        params
      ),
      pool.query(
        `SELECT id, first_name, last_name, phone_student AS phone, archive_reason, archive_comment, archived_at FROM leads WHERE ${where}`,
        params
      )
    ]);
    const all = [...students, ...leads];
    res.json(all.map(s => ({
      id: s.id,
      name: s.last_name + ' ' + s.first_name,
      phone: s.phone,
      reason: s.archive_reason,
      comment: s.archive_comment,
      archivedAt: s.archived_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/students/:id/permanent', async (req, res) => {
  try {
    const sid = req.params.id;
    await pool.query('DELETE FROM student_comments WHERE student_id=$1', [sid]);
    await pool.query('DELETE FROM student_calls WHERE student_id=$1', [sid]);
    await pool.query('DELETE FROM invoices WHERE student_id=$1', [sid]);
    await pool.query('DELETE FROM attendance WHERE student_id=$1', [sid]);
    await pool.query('DELETE FROM students WHERE id=$1', [sid]);
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/students/:id/restore', async (req, res) => {
  try {
    await pool.query(
      `UPDATE students SET archived=FALSE, archive_reason=NULL, archive_comment=NULL, archived_at=NULL, pre_archive_status=NULL, status='Inactive' WHERE id=$1`,
      [req.params.id]
    );
    await logStudentHistory(req.params.id, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'restored', {});
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/groups/:id/archived-students', async (req, res) => {
  try {
    const grp = await pool.query('SELECT student_ids FROM groups WHERE id=$1', [req.params.id]);
    const ids = grp.rows[0]?.student_ids || [];
    if (!ids.length) return res.json([]);
    const { rows } = await pool.query(
      `SELECT * FROM students WHERE id=ANY($1) AND archived=TRUE ORDER BY archived_at DESC`,
      [ids]
    );
    res.json(rows.map(s => ({
      id: s.id, firstName: s.first_name, lastName: s.last_name,
      phone: s.phone, level: s.level,
      archiveReason: s.archive_reason,
      archivedAt: s.archived_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});


/* STUDENT DETAIL endpoints */
app.get('/api/students/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM students WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    const s = rows[0];
    // Same rule as the list endpoint: a student not enrolled in any group shows as Inactive
    const enr = await pool.query('SELECT 1 FROM groups WHERE student_ids @> $1::jsonb LIMIT 1', [JSON.stringify([s.id])]);
    res.json({ id: s.id, firstName: s.first_name, lastName: s.last_name,
      phone: s.phone, phoneParent: s.phone_parent, phoneMother: s.phone_mother, phoneOther: s.phone_other,
      level: s.level, status: enr.rows.length ? (s.status === 'Frozen' ? 'Frozen' : 'Active') : 'Inactive', balance: Number(s.balance||0),
      exam: s.exam, examDate: s.exam_date, notes: s.notes, createdAt: s.created_at,
      school: s.school, grade: s.grade, address: s.address });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Activate student: set status Active + auto-calculate pro-rated payment
app.post('/api/students/:id/activate', async (req, res) => {
  try {
    const { groupId } = req.body;
    const studentId = req.params.id;

    // Fetch group
    const grpRes = await pool.query('SELECT * FROM groups WHERE id=$1', [groupId]);
    const g = grpRes.rows[0];
    if (!g) return res.status(404).json({ error: 'Group not found' });

    // Activate student
    await pool.query("UPDATE students SET status='Active' WHERE id=$1", [studentId]);

    let monthlyPrice = Math.abs(Number(g.price || 0));
    if (monthlyPrice === 0 && g.level) {
      const prRes = await pool.query('SELECT price FROM pricing WHERE level=$1', [g.level]);
      monthlyPrice = Math.abs(Number(prRes.rows[0]?.price || 0));
    }

    if (monthlyPrice > 0) {
      // Calculate pro-rated amount based on remaining lessons this month. Every group is
      // billed as a fixed 12 lessons/month (never the literal calendar count for that
      // specific month's schedule) — this must match the "of 12 lessons" pro-ration shown
      // to staff in every activation confirmation modal (leads.html, group.html,
      // control.html), which is the actual, correct business rule.
      function getLessonDays(schedType, customDays) {
        if (schedType === 'odd')    return [1, 3, 5];
        if (schedType === 'even')   return [2, 4, 6];
        if (schedType === 'daily')  return [1, 2, 3, 4, 5];
        // custom_days is already stored as Date#getDay()-style numbers (0=Sun..6=Sat) —
        // see groups.html's day picker and group.html's attendance getClassDays, which
        // both compare it directly against getDay(). No name->number translation needed.
        if (schedType === 'custom' && customDays?.length) return customDays;
        return [1, 3, 5];
      }
      function countLessons(year, month, days, fromDay) {
        const last = new Date(year, month + 1, 0).getDate();
        let n = 0;
        for (let d = fromDay; d <= last; d++) {
          if (days.includes(new Date(year, month, d).getDay())) n++;
        }
        return n;
      }

      const now        = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
      const year       = now.getFullYear(), month = now.getMonth(), today = now.getDate();
      let customDays = g.custom_days;
      if (typeof customDays === 'string') { try { customDays = JSON.parse(customDays); } catch(e) { customDays = []; } }
      const lessonDays = getLessonDays(g.sched_type, customDays);
      const remaining = Math.max(0, countLessons(year, month, lessonDays, today));
      const amount    = Math.round(monthlyPrice * remaining / 12 / 1000) * 1000;

      // Record invoice + update balance
      const invId  = 'inv-' + Date.now();
      const invNum = 'INV-' + Date.now().toString().slice(-6);
      const mStr   = `${year}-${String(month + 1).padStart(2, '0')}`;
      const activationDesc = `Activation – ${remaining} of 12 lessons (${g.name})`;
      await pool.query(
        `INSERT INTO invoices(id,number,student_id,group_id,month,description,total,status,payment_type)
         VALUES($1,$2,$3,$4,$5,$6,$7,'Pending','Auto')`,
        [invId, invNum, studentId, groupId, mStr, activationDesc, amount]
      );

      const delta = invoiceBalanceContribution(amount, 'Pending', 'Auto', activationDesc);
      await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, studentId]);

      await logStudentHistory(studentId, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'activated', { groupId, groupName: g.name, charge: amount });
      broadcast('students');
      return res.json({ ok: true, amount, remaining });
    }

    await logStudentHistory(studentId, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'activated', { groupId, charge: 0 });
    broadcast('students');
    res.json({ ok: true, amount: 0 });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// CEO-only: directly set student balance
app.patch('/api/students/:id/balance', async (req, res) => {
  try {
    if (req.user?.role !== 'CEO') return res.status(403).json({ error: 'CEO only' });
    const { balance, reason } = req.body;
    const val = Number(balance);
    if (isNaN(val)) return res.status(400).json({ error: 'Invalid balance' });
    const prevRes = await pool.query('SELECT balance FROM students WHERE id=$1', [req.params.id]);
    const oldBal = Number(prevRes.rows[0]?.balance || 0);
    await pool.query('UPDATE students SET balance=$1 WHERE id=$2', [val, req.params.id]);
    await logStudentHistory(req.params.id, req.user.first_name+' '+req.user.last_name, req.user.role, 'balance_adjusted', { from: oldBal, to: val, reason: reason||null });
    broadcast('students');
    broadcast('finance');
    res.json({ ok: true, balance: val });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Student portal username — CEO only. Staff otherwise have no way to see a student's
// self-chosen portal username (they only grant/revoke the one-time registration code;
// the student sets their own username/password at redemption). The password itself is
// hashed (bcrypt) and can't be shown to anyone, ever — "forgot password" is handled by
// issuing a fresh one-time code (POST /api/student-codes) for the student to re-register
// with, not by recovering or resetting the old one directly.
app.get('/api/students/:id/portal-login', async (req, res) => {
  try {
    if (req.user?.role !== 'CEO') return res.status(403).json({ error: 'CEO only' });
    const { rows } = await pool.query('SELECT username FROM student_logins WHERE student_id=$1', [req.params.id]);
    res.json(rows[0] || { username: null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Adjust balance (add payment)
app.post('/api/students/:id/payment', async (req, res) => {
  try {
    const { amount, paymentType, groupId, desc, notes, creator } = req.body;
    const num = Number(amount);
    const isSubtract = paymentType === 'Subtract' || num < 0;
    const finalType = isSubtract ? 'Subtract' : (paymentType || 'Cash');
    const finalTotal = isSubtract ? -Math.abs(num) : Math.abs(num);
    const id = 'inv-' + Date.now();
    const number = 'INV-' + Date.now().toString().slice(-6);
    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
    const month = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0');
    // Subtract invoices are Pending (deducted on creation); payments are Paid.
    const invoiceStatus = isSubtract ? 'Pending' : 'Paid';
    const finalDesc = desc||'Payment';
    await pool.query(
      `INSERT INTO invoices(id,number,student_id,group_id,month,description,total,status,payment_type,notes,creator)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, number, req.params.id, groupId||null, month, finalDesc, finalTotal, invoiceStatus, finalType, notes||null, creator||null]
    );
    const delta = invoiceBalanceContribution(finalTotal, invoiceStatus, finalType, finalDesc);
    if (delta) await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, req.params.id]);
    const balRes = await pool.query('SELECT balance FROM students WHERE id=$1', [req.params.id]);
    const newBalance = Number(balRes.rows[0]?.balance || 0);
    const { type: payType, desc: payDesc } = req.body;
    await logStudentHistory(req.params.id, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'payment_added', { amount: num, type: payType, description: payDesc||null });
    broadcast('students');
    broadcast('finance');
    res.json({ ok: true, newBalance });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Comments
app.get('/api/students/:id/comments', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM student_comments WHERE student_id=$1 ORDER BY created_at DESC', [req.params.id]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/students/:id/comments', async (req, res) => {
  try {
    const { text, actor } = req.body;
    await pool.query('INSERT INTO student_comments(student_id,text,actor) VALUES($1,$2,$3)', [req.params.id, text, actor||null]);
    await logStudentHistory(req.params.id, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'comment_added', { text: req.body.text });
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/students/comments/:commentId', async (req, res) => {
  try {
    const { rows: commentRows } = await pool.query('SELECT student_id, text FROM student_comments WHERE id=$1', [req.params.commentId]);
    const comment = commentRows[0];
    await pool.query('DELETE FROM student_comments WHERE id=$1', [req.params.commentId]);
    if (comment) await logStudentHistory(comment.student_id, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'comment_deleted', { text: comment.text });
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Call history
app.get('/api/students/:id/calls', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM student_calls WHERE student_id=$1 ORDER BY created_at DESC', [req.params.id]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/students/:id/calls', async (req, res) => {
  try {
    const { note, actor } = req.body;
    await pool.query('INSERT INTO student_calls(student_id,note,actor) VALUES($1,$2,$3)', [req.params.id, note, actor||null]);
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/students/calls/:callId', async (req, res) => {
  try {
    await pool.query('DELETE FROM student_calls WHERE id=$1', [req.params.callId]);
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Groups this student belongs to
app.get('/api/students/:id/groups', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM groups WHERE student_ids @> $1::jsonb ORDER BY created_at DESC`,
      [JSON.stringify([req.params.id])]
    );
    res.json(rows.map(g => ({
      id: g.id, name: g.name, teacher: g.teacher, room: g.room,
      level: g.level, schedType: g.sched_type, time: g.time,
      duration: g.duration, startDate: g.start_date,
      currentUnit: g.current_unit, price: Number(g.price||0)
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Invoices for a student
app.get('/api/students/:id/invoices', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM invoices WHERE student_id=$1 ORDER BY created_at DESC',
      [req.params.id]
    );
    res.json(rows.map(i => ({
      id: i.id, number: i.number, groupId: i.group_id,
      level: i.level, month: i.month, desc: i.description,
      total: Number(i.total), dueDate: i.due_date,
      status: i.status, paymentType: i.payment_type,
      notes: i.notes, creator: i.creator, createdAt: i.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* TEACHERS */
// Teachers are now Staff users with the 'Teacher' role.
app.get('/api/teachers', async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT id,first_name,last_name,phone,created_at FROM users WHERE title='Teacher' OR title='CEO' ORDER BY first_name");
    res.json(rows.map(t => ({
      id: t.id, firstName: t.first_name, lastName: t.last_name,
      phone: t.phone, status: 'Active', createdAt: t.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/teachers', async (req, res) => {
  try {
    const { id, firstName, lastName, phone, password } = req.body;
    const pwErr = validateCreatePassword(password);
    if (pwErr) return res.status(400).json({ error: pwErr });
    const avatar = (firstName[0]+(lastName[0]||'')).toUpperCase();
    await pool.query(
      "INSERT INTO users(id,first_name,last_name,phone,password,role,title,avatar,permissions,must_change_password) VALUES($1,$2,$3,$4,$5,'Teacher','Teacher',$6,$7,TRUE)",
      [id, firstName, lastName, phone, await bcrypt.hash(String(password||''), 10), avatar, JSON.stringify(permsForRole('Teacher'))]
    );
    broadcast('users');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/teachers/:id', async (req, res) => {
  try {
    const { firstName, lastName, phone, password } = req.body;
    const newName = `${firstName} ${lastName}`;
    const old = await pool.query('SELECT first_name, last_name FROM users WHERE id=$1', [req.params.id]);
    const oldName = old.rows[0] ? `${old.rows[0].first_name} ${old.rows[0].last_name}` : null;
    const avatar = (firstName[0]+(lastName[0]||'')).toUpperCase();
    if (password) {
      const pwErr = validateCreatePassword(password);
      if (pwErr) return res.status(400).json({ error: pwErr });
      await pool.query(
        'UPDATE users SET first_name=$1,last_name=$2,phone=$3,password=$4,avatar=$5,must_change_password=TRUE,token_valid_from=NOW() WHERE id=$6',
        [firstName, lastName, phone, await bcrypt.hash(String(password), 10), avatar, req.params.id]
      );
    } else {
      await pool.query(
        'UPDATE users SET first_name=$1,last_name=$2,phone=$3,avatar=$4 WHERE id=$5',
        [firstName, lastName, phone, avatar, req.params.id]
      );
    }
    if (oldName && oldName !== newName) {
      await pool.query('UPDATE groups SET teacher=$1 WHERE teacher=$2', [newName, oldName]);
    }
    broadcast('users');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/teachers/:id', async (req, res) => {
  try {
    const old = await pool.query('SELECT first_name, last_name FROM users WHERE id=$1', [req.params.id]);
    if (old.rows[0]) {
      const name = `${old.rows[0].first_name} ${old.rows[0].last_name}`;
      await pool.query('UPDATE groups SET teacher=NULL WHERE teacher=$1', [name]);
    }
    await pool.query('DELETE FROM users WHERE id=$1', [req.params.id]);
    broadcast('users');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* GROUPS */
app.get('/api/groups', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM groups ORDER BY created_at DESC');
    // Get all trial lead IDs so we can exclude them from student counts
    const trialRes = await pool.query(`SELECT id FROM leads WHERE status='Trial'`);
    const trialIdSet = new Set(trialRes.rows.map(r => r.id));
    res.json(rows.map(g => ({
      id: g.id, name: g.name, teacher: g.teacher, room: g.room,
      level: g.level, lang: g.lang, maxStudents: g.max_students,
      schedType: g.sched_type, customDays: g.custom_days,
      time: g.time, duration: g.duration, startDate: g.start_date,
      notes: g.notes,
      // Exclude trial lead IDs — they are not enrolled students
      studentIds: (g.student_ids || []).filter(id => !trialIdSet.has(id)),
      currentUnit: g.current_unit || '1A',
      price: Number(g.price || 0),
      createdAt: g.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups', async (req, res) => {
  try {
    const { id, name, teacher, room, level, lang, maxStudents, schedType, customDays, time, duration, startDate, notes, studentIds, currentUnit, price } = req.body;
    await pool.query(
      'INSERT INTO groups(id,name,teacher,room,level,lang,max_students,sched_type,custom_days,time,duration,start_date,notes,student_ids,current_unit,price) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)',
      [id, name, teacher||null, room||null, level||null, lang||'UZ', maxStudents||null, schedType||'odd', JSON.stringify(customDays||[]), time||null, duration||90, startDate||null, notes||null, JSON.stringify(studentIds||[]), currentUnit||'1A', price||0]
    );
    broadcast('groups');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/groups/:id', async (req, res) => {
  try {
    const { name, teacher, room, level, lang, maxStudents, schedType, customDays, time, duration, startDate, notes, studentIds, currentUnit, price } = req.body;
    await pool.query(
      'UPDATE groups SET name=$1,teacher=$2,room=$3,level=$4,lang=$5,max_students=$6,sched_type=$7,custom_days=$8,time=$9,duration=$10,start_date=$11,notes=$12,student_ids=$13,current_unit=COALESCE($14,current_unit),price=$15 WHERE id=$16',
      [name, teacher||null, room||null, level||null, lang||'UZ', maxStudents||null, schedType||'odd', JSON.stringify(customDays||[]), time||null, duration||90, startDate||null, notes||null, JSON.stringify(studentIds||[]), currentUnit||null, price||0, req.params.id]
    );
    broadcast('groups');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/groups/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM groups WHERE id=$1', [req.params.id]);
    broadcast('groups');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/groups/:id/comments', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM group_comments WHERE group_id=$1 ORDER BY created_at DESC', [req.params.id]);
    res.json(rows.map(c => ({
      id: c.id, text: c.text, actor: c.actor,
      time: new Date(c.created_at).toLocaleString('en-GB', { timeZone:'Asia/Tashkent', day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit', hour12:false })
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups/:id/comments', async (req, res) => {
  try {
    const { text, actor } = req.body;
    await pool.query('INSERT INTO group_comments(group_id,text,actor) VALUES($1,$2,$3)', [req.params.id, text, actor||null]);
    broadcast('groups');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/groups/comments/:commentId', async (req, res) => {
  try {
    await pool.query('DELETE FROM group_comments WHERE id=$1', [req.params.commentId]);
    broadcast('groups');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/groups/:id/students', async (req, res) => {
  try {
    const { studentIds } = req.body;
    const prev = await pool.query('SELECT student_ids, name, teacher FROM groups WHERE id=$1', [req.params.id]);
    const prevIds = prev.rows[0]?.student_ids || [];
    const groupName = prev.rows[0]?.name || 'a group';
    const teacherName = prev.rows[0]?.teacher || null;
    const newSet = new Set(studentIds || []);
    const removed = prevIds.filter(id => !newSet.has(id));
    const added = (studentIds || []).filter(id => !prevIds.includes(id));
    await pool.query('UPDATE groups SET student_ids=$1 WHERE id=$2', [JSON.stringify(studentIds||[]), req.params.id]);
    // Notify the group's teacher when new students are added to their group
    if (added.length && teacherName) {
      const teacherUser = await pool.query(
        `SELECT id FROM users WHERE (first_name||' '||last_name)=$1 LIMIT 1`, [teacherName]
      ).catch(()=>({rows:[]}));
      if (teacherUser.rows.length) {
        const stuRows = await pool.query(
          `SELECT first_name||' '||last_name AS name FROM students WHERE id=ANY($1)`,
          [added]
        ).catch(()=>({rows:[]}));
        const names = stuRows.rows.map(r=>r.name).join(', ');
        await createNotif(teacherUser.rows[0].id, 'new_student',
          `New student${added.length>1?'s':''} added to your group`,
          `${names} added to ${groupName}`, 'students.html');
      }
    }
    // Deactivate removed students. Balance is a single running total with no per-invoice
    // payment tracking, so there's no safe way to auto-reverse a pending Auto charge here —
    // it may already have been settled by a later payment, and reversing it would silently
    // wipe out real debt (or double-credit a charge that was already paid). Leave balance and
    // invoices untouched; staff can edit/delete a specific invoice manually if it was a mistake.
    if (removed.length) {
      const allGroups = await pool.query('SELECT student_ids FROM groups WHERE id!=$1', [req.params.id]);
      const stillEnrolled = new Set(allGroups.rows.flatMap(g => g.student_ids || []));
      for (const sid of removed) {
        if (!stillEnrolled.has(sid)) {
          await pool.query("UPDATE students SET status='Inactive' WHERE id=$1", [sid]);
        }
      }
    }
    const actorName = req.user ? req.user.first_name+' '+req.user.last_name : 'System';
    const actorRole = req.user?.title||req.user?.role;
    for (const sid of added) await logStudentHistory(sid, actorName, actorRole, 'group_added', { groupId: req.params.id, groupName: groupName });
    for (const sid of removed) await logStudentHistory(sid, actorName, actorRole, 'group_removed', { groupId: req.params.id, groupName: groupName });
    broadcast('groups');
    broadcast('students');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/groups/:id/unit', async (req, res) => {
  try {
    const { unit } = req.body;
    await pool.query('UPDATE groups SET current_unit=$1 WHERE id=$2', [unit, req.params.id]);
    broadcast('groups');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* CUSTOM LEVELS */
app.get('/api/levels', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT level FROM custom_levels ORDER BY created_at');
    res.json(rows.map(r => r.level).sort((a, b) => levelRank(a) - levelRank(b)));   // stable: unlisted levels keep creation order
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/levels', async (req, res) => {
  try {
    const { level } = req.body;
    await pool.query('INSERT INTO custom_levels(level) VALUES($1) ON CONFLICT DO NOTHING', [level]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/levels/:level', async (req, res) => {
  try {
    await pool.query('DELETE FROM custom_levels WHERE level=$1', [req.params.level]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* PRICING */
app.get('/api/pricing', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM pricing ORDER BY level');
    res.json(rows.map(r => ({ level: r.level, price: Number(r.price) })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/pricing/:level', async (req, res) => {
  try {
    const { price } = req.body;
    await pool.query(
      'INSERT INTO pricing(level,price) VALUES($1,$2) ON CONFLICT(level) DO UPDATE SET price=$2, updated_at=NOW()',
      [req.params.level, price]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* INVOICES */
app.get('/api/invoices', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM invoices ORDER BY created_at DESC');
    res.json(rows.map(i => ({
      id: i.id, number: i.number,
      studentId: i.student_id, groupId: i.group_id,
      level: i.level, month: i.month,
      desc: i.description, total: Number(i.total),
      dueDate: i.due_date, status: i.status,
      paymentType: i.payment_type,
      notes: i.notes, creator: i.creator, createdAt: i.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Single source of truth for how much one invoice currently contributes to its student's
// balance, given its (total, status, paymentType, description). Every endpoint below
// computes a "before vs after" delta from this instead of hand-rolling the rule itself —
// four separate copies of this had drifted apart, and one (the status-change endpoint)
// had the Subtract cancel/un-cancel direction backwards (cancelling a manual deduction
// deducted again instead of restoring it).
//   - Auto: a monthly auto-charge (total stored positive) — deducts unless Cancelled.
//   - Subtract: a manual balance deduction (total stored negative) — deducts unless Cancelled.
//   - An "activation" invoice (see /api/students/:id/activate) behaves like Auto even if
//     its payment_type was later edited away from 'Auto'.
//   - Everything else is a normal payment — credits the balance only while status is Paid.
function invoiceBalanceContribution(total, status, paymentType, description) {
  const t = Number(total) || 0;
  if (status === 'Cancelled') return 0;
  const isAutoCharge = paymentType === 'Auto' || (description||'').toLowerCase().startsWith('activation');
  if (isAutoCharge) return -t;
  if (paymentType === 'Subtract') return t;
  return status === 'Paid' ? t : 0;
}

app.post('/api/invoices', async (req, res) => {
  try {
    const { id, number, studentId, groupId, level, month, desc, total, dueDate, status, paymentType, notes, creator } = req.body;
    await pool.query(
      `INSERT INTO invoices(id,number,student_id,group_id,level,month,description,total,due_date,status,payment_type,notes,creator)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, number, studentId, groupId||null, level||null, month||null, desc||null,
       total||0, dueDate||null, status||'Pending', paymentType||'Cash', notes||null, creator||null]
    );
    const delta = invoiceBalanceContribution(total, status||'Pending', paymentType||'Cash', desc);
    if (studentId && delta) {
      await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, studentId]);
    }
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/invoices/:id', async (req, res) => {
  try {
    const { studentId, groupId, level, month, desc, total, dueDate, status, paymentType, notes } = req.body;
    const prevRes = await pool.query('SELECT * FROM invoices WHERE id=$1', [req.params.id]);
    const prev = prevRes.rows[0];
    await pool.query(
      `UPDATE invoices SET student_id=$1,group_id=$2,level=$3,month=$4,description=$5,
       total=$6,due_date=$7,status=$8,payment_type=$9,notes=$10 WHERE id=$11`,
      [studentId, groupId||null, level||null, month||null, desc||null,
       total||0, dueDate||null, status||'Pending', paymentType||'Cash', notes||null, req.params.id]
    );
    // Sync balance: compute what the invoice contributed before vs after, apply the delta
    if (prev && (prev.student_id || studentId)) {
      const sid = prev.student_id || studentId;
      const oldContrib = invoiceBalanceContribution(prev.total, prev.status, prev.payment_type, prev.description);
      const newContrib = invoiceBalanceContribution(total, status||'Pending', paymentType||'Cash', desc);
      const delta = newContrib - oldContrib;
      if (delta !== 0) {
        await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, sid]);
      }
    }
    if (prev?.student_id) {
      await logStudentHistory(prev.student_id, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'payment_edited', { invoiceId: req.params.id, total: Number(total)||0, description: desc||null });
    }
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/invoices/:id/status', async (req, res) => {
  try {
    const { status, paymentType } = req.body;
    const prevRes = await pool.query('SELECT * FROM invoices WHERE id=$1', [req.params.id]);
    const inv = prevRes.rows[0];
    const finalPaymentType = paymentType||'Cash';
    await pool.query('UPDATE invoices SET status=$1,payment_type=$2 WHERE id=$3', [status, finalPaymentType, req.params.id]);
    if (inv && inv.student_id) {
      const oldContrib = invoiceBalanceContribution(inv.total, inv.status, inv.payment_type, inv.description);
      const newContrib = invoiceBalanceContribution(inv.total, status, finalPaymentType, inv.description);
      const delta = newContrib - oldContrib;
      if (delta !== 0) {
        await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, inv.student_id]);
      }
    }
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/invoices/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM invoices WHERE id=$1', [req.params.id]);
    const inv = rows[0];
    if (inv && inv.student_id) {
      const delta = -invoiceBalanceContribution(inv.total, inv.status, inv.payment_type, inv.description);
      if (delta) {
        await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, inv.student_id]);
      }
    }
    if (inv?.student_id) {
      await logStudentHistory(inv.student_id, req.user ? req.user.first_name+' '+req.user.last_name : 'System', req.user?.title||req.user?.role, 'payment_deleted', { invoiceId: req.params.id, total: Number(inv.total)||0, description: inv.description||null });
    }
    await pool.query('DELETE FROM invoices WHERE id=$1', [req.params.id]);
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* SPENDINGS */
app.get('/api/spendings', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM spendings ORDER BY created_at DESC');
    res.json(rows.map(r => ({ id:r.id, amount:Number(r.amount), category:r.category, description:r.description, month:r.month, createdAt:r.created_at })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/spendings', async (req, res) => {
  try {
    const { id, amount, category, description, month } = req.body;
    await pool.query(
      'INSERT INTO spendings(id,amount,category,description,month) VALUES($1,$2,$3,$4,$5)',
      [id, Number(amount)||0, category||null, description||null, month||null]
    );
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/spendings/:id', async (req, res) => {
  try {
    const { amount, category, description, month } = req.body;
    await pool.query(
      'UPDATE spendings SET amount=$1,category=$2,description=$3,month=$4 WHERE id=$5',
      [Number(amount)||0, category||null, description||null, month||null, req.params.id]
    );
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/spendings/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM spendings WHERE id=$1', [req.params.id]);
    broadcast('finance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* SUPPORT SESSIONS — one-time lessons, one room, max 2 teachers at a time */
function toMin(t){ const [h,m]=String(t||'0:0').split(':').map(Number); return (h||0)*60+(m||0); }
function dateDayType(dateStr){ const dow=new Date(dateStr+'T00:00:00').getDay(); if([1,3,5].includes(dow))return 'odd'; if([2,4,6].includes(dow))return 'even'; return null; }
// Students may only self-book for today or up to 2 days ahead (admins booking on the
// staff side are not subject to this — see POST /api/support).
function studentMaxBookingDate(nowTz) {
  const d = new Date(nowTz); d.setDate(d.getDate() + 2);
  return d.toISOString().split('T')[0];
}

// Shared validation + insert for booking a support session — used by both the admin
// booking route (POST /api/support) and the student self-booking route
// (POST /api/student/support/book). Throws { status, message } on any rule violation.
async function createSupportSession({ id, date, time, duration, teacher, studentId, theme, bookedBy }) {
  if (!date || !time || !teacher || !studentId) throw { status: 400, message: 'Date, time, teacher and student are required.' };
  if (!theme || !theme.trim()) throw { status: 400, message: 'Theme is required.' };
  // Block past times
  const nowTz = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
  const todayISO = nowTz.toISOString().split('T')[0];
  if (date < todayISO) throw { status: 409, message: 'Cannot book sessions in the past.' };
  if (date === todayISO) {
    const [hh, mm] = time.split(':').map(Number);
    const slotMin = hh * 60 + mm;
    const nowMin = nowTz.getHours() * 60 + nowTz.getMinutes();
    if (slotMin <= nowMin) throw { status: 409, message: 'This time slot has already passed.' };
  }
  const dur = Number(duration) === 60 ? 60 : 30;
  const start = toMin(time), end = start + dur;
  // Enforce the teacher's working shift for this day type (odd/even).
  const tRes = await pool.query("SELECT support_odd_start, support_odd_end, support_even_start, support_even_end FROM users WHERE (title='Support Teacher' OR roles @> '[\"Support Teacher\"]') AND (first_name||' '||last_name)=$1 LIMIT 1", [teacher]);
  const sh = tRes.rows[0];
  if (sh) {
    const dt = dateDayType(date);
    const shiftStart = dt==='odd' ? sh.support_odd_start : dt==='even' ? sh.support_even_start : null;
    const shiftEnd   = dt==='odd' ? sh.support_odd_end   : dt==='even' ? sh.support_even_end   : null;
    if (!shiftStart) throw { status: 409, message: 'This teacher does not work on this day.' };
    if (start < toMin(shiftStart) || end > toMin(shiftEnd)) throw { status: 409, message: "Outside this teacher's working hours." };
  }
  // Block fined students
  const fineCheck = await pool.query('SELECT 1 FROM support_fines WHERE student_id=$1 AND blocked_until > NOW() LIMIT 1', [studentId]);
  if (fineCheck.rows.length) throw { status: 409, message: 'This student is currently fined and cannot book support sessions.' };

  // The availability check-then-insert below has to be atomic, or two students booking the
  // same slot within milliseconds of each other can both pass the check before either INSERT
  // lands, double-booking the teacher. pg_advisory_xact_lock serializes bookings per date —
  // a second request blocks here until the first's transaction commits (or rolls back), so
  // it always sees that INSERT before running its own check.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [date]);
    const { rows } = await client.query('SELECT * FROM support_sessions WHERE date=$1', [date]);
    const overlap = rows.filter(s => { const st=toMin(s.time), en=st+Number(s.duration||30); return start < en && st < end; });
    if (overlap.length >= 2) throw { status: 409, message: 'Both support slots are already taken at this time.' };
    if (overlap.some(s => s.teacher === teacher)) throw { status: 409, message: 'This teacher already has a session at this time.' };
    await client.query(
      'INSERT INTO support_sessions(id,date,time,duration,teacher,student_id,theme,booked_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [id, date, time, dur, teacher, studentId, theme.trim(), bookedBy === 'student' ? 'student' : 'admin']
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  broadcast('support');
}

app.get('/api/support-teachers', async (req, res) => {
  try {
    const me = req.user;
    const myName = me.first_name + ' ' + me.last_name;
    const userRoles = Array.isArray(me.roles) && me.roles.length ? me.roles : [me.title];
    const isSupport = userRoles.some(r => String(r).trim().toLowerCase() === 'support teacher');
    const adminRoles = ['CEO','Head Admin','Manager','Admin'];
    const isAdmin = userRoles.some(r => adminRoles.includes(r));
    const { rows } = await pool.query("SELECT id, first_name, last_name, support_odd_start, support_odd_end, support_even_start, support_even_end FROM users WHERE title='Support Teacher' OR roles @> '[\"Support Teacher\"]' ORDER BY first_name");
    let result = rows.map(u => ({
      id: u.id, name: u.first_name+' '+u.last_name,
      odd:  u.support_odd_start  ? { start:u.support_odd_start,  end:u.support_odd_end  } : null,
      even: u.support_even_start ? { start:u.support_even_start, end:u.support_even_end } : null,
    }));
    // Non-admin support teachers only see themselves
    if (isSupport && !isAdmin) result = result.filter(t => t.name === myName);
    res.json(result);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/support/:date', async (req, res) => {
  try {
    const me = req.user;
    const myName = me.first_name + ' ' + me.last_name;
    const userRoles = Array.isArray(me.roles) && me.roles.length ? me.roles : [me.title];
    const isSupport = userRoles.some(r => String(r).trim().toLowerCase() === 'support teacher');
    const adminRoles = ['CEO','Head Admin','Manager','Admin'];
    const isAdmin = userRoles.some(r => adminRoles.includes(r));
    const { rows } = isSupport && !isAdmin
      ? await pool.query('SELECT * FROM support_sessions WHERE date=$1 AND teacher=$2 ORDER BY time', [req.params.date, myName])
      : await pool.query('SELECT * FROM support_sessions WHERE date=$1 ORDER BY time', [req.params.date]);
    res.json(rows.map(s => ({ id:s.id, date:s.date, time:s.time, duration:s.duration, teacher:s.teacher, studentId:s.student_id, theme:s.theme, attended:s.attended, bookedBy:s.booked_by })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/support', async (req, res) => {
  try {
    // Always 'admin' here regardless of body content — this is the staff-side booking
    // route; student self-booking only ever goes through POST /api/student/support/book.
    await createSupportSession({ ...req.body, bookedBy: 'admin' });
    res.json({ ok: true });
  } catch(e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/support/:id', async (req, res) => {
  const adminRoles = ['CEO','Head Admin','Manager','Admin'];
  const userRoles = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
  if (!userRoles.some(r => adminRoles.includes(r)))
    return res.status(403).json({ error: 'Only administration can delete support sessions.' });
  try { await pool.query('DELETE FROM support_sessions WHERE id=$1', [req.params.id]); broadcast('support'); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/support-fines/:id', async (req, res) => {
  const allowedRoles = ['CEO','Head Admin','Manager'];
  const userRoles = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
  if (!userRoles.some(r => allowedRoles.includes(r)))
    return res.status(403).json({ error: 'Only CEO, Head Admin, or Manager can remove fines.' });
  try { await pool.query('DELETE FROM support_fines WHERE id=$1', [req.params.id]); broadcast('support'); res.json({ ok: true }); }
  catch(e) { res.status(500).json({ error: e.message }); }
});

// Mark attendance + optional theme for a session
app.put('/api/support/:id/attend', async (req, res) => {
  try {
    const { attended, theme } = req.body;
    // Theme is set once at booking; only overwrite it here if a real value was sent
    // (marking attendance must not wipe the theme recorded when the session was created).
    await pool.query('UPDATE support_sessions SET attended=$1, theme=COALESCE($2, theme) WHERE id=$3', [attended, theme||null, req.params.id]);
    // Fine check: if marked absent, see if student has 2+ absences this calendar month
    if (attended === false) {
      const sess = await pool.query('SELECT student_id, date FROM support_sessions WHERE id=$1', [req.params.id]);
      if (sess.rows[0]) {
        const { student_id } = sess.rows[0];
        const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0,0,0,0);
        const absences = await pool.query(
          `SELECT COUNT(*)::int n FROM support_sessions WHERE student_id=$1 AND attended=false AND date >= $2`,
          [student_id, monthStart.toISOString().split('T')[0]]
        );
        if (absences.rows[0].n >= 2) {
          const activeFine = await pool.query(
            `SELECT 1 FROM support_fines WHERE student_id=$1 AND blocked_until > NOW() LIMIT 1`,
            [student_id]
          );
          if (!activeFine.rows.length) {
            const { genId } = require('crypto'); // fallback
            const fineId = require('crypto').randomUUID();
            const blockedUntil = new Date(Date.now() + 30*24*60*60*1000);
            await pool.query('INSERT INTO support_fines(id,student_id,blocked_until) VALUES($1,$2,$3)',
              [fineId, student_id, blockedUntil.toISOString()]);
          }
        }
      }
    }
    broadcast('support');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Support dashboard: my students + today's sessions + fines
app.get('/api/support-dashboard', async (req, res) => {
  try {
    const me = req.user;
    const myName = me.first_name + ' ' + me.last_name;
    const today = new Date(new Date().toLocaleString('en-US', { timeZone:'Asia/Tashkent' })).toISOString().split('T')[0];

    const userRoles = Array.isArray(me.roles) && me.roles.length ? me.roles : [me.title];
    const isSupport = userRoles.some(r => String(r).trim().toLowerCase() === 'support teacher');

    const tzNow = new Date(new Date().toLocaleString('en-US', { timeZone:'Asia/Tashkent' }));
    const monthStart = `${tzNow.getFullYear()}-${String(tzNow.getMonth()+1).padStart(2,'0')}-01`;
    const monthEndDate = new Date(tzNow.getFullYear(), tzNow.getMonth()+1, 1);
    const monthEnd = `${monthEndDate.getFullYear()}-${String(monthEndDate.getMonth()+1).padStart(2,'0')}-01`;

    const [stuR, fineR, todayR, monthR, shiftR, historyR] = await Promise.all([
      pool.query('SELECT id, first_name, last_name FROM students WHERE archived IS NOT TRUE'),
      pool.query('SELECT id, student_id, blocked_until FROM support_fines WHERE blocked_until > NOW()'),
      isSupport
        ? pool.query(`SELECT * FROM support_sessions WHERE teacher=$1 AND date=$2 ORDER BY time`, [myName, today])
        : pool.query(`SELECT * FROM support_sessions WHERE date=$1 ORDER BY time`, [today]),
      isSupport
        ? pool.query(`SELECT teacher, duration, attended FROM support_sessions WHERE teacher=$1 AND date>=$2 AND date<$3`, [myName, monthStart, monthEnd])
        : pool.query(`SELECT teacher, duration, attended FROM support_sessions WHERE date>=$1 AND date<$2`, [monthStart, monthEnd]),
      isSupport
        ? pool.query(`SELECT support_odd_start, support_odd_end, support_even_start, support_even_end FROM users WHERE (first_name||' '||last_name)=$1 LIMIT 1`, [myName])
        : pool.query(`SELECT first_name||' '||last_name AS name, support_odd_start, support_odd_end, support_even_start, support_even_end FROM users WHERE title='Support Teacher' OR roles @> '["Support Teacher"]'`),
      !isSupport
        ? pool.query(`SELECT * FROM support_sessions ORDER BY date DESC, time DESC LIMIT 200`)
        : Promise.resolve({ rows: [] }),
    ]);

    const stuMap = new Map(stuR.rows.map(s => [s.id, s]));
    const fineMap = new Map(fineR.rows.map(f => [f.student_id, f.blocked_until]));

    const todaySessions = todayR.rows.map(s => {
      const stu = stuMap.get(s.student_id);
      return {
        id: s.id, time: s.time, duration: s.duration,
        studentId: s.student_id,
        studentName: stu ? stu.last_name + ' ' + stu.first_name : '?',
        teacher: s.teacher,
        attended: s.attended,
        theme: s.theme,
        bookedBy: s.booked_by,
      };
    });

    const history = historyR.rows.map(s => {
      const stu = stuMap.get(s.student_id);
      return {
        id: s.id, date: s.date, time: s.time, duration: s.duration,
        teacher: s.teacher,
        studentId: s.student_id,
        studentName: stu ? stu.last_name + ' ' + stu.first_name : '?',
        attended: s.attended,
        theme: s.theme,
        bookedBy: s.booked_by,
      };
    });

    // Helper: minutes → session units (30 min = 1, 60 min = 2)
    const toUnits = dur => Math.round((parseInt(dur)||30) / 30);

    // Helper: working minutes per day from shift row
    const shiftMins = (sh, isOdd) => {
      const s = isOdd ? sh.support_odd_start : sh.support_even_start;
      const e = isOdd ? sh.support_odd_end   : sh.support_even_end;
      if (!s || !e) return 0;
      const [sh1,sm1] = s.split(':').map(Number); const [eh,em] = e.split(':').map(Number);
      return Math.max(0, (eh*60+em) - (sh1*60+sm1));
    };

    // Count working days in current month up to today, compute capacity
    const countWorkingDays = (sh) => {
      let odd=0, even=0;
      const y=tzNow.getFullYear(), m=tzNow.getMonth();
      const days = tzNow.getDate();
      for (let d=1; d<=days; d++) {
        const dt = new Date(y, m, d);
        const dayNum = Math.ceil(d/1);
        if (d%2===1) odd++; else even++;
      }
      return { odd, even };
    };

    let stats = {};
    if (isSupport) {
      const sh = shiftR.rows[0] || {};
      const { odd, even } = countWorkingDays(sh);
      const capacityMins = odd * shiftMins(sh, true) + even * shiftMins(sh, false);
      const capacitySessions = Math.floor(capacityMins / 30);

      const monthSessions = monthR.rows;
      const taught = monthSessions.reduce((sum, s) => sum + toUnits(s.duration), 0);
      const absences = monthSessions.filter(s => s.attended === false).length;

      stats = {
        todayCount: todayR.rows.length,
        absencesMonth: absences,
        capacityMonth: capacitySessions,
        taughtMonth: taught,
      };
    } else {
      // Admin/CEO/Manager view
      const monthSessions = monthR.rows;
      const totalLessons = monthSessions.length;
      const heldLessons = monthSessions.filter(s => s.attended === true).length;
      const finedStudents = fineR.rows.map(f => {
        const stu = stuMap.get(f.student_id);
        return {
          id: f.id,
          name: stu ? stu.last_name+' '+stu.first_name : '?',
          studentId: f.student_id,
          blockedUntil: f.blocked_until,
        };
      });

      // Per-teacher breakdown
      const teacherMap = new Map();
      monthSessions.forEach(s => {
        if (!teacherMap.has(s.teacher)) teacherMap.set(s.teacher, { total:0, held:0 });
        const t = teacherMap.get(s.teacher);
        t.total += toUnits(s.duration);
        if (s.attended === true) t.held += toUnits(s.duration);
      });
      const teacherStats = Array.from(teacherMap.entries()).map(([name, v]) => ({ name, ...v }))
        .sort((a,b) => b.total - a.total);

      stats = {
        todayCount: todayR.rows.length,
        totalLessonsMonth: monthSessions.reduce((s,x) => s + toUnits(x.duration), 0),
        heldLessonsMonth: monthSessions.filter(x=>x.attended===true).reduce((s,x) => s + toUnits(x.duration), 0),
        finedStudents,
        teacherStats,
      };
    }

    res.json({ todaySessions, history, isAdmin: !isSupport, stats });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* ATTENDANCE */
// Batch: all attendance for a date across every group (one round-trip for the dashboard).
app.get('/api/attendance/day/:date', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT group_id, student_id, status FROM attendance WHERE date=$1',
      [req.params.date]
    );
    res.json(rows.map(r => ({ groupId: r.group_id, studentId: r.student_id, status: r.status })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/students/:id/history', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM student_history WHERE student_id=$1 ORDER BY created_at DESC LIMIT 200`,
      [req.params.id]
    );
    res.json(rows.map(r => ({
      id: r.id, action: r.action, actor: r.actor, actorRole: r.actor_role,
      details: r.details || {}, createdAt: r.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/students/:id/attendance', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT a.date, a.status, a.group_id, g.name AS group_name
       FROM attendance a
       LEFT JOIN groups g ON g.id = a.group_id
       WHERE a.student_id = $1
       ORDER BY a.date DESC
       LIMIT 120`,
      [req.params.id]
    );
    res.json(rows.map(r => ({ date: r.date, status: r.status, groupId: r.group_id, groupName: r.group_name })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════
   VOCABULARY TEST
   - vocab_units: admin-managed word banks per theme ("unit"). Each word carries all 3
     languages (en/ru/uz, each with optional alternate accepted answers).
   - vocab_access: a single-use code an admin/teacher grants a student, covering one or
     more units and a chosen language pair (RU-ENG or ENG-UZ). The student enters the
     code on the standalone public test page (not linked in app nav yet).
   - vocab_attempts: completed results, for admin review.
══════════════════════════════════════ */
function genVocabId(prefix) { return prefix + '_' + Date.now().toString(36) + crypto.randomBytes(8).toString('hex'); }
function genVocabCode() { return String(crypto.randomInt(100000, 1000000)); } // 6 digits

// A code an admin/teacher grants but the student never opens (question_set still null,
// i.e. the test was never actually started) is revoked 2 minutes after it was created —
// once the test has started, this no longer applies, so an in-progress attempt is never
// cut off mid-test. Returns true (and burns the code) if it just expired.
const VOCAB_CODE_IDLE_MS = 2 * 60 * 1000;
async function expireUnstartedVocabAccess(row) {
  if (row.used || row.question_set) return false;
  const ageMs = Date.now() - new Date(row.created_at).getTime();
  if (ageMs < VOCAB_CODE_IDLE_MS) return false;
  await pool.query('UPDATE vocab_access SET used=TRUE, used_at=NOW() WHERE id=$1', [row.id]);
  return true;
}

// Returns the ban's blocked_until (Date) if the student is currently locked out of
// starting a graded vocab test, else null.
async function currentVocabBan(studentId) {
  const { rows } = await pool.query('SELECT blocked_until FROM vocab_bans WHERE student_id=$1 AND blocked_until > NOW() ORDER BY blocked_until DESC LIMIT 1', [studentId]);
  return rows[0] ? new Date(rows[0].blocked_until) : null;
}

/* ═══════════════════════ POINTS / LEADERBOARD (CEFR groups only) ═══════════════════════
   Only one thing earns points: passing a graded (admin-code) vocab test, +200. Only
   students in a 'CEFR' level group earn points — other levels aren't part of this system. */
const POINTS = { VOCAB_PASS: 200 };

async function studentIsCefr(studentId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM groups WHERE student_ids @> to_jsonb($1::text) AND level='CEFR' LIMIT 1`,
    [studentId]
  );
  return rows.length > 0;
}

// Idempotent award: (student_id, type, ref_id) is unique, so re-running the same event
// never double-awards. `at` dates the ledger entry to when the event actually happened
// (e.g. the test's completed_at) rather than when it was recorded — matters for the
// backfill, which processes months of history in one pass and must not stamp it all
// with "now".
async function awardPoints(studentId, type, points, refId, at) {
  await pool.query(
    `INSERT INTO student_points(student_id, type, points, ref_id, created_at) VALUES($1,$2,$3,$4,COALESCE($5,NOW()))
     ON CONFLICT(student_id, type, ref_id) DO NOTHING`,
    [studentId, type, points, refId, at || null]
  );
}

// Pass rule: a max number of wrong answers, scaled to how many questions were actually
// asked (post-sampling), not the unit's raw word count. Single source of truth — the
// group page's Vocabulary tab reads the stored `passed` value rather than recomputing.
function maxMistakesAllowed(total) {
  if (total <= 6) return 0;
  if (total <= 12) return 2;
  if (total <= 20) return 3;
  if (total <= 50) return 4;
  return 5;
}
function vocabPassed(score, total) { return total > 0 && (total - score) <= maxMistakesAllowed(total); }

// Shared by the admin-graded test flow (/api/public/vocab/test/*) and the student
// self-practice flow (/api/student/vocab/practice/*) — builds a shuffled, mixed-direction
// question set (with correct answers embedded) from a pool of trilingual words.
// English phrases (multi-word answers) from the student's level that are NOT in the given
// units — used as the wrong options for phrase questions, so a phrase is never offered next
// to single words and the wrong answers come from other lessons.
async function otherUnitPhrases(level, excludeUnitIds) {
  if (!level) return [];
  const { rows } = await pool.query('SELECT id, words FROM vocab_units WHERE level=$1', [level]);
  const out = new Set();
  for (const u of rows) {
    if ((excludeUnitIds || []).includes(u.id)) continue;
    for (const w of (u.words || [])) { const en = String(w.en || '').trim(); if (en.includes(' ')) out.add(en); }
  }
  return [...out];
}

function buildQuestionSet(allWords, languagePair, otherPhrases = []) {
  const backKey = languagePair === 'ENG-UZ' ? 'uz' : 'ru';
  const backAltKey = languagePair === 'ENG-UZ' ? 'uzAlt' : 'ruAlt';
  const allEnglish = [...new Set(allWords.map(w => w.en))];
  // Sample size: 20 or fewer words -> ask all of them. More than 50 -> cap at 80% of
  // 50 (= 40), even if the unit has far more words. In between, 80% of the actual count.
  const n = allWords.length;
  const sampleSize = n <= 20 ? n : (n > 50 ? 40 : Math.ceil(n * 0.8));
  const shuffledWords = [...allWords];
  for (let i = shuffledWords.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffledWords[i], shuffledWords[j]] = [shuffledWords[j], shuffledWords[i]];
  }
  const words = shuffledWords.slice(0, sampleSize);
  const questionSet = words.map(w => {
    const isPhrase = w.en.trim().includes(' ');
    let options = null;
    if (isPhrase) {
      // Multiple choice for multi-word answers — typing a whole phrase is slow.
      const accepted = new Set([w.en, ...(w.enAlt || [])].map(x => x.toLowerCase()));
      const shuffle = arr => { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; };
      // Wrong options: phrases from other units first; only if there aren't enough, top up
      // from phrases and then words of the units being tested.
      const own = allEnglish.filter(e => !accepted.has(e.toLowerCase()));
      const distractors = shuffle(otherPhrases.filter(e => !accepted.has(e.toLowerCase())));
      for (const e of shuffle(own.filter(e => e.includes(' '))).concat(shuffle(own.filter(e => !e.includes(' '))))) {
        if (distractors.length >= 3) break;
        if (!distractors.includes(e)) distractors.push(e);
      }
      options = [w.en, ...distractors.slice(0, 3)];
      for (let i = options.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [options[i], options[j]] = [options[j], options[i]];
      }
    }
    return { prompt: w[backKey], promptAlt: w[backAltKey] || [], en: w.en, enAlt: w.enAlt || [], options };
  });
  // shuffle order
  for (let i = questionSet.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [questionSet[i], questionSet[j]] = [questionSet[j], questionSet[i]];
  }
  return questionSet;
}

// Scores a submitted answer set against a stored question set. Returns { score, total, passed, details }.
function scoreQuestionSet(questionSet, submittedAnswers) {
  const norm = s => String(s || '').trim().toLowerCase();
  const givenByQid = new Map((Array.isArray(submittedAnswers) ? submittedAnswers : []).map(a => [a.qid, a.given]));
  let score = 0;
  const details = questionSet.map((q, qid) => {
    const accepted = [q.en, ...(q.enAlt || [])].map(norm);
    const given = givenByQid.get(qid);
    const correct = accepted.includes(norm(given));
    if (correct) score++;
    return { qid, prompt: q.prompt, given: given || '', expected: q.en, correct };
  });
  const total = questionSet.length;
  return { score, total, passed: vocabPassed(score, total), details };
}

function cleanWordField(v) {
  return String(v || '').trim().slice(0, 150);
}
function cleanWordAlts(v) {
  return Array.isArray(v) ? v.map(s => String(s).trim().slice(0, 150)).filter(Boolean) : [];
}
function cleanWords(words) {
  return Array.isArray(words) ? words
    .map(w => ({
      en: cleanWordField(w.en), enAlt: cleanWordAlts(w.enAlt),
      ru: cleanWordField(w.ru), ruAlt: cleanWordAlts(w.ruAlt),
      uz: cleanWordField(w.uz), uzAlt: cleanWordAlts(w.uzAlt),
    }))
    .filter(w => w.en && w.ru && w.uz) : [];
}

app.get('/api/vocab/units', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM vocab_units ORDER BY created_at DESC');
    res.json(rows.map(u => ({
      id: u.id, name: u.name, level: u.level,
      words: u.words || [], wordCount: (u.words || []).length, createdAt: u.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/vocab/units', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 120);
    const level = String(req.body.level || '').trim().slice(0, 40);
    const words = cleanWords(req.body.words);
    if (!name) return res.status(400).json({ error: 'Unit name is required.' });
    if (!level) return res.status(400).json({ error: 'Level is required.' });
    if (!words.length) return res.status(400).json({ error: 'At least one word (with English, Russian and Uzbek) is required.' });
    const id = genVocabId('vunit');
    await pool.query(
      `INSERT INTO vocab_units(id, name, level, words) VALUES($1,$2,$3,$4)`,
      [id, name, level, JSON.stringify(words)]
    );
    broadcast('vocab');
    res.json({ ok: true, id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/vocab/units/:id', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 120);
    const level = String(req.body.level || '').trim().slice(0, 40);
    const words = cleanWords(req.body.words);
    if (!name) return res.status(400).json({ error: 'Unit name is required.' });
    if (!level) return res.status(400).json({ error: 'Level is required.' });
    if (!words.length) return res.status(400).json({ error: 'At least one word (with English, Russian and Uzbek) is required.' });
    const { rowCount } = await pool.query(
      `UPDATE vocab_units SET name=$1, level=$2, words=$3 WHERE id=$4`,
      [name, level, JSON.stringify(words), req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Unit not found.' });
    broadcast('vocab');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/vocab/units/:id', async (req, res) => {
  try {
    // Pending (unused) access grants that reference only this unit become unusable — drop them.
    // Grants that also include other units keep those units, just lose this one.
    await pool.query(
      `DELETE FROM vocab_access WHERE used IS NOT TRUE AND unit_ids @> to_jsonb($1::text) AND jsonb_array_length(unit_ids) = 1`,
      [req.params.id]
    );
    await pool.query(
      `UPDATE vocab_access SET unit_ids = unit_ids - $1 WHERE used IS NOT TRUE AND unit_ids @> to_jsonb($1::text)`,
      [req.params.id]
    );
    await pool.query('DELETE FROM vocab_units WHERE id=$1', [req.params.id]);
    broadcast('vocab');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/vocab/access', async (req, res) => {
  try {
    const [accessR, unitsR] = await Promise.all([
      pool.query(`
        SELECT a.*, s.first_name AS s_first, s.last_name AS s_last
        FROM vocab_access a
        LEFT JOIN students s ON s.id = a.student_id
        ORDER BY a.created_at DESC LIMIT 300
      `),
      pool.query('SELECT id, name FROM vocab_units'),
    ]);
    const unitNames = new Map(unitsR.rows.map(u => [u.id, u.name]));
    res.json(accessR.rows.map(a => ({
      id: a.id, code: a.code, studentId: a.student_id,
      studentName: a.s_first ? `${a.s_last} ${a.s_first}` : '(deleted student)',
      unitIds: a.unit_ids || [],
      unitNames: (a.unit_ids || []).map(id => unitNames.get(id) || '(deleted unit)'),
      languagePair: a.language_pair,
      grantedBy: a.granted_by, used: a.used, usedAt: a.used_at, createdAt: a.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/vocab/access', async (req, res) => {
  try {
    const { studentId } = req.body;
    const unitIds = Array.isArray(req.body.unitIds) ? [...new Set(req.body.unitIds.filter(Boolean))] : [];
    if (!studentId || !unitIds.length) return res.status(400).json({ error: 'studentId and at least one unit are required.' });
    const [stu, units, groupR] = await Promise.all([
      pool.query('SELECT id FROM students WHERE id=$1', [studentId]),
      pool.query('SELECT id, level FROM vocab_units WHERE id = ANY($1::text[])', [unitIds]),
      // The group's instruction language decides the pair: a UZ-medium group tests
      // ENG-UZ, an RU-medium group tests RU-ENG. Ungrouped/unknown students default RU-ENG.
      // The group's level restricts which units may be picked at all.
      pool.query(`SELECT lang, level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [studentId]),
    ]);
    if (!stu.rows[0]) return res.status(404).json({ error: 'Student not found.' });
    if (units.rows.length !== unitIds.length) return res.status(404).json({ error: 'One or more units were not found.' });
    const studentLevel = groupR.rows[0]?.level || null;
    if (studentLevel && units.rows.some(u => u.level !== studentLevel)) {
      return res.status(400).json({ error: `This student's group is ${studentLevel} — pick units at that level.` });
    }
    const languagePair = groupR.rows[0]?.lang === 'UZ' ? 'ENG-UZ' : 'RU-ENG';
    const id = genVocabId('vacc');
    let code;
    for (let i = 0; i < 10; i++) {
      code = genVocabCode();
      const clash = await pool.query('SELECT 1 FROM vocab_access WHERE code=$1', [code]);
      if (!clash.rows[0]) break;
    }
    const actor = req.user ? `${req.user.last_name} ${req.user.first_name}` : 'Someone';
    await pool.query(
      `INSERT INTO vocab_access(id, code, student_id, unit_ids, language_pair, granted_by) VALUES($1,$2,$3,$4,$5,$6)`,
      [id, code, studentId, JSON.stringify(unitIds), languagePair, actor]
    );
    broadcast('vocab');
    res.json({ ok: true, id, code, languagePair });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/vocab/access/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM vocab_access WHERE id=$1 AND used IS NOT TRUE', [req.params.id]);
    broadcast('vocab');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/vocab/attempts', async (req, res) => {
  try {
    const [attemptsR, unitsR] = await Promise.all([
      pool.query(`
        SELECT t.*, s.first_name AS s_first, s.last_name AS s_last
        FROM vocab_attempts t
        LEFT JOIN students s ON s.id = t.student_id
        ORDER BY t.completed_at DESC
      `),
      pool.query('SELECT id, name FROM vocab_units'),
    ]);
    const unitNames = new Map(unitsR.rows.map(u => [u.id, u.name]));
    res.json(attemptsR.rows.map(t => ({
      id: t.id, studentId: t.student_id,
      studentName: t.s_first ? `${t.s_last} ${t.s_first}` : '(deleted student)',
      unitIds: t.unit_ids || [],
      unitNames: (t.unit_ids || []).map(id => unitNames.get(id) || '(deleted unit)'),
      // Older attempts recorded before the `passed` column existed: fall back to computing it.
      score: t.score, total: t.total, passed: t.passed !== null ? t.passed : vocabPassed(t.score, t.total),
      terminatedReason: t.terminated_reason || null,
      completedAt: t.completed_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// One student's graded vocab test history, for the Vocab tab on their profile —
// same shape as GET /api/vocab/attempts above, just pre-filtered server-side instead of
// making the profile page fetch every student's attempts and filter client-side.
app.get('/api/students/:id/vocab', async (req, res) => {
  try {
    const [attemptsR, unitsR] = await Promise.all([
      pool.query(`SELECT * FROM vocab_attempts WHERE student_id=$1 ORDER BY completed_at DESC LIMIT 200`, [req.params.id]),
      pool.query('SELECT id, name FROM vocab_units'),
    ]);
    const unitNames = new Map(unitsR.rows.map(u => [u.id, u.name]));
    res.json(attemptsR.rows.map(t => ({
      id: t.id,
      unitIds: t.unit_ids || [],
      unitNames: (t.unit_ids || []).map(id => unitNames.get(id) || '(deleted unit)'),
      score: t.score, total: t.total, passed: t.passed !== null ? t.passed : vocabPassed(t.score, t.total),
      terminatedReason: t.terminated_reason || null,
      completedAt: t.completed_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════
   STUDENT PORTAL — registration codes (admin side)
   Same one-time-code pattern as vocab_access: an admin picks an existing student and
   generates a random code; the student redeems it on student-register.html to set up
   their own phone+password login (see student_logins / student_portal_codes tables).
══════════════════════════════════════ */
// An unredeemed portal code expires 12 hours after it was granted.
const PORTAL_CODE_IDLE_MS = 12 * 60 * 60 * 1000;
function genStudentCode() {
  // 8 chars, uppercase letters+digits, no ambiguous 0/O/1/I — easy to read out loud.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
  return code;
}

app.get('/api/student-codes', async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT c.*, s.first_name AS s_first, s.last_name AS s_last
      FROM student_portal_codes c
      LEFT JOIN students s ON s.id = c.student_id
      ORDER BY c.created_at DESC LIMIT 300
    `);
    res.json(rows.map(c => ({
      id: c.id, code: c.code, studentId: c.student_id,
      studentName: c.s_first ? `${c.s_last} ${c.s_first}` : '(deleted student)',
      grantedBy: c.granted_by, used: c.used, usedAt: c.used_at, createdAt: c.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/student-codes', async (req, res) => {
  try {
    const { studentId } = req.body;
    if (!studentId) return res.status(400).json({ error: 'studentId is required.' });
    const stu = await pool.query('SELECT id FROM students WHERE id=$1', [studentId]);
    if (!stu.rows[0]) return res.status(404).json({ error: 'Student not found.' });
    // Retire this student's older, never-redeemed codes. Otherwise both stay valid, and
    // redeeming the older one later — an old code found lying around, a re-issue nobody
    // revoked — would silently overwrite whatever login the student is using now (see
    // ON CONFLICT (student_id) DO UPDATE in /api/public/student/redeem below).
    await pool.query('DELETE FROM student_portal_codes WHERE student_id=$1 AND used IS NOT TRUE', [studentId]);
    const id = genVocabId('spc');
    let code;
    for (let i = 0; i < 10; i++) {
      code = genStudentCode();
      const clash = await pool.query('SELECT 1 FROM student_portal_codes WHERE code=$1', [code]);
      if (!clash.rows[0]) break;
    }
    const actor = req.user ? `${req.user.last_name} ${req.user.first_name}` : 'Someone';
    await pool.query(
      `INSERT INTO student_portal_codes(id, code, student_id, granted_by) VALUES($1,$2,$3,$4)`,
      [id, code, studentId, actor]
    );
    res.json({ ok: true, id, code });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/student-codes/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM student_portal_codes WHERE id=$1 AND used IS NOT TRUE', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* ══════════════════════════════════════
   STUDENT PORTAL — public (unauthenticated) registration + login
══════════════════════════════════════ */
app.post('/api/public/student/redeem', async (req, res) => {
  try {
    const code = String(req.body.code || '').trim().toUpperCase();
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!code || !username || !password) return res.status(400).json({ error: 'Code, username and password are required.' });
    if (!/^[a-z0-9_.]{3,24}$/.test(username)) return res.status(400).json({ error: 'Username must be 3-24 characters: letters, numbers, "_" or "." only.' });
    if (username === 'test') return res.status(400).json({ error: 'That username is reserved — pick another.' });
    if (password.length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters.' });
    const rlKey = `redeem:${req.ip}`;
    if (rateLimited(rlKey)) return res.status(429).json({ error: 'Too many attempts — try again in 15 minutes.' });
    const { rows } = await pool.query('SELECT * FROM student_portal_codes WHERE code=$1', [code]);
    const row = rows[0];
    if (!row) { recordFailure(rlKey); return res.status(404).json({ error: 'Invalid code.' }); }
    if (row.used) return res.status(410).json({ error: 'This code has already been used. Ask your admin for a new one.' });
    if (Date.now() - new Date(row.created_at).getTime() > PORTAL_CODE_IDLE_MS) {
      await pool.query('UPDATE student_portal_codes SET used=TRUE, used_at=NOW() WHERE id=$1', [row.id]);
      return res.status(410).json({ error: 'This code expired after 12 hours unused. Ask your admin for a new one.' });
    }
    const stu = await pool.query(`SELECT s.id, s.first_name, s.last_name, s.is_test, ${IN_GROUP_SQL} AS in_group FROM students s WHERE s.id=$1`, [row.student_id]);
    if (!stu.rows[0]) return res.status(404).json({ error: 'The student record for this code no longer exists.' });
    if (!stu.rows[0].in_group && !stu.rows[0].is_test) return res.status(403).json({ error: NO_GROUP_MSG });
    const taken = await pool.query('SELECT 1 FROM student_logins WHERE username=$1 AND student_id<>$2', [username, row.student_id]);
    if (taken.rows.length) return res.status(409).json({ error: 'That username is already taken — pick another.' });
    const passwordHash = await bcrypt.hash(password, 10);
    await pool.query(
      `INSERT INTO student_logins(student_id, username, password, token_valid_from) VALUES($1,$2,$3,NOW())
       ON CONFLICT (student_id) DO UPDATE SET username=$2, password=$3, token_valid_from=NOW()`,
      [row.student_id, username, passwordHash]
    );
    await pool.query('UPDATE student_portal_codes SET used=TRUE, used_at=NOW() WHERE id=$1', [row.id]);
    clearFailures(rlKey);
    res.json({ ok: true, token: signStudentToken(row.student_id), name: `${stu.rows[0].first_name} ${stu.rows[0].last_name}` });
  } catch(e) {
    if (e && e.code === '23505') return res.status(409).json({ error: 'That username is already taken — pick another.' });
    res.status(500).json({ error: e.message });
  }
});

// Provisions (or reuses) the single hidden test student account. Marked is_test=TRUE so
// it's filtered out of every admin roster/dashboard/statistics query — it must never
// look like a real enrolled student.
async function ensureHiddenTestStudent() {
  const id = 'dev_test_student';
  await pool.query(
    `INSERT INTO students(id, first_name, last_name, phone, level, status, balance, is_test)
     VALUES($1,'Test','Student','90 000 00 00','Elementary','Active',0,TRUE)
     ON CONFLICT (id) DO UPDATE SET first_name='Test', last_name='Student', is_test=TRUE`,
    [id]
  );
  return id;
}

app.post('/api/public/student/login', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const rlKey = `login:${req.ip}:${username}`;
    if (rateLimited(rlKey)) return res.status(429).json({ error: 'Too many attempts — try again in 15 minutes.' });
    const { rows } = await pool.query(
      `SELECT l.student_id, l.password, s.first_name, s.last_name, s.is_test, ${IN_GROUP_SQL} AS in_group FROM student_logins l
       JOIN students s ON s.id = l.student_id
       WHERE l.username=$1`,
      [username]
    );
    const r = rows[0];
    if (!r || !(await studentPasswordMatches(password, r.password, r.student_id))) {
      recordFailure(rlKey);
      return res.status(401).json({ error: 'Invalid username or password.' });
    }
    clearFailures(rlKey);
    if (!r.in_group && !r.is_test) return res.status(403).json({ error: NO_GROUP_MSG });
    res.json({ ok: true, token: signStudentToken(r.student_id), name: `${r.first_name} ${r.last_name}` });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Dev-only shortcut: skips the code/username/password flow entirely and logs straight
// into a reusable throwaway student record. Gated on the request host being localhost —
// refuses on any real domain, so this can never be used against the live site even
// though it shares the same database as production.
app.post('/api/public/student/dev-login', async (req, res) => {
  try {
    const host = String(req.hostname || '');
    if (host !== 'localhost' && host !== '127.0.0.1') {
      return res.status(403).json({ error: 'Dev login is only available on localhost.' });
    }
    const id = await ensureHiddenTestStudent();
    res.json({ ok: true, token: signStudentToken(id), name: 'Test Student' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

require('./party')(app, pool); // New Year party: RSVP + Quiz/Mafia games

/* ══════════════════════════════════════
   STUDENT PORTAL — authenticated student-facing routes
   Everything below reads/writes only req.student.id (set by the studentAuthMiddleware
   above) — a student can never pass a studentId to act on someone else's data.
══════════════════════════════════════ */
app.get('/api/student/me', async (req, res) => {
  try {
    const s = req.student;
    const [enr, groupsR, attR] = await Promise.all([
      pool.query('SELECT 1 FROM groups WHERE student_ids @> $1::jsonb LIMIT 1', [JSON.stringify([s.id])]),
      pool.query(`SELECT * FROM groups WHERE student_ids @> $1::jsonb ORDER BY created_at DESC`, [JSON.stringify([s.id])]),
      pool.query(
        `SELECT a.date, a.status, a.group_id, g.name AS group_name FROM attendance a
         LEFT JOIN groups g ON g.id = a.group_id WHERE a.student_id=$1 ORDER BY a.date DESC LIMIT 120`,
        [s.id]
      ),
    ]);
    res.json({
      id: s.id, firstName: s.first_name, lastName: s.last_name,
      phone: s.phone, phoneParent: s.phone_parent, phoneMother: s.phone_mother, phoneOther: s.phone_other,
      level: s.level, status: enr.rows.length ? (s.status === 'Frozen' ? 'Frozen' : 'Active') : 'Inactive',
      balance: Number(s.balance || 0), exam: s.exam, examDate: s.exam_date,
      school: s.school, grade: s.grade, address: s.address, photoData: s.photo_data || null,
      groups: groupsR.rows.map(g => ({
        id: g.id, name: g.name, teacher: g.teacher, room: g.room, level: g.level,
        schedType: g.sched_type, time: g.time, duration: g.duration, startDate: g.start_date,
        currentUnit: g.current_unit,
      })),
      attendance: attR.rows.map(r => ({ date: r.date, status: r.status, groupId: r.group_id, groupName: r.group_name })),
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/student/account/change-password', async (req, res) => {
  try {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Current and new password are required.' });
    if (newPassword.length < 4) return res.status(400).json({ error: 'New password must be at least 4 characters.' });
    const { rows } = await pool.query('SELECT password FROM student_logins WHERE student_id=$1', [req.student.id]);
    if (!rows[0] || !(await studentPasswordMatches(currentPassword, rows[0].password, req.student.id))) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    // Invalidates every token issued before now, on every device — a real password change
    // (as opposed to just this browser's "Sign Out") ends every other session too.
    await pool.query('UPDATE student_logins SET password=$1, token_valid_from=NOW() WHERE student_id=$2', [passwordHash, req.student.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Self-service profile picture — stored as a data URL (see the photo_data column comment
// for why). The client resizes/compresses to a small square JPEG before sending, but the
// size cap here is the real guard: ~700KB of base64 text is a generous ceiling for a
// photo that's already been through canvas compression, and keeps one abusive request
// from bloating the students table or the (now 2mb) JSON body limit meant for this route.
app.post('/api/student/account/photo', async (req, res) => {
  try {
    const photoData = String(req.body.photoData || '');
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/.test(photoData)) {
      return res.status(400).json({ error: 'Invalid image data.' });
    }
    if (photoData.length > 700_000) return res.status(413).json({ error: 'Image is too large.' });
    await pool.query('UPDATE students SET photo_data=$1 WHERE id=$2', [photoData, req.student.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/student/account/photo', async (req, res) => {
  try {
    await pool.query('UPDATE students SET photo_data=NULL WHERE id=$1', [req.student.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Same odd/even/daily/custom → day-of-week mapping as the groups dashboard's lesson
// counter, just standalone here (that one is defined inline inside its own route).
function studentGroupLessonDays(schedType, customDays) {
  if (schedType === 'odd')   return [1, 3, 5];
  if (schedType === 'even')  return [2, 4, 6];
  if (schedType === 'daily') return [1, 2, 3, 4, 5];
  if (schedType === 'custom' && customDays?.length) {
    const map = { Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6, Sun:0 };
    return customDays.map(d => map[d]).filter(d => d !== undefined);
  }
  return [1, 3, 5];
}
// Next occurrence of a group's lesson time, strictly after `now` (Tashkent-local Date).
function nextClassOccurrence(group, now) {
  const days = studentGroupLessonDays(group.sched_type, group.custom_days);
  if (!days.length || !group.time) return null;
  const [hh, mm] = String(group.time).split(':').map(Number);
  for (let i = 0; i < 14; i++) {
    const d = new Date(now); d.setDate(d.getDate() + i); d.setHours(hh || 0, mm || 0, 0, 0);
    if (days.includes(d.getDay()) && d > now) return d;
  }
  return null;
}
// Consecutive-day vocab practice streak ending today or yesterday (a day not yet
// practiced today doesn't break the streak until the day is over).
async function computeStreak(studentId, nowTz) {
  const { rows } = await pool.query(
    `SELECT DISTINCT to_char((completed_at AT TIME ZONE 'Asia/Tashkent')::date, 'YYYY-MM-DD') AS d
     FROM vocab_practice_attempts WHERE student_id=$1`,
    [studentId]
  );
  const daySet = new Set(rows.map(r => r.d));
  const isoOf = d => d.toISOString().split('T')[0];
  let cursor = new Date(nowTz);
  if (!daySet.has(isoOf(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
    if (!daySet.has(isoOf(cursor))) return 0;
  }
  let streak = 0;
  while (daySet.has(isoOf(cursor))) { streak++; cursor.setDate(cursor.getDate() - 1); }
  return streak;
}

// Home screen extras: learning streak + "what's next" (next class, next booked support
// session, any vocabulary test an admin has granted but the student hasn't taken yet).
app.get('/api/student/home', async (req, res) => {
  try {
    const studentId = req.student.id;
    const nowTz = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
    const todayISO = nowTz.toISOString().split('T')[0];
    const monthStart = `${nowTz.getFullYear()}-${String(nowTz.getMonth()+1).padStart(2,'0')}-01`;

    const [groupsR, supportR, pendingR, streak, practiceStatsR, examStatsR, attendanceR, attendanceRecordsR] = await Promise.all([
      pool.query(`SELECT name, teacher, room, time, sched_type, custom_days FROM groups WHERE student_ids @> $1::jsonb`, [JSON.stringify([studentId])]),
      pool.query(
        `SELECT to_char(date,'YYYY-MM-DD') AS date, time, teacher FROM support_sessions
         WHERE student_id=$1 AND date >= $2 ORDER BY date, time LIMIT 1`,
        [studentId, todayISO]
      ),
      pool.query(
        `SELECT a.unit_ids FROM vocab_access a WHERE a.student_id=$1 AND a.used IS NOT TRUE ORDER BY a.created_at DESC LIMIT 1`,
        [studentId]
      ),
      computeStreak(studentId, nowTz),
      // Practice pass rate — the student's own free-practice attempts (vocab_practice_attempts).
      pool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE passed)::int passed FROM vocab_practice_attempts WHERE student_id=$1`, [studentId]),
      // Unit test exam pass rate — formal, admin-graded tests (vocab_attempts, via a one-time code).
      pool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE passed)::int passed FROM vocab_attempts WHERE student_id=$1`, [studentId]),
      // This month's attendance — counted the same way class attendance is recorded
      // per-lesson (attendance table), not the separate one-on-one support_sessions.
      pool.query(
        `SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE status='present')::int present
         FROM attendance WHERE student_id=$1 AND date >= $2 AND date <= $3`,
        [studentId, monthStart, todayISO]
      ),
      // Individual lesson-by-lesson marks this month, for the same present/absent chip
      // style used on the group's own attendance grid (see student-portal.html).
      pool.query(
        `SELECT to_char(date,'YYYY-MM-DD') AS date, status FROM attendance
         WHERE student_id=$1 AND date >= $2 AND date <= $3 ORDER BY date ASC`,
        [studentId, monthStart, todayISO]
      ),
    ]);

    let nextClass = null;
    for (const g of groupsR.rows) {
      const occ = nextClassOccurrence(g, nowTz);
      if (occ && (!nextClass || occ < nextClass.at)) {
        nextClass = { at: occ, groupName: g.name, teacher: g.teacher, room: g.room };
      }
    }

    let pendingTest = null;
    if (pendingR.rows[0]) {
      const unitIds = pendingR.rows[0].unit_ids || [];
      const unitsR = await pool.query('SELECT name FROM vocab_units WHERE id = ANY($1::text[])', [unitIds]);
      pendingTest = { unitNames: unitsR.rows.map(u => u.name) };
    }

    const levelR = await pool.query(`SELECT level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [studentId]);
    const level = levelR.rows[0]?.level || null;

    res.json({
      streak,
      nextClass: nextClass ? { date: nextClass.at.toISOString().split('T')[0], time: String(nextClass.at.getHours()).padStart(2,'0')+':'+String(nextClass.at.getMinutes()).padStart(2,'0'), groupName: nextClass.groupName, teacher: nextClass.teacher, room: nextClass.room } : null,
      nextSupport: supportR.rows[0] || null,
      pendingTest,
      isCefr: level === 'CEFR',
      vocabStats: {
        practice: practiceStatsR.rows[0],
        exams: examStatsR.rows[0],
      },
      attendance: attendanceR.rows[0],
      attendanceRecords: attendanceRecordsR.rows,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Group leaderboard: CEFR groups rank by the points system (see POINTS above);
// every other group keeps the original combined vocab pass-rate ranking.
app.get('/api/student/leaderboard', async (req, res) => {
  try {
    const studentId = req.student.id;
    const groupR = await pool.query(`SELECT id, name, level, student_ids FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [studentId]);
    const group = groupR.rows[0];
    if (!group) return res.json({ group: null, mode: null, rows: [] });

    const memberIds = group.student_ids || [];
    const studentsR = await pool.query(`SELECT id, first_name, last_name FROM students WHERE id = ANY($1::text[])`, [memberIds]);

    if (group.level === 'CEFR') {
      const pointsR = await pool.query(
        `SELECT student_id, COALESCE(SUM(points),0)::int points FROM student_points WHERE student_id = ANY($1::text[]) GROUP BY student_id`,
        [memberIds]
      );
      const pointsByStudent = new Map(pointsR.rows.map(r => [r.student_id, r.points]));
      const rows = studentsR.rows.map(s => ({
        studentId: s.id,
        name: `${s.first_name} ${s.last_name}`.trim(),
        points: pointsByStudent.get(s.id) || 0,
        isSelf: s.id === studentId,
      })).sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));

      return res.json({ group: { id: group.id, name: group.name }, mode: 'points', rows });
    }

    const statsR = await pool.query(`
      SELECT student_id, COUNT(*)::int total, COUNT(*) FILTER (WHERE passed)::int passed FROM (
        SELECT student_id, passed FROM vocab_practice_attempts WHERE student_id = ANY($1::text[])
        UNION ALL
        SELECT student_id, passed FROM vocab_attempts WHERE student_id = ANY($1::text[])
      ) x GROUP BY student_id
    `, [memberIds]);

    const statsByStudent = new Map(statsR.rows.map(r => [r.student_id, r]));
    const rows = studentsR.rows.map(s => {
      const stat = statsByStudent.get(s.id);
      const total = stat?.total || 0;
      const passed = stat?.passed || 0;
      return {
        studentId: s.id,
        name: `${s.first_name} ${s.last_name}`.trim(),
        total, passed,
        pct: total ? Math.round((passed / total) * 100) : 0,
        isSelf: s.id === studentId,
      };
    }).sort((a, b) => b.pct - a.pct || b.passed - a.passed || a.name.localeCompare(b.name));

    res.json({ group: { id: group.id, name: group.name }, mode: 'passRate', rows });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// A CEFR student's own points ledger, newest first, with a human-readable reason per row
// so they can see exactly why and when each point change happened.
const POINTS_REASON = {
  vocab_pass: 'Passed a graded vocab test',
  shop_purchase: 'Redeemed in the shop',
};

// ── Points shop: one-time-unlock items a CEFR student can spend points on. Points are
// only deducted, never gated behind staff approval or fulfillment — buying an item is
// instant and final (see student-account.html for how "vipgold" then unlocks a theme).
// A future "booster" item (TBD) can just be added here with type: 'booster'.
const SHOP_ITEMS = {
  vipgold: { name: 'VIP Gold Theme', description: 'An exclusive gold portal look, unlocked for good once bought.', cost: 500, type: 'theme' },
};
app.get('/api/student/shop', async (req, res) => {
  try {
    const [balR, ownedR] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(points),0)::int total FROM student_points WHERE student_id=$1`, [req.student.id]),
      pool.query('SELECT item_key FROM student_shop_purchases WHERE student_id=$1', [req.student.id]),
    ]);
    const owned = new Set(ownedR.rows.map(r => r.item_key));
    res.json({
      balance: balR.rows[0].total,
      items: Object.entries(SHOP_ITEMS).map(([key, it]) => ({ key, name: it.name, description: it.description, cost: it.cost, owned: owned.has(key) })),
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/student/shop/purchase', async (req, res) => {
  try {
    const key = String(req.body.itemKey || '');
    const item = SHOP_ITEMS[key];
    if (!item) return res.status(404).json({ error: 'Item not found.' });
    const already = await pool.query('SELECT 1 FROM student_shop_purchases WHERE student_id=$1 AND item_key=$2', [req.student.id, key]);
    if (already.rows.length) return res.status(409).json({ error: 'You already own this.' });
    const balR = await pool.query(`SELECT COALESCE(SUM(points),0)::int total FROM student_points WHERE student_id=$1`, [req.student.id]);
    if (balR.rows[0].total < item.cost) return res.status(400).json({ error: 'Not enough points.' });
    await pool.query('INSERT INTO student_shop_purchases(student_id, item_key) VALUES($1,$2) ON CONFLICT DO NOTHING', [req.student.id, key]);
    await awardPoints(req.student.id, 'shop_purchase', -item.cost, genVocabId('shop'));
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/student/points-history', async (req, res) => {
  try {
    const studentId = req.student.id;
    const [totalR, historyR] = await Promise.all([
      pool.query(`SELECT COALESCE(SUM(points),0)::int total FROM student_points WHERE student_id=$1`, [studentId]),
      pool.query(`SELECT type, points, created_at FROM student_points WHERE student_id=$1 ORDER BY created_at DESC LIMIT 200`, [studentId]),
    ]);
    res.json({
      total: totalR.rows[0].total,
      history: historyR.rows.map(r => ({ reason: POINTS_REASON[r.type] || r.type, points: r.points, at: r.created_at })),
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Which units this student may practice: only units matching their group's level (same
// restriction admins already get when granting a graded test — see POST /api/vocab/access).
// Natural sort for unit names like "1A Welcome to the class", "2A ...", "10A ...":
// a plain string ORDER BY puts "10A" before "2A" since '1' < '2'. Pull the leading
// number out and compare numerically first, falling back to the rest of the name.
// Course order wherever levels are listed: Beginner → Elementary → Pre-Intermediate →
// Intermediate → CEFR; any other level (RoundUp, IELTS, custom) follows, in its own order.
const LEVEL_ORDER = ['Beginner', 'Elementary', 'Pre-Intermediate', 'Intermediate', 'CEFR'];
function levelRank(l) { const i = LEVEL_ORDER.indexOf(l); return i === -1 ? LEVEL_ORDER.length : i; }

function naturalUnitCompare(a, b) {
  // Level first: when a student has no group (or their level doesn't match any unit's
  // level string) every level's units come back together, and without this a plain
  // number sort interleaves each level's "1A", "1B", ... one after another — three
  // different courses shuffled together looks like nothing is in order at all.
  const level = levelRank(a.level) - levelRank(b.level) || String(a.level || '').localeCompare(String(b.level || ''));
  if (level !== 0) return level;
  // A "New …" edition of a level's units goes after the whole original set, so the two
  // sets read one after another instead of being interleaved by unit number.
  const isNew = n => /^new\s/i.test(String(n || ''));
  if (isNew(a.name) !== isNew(b.name)) return isNew(a.name) ? 1 : -1;
  // Find the first number anywhere in the name, not just a leading one — "1A Welcome…"
  // and "Phase 1" both need to sort as 1, 2, 3…, not have "Phase *" fall through to
  // Infinity and get string-sorted ("Phase 10" before "Phase 2").
  const parse = s => {
    const str = String(s || '');
    const m = str.match(/(\d+)/);
    return m ? [parseInt(m[1], 10), str] : [Infinity, str];
  };
  const [an, arest] = parse(a.name);
  const [bn, brest] = parse(b.name);
  return an !== bn ? an - bn : arest.localeCompare(brest);
}

app.get('/api/student/vocab/units', async (req, res) => {
  try {
    const groupR = await pool.query(`SELECT lang, level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]);
    const level = groupR.rows[0]?.level || null;
    const { rows } = level
      ? await pool.query('SELECT id, name, level, words FROM vocab_units WHERE level=$1', [level])
      : await pool.query('SELECT id, name, level, words FROM vocab_units');
    const units = rows.map(u => ({ id: u.id, name: u.name, level: u.level, wordCount: (u.words || []).length }));
    units.sort(naturalUnitCompare);
    res.json(units);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Learning Mode: flashcards / fill-in-the-letters / multiple choice, for self-study.
// Unlike the graded practice endpoint below, nothing here is scored, but which words a
// student has already been shown IS remembered (vocab_learn_progress) — so a student can
// revise e.g. 20 of a 150-word CEFR unit at a time without ever repeating a word they've
// already gone through, across sessions, until the whole unit cycles.
// No individual word has its own id (words live in vocab_units.words, a plain JSONB
// array) — 'unitId::en' is used as a stable-enough key instead.
function wordKey(unitId, en) { return `${unitId}::${en}`; }

async function loadUnitsForLearn(req, unitIds) {
  const [units, groupR] = await Promise.all([
    pool.query('SELECT id, level, words FROM vocab_units WHERE id = ANY($1::text[])', [unitIds]),
    pool.query(`SELECT lang, level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]),
  ]);
  if (units.rows.length !== unitIds.length) throw { status: 404, message: 'One or more units were not found.' };
  const studentLevel = groupR.rows[0]?.level || null;
  if (studentLevel && units.rows.some(u => u.level !== studentLevel)) {
    throw { status: 400, message: `Pick units at your level (${studentLevel}).` };
  }
  const allWords = units.rows.flatMap(u => (u.words || []).map(w => ({ ...w, unitId: u.id })));
  if (!allWords.length) throw { status: 404, message: 'These units have no words yet.' };
  const languagePair = groupR.rows[0]?.lang === 'UZ' ? 'ENG-UZ' : 'RU-ENG';
  return { allWords, languagePair, level: units.rows[0].level };
}

// Total vs. not-yet-revised word counts for the unit-picker screen, before committing to
// an actual session — lets the student see "142 of 150 left" while choosing how many.
app.get('/api/student/vocab/learn/counts', async (req, res) => {
  try {
    const unitIds = String(req.query.unitIds || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!unitIds.length) return res.status(400).json({ error: 'Pick at least one unit.' });
    const { allWords } = await loadUnitsForLearn(req, unitIds);
    const keys = allWords.map(w => wordKey(w.unitId, w.en));
    const revisedR = await pool.query(`SELECT word_key FROM vocab_learn_progress WHERE student_id=$1 AND word_key = ANY($2::text[])`, [req.student.id, keys]);
    res.json({ total: allWords.length, unrevised: allWords.length - revisedR.rows.length });
  } catch(e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/student/vocab/learn', async (req, res) => {
  try {
    const unitIds = String(req.query.unitIds || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!unitIds.length) return res.status(400).json({ error: 'Pick at least one unit.' });
    const { allWords, languagePair, level } = await loadUnitsForLearn(req, unitIds);
    const backKey = languagePair === 'ENG-UZ' ? 'uz' : 'ru';
    const keys = allWords.map(w => wordKey(w.unitId, w.en));
    const revisedR = await pool.query(`SELECT word_key FROM vocab_learn_progress WHERE student_id=$1 AND word_key = ANY($2::text[])`, [req.student.id, keys]);
    const revisedSet = new Set(revisedR.rows.map(r => r.word_key));
    let pool_ = allWords.filter(w => !revisedSet.has(wordKey(w.unitId, w.en)));
    let cycled = false;
    // Every word in these units has already been revised — rather than a permanent dead
    // end, start a fresh cycle over the same units.
    if (!pool_.length) {
      await pool.query(`DELETE FROM vocab_learn_progress WHERE student_id=$1 AND word_key = ANY($2::text[])`, [req.student.id, keys]);
      pool_ = allWords;
      cycled = true;
    }
    pool_ = shuffleServer(pool_);
    const count = req.query.count ? Math.max(1, parseInt(req.query.count, 10)) : pool_.length;
    const picked = pool_.slice(0, count);
    const words = picked.map(w => ({ key: wordKey(w.unitId, w.en), en: w.en, enAlt: w.enAlt || [], back: w[backKey] }));
    res.json({ words, languagePair, totalWords: allWords.length, unrevisedCount: pool_.length, cycled, distractors: shuffleServer(await otherUnitPhrases(level, unitIds)).slice(0, 80) });
  } catch(e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});
function shuffleServer(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// Marks one Learning Mode word as revised — called as the student advances past it
// (flip-and-tap-again on a flashcard, "Next" after Fill/MCQ). A word only counts once
// they've actually moved past it, never for one just shown when they quit mid-session.
app.post('/api/student/vocab/learn/progress', async (req, res) => {
  try {
    const key = String(req.body.key || '');
    if (!key) return res.status(400).json({ error: 'key is required.' });
    await pool.query(
      `INSERT INTO vocab_learn_progress(student_id, word_key) VALUES($1,$2) ON CONFLICT DO NOTHING`,
      [req.student.id, key]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Per-unit Learning Mode progress (revised / total words) for the setup screen, plus how
// many words are currently flagged as mistakes.
app.get('/api/student/vocab/learn/progress', async (req, res) => {
  try {
    const groupR = await pool.query(`SELECT level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]);
    const level = groupR.rows[0]?.level || null;
    const [unitsR, revisedR, weakR] = await Promise.all([
      level ? pool.query('SELECT id, words FROM vocab_units WHERE level=$1', [level]) : pool.query('SELECT id, words FROM vocab_units'),
      pool.query('SELECT word_key FROM vocab_learn_progress WHERE student_id=$1', [req.student.id]),
      pool.query('SELECT word_key FROM vocab_learn_weak WHERE student_id=$1', [req.student.id]),
    ]);
    const revised = new Set(revisedR.rows.map(r => r.word_key));
    const weak = new Set(weakR.rows.map(r => r.word_key));
    const units = {};
    let weakCount = 0;
    for (const u of unitsR.rows) {
      const keys = (u.words || []).map(w => wordKey(u.id, w.en));
      units[u.id] = { total: keys.length, revised: keys.filter(k => revised.has(k)).length };
      weakCount += keys.filter(k => weak.has(k)).length;
    }
    res.json({ units, weakCount });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Records the outcome of one Learning Mode answer: wrong flags the word as a mistake,
// right clears any earlier flag.
app.post('/api/student/vocab/learn/weak', async (req, res) => {
  try {
    const key = String(req.body.key || '');
    if (!key) return res.status(400).json({ error: 'key is required.' });
    if (req.body.correct) await pool.query('DELETE FROM vocab_learn_weak WHERE student_id=$1 AND word_key=$2', [req.student.id, key]);
    else await pool.query(`INSERT INTO vocab_learn_weak(student_id, word_key) VALUES($1,$2) ON CONFLICT (student_id, word_key) DO UPDATE SET missed_at=NOW()`, [req.student.id, key]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The student's current mistakes as a ready-to-study word list (same shape as /learn).
app.get('/api/student/vocab/learn/weak', async (req, res) => {
  try {
    const [weakR, groupR] = await Promise.all([
      pool.query('SELECT word_key FROM vocab_learn_weak WHERE student_id=$1', [req.student.id]),
      pool.query(`SELECT lang, level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]),
    ]);
    const weak = new Set(weakR.rows.map(r => r.word_key));
    const level = groupR.rows[0]?.level || null;
    const languagePair = groupR.rows[0]?.lang === 'UZ' ? 'ENG-UZ' : 'RU-ENG';
    const backKey = languagePair === 'ENG-UZ' ? 'uz' : 'ru';
    if (!weak.size) return res.json({ words: [], languagePair, distractors: [] });
    const unitsR = level ? await pool.query('SELECT id, words FROM vocab_units WHERE level=$1', [level]) : await pool.query('SELECT id, words FROM vocab_units');
    const words = [];
    for (const u of unitsR.rows) for (const w of (u.words || [])) {
      const key = wordKey(u.id, w.en);
      if (weak.has(key)) words.push({ key, en: w.en, enAlt: w.enAlt || [], back: w[backKey] });
    }
    res.json({ words: shuffleServer(words), languagePair, distractors: shuffleServer(await otherUnitPhrases(level, [])).slice(0, 80) });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/student/vocab/practice/start', async (req, res) => {
  try {
    const unitIds = Array.isArray(req.body.unitIds) ? [...new Set(req.body.unitIds.filter(Boolean))] : [];
    if (!unitIds.length) return res.status(400).json({ error: 'Pick at least one unit.' });
    const [units, groupR] = await Promise.all([
      pool.query('SELECT id, level, words FROM vocab_units WHERE id = ANY($1::text[])', [unitIds]),
      pool.query(`SELECT lang, level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]),
    ]);
    if (units.rows.length !== unitIds.length) return res.status(404).json({ error: 'One or more units were not found.' });
    const studentLevel = groupR.rows[0]?.level || null;
    if (studentLevel && units.rows.some(u => u.level !== studentLevel)) {
      return res.status(400).json({ error: `Pick units at your level (${studentLevel}).` });
    }
    const allWords = units.rows.flatMap(u => u.words || []);
    if (!allWords.length) return res.status(404).json({ error: 'These units have no words yet.' });
    const languagePair = groupR.rows[0]?.lang === 'UZ' ? 'ENG-UZ' : 'RU-ENG';
    const questionSet = buildQuestionSet(allWords, languagePair, await otherUnitPhrases(units.rows[0].level, unitIds));
    const id = genVocabId('vprac');
    await pool.query(
      `INSERT INTO vocab_practice_sessions(id, student_id, unit_ids, language_pair, question_set) VALUES($1,$2,$3,$4,$5)`,
      [id, req.student.id, JSON.stringify(unitIds), languagePair, JSON.stringify(questionSet)]
    );
    const questions = questionSet.map((q, qid) => ({ qid, prompt: q.prompt, options: q.options }));
    res.json({ sessionId: id, questions, languagePair });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/student/vocab/practice/:sessionId/submit', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM vocab_practice_sessions WHERE id=$1 AND student_id=$2',
      [req.params.sessionId, req.student.id]
    );
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Practice session not found.' });
    const { score, total, passed, details } = scoreQuestionSet(row.question_set, req.body.answers);
    const attemptId = genVocabId('vpatt');
    await pool.query(
      `INSERT INTO vocab_practice_attempts(id, student_id, unit_ids, language_pair, score, total, passed) VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [attemptId, req.student.id, JSON.stringify(row.unit_ids), row.language_pair, score, total, passed]
    );
    await pool.query('DELETE FROM vocab_practice_sessions WHERE id=$1', [row.id]);
    res.json({ ok: true, score, total, passed, details });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/student/vocab/history', async (req, res) => {
  try {
    const [attemptsR, unitsR] = await Promise.all([
      pool.query('SELECT * FROM vocab_practice_attempts WHERE student_id=$1 ORDER BY completed_at DESC LIMIT 100', [req.student.id]),
      pool.query('SELECT id, name FROM vocab_units'),
    ]);
    const unitNames = new Map(unitsR.rows.map(u => [u.id, u.name]));
    res.json(attemptsR.rows.map(t => ({
      id: t.id, unitIds: t.unit_ids || [],
      unitNames: (t.unit_ids || []).map(id => unitNames.get(id) || '(deleted unit)'),
      score: t.score, total: t.total, passed: t.passed, completedAt: t.completed_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The student's own official, admin-graded test results (one-time-code tests) — separate
// from the ungraded self-practice history above, so students can see their real pass rate.
app.get('/api/student/vocab/graded-history', async (req, res) => {
  try {
    const [attemptsR, unitsR] = await Promise.all([
      pool.query('SELECT * FROM vocab_attempts WHERE student_id=$1 ORDER BY completed_at DESC LIMIT 100', [req.student.id]),
      pool.query('SELECT id, name FROM vocab_units'),
    ]);
    const unitNames = new Map(unitsR.rows.map(u => [u.id, u.name]));
    res.json(attemptsR.rows.map(t => ({
      id: t.id, unitIds: t.unit_ids || [],
      unitNames: (t.unit_ids || []).map(id => unitNames.get(id) || '(deleted unit)'),
      score: t.score, total: t.total, passed: t.passed !== null ? t.passed : vocabPassed(t.score, t.total),
      terminatedReason: t.terminated_reason || null,
      completedAt: t.completed_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Per-unit progress at the student's level: a unit is "passed" once any official graded
// test covering it was passed (a multi-unit test counts for every unit in it), "failed" if
// it was only ever attempted and never passed (leaving mid-test counts as an attempt), and
// "none" if never tested. Self-practice is reported alongside, never mixed into the status.
app.get('/api/student/vocab/progress', async (req, res) => {
  try {
    const groupR = await pool.query(`SELECT level FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]);
    const level = groupR.rows[0]?.level || null;
    const [unitsR, gradedR, practiceR] = await Promise.all([
      level ? pool.query('SELECT id, name, level, words FROM vocab_units WHERE level=$1', [level])
            : pool.query('SELECT id, name, level, words FROM vocab_units'),
      pool.query('SELECT unit_ids, score, total, passed, terminated_reason, completed_at FROM vocab_attempts WHERE student_id=$1', [req.student.id]),
      pool.query('SELECT unit_ids, passed FROM vocab_practice_attempts WHERE student_id=$1', [req.student.id]),
    ]);
    const stats = new Map();
    const stat = id => { if (!stats.has(id)) stats.set(id, { attempts: 0, passed: false, best: null, lastAt: null, practicePassed: false }); return stats.get(id); };
    for (const t of gradedR.rows) {
      const ok = !t.terminated_reason && (t.passed !== null ? t.passed : vocabPassed(t.score, t.total));
      for (const id of (t.unit_ids || [])) {
        const s = stat(id);
        s.attempts++;
        if (ok) s.passed = true;
        if (!t.terminated_reason && (!s.best || t.score / t.total > s.best.score / s.best.total)) s.best = { score: t.score, total: t.total };
        if (!s.lastAt || t.completed_at > s.lastAt) s.lastAt = t.completed_at;
      }
    }
    for (const t of practiceR.rows) if (t.passed) for (const id of (t.unit_ids || [])) stat(id).practicePassed = true;
    const units = unitsR.rows.map(u => {
      const s = stats.get(u.id);
      return {
        id: u.id, name: u.name, level: u.level, wordCount: (u.words || []).length,
        status: !s || !s.attempts ? 'none' : s.passed ? 'passed' : 'failed',
        best: s?.best || null, lastAt: s?.lastAt || null, practicePassed: !!s?.practicePassed,
      };
    });
    units.sort(naturalUnitCompare);
    res.json(units);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/student/support/teachers', async (req, res) => {
  try {
    const [teachersR, groupR] = await Promise.all([
      pool.query("SELECT first_name, last_name, support_odd_start, support_odd_end, support_even_start, support_even_end, support_lang FROM users WHERE title='Support Teacher' OR roles @> '[\"Support Teacher\"]' ORDER BY first_name"),
      pool.query(`SELECT lang FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]),
    ]);
    const studentLang = groupR.rows[0]?.lang || null;
    const rows = teachersR.rows.filter(u => teacherLangMatches(u.support_lang, studentLang));
    res.json(rows.map(u => ({
      name: u.first_name + ' ' + u.last_name,
      odd:  u.support_odd_start  ? { start: u.support_odd_start,  end: u.support_odd_end  } : null,
      even: u.support_even_start ? { start: u.support_even_start, end: u.support_even_end } : null,
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Available slots for a given day + duration — the actual bookable (time, teacher) pairs
// once shift hours, existing bookings (both the per-teacher and the 2-slots-at-once cap),
// and past times are all accounted for. Lets the student just pick from what's open
// instead of guessing a time and getting rejected.
app.get('/api/student/support/slots', async (req, res) => {
  try {
    const date = String(req.query.date || '');
    const duration = Number(req.query.duration) === 60 ? 60 : 30;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Invalid date.' });

    const nowTz = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
    const todayISO = nowTz.toISOString().split('T')[0];
    const maxISO = studentMaxBookingDate(nowTz);
    if (date < todayISO || date > maxISO) return res.json([]);
    const isToday = date === todayISO;
    const nowMin = isToday ? nowTz.getHours() * 60 + nowTz.getMinutes() : 0;

    const [teachersR, sessionsR, groupR] = await Promise.all([
      pool.query("SELECT first_name, last_name, support_odd_start, support_odd_end, support_even_start, support_even_end, support_lang FROM users WHERE title='Support Teacher' OR roles @> '[\"Support Teacher\"]' ORDER BY first_name"),
      pool.query('SELECT time, duration, teacher FROM support_sessions WHERE date=$1', [date]),
      pool.query(`SELECT lang FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1`, [req.student.id]),
    ]);
    const studentLang = groupR.rows[0]?.lang || null;
    const dt = dateDayType(date);
    const existing = sessionsR.rows.map(s => ({ start: toMin(s.time), end: toMin(s.time) + Number(s.duration || 30), teacher: s.teacher }));

    const slots = [];
    for (const t of teachersR.rows) {
      if (!teacherLangMatches(t.support_lang, studentLang)) continue;
      const shiftStart = dt === 'odd' ? t.support_odd_start : dt === 'even' ? t.support_even_start : null;
      const shiftEnd   = dt === 'odd' ? t.support_odd_end   : dt === 'even' ? t.support_even_end   : null;
      if (!shiftStart) continue;
      const name = t.first_name + ' ' + t.last_name;
      const lo = toMin(shiftStart), hi = toMin(shiftEnd);
      for (let start = lo; start <= hi - duration; start += 30) {
        if (isToday && start <= nowMin) continue;
        const end = start + duration;
        const overlap = existing.filter(s => start < s.end && s.start < end);
        if (overlap.length >= 2) continue; // both concurrent slots taken
        if (overlap.some(s => s.teacher === name)) continue; // this teacher already busy
        const hh = String(Math.floor(start / 60)).padStart(2, '0'), mm = String(start % 60).padStart(2, '0');
        slots.push({ time: `${hh}:${mm}`, teacher: name });
      }
    }
    slots.sort((a, b) => a.time.localeCompare(b.time) || a.teacher.localeCompare(b.teacher));
    res.json(slots);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Active fine + "already booked today" — drives the booking UI's blocked/limit state.
app.get('/api/student/support/status', async (req, res) => {
  try {
    const nowTz = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
    const todayISO = nowTz.toISOString().split('T')[0];
    const [fineR, todayR] = await Promise.all([
      pool.query('SELECT blocked_until FROM support_fines WHERE student_id=$1 AND blocked_until > NOW() ORDER BY blocked_until DESC LIMIT 1', [req.student.id]),
      pool.query("SELECT id, to_char(date,'YYYY-MM-DD') AS date, time, duration, teacher, theme, attended FROM support_sessions WHERE student_id=$1 AND date=$2", [req.student.id, todayISO]),
    ]);
    res.json({
      blockedUntil: fineR.rows[0]?.blocked_until || null,
      bookedToday: todayR.rows[0] || null,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/student/support/book', async (req, res) => {
  try {
    const { date, time, duration, teacher, theme } = req.body;
    const studentId = req.student.id;
    if (!date) return res.status(400).json({ error: 'Date is required.' });
    const nowTz = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
    const todayISO = nowTz.toISOString().split('T')[0];
    const maxISO = studentMaxBookingDate(nowTz);
    if (date < todayISO || date > maxISO) return res.status(409).json({ error: 'You can only book for today or up to 2 days ahead.' });
    // One session per day, on top of the shared shift/overlap/fine rules.
    const already = await pool.query('SELECT 1 FROM support_sessions WHERE student_id=$1 AND date=$2 LIMIT 1', [studentId, date]);
    if (already.rows.length) return res.status(409).json({ error: 'You already booked a support session today.' });
    const id = genVocabId('sup');
    await createSupportSession({ id, date, time, duration, teacher, studentId, theme, bookedBy: 'student' });
    res.json({ ok: true });
  } catch(e) {
    if (e && e.status) return res.status(e.status).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/student/support/history', async (req, res) => {
  try {
    // Cast date to text in SQL rather than letting node-postgres hand back a JS Date —
    // serializing that to JSON re-interprets it through the server process's local
    // timezone and can shift the calendar date by a day.
    const { rows } = await pool.query(
      "SELECT id, to_char(date,'YYYY-MM-DD') AS date, time, duration, teacher, theme, attended FROM support_sessions WHERE student_id=$1 ORDER BY date DESC, time DESC LIMIT 100",
      [req.student.id]
    );
    res.json(rows.map(s => ({ id: s.id, date: s.date, time: s.time, duration: s.duration, teacher: s.teacher, theme: s.theme, attended: s.attended })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Suggestions/complaints — always routed to the CEO (a notification is created for every
// CEO account), never visible to any other staff role.
app.post('/api/student/feedback', async (req, res) => {
  try {
    const type = req.body.type === 'complaint' ? 'complaint' : 'suggestion';
    const message = String(req.body.message || '').trim().slice(0, 2000);
    if (!message) return res.status(400).json({ error: 'Please write a message first.' });
    const id = crypto.randomUUID();
    const studentName = `${req.student.first_name} ${req.student.last_name}`;
    await pool.query(
      `INSERT INTO student_feedback(id, student_id, student_name, type, message) VALUES($1,$2,$3,$4,$5)`,
      [id, req.student.id, studentName, type, message]
    );
    const preview = message.length > 140 ? message.slice(0, 140) + '…' : message;
    await notifyCEOs('feedback', type === 'complaint' ? 'New complaint' : 'New suggestion', `${studentName}: ${preview}`, 'feedback.html');
    broadcast('feedback');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// The student's own messages and any CEO replies, plus how many replies they haven't read.
app.get('/api/student/feedback', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, type, message, created_at, reply, replied_at, reply_seen FROM student_feedback WHERE student_id=$1 ORDER BY created_at DESC LIMIT 50`,
      [req.student.id]
    );
    res.json({
      unreadReplies: rows.filter(r => r.reply && r.reply_seen === false).length,
      items: rows.map(r => ({ id: r.id, type: r.type, message: r.message, createdAt: r.created_at, reply: r.reply || null, repliedAt: r.replied_at || null }))
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/student/feedback/seen', async (req, res) => {
  try {
    await pool.query(`UPDATE student_feedback SET reply_seen=TRUE WHERE student_id=$1 AND reply IS NOT NULL`, [req.student.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public, unauthenticated: standalone vocab-test.html. Student enters the code an
// admin/teacher granted them. Bypassed in the /api auth middleware above.
app.get('/api/public/vocab/access/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    const rlKey = `vocab-code:${req.ip}`;
    if (rateLimited(rlKey)) return res.status(429).json({ error: 'Too many attempts — try again in 15 minutes.' });
    const { rows } = await pool.query(`
      SELECT a.id, a.student_id, a.used, a.question_set, a.created_at, a.unit_ids, a.language_pair, s.first_name, s.last_name
      FROM vocab_access a
      JOIN students s ON s.id = a.student_id
      WHERE a.code = $1
    `, [code]);
    const row = rows[0];
    if (!row) { recordFailure(rlKey); return res.status(404).json({ error: 'Invalid code.' }); }
    if (row.used) return res.status(410).json({ error: 'This code has already been used. Ask your admin for a new one.' });
    const ban = await currentVocabBan(row.student_id);
    if (ban) return res.status(403).json({ error: `This student is temporarily banned for leaving a test — try again after ${ban.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Tashkent'})}.` });
    if (await expireUnstartedVocabAccess(row)) return res.status(410).json({ error: 'This code expired after being unused for 2 minutes. Ask your admin for a new one.' });
    const units = await pool.query('SELECT name, words FROM vocab_units WHERE id = ANY($1::text[])', [row.unit_ids || []]);
    if (!units.rows.length) return res.status(404).json({ error: 'The unit(s) for this code no longer exist.' });
    const unitNames = units.rows.map(u => u.name);
    const wordCount = units.rows.reduce((sum, u) => sum + (u.words || []).length, 0);
    res.json({
      accessId: row.id, unitNames, languagePair: row.language_pair,
      wordCount, studentName: `${row.first_name} ${row.last_name}`
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Builds (or replays) the shuffled/mixed-direction question set for an access code.
// Each question is a full snapshot (word + accepted answers), taken once at first fetch,
// so accepted answers are never re-derived from (possibly since-edited) unit data, and
// are never sent to the client — only the prompt (+ multiple-choice options, if any) are.
app.get('/api/public/vocab/test/:accessId', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM vocab_access WHERE id=$1', [req.params.accessId]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Access not found.' });
    if (row.used) return res.status(410).json({ error: 'This test was already completed.' });
    if (await expireUnstartedVocabAccess(row)) return res.status(410).json({ error: 'This code expired after being unused for 2 minutes. Ask your admin for a new one.' });

    let questionSet = row.question_set;
    if (!questionSet) {
      const units = await pool.query('SELECT id, level, words FROM vocab_units WHERE id = ANY($1::text[])', [row.unit_ids || []]);
      const allWords = units.rows.flatMap(u => u.words || []);
      if (!allWords.length) return res.status(404).json({ error: 'The unit(s) for this code no longer exist.' });
      // language_pair picks which of RU/UZ is shown; the student always answers in English.
      questionSet = buildQuestionSet(allWords, row.language_pair, await otherUnitPhrases(units.rows[0].level, row.unit_ids || []));
      await pool.query('UPDATE vocab_access SET question_set=$1 WHERE id=$2', [JSON.stringify(questionSet), req.params.accessId]);
    }
    const questions = questionSet.map((q, qid) => ({ qid, prompt: q.prompt, options: q.options }));
    res.json({ questions });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/public/vocab/test/:accessId/submit', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM vocab_access WHERE id=$1', [req.params.accessId]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Access not found.' });
    if (row.used) return res.status(410).json({ error: 'This test was already completed.' });
    if (!row.question_set) return res.status(400).json({ error: 'Test was never started.' });

    const { score, total, passed, details } = scoreQuestionSet(row.question_set, req.body.answers);
    const attemptId = genVocabId('vatt');
    await pool.query(
      `INSERT INTO vocab_attempts(id, access_id, student_id, unit_ids, score, total, passed, answers) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [attemptId, row.id, row.student_id, JSON.stringify(row.unit_ids), score, total, passed, JSON.stringify(details)]
    );
    await pool.query('UPDATE vocab_access SET used=TRUE, used_at=NOW() WHERE id=$1', [row.id]);
    if (passed && (await studentIsCefr(row.student_id))) {
      await awardPoints(row.student_id, 'vocab_pass', POINTS.VOCAB_PASS, attemptId);
    }
    broadcast('vocab');
    res.json({ ok: true, score, total, passed, details });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public, unauthenticated: anti-cheat guard on vocab-test.html. The client reports this the
// instant the tab is hidden/closed while a test is in progress (switching tabs, minimizing,
// closing the page) — the attempt is recorded as an immediate fail and the code is burned,
// exactly like a normal submit, so the student can't resume or reuse it. Treated as cheating:
// the student is also locked out of starting another graded vocab test for an hour.
app.put('/api/public/vocab/test/:accessId/violation', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM vocab_access WHERE id=$1', [req.params.accessId]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Access not found.' });
    if (row.used) return res.json({ ok: true }); // already finished/terminated — idempotent no-op
    if (!row.question_set) return res.status(400).json({ error: 'Test was never started.' });

    const reason = String(req.body?.reason || 'left_test').slice(0, 40);
    await pool.query(
      `INSERT INTO vocab_attempts(id, access_id, student_id, unit_ids, score, total, passed, answers, terminated_reason)
       VALUES($1,$2,$3,$4,0,$5,FALSE,'[]',$6)`,
      [genVocabId('vatt'), row.id, row.student_id, JSON.stringify(row.unit_ids), row.question_set.length, reason]
    );
    await pool.query('UPDATE vocab_access SET used=TRUE, used_at=NOW() WHERE id=$1', [row.id]);
    await pool.query(
      `INSERT INTO vocab_bans(id, student_id, reason, blocked_until) VALUES($1,$2,$3, NOW() + INTERVAL '1 hour')`,
      [genVocabId('vban'), row.student_id, reason]
    );
    broadcast('vocab');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/attendance/:groupId/:date', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT student_id, status FROM attendance WHERE group_id=$1 AND date=$2',
      [req.params.groupId, req.params.date]
    );
    res.json(rows.map(r => ({ studentId: r.student_id, status: r.status })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/attendance/:groupId/:date', async (req, res) => {
  try {
    const { records } = req.body;
    // Upsert/clear only the specific students in this request — never wipe the whole day.
    // A blanket delete-then-reinsert here would let one save race another and silently
    // erase marks the sender's local copy didn't know about (e.g. from a concurrent
    // teacher/admin session, or a live-reload landing mid-edit).
    for (const r of records) {
      if (!r.status) {
        await pool.query(
          'DELETE FROM attendance WHERE group_id=$1 AND date=$2 AND student_id=$3',
          [req.params.groupId, req.params.date, r.studentId]
        );
      } else {
        await pool.query(
          `INSERT INTO attendance(group_id,date,student_id,status) VALUES($1,$2,$3,$4)
           ON CONFLICT(group_id,date,student_id) DO UPDATE SET status=$4`,
          [req.params.groupId, req.params.date, r.studentId, r.status]
        );
      }
    }
    broadcast('attendance');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* LEADS */
app.get('/api/leads', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM leads WHERE archived IS NOT TRUE ORDER BY created_at DESC');
    res.json(rows.map(l => ({
      id: l.id, firstName: l.first_name, lastName: l.last_name,
      phoneStudent: l.phone_student, phoneFather: l.phone_father,
      phoneMother: l.phone_mother, phoneOther: l.phone_other,
      currentLevel: l.current_level, testResult: l.test_result,
      status: l.status, groupId: l.group_id, isTrial: l.is_trial, subContainer: l.sub_container||null,
      notes: l.notes, createdAt: l.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/leads', async (req, res) => {
  try {
    const { id, firstName, lastName, phoneStudent, phoneFather, phoneMother, phoneOther, currentLevel, testResult, notes } = req.body;
    await pool.query(
      `INSERT INTO leads(id,first_name,last_name,phone_student,phone_father,phone_mother,phone_other,current_level,test_result,notes,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Registration')`,
      [id, firstName, lastName, phoneStudent||null, phoneFather||null, phoneMother||null, phoneOther||null, currentLevel||null, testResult||null, notes||null]
    );
    const actor = req.user ? req.user.last_name+' '+req.user.first_name : 'Someone';
    await notifyRole('staff', 'new_lead', 'New lead registered',
      `${lastName} ${firstName} registered by ${actor}`, 'leads.html', req.user?.id);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public, unauthenticated: front-desk kiosk self-registration (register.html).
// Bypassed in the /api auth middleware above — keep this endpoint minimal and validated.
app.post('/api/public/lead-signup', async (req, res) => {
  try {
    const firstName = String(req.body.firstName || '').trim().slice(0, 80);
    const lastName = String(req.body.lastName || '').trim().slice(0, 80);
    const phoneStudent = String(req.body.phoneStudent || '').trim().slice(0, 20);
    const phoneFather = String(req.body.phoneFather || '').trim().slice(0, 20);
    const phoneMother = String(req.body.phoneMother || '').trim().slice(0, 20);
    const phoneOther = String(req.body.phoneOther || '').trim().slice(0, 20);
    const phoneCount = [phoneStudent, phoneFather, phoneMother, phoneOther].filter(Boolean).length;
    if (!firstName || !lastName || phoneCount < 2) {
      return res.status(400).json({ error: 'Name and at least 2 phone numbers are required.' });
    }
    const id = 'lead_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    // Drop self-registered leads into the "Tablet" sub-column of Registration, if staff have
    // created one — looked up by name so it keeps working if it's ever recreated/renamed.
    const tablet = await pool.query(
      `SELECT id FROM lead_containers WHERE status='Registration' AND name='Tablet' ORDER BY created_at LIMIT 1`
    );
    const subContainer = tablet.rows[0]?.id || null;
    await pool.query(
      `INSERT INTO leads(id,first_name,last_name,phone_student,phone_father,phone_mother,phone_other,notes,status,sub_container)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'Registration',$9)`,
      [id, firstName, lastName, phoneStudent||null, phoneFather||null, phoneMother||null, phoneOther||null, 'Self-registered at front desk', subContainer]
    );
    await notifyRole('staff', 'new_lead', 'New lead registered',
      `${lastName} ${firstName} self-registered`, 'leads.html');
    broadcast('leads');
    res.json({ ok: true, leadId: id });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Public, unauthenticated: saves the kiosk level-check test result onto the lead just created
// above. Scoped tightly — only touches current_level/test_result, and only while the lead is
// still sitting in Registration status, so it can't be used to edit an unrelated/older lead.
app.put('/api/public/lead-test/:id', async (req, res) => {
  try {
    const LEVELS = ['Beginner','Elementary','Pre-Intermediate','Intermediate'];
    const level = String(req.body.level || '');
    const testResult = String(req.body.testResult || '').trim().slice(0, 100);
    if (!LEVELS.includes(level)) return res.status(400).json({ error: 'Invalid level.' });
    const { rowCount } = await pool.query(
      `UPDATE leads SET current_level=$1, test_result=$2 WHERE id=$3 AND status='Registration'`,
      [level, testResult, req.params.id]
    );
    if (!rowCount) return res.status(404).json({ error: 'Lead not found.' });
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/leads/:id', async (req, res) => {
  try {
    const { firstName, lastName, phoneStudent, phoneFather, phoneMother, phoneOther, currentLevel, testResult, status, groupId, isTrial, notes } = req.body;
    await pool.query(
      `UPDATE leads SET first_name=$1,last_name=$2,phone_student=$3,phone_father=$4,phone_mother=$5,phone_other=$6,
       current_level=$7,test_result=$8,status=$9,group_id=$10,is_trial=$11,notes=$12,sub_container=$13 WHERE id=$14`,
      [firstName, lastName, phoneStudent||null, phoneFather||null, phoneMother||null, phoneOther||null,
       currentLevel||null, testResult||null, status||'Registration', groupId||null, isTrial||false, notes||null, req.body.subContainer||null, req.params.id]
    );
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// FIX: to-trial now generates a new student ID so group student_ids stays consistent
app.post('/api/leads/:id/to-trial', async (req, res) => {
  try {
    const { groupId } = req.body;
    const leadId = req.params.id;
    // Update lead status only — do NOT add to group student_ids (trial != enrolled)
    await pool.query(
      `UPDATE leads SET status='Trial', group_id=$1, is_trial=TRUE WHERE id=$2`,
      [groupId, leadId]
    );
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Get trial leads for a group
app.get('/api/groups/:id/trial-leads', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM leads WHERE group_id=$1 AND status='Trial' ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json(rows.map(l => ({
      id: l.id, firstName: l.first_name, lastName: l.last_name,
      phoneStudent: l.phone_student, phoneFather: l.phone_father,
      currentLevel: l.current_level, status: l.status,
      groupId: l.group_id, isTrial: true
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/leads/:id/to-payment', async (req, res) => {
  try {
    await pool.query(`UPDATE leads SET status='Payment' WHERE id=$1`, [req.params.id]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// FIX: convert uses ON CONFLICT to safely upsert student
app.post('/api/leads/:id/convert', async (req, res) => {
  try {
    const lead = await pool.query('SELECT * FROM leads WHERE id=$1', [req.params.id]);
    if (!lead.rows[0]) return res.status(404).json({ error: 'Lead not found' });
    const l = lead.rows[0];
    if (l.status === 'Student') return res.json({ ok: true, alreadyConverted: true });
    const phone = l.phone_student || l.phone_father || l.phone_mother || l.phone_other || null;
    // Students use random unique 5-digit numeric IDs, not the lead's id
    let studentId;
    do {
      studentId = String(Math.floor(10000 + Math.random() * 90000));
      var existing = await pool.query('SELECT 1 FROM students WHERE id=$1', [studentId]);
    } while (existing.rows.length > 0);
    await pool.query(
      `INSERT INTO students(id,first_name,last_name,phone,phone_parent,phone_mother,phone_other,level,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'Active')`,
      [studentId, l.first_name, l.last_name, phone, l.phone_father, l.phone_mother, l.phone_other, l.current_level]
    );
    await pool.query(`UPDATE leads SET status='Student' WHERE id=$1`, [req.params.id]);
    const actor = req.user ? req.user.first_name + ' ' + req.user.last_name : null;
    await pool.query(
      `INSERT INTO lead_conversions(lead_id, student_id, converted_by) VALUES($1,$2,$3)`,
      [req.params.id, studentId, actor]
    ).catch(()=>{});
    // Carry over attendance marked while they were a trial lead (stored under the lead's id)
    // to the new student id, so it isn't orphaned once the lead record stops being referenced.
    await pool.query(
      `UPDATE attendance a SET student_id=$1 WHERE a.student_id=$2
       AND NOT EXISTS (SELECT 1 FROM attendance b WHERE b.student_id=$1 AND b.group_id=a.group_id AND b.date=a.date)`,
      [studentId, req.params.id]
    ).catch(()=>{});
    // Add to group student_ids now that they are a real student
    if (l.group_id) {
      const grp = await pool.query('SELECT student_ids FROM groups WHERE id=$1', [l.group_id]);
      if (grp.rows[0]) {
        const ids = grp.rows[0].student_ids || [];
        if (!ids.includes(studentId)) {
          ids.push(studentId);
          await pool.query('UPDATE groups SET student_ids=$1 WHERE id=$2', [JSON.stringify(ids), l.group_id]);
        }
      }
    }
    broadcast('leads');
    broadcast('students');
    res.json({ ok: true, studentId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/leads/:id', async (req, res) => {
  try {
    const { reason, comment } = req.body || {};
    const { rows: cur } = await pool.query('SELECT status FROM leads WHERE id=$1', [req.params.id]);
    const preStatus = cur[0]?.status || null;
    await pool.query(
      `UPDATE leads SET archived=TRUE, archive_reason=$1, archive_comment=$2, archived_at=NOW(), pre_archive_status=$3 WHERE id=$4`,
      [reason||null, comment||null, preStatus, req.params.id]
    );
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/leads/:id/permanent', async (req, res) => {
  try {
    const id = req.params.id;
    await pool.query('DELETE FROM leads WHERE id=$1', [id]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* LEAD CONTAINERS — synced across everyone with leads access, not per-browser */
app.get('/api/lead-containers', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, status, name, collapsed FROM lead_containers ORDER BY created_at');
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/lead-containers', async (req, res) => {
  try {
    const { id, status, name } = req.body;
    if (!status || !name || !name.trim()) return res.status(400).json({ error: 'Status and name are required.' });
    await pool.query('INSERT INTO lead_containers(id,status,name) VALUES($1,$2,$3)', [id, status, name.trim()]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/lead-containers/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM lead_containers WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found.' });
    const prev = rows[0];
    const name = req.body.name != null ? req.body.name.trim() : prev.name;
    const collapsed = req.body.collapsed != null ? !!req.body.collapsed : prev.collapsed;
    await pool.query('UPDATE lead_containers SET name=$1, collapsed=$2 WHERE id=$3', [name, collapsed, req.params.id]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/lead-containers/:id', async (req, res) => {
  try {
    await pool.query('UPDATE leads SET sub_container=NULL WHERE sub_container=$1', [req.params.id]);
    await pool.query('DELETE FROM lead_containers WHERE id=$1', [req.params.id]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/leads/:id/restore', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT pre_archive_status FROM leads WHERE id=$1', [req.params.id]);
    const status = rows[0]?.pre_archive_status || 'Registration';
    await pool.query(
      `UPDATE leads SET archived=FALSE, archive_reason=NULL, archive_comment=NULL, archived_at=NULL, pre_archive_status=NULL, status=$1 WHERE id=$2`,
      [status, req.params.id]
    );
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* LEAD CONVERSIONS */
app.get('/api/lead-conversions', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT lc.*, l.first_name||' '||l.last_name AS lead_name
       FROM lead_conversions lc
       LEFT JOIN leads l ON l.id = lc.lead_id
       ORDER BY lc.converted_at DESC
       LIMIT 100`
    );
    res.json(rows.map(r => ({
      id: r.id, leadId: r.lead_id, leadName: r.lead_name,
      studentId: r.student_id, convertedBy: r.converted_by,
      convertedAt: r.converted_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* LEAD CALLS */
app.get('/api/leads/:id/calls', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM lead_calls WHERE lead_id=$1 ORDER BY created_at DESC', [req.params.id]);
    res.json(rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/leads/:id/calls', async (req, res) => {
  try {
    const { note, actor } = req.body;
    await pool.query('INSERT INTO lead_calls(lead_id,note,actor) VALUES($1,$2,$3)', [req.params.id, note, actor||null]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/leads/calls/:callId', async (req, res) => {
  try {
    await pool.query('DELETE FROM lead_calls WHERE id=$1', [req.params.callId]);
    broadcast('leads');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* DASHBOARD — one aggregated payload (stats + timetable) */
app.get('/api/dashboard', async (req, res) => {
  try {
    const me = req.user;
    const teacher = isTeacherTitle(me.title);
    const myName = (me.first_name + ' ' + me.last_name);
    const nowTz = new Date(new Date().toLocaleString('en-US', { timeZone:'Asia/Tashkent' }));
    const today = nowTz.toISOString().split('T')[0];
    const thisMonth = nowTz.toISOString().slice(0, 7);

    const [grpR, stuR, invR, leadR, attR] = await Promise.all([
      pool.query('SELECT id,name,teacher,room,level,lang,time,duration,sched_type,custom_days,current_unit,student_ids FROM groups ORDER BY created_at DESC'),
      pool.query("SELECT id,status,balance FROM students WHERE archived IS NOT TRUE AND status NOT IN ('Lead','Trial') AND is_test IS NOT TRUE"),
      // Same "which month does this invoice belong to" rule as the Statistics page's
      // revenueByMonth: prefer the invoice's own month field, fall back to created_at.
      pool.query("SELECT COUNT(*)::int n FROM invoices WHERE status='Paid' AND COALESCE(month, TO_CHAR(created_at, 'YYYY-MM')) = $1", [thisMonth]),
      pool.query('SELECT status, COUNT(*)::int n FROM leads GROUP BY status'),
      pool.query("SELECT group_id, student_id FROM attendance WHERE date=$1 AND status='absent'", [today]),
    ]);

    const enrolledAll = new Set(grpR.rows.flatMap(g => g.student_ids || []));
    let groups = grpR.rows;
    if (teacher) groups = groups.filter(g => (g.teacher || '') === myName);
    const scopeIds = new Set(groups.flatMap(g => g.student_ids || []));
    const stuById = new Map(stuR.rows.map(s => [s.id, s]));

    const inScope = s => !teacher || scopeIds.has(s.id);
    const students = stuR.rows.filter(inScope);
    const activeStudents = students.filter(s => enrolledAll.has(s.id) && s.status === 'Active').length;
    const debtors = students.filter(s => Number(s.balance || 0) < 0).length;
    const leadCount = leadR.rows.filter(r => r.status==='Registration'||r.status==='Waitlist').reduce((a,r)=>a+r.n,0);
    const trial = leadR.rows.filter(r => r.status==='Trial').reduce((a,r)=>a+r.n,0);
    const absentIds = new Set();
    const ownGrp = new Set(groups.map(g=>g.id));
    attR.rows.forEach(r => { if (!teacher || ownGrp.has(r.group_id)) absentIds.add(r.student_id); });

    res.json({
      stats: { activeStudents, debtors, paidCount: invR.rows[0].n, leads: leadCount, trial, absentToday: absentIds.size },
      groups: groups.map(g => ({
        id: g.id, name: g.name, teacher: g.teacher, room: g.room, level: g.level, lang: g.lang,
        time: g.time, duration: g.duration, schedType: g.sched_type, customDays: g.custom_days,
        currentUnit: g.current_unit || '1A',
        enrolledCount: (g.student_ids || []).filter(id => stuById.has(id)).length
      }))
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* REMINDERS */
function autoMarkOverdue(rows) {
  const now = new Date();
  return rows.map(r => {
    if (['pending','in_process'].includes(r.status) && r.due_date) {
      const timeStr = r.due_time ? r.due_time.slice(0,5) : '23:59';
      const due = new Date(`${r.due_date.toISOString().slice(0,10)}T${timeStr}:00+05:00`);
      if (due < now) r.status = 'overdue';
    }
    return r;
  });
}

app.get('/api/reminders', async (req, res) => {
  try {
    const me = req.user;
    // Auto-mark overdue in DB first
    await pool.query(`
      UPDATE reminders SET status='overdue'
      WHERE status IN ('pending','in_process') AND due_date IS NOT NULL
        AND (due_date::text || ' ' || COALESCE(due_time::text,'23:59:00'))::timestamp
            < NOW() AT TIME ZONE 'Asia/Tashkent'
    `).catch(()=>{});
    const myRolesGet = rolesLowerOf(me);
    const isAdminRole = TASK_PACKS.administration.match(myRolesGet);
    const isTeacherRole = TASK_PACKS.teachers.match(myRolesGet);
    const isSupportRole = TASK_PACKS.support.match(myRolesGet);
    const { rows } = await pool.query(
      `SELECT r.*,
        cu.first_name||' '||cu.last_name AS created_by_name,
        CASE WHEN r.assigned_to_id='administration' THEN 'Administration'
             WHEN r.assigned_to_id='teachers' THEN 'Teachers'
             WHEN r.assigned_to_id='support' THEN 'Support Teachers'
             ELSE au.first_name||' '||au.last_name END AS assigned_to_name
       FROM reminders r
       LEFT JOIN users cu ON cu.id = r.created_by_id
       LEFT JOIN users au ON au.id = r.assigned_to_id
       WHERE r.assigned_to_id=$1 OR r.created_by_id=$1
          OR (r.assigned_to_id='administration' AND $2)
          OR (r.assigned_to_id='teachers' AND $3)
          OR (r.assigned_to_id='support' AND $4)
       ORDER BY
         CASE r.status WHEN 'overdue' THEN 0 WHEN 'pending' THEN 1 WHEN 'in_process' THEN 2 ELSE 3 END,
         r.due_date ASC NULLS LAST, r.created_at DESC`,
      [me.id, isAdminRole, isTeacherRole, isSupportRole]);
    res.json(rows.map(r => ({
      id: r.id, title: r.title, note: r.note,
      dueDate: r.due_date, dueTime: r.due_time, priority: r.priority,
      status: r.status || 'pending', createdAt: r.created_at,
      createdById: r.created_by_id, createdByName: r.created_by_name,
      assignedToId: r.assigned_to_id, assignedToName: r.assigned_to_name,
      repeatEvery: r.repeat_every || null,
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reminders/count', async (req, res) => {
  try {
    const cRoles = rolesLowerOf(req.user);
    const cIsAdmin = TASK_PACKS.administration.match(cRoles);
    const cIsTeacher = TASK_PACKS.teachers.match(cRoles);
    const cIsSupport = TASK_PACKS.support.match(cRoles);
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM reminders
       WHERE (assigned_to_id=$1 OR (assigned_to_id='administration' AND $2)
              OR (assigned_to_id='teachers' AND $3) OR (assigned_to_id='support' AND $4))
         AND status NOT IN ('completed')`,
      [req.user.id, cIsAdmin, cIsTeacher, cIsSupport]
    );
    res.json({ count: rows[0].n });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reminders/all', async (req, res) => {
  try {
    const me = req.user;
    const roles = (me.roles||[me.title||'']).map(r=>String(r).trim().toLowerCase());
    if (!roles.some(r=>['ceo','manager','head admin'].includes(r)))
      return res.status(403).json({ error: 'Access denied.' });
    await pool.query(`
      UPDATE reminders SET status='overdue'
      WHERE status IN ('pending','in_process') AND due_date IS NOT NULL
        AND (due_date::text || ' ' || COALESCE(due_time::text,'23:59:00'))::timestamp
            < NOW() AT TIME ZONE 'Asia/Tashkent'
    `).catch(()=>{});
    const { rows } = await pool.query(
      `SELECT r.*,
        cu.first_name||' '||cu.last_name AS created_by_name,
        CASE WHEN r.assigned_to_id='administration' THEN 'Administration'
             WHEN r.assigned_to_id='teachers' THEN 'Teachers'
             WHEN r.assigned_to_id='support' THEN 'Support Teachers'
             ELSE au.first_name||' '||au.last_name END AS assigned_to_name
       FROM reminders r
       LEFT JOIN users cu ON cu.id = r.created_by_id
       LEFT JOIN users au ON au.id = r.assigned_to_id
       ORDER BY
         CASE r.status WHEN 'overdue' THEN 0 WHEN 'pending' THEN 1 WHEN 'in_process' THEN 2 ELSE 3 END,
         r.due_date ASC NULLS LAST, r.created_at DESC`
    );
    res.json(rows.map(r => ({
      id: r.id, title: r.title, note: r.note,
      dueDate: r.due_date, dueTime: r.due_time, priority: r.priority,
      status: r.status || 'pending', createdAt: r.created_at,
      createdById: r.created_by_id, createdByName: r.created_by_name,
      assignedToId: r.assigned_to_id, assignedToName: r.assigned_to_name,
      repeatEvery: r.repeat_every || null,
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/reminders', async (req, res) => {
  try {
    const me = req.user;
    const { id, title, note, dueDate, dueTime, priority, assignedToId, repeatEvery } = req.body;
    if (!title) return res.status(400).json({ error: 'Title required.' });
    const finalAssignee = assignedToId || me.id;
    await pool.query(
      `INSERT INTO reminders(id,title,note,due_date,due_time,priority,created_by_id,assigned_to_id,status,repeat_every)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)`,
      [id, title, note||null, dueDate||null, dueTime||null, priority||'medium', me.id, finalAssignee, repeatEvery||null]
    );
    const PACK_QUERIES = {
      administration: `SELECT id FROM users WHERE (title IN ('Admin','Head Admin','Manager') OR roles @> '["Admin"]'::jsonb OR roles @> '["Head Admin"]'::jsonb OR roles @> '["Manager"]'::jsonb) AND id<>$1`,
      teachers:        `SELECT id FROM users WHERE (title='Teacher' OR roles @> '["Teacher"]'::jsonb) AND id<>$1`,
      support:         `SELECT id FROM users WHERE (title='Support Teacher' OR roles @> '["Support Teacher"]'::jsonb) AND id<>$1`,
    };
    if (PACK_QUERIES[finalAssignee]) {
      const { rows: packUsers } = await pool.query(PACK_QUERIES[finalAssignee], [me.id]).catch(()=>({rows:[]}));
      for (const u of packUsers) await createNotif(u.id, 'task_assigned', `New task for ${TASK_PACKS[finalAssignee].label}`,
        `"${title}" assigned by ${me.last_name} ${me.first_name}`, 'reminders.html');
    } else if (finalAssignee !== me.id) {
      await createNotif(finalAssignee, 'task_assigned', 'New task assigned to you',
        `"${title}" assigned by ${me.last_name} ${me.first_name}`, 'reminders.html');
    }
    broadcast('reminders');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Advance status: only assignee can do this; overdue locked except CEO
app.put('/api/reminders/:id/status', async (req, res) => {
  try {
    const me = req.user;
    const myRoles = (me.roles||[me.title||'']).map(r=>String(r).trim().toLowerCase());
    const isCEO = myRoles.includes('ceo');
    const { status } = req.body;
    const allowed = ['pending','in_process','completed'];
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    // Check current status
    const { rows } = await pool.query(`SELECT status, assigned_to_id FROM reminders WHERE id=$1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found.' });
    const task = rows[0];
    const statusRoles = rolesLowerOf(me);
    const pack = TASK_PACKS[task.assigned_to_id];
    const isPackTask = !!pack;
    if (task.status === 'overdue' && !isCEO) return res.status(403).json({ error: 'Overdue tasks are locked.' });
    if (!isPackTask && task.assigned_to_id !== me.id && !isCEO)
      return res.status(403).json({ error: 'Only assignee can update status.' });
    if (isPackTask && !pack.match(statusRoles) && !isCEO)
      return res.status(403).json({ error: `Only ${pack.label} can update this task.` });
    const { rows: tr } = await pool.query(`SELECT title, created_by_id, due_date, due_time, priority, assigned_to_id, repeat_every, note FROM reminders WHERE id=$1`, [req.params.id]);
    // Claim pack task when moving to in_process
    if (isPackTask && status === 'in_process') {
      await pool.query(`UPDATE reminders SET status=$1, assigned_to_id=$2 WHERE id=$3`, [status, me.id, req.params.id]);
    } else {
      await pool.query(`UPDATE reminders SET status=$1 WHERE id=$2`, [status, req.params.id]);
    }
    if (tr.length && tr[0].created_by_id !== me.id) {
      const statusLabel = { in_process:'In Process', completed:'Completed' }[status] || status;
      await createNotif(tr[0].created_by_id, 'task_status', 'Task status updated',
        `"${tr[0].title}" marked as ${statusLabel} by ${me.last_name} ${me.first_name}`, 'reminders.html');
    }
    // Spawn next occurrence if recurring and just completed
    if (status === 'completed' && tr.length && tr[0].repeat_every && tr[0].due_date) {
      const t = tr[0];
      const DAYS = { daily:1, weekly:7, biweekly:14, monthly:30 };
      const delta = DAYS[t.repeat_every];
      if (delta) {
        const nextDate = new Date(t.due_date);
        nextDate.setDate(nextDate.getDate() + delta);
        const nextIso = nextDate.toISOString().split('T')[0];
        const newId = require('crypto').randomUUID();
        await pool.query(
          `INSERT INTO reminders(id,title,note,due_date,due_time,priority,created_by_id,assigned_to_id,status,repeat_every)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)`,
          [newId, t.title, t.note||null, nextIso, t.due_time||null, t.priority||'medium', t.created_by_id, t.assigned_to_id, t.repeat_every]
        );
      }
    }
    broadcast('reminders');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/reminders/:id', async (req, res) => {
  try {
    const me = req.user;
    const myRoles = (me.roles||[me.title||'']).map(r=>String(r).trim().toLowerCase());
    const isCEO = myRoles.includes('ceo');
    const { title, note, dueDate, dueTime, priority, assignedToId, repeatEvery } = req.body;
    // Check if overdue
    const { rows } = await pool.query(`SELECT status, created_by_id FROM reminders WHERE id=$1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found.' });
    if (rows[0].status === 'overdue' && !isCEO) return res.status(403).json({ error: 'Overdue tasks cannot be edited.' });
    if (rows[0].created_by_id !== me.id && !isCEO) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query(
      `UPDATE reminders SET title=$1,note=$2,due_date=$3,due_time=$4,priority=$5,assigned_to_id=$6,repeat_every=$7 WHERE id=$8`,
      [title, note||null, dueDate||null, dueTime||null, priority||'medium', assignedToId, repeatEvery||null, req.params.id]
    );
    broadcast('reminders');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/reminders/:id', async (req, res) => {
  try {
    const me = req.user;
    const myRoles = (me.roles||[me.title||'']).map(r=>String(r).trim().toLowerCase());
    const isCEO = myRoles.includes('ceo');
    const { rows } = await pool.query(`SELECT status, created_by_id FROM reminders WHERE id=$1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Not found.' });
    if (rows[0].status === 'overdue' && !isCEO) return res.status(403).json({ error: 'Overdue tasks can only be deleted by CEO.' });
    if (rows[0].created_by_id !== me.id && !isCEO) return res.status(403).json({ error: 'Not allowed.' });
    await pool.query(`DELETE FROM reminders WHERE id=$1`, [req.params.id]);
    broadcast('reminders');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* NOTIFICATIONS */
app.get('/api/notifications', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM notifications WHERE recipient_id=$1 ORDER BY created_at DESC LIMIT 50`,
      [req.user.id]
    );
    res.json(rows.map(n => ({
      id: n.id, type: n.type, title: n.title, body: n.body,
      link: n.link, read: n.read, createdAt: n.created_at
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/notifications/count', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM notifications WHERE recipient_id=$1 AND read=FALSE`,
      [req.user.id]
    );
    res.json({ count: rows[0].n });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/notifications/read-all', async (req, res) => {
  try {
    await pool.query(`UPDATE notifications SET read=TRUE WHERE recipient_id=$1`, [req.user.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* STUDENT FEEDBACK (suggestions/complaints) — CEO only, gated by requiredPerm('feedback') above */
app.get('/api/feedback', async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM student_feedback ORDER BY created_at DESC`);
    res.json(rows.map(r => ({
      id: r.id, studentId: r.student_id, studentName: r.student_name,
      type: r.type, message: r.message, read: r.read, createdAt: r.created_at,
      reply: r.reply || null, repliedAt: r.replied_at || null
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});
// CEO's reply to a student's message — the student reads it in their portal.
app.put('/api/feedback/:id/reply', async (req, res) => {
  try {
    const reply = String(req.body.reply || '').trim().slice(0, 2000);
    if (!reply) return res.status(400).json({ error: 'Write a reply first.' });
    const r = await pool.query(
      `UPDATE student_feedback SET reply=$1, replied_at=NOW(), reply_seen=FALSE, read=TRUE WHERE id=$2 RETURNING id`,
      [reply, req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Message not found.' });
    broadcast('feedback');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/feedback/:id/read', async (req, res) => {
  try {
    await pool.query(`UPDATE student_feedback SET read=TRUE WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/feedback/:id', async (req, res) => {
  try {
    await pool.query(`DELETE FROM student_feedback WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/notifications/:id/read', async (req, res) => {
  try {
    await pool.query(`UPDATE notifications SET read=TRUE WHERE id=$1 AND recipient_id=$2`, [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* MEMBERS — lightweight user list for task assignment, accessible to all authenticated users */
const BACKUP_TABLES = [
  'students', 'groups', 'invoices', 'leads', 'users', 'reminders', 'activity',
  'attendance', 'student_history', 'student_comments', 'student_calls',
  'group_comments', 'lead_calls', 'lead_conversions', 'support_sessions',
  'support_fines', 'notifications', 'pricing', 'spendings', 'custom_levels',
  'archive_reasons', 'teachers', 'student_feedback',
];
app.get('/api/backup', async (req, res) => {
  try {
    const userRoles = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
    if (!userRoles.includes('CEO')) return res.status(403).json({ error: 'Only CEO can download backups.' });
    const wb = new ExcelJS.Workbook();
    for (const t of BACKUP_TABLES) {
      const { rows } = await pool.query(`SELECT * FROM ${t}`);
      const data = t === 'users' ? rows.map(({ password, ...rest }) => rest) : rows;
      const sheet = wb.addWorksheet(t.slice(0, 31));
      if (!data.length) continue;
      const cols = Object.keys(data[0]);
      sheet.columns = cols.map(c => ({ header: c, key: c, width: 18 }));
      sheet.getRow(1).font = { bold: true };
      for (const row of data) {
        const flat = {};
        for (const c of cols) {
          const v = row[c];
          flat[c] = (v !== null && typeof v === 'object' && !(v instanceof Date)) ? JSON.stringify(v) : v;
        }
        sheet.addRow(flat);
      }
    }
    const filename = `tommylc-backup-${new Date().toISOString().slice(0,10)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    await wb.xlsx.write(res);
    res.end();
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/members', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, first_name, last_name, title FROM users ORDER BY first_name');
    res.json(rows.map(u => ({ id: u.id, name: u.first_name+' '+u.last_name, title: u.title })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

/* ACTIVITY */
app.get('/api/activity', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 500;
    const { rows } = await pool.query('SELECT * FROM activity ORDER BY created_at DESC LIMIT $1', [limit]);
    res.json(rows.map(a => ({
      text: a.text, color: a.color, actor: a.actor, role: a.role,
      time: new Date(a.created_at).toLocaleString('en-GB', { timeZone:'Asia/Tashkent', month:'short', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false })
    })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/activity', async (req, res) => {
  try {
    const { text, color } = req.body;
    // actor/role come from the verified session, never from the request body (log can't be forged)
    const actor = `${req.user.last_name} ${req.user.first_name}`.trim();
    await pool.query('INSERT INTO activity(text,color,actor,role) VALUES($1,$2,$3,$4)', [String(text||'').slice(0, 500), color||null, actor, req.user.title||req.user.role||null]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Statistics are calculated across ACTIVE students only. A student who stops being active
// (inactive / frozen / archived) stays in the numbers until the end of that calendar month, then drops out.
// "Active" matches the Students page and Dashboard: status Active AND enrolled in at least one group.
function statScope(a) {
  return `(${a}.is_test IS NOT TRUE AND ${a}.status NOT IN ('Lead','Trial') AND ((${a}.status='Active' AND EXISTS (SELECT 1 FROM groups gx WHERE gx.student_ids @> to_jsonb(${a}.id::text))) OR ${a}.left_active_at >= (date_trunc('month', NOW() AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent')))`;
}

app.get('/api/statistics', async (req, res) => {
  try {
    const callerRoles_ = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
    if (!callerRoles_.includes('CEO')) return res.status(403).json({ error: 'CEO only.' });

    const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));

    // The whole Statistics page reports on one calendar month at a time, chosen via
    // ?month=YYYY-MM (defaults to the current month) — every event-based figure below
    // (revenue, new leads, conversions, portal signups/attempts/sessions) is scoped to it.
    // Pure current-state snapshots (active student count/balance, the live lead funnel,
    // archive-by-reason tallies) have no historical record to show instead, so they stay
    // "as of right now" regardless of which month is selected.
    const staffMonth = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : now.toISOString().slice(0, 7);
    const [staffYear, staffMonthNum] = staffMonth.split('-').map(Number);
    const staffMonthStart = new Date(staffYear, staffMonthNum - 1, 1).toISOString().split('T')[0];
    const staffMonthEnd = new Date(staffYear, staffMonthNum, 1).toISOString().split('T')[0];
    const prevSelectedMonth = new Date(staffYear, staffMonthNum - 2, 1).toISOString().slice(0, 7);

    const [stuR, leadR, grpR, invR, usersR, archR, attR, supR, leadsInMonthR, convInMonthR, spendR, loginR, codeR, practiceR, scopeR] = await Promise.all([
      pool.query("SELECT id, status, balance FROM students WHERE archived IS NOT TRUE AND status NOT IN ('Lead','Trial') AND is_test IS NOT TRUE"),
      pool.query('SELECT id, status, created_at FROM leads WHERE archived IS NOT TRUE'),
      pool.query('SELECT id, name, teacher, level, lang, student_ids FROM groups'),
      pool.query("SELECT id, total, status, payment_type, created_at, month FROM invoices ORDER BY created_at ASC"),
      pool.query('SELECT id, first_name, last_name, title, roles FROM users'),
      pool.query(`SELECT archive_reason FROM students WHERE archived IS TRUE
                  UNION ALL SELECT archive_reason FROM leads WHERE archived IS TRUE`),
      pool.query(`SELECT a.group_id, a.student_id, a.status, g.teacher
                  FROM attendance a JOIN groups g ON g.id=a.group_id
                  WHERE a.date >= $1 AND a.date < $2`, [staffMonthStart, staffMonthEnd]),
      pool.query(`SELECT teacher, attended, date FROM support_sessions WHERE date >= $1 AND date < $2`, [staffMonthStart, staffMonthEnd]),
      // Conversion rate is scoped to the selected month: of the leads *created* in that
      // month, what fraction have a lead_conversions row (the authoritative
      // one-row-per-real-conversion record written by /convert) dated in that same month.
      // leads.status='Registration' is actually the funnel's *entry* stage (new leads
      // default to it — see POST /api/leads), not a converted one, so it's never used here.
      pool.query('SELECT COUNT(*)::int AS n FROM leads WHERE created_at >= $1 AND created_at < $2', [staffMonthStart, staffMonthEnd]),
      pool.query('SELECT COUNT(*)::int AS n FROM lead_conversions WHERE converted_at >= $1 AND converted_at < $2', [staffMonthStart, staffMonthEnd]),
      pool.query(`SELECT amount, month, created_at FROM spendings ORDER BY created_at ASC`),
      pool.query(`SELECT l.student_id, l.created_at FROM student_logins l JOIN students s ON s.id=l.student_id WHERE ${statScope('s')}`),
      pool.query(`SELECT c.used, c.created_at FROM student_portal_codes c JOIN students s ON s.id=c.student_id WHERE ${statScope('s')}`),
      pool.query(`SELECT a.score, a.total, a.passed, a.completed_at FROM vocab_practice_attempts a JOIN students s ON s.id=a.student_id WHERE ${statScope('s')}`),
      pool.query(`SELECT COUNT(*)::int AS n FROM students s WHERE ${statScope('s')}`),
    ]);

    const students = stuR.rows;
    const leads = leadR.rows;
    const groups = grpR.rows;
    const invoices = invR.rows;
    const users = usersR.rows;

    // ── Students ──
    const activeStudents = students.filter(s => s.status === 'Active').length;
    const debtors = students.filter(s => Number(s.balance || 0) < 0).length;
    const totalBalance = students.reduce((sum, s) => sum + Number(s.balance || 0), 0);

    // ── Leads funnel ──
    const FUNNEL_ORDER = ['New','Contacted','Trial','Registration','Waitlist'];
    const leadsByStatus = {};
    leads.forEach(l => { leadsByStatus[l.status] = (leadsByStatus[l.status] || 0) + 1; });
    const totalLeads = leads.length;
    // Conversion rate: of the leads created in the selected month, what fraction have a
    // lead_conversions row (the authoritative one-row-per-real-conversion record written
    // by /convert) dated in that same month.
    const leadsCreatedInMonth = Number(leadsInMonthR.rows[0]?.n || 0);
    const convertedInMonth = Number(convInMonthR.rows[0]?.n || 0);
    const conversionRate = leadsCreatedInMonth > 0 ? Math.round(convertedInMonth / leadsCreatedInMonth * 100) : 0;
    const leadsThisMonth = leadsCreatedInMonth;

    // ── Finance ──
    const paidInvoices = invoices.filter(i => i.status === 'Paid');
    const totalRevenue = paidInvoices.reduce((sum, i) => sum + Number(i.total || 0), 0);
    const pendingRevenue = invoices.filter(i => i.status === 'Pending').reduce((sum, i) => sum + Number(i.total || 0), 0);
    const revenueByMonth = {};
    paidInvoices.forEach(i => {
      const key = i.month || (i.created_at ? i.created_at.toISOString().slice(0, 7) : null);
      if (key) revenueByMonth[key] = (revenueByMonth[key] || 0) + Number(i.total || 0);
    });
    const revenueByType = {};
    paidInvoices.forEach(i => { const k = i.payment_type || 'Cash'; revenueByType[k] = (revenueByType[k] || 0) + Number(i.total || 0); });

    // Spendings by month
    const spendingByMonth = {};
    spendR.rows.forEach(s => {
      const key = s.month || (s.created_at ? s.created_at.toISOString().slice(0, 7) : null);
      if (key) spendingByMonth[key] = (spendingByMonth[key] || 0) + Number(s.amount || 0);
    });
    const totalSpendings = spendR.rows.reduce((sum, s) => sum + Number(s.amount || 0), 0);

    // Both already fall out of revenueByMonth above — no need to re-filter paidInvoices.
    const thisMonthRevenue = revenueByMonth[staffMonth] || 0;
    const prevMonthRevenue = revenueByMonth[prevSelectedMonth] || 0;

    // ── Staff efficiency ──
    const teacherMap = {};
    groups.forEach(g => {
      if (!g.teacher) return;
      if (!teacherMap[g.teacher]) teacherMap[g.teacher] = { groups: 0, students: 0, present: 0, absent: 0 };
      teacherMap[g.teacher].groups++;
      teacherMap[g.teacher].students += (g.student_ids || []).length;
    });
    attR.rows.forEach(a => {
      const t = a.teacher;
      if (!t || !teacherMap[t]) return;
      if (a.status === 'present') teacherMap[t].present++;
      else if (a.status === 'absent') teacherMap[t].absent++;
    });

    const supMap = {};
    supR.rows.forEach(s => {
      if (!s.teacher) return;
      if (!supMap[s.teacher]) supMap[s.teacher] = { total: 0, attended: 0 };
      supMap[s.teacher].total++;
      if (s.attended) supMap[s.teacher].attended++;
    });

    const teacherStats = Object.entries(teacherMap).map(([name, d]) => {
      const total = d.present + d.absent;
      return { name, groups: d.groups, students: d.students, attendanceRate: total > 0 ? Math.round(d.present / total * 100) : null, sessions: total };
    }).sort((a, b) => b.students - a.students);

    const supportStats = Object.entries(supMap).map(([name, d]) => ({
      name, total: d.total, attended: d.attended,
      rate: d.total > 0 ? Math.round(d.attended / d.total * 100) : null
    })).sort((a, b) => b.total - a.total);

    const archiveByReason = {};
    archR.rows.forEach(a => { const k = a.archive_reason || 'Other'; archiveByReason[k] = (archiveByReason[k] || 0) + 1; });

    // ── Student portal adoption & usage ──
    const accountsCreated = loginR.rows.length;
    const accountsThisMonth = loginR.rows.filter(r => r.created_at && r.created_at.toISOString().slice(0,7) === staffMonth).length;
    const scopedStudents = scopeR.rows[0].n;
    const adoptionRate = scopedStudents > 0 ? Math.round(accountsCreated / scopedStudents * 100) : 0;
    const codesIssued = codeR.rows.length;
    const codesUsed = codeR.rows.filter(c => c.used).length;
    const codesPending = codesIssued - codesUsed;
    const practiceAttempts = practiceR.rows.length;
    const practicePassed = practiceR.rows.filter(p => p.passed).length;
    const practicePassRate = practiceAttempts > 0 ? Math.round(practicePassed / practiceAttempts * 100) : 0;
    const practiceThisMonth = practiceR.rows.filter(p => p.completed_at && p.completed_at.toISOString().slice(0,7) === staffMonth).length;
    // supR is already scoped to [staffMonthStart, staffMonthEnd) for the Staff Efficiency
    // table above — same rows, so no need for a separate count query here.
    const supportSessionsThisMonth = supR.rows.length;

    res.json({
      month: staffMonth,
      students: { total: students.length, active: activeStudents, inactive: students.length - activeStudents, debtors, totalBalance },
      leads: { total: totalLeads, byStatus: leadsByStatus, conversionRate, leadsThisMonth, funnelOrder: FUNNEL_ORDER },
      finance: { totalRevenue, pendingRevenue, revenueByMonth, revenueByType, thisMonthRevenue, prevMonthRevenue, paidCount: paidInvoices.length, pendingByMonth: (() => { const m={}; invoices.filter(i=>i.status==='Pending').forEach(i=>{ const k=i.month||(i.created_at?i.created_at.toISOString().slice(0,7):null); if(k) m[k]=(m[k]||0)+Number(i.total||0); }); return m; })(), spendingByMonth, totalSpendings },
      staff: { teachers: teacherStats, support: supportStats, total: users.length, month: staffMonth },
      archive: { total: archR.rows.length, byReason: archiveByReason },
      portal: { accountsCreated, accountsThisMonth, adoptionRate, codesIssued, codesUsed, codesPending, practiceAttempts, practicePassRate, practiceThisMonth, supportSessionsThisMonth },
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// System-wide health numbers for the Statistics "Overview / Students / Groups" tabs (CEO only).
app.get('/api/statistics/system', async (req, res) => {
  try {
    const roles = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
    if (!roles.includes('CEO')) return res.status(403).json({ error: 'CEO only.' });
    const q = (sql, params) => pool.query(sql, params).then(r => r.rows);
    const LIVE = `s.archived IS NOT TRUE AND s.is_test IS NOT TRUE AND s.status NOT IN ('Lead','Trial')`;
    const [byLevel, byStatus, newByMonth, debtors, groups, attRate, lowAtt, absentees, overdue, staleLeads] = await Promise.all([
      q(`SELECT COALESCE(NULLIF(s.level,''),'No level') AS level, COUNT(*)::int AS n FROM students s WHERE ${LIVE} AND s.status='Active' GROUP BY 1 ORDER BY n DESC`),
      q(`SELECT s.status AS status, COUNT(*)::int AS n FROM students s WHERE ${LIVE} GROUP BY 1 ORDER BY n DESC`),
      q(`SELECT to_char(s.created_at,'YYYY-MM') AS month, COUNT(*)::int AS n FROM students s WHERE ${LIVE} AND s.created_at > NOW() - INTERVAL '6 months' GROUP BY 1 ORDER BY 1`),
      q(`SELECT s.id, s.first_name, s.last_name, s.balance::float AS balance,
                (SELECT g.name FROM groups g WHERE g.student_ids @> to_jsonb(s.id::text) LIMIT 1) AS group_name
         FROM students s WHERE ${LIVE} AND s.status='Active' AND s.balance < 0 ORDER BY s.balance ASC LIMIT 10`),
      q(`SELECT g.id, g.name, g.teacher, g.level, COUNT(s.id)::int AS size
         FROM groups g
         LEFT JOIN LATERAL jsonb_array_elements_text(g.student_ids) sid(id) ON TRUE
         LEFT JOIN students s ON s.id=sid.id AND s.archived IS NOT TRUE AND s.is_test IS NOT TRUE AND s.status='Active'
         GROUP BY g.id, g.name, g.teacher, g.level ORDER BY size ASC, g.name`),
      q(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE a.status='present')::int AS present
         FROM attendance a WHERE a.date >= CURRENT_DATE - 30 AND a.date <= CURRENT_DATE`),
      q(`SELECT g.id, g.name, g.teacher, COUNT(*)::int AS total,
                ROUND(100.0 * COUNT(*) FILTER (WHERE a.status='present') / COUNT(*))::int AS rate
         FROM attendance a JOIN groups g ON g.id=a.group_id
         WHERE a.date >= CURRENT_DATE - 30 AND a.date <= CURRENT_DATE
         GROUP BY g.id, g.name, g.teacher HAVING COUNT(*) >= 10 ORDER BY rate ASC LIMIT 8`),
      q(`SELECT s.id, s.first_name, s.last_name, COUNT(*)::int AS absences,
                (SELECT g.name FROM groups g WHERE g.student_ids @> to_jsonb(s.id::text) LIMIT 1) AS group_name
         FROM attendance a JOIN students s ON s.id=a.student_id
         WHERE ${LIVE} AND a.status='absent' AND a.date >= CURRENT_DATE - 14 AND a.date <= CURRENT_DATE
         GROUP BY s.id, s.first_name, s.last_name HAVING COUNT(*) >= 3 ORDER BY absences DESC LIMIT 10`),
      q(`SELECT COUNT(*)::int AS n, COALESCE(SUM(i.total),0)::float AS amount FROM invoices i
         WHERE i.status='Pending' AND i.month IS NOT NULL AND i.month < to_char(NOW() AT TIME ZONE 'Asia/Tashkent','YYYY-MM')`),
      q(`SELECT COUNT(*)::int AS n FROM leads l WHERE l.archived IS NOT TRUE AND l.status IN ('New','Contacted') AND l.created_at < NOW() - INTERVAL '14 days'`),
    ]);
    const nm = r => `${r.last_name || ''} ${r.first_name || ''}`.trim();
    res.json({
      byLevel, byStatus, newByMonth,
      debtors: debtors.map(r => ({ id: r.id, name: nm(r), balance: r.balance, group: r.group_name })),
      groups: { total: groups.length, empty: groups.filter(g => g.size === 0).length,
                avgSize: groups.length ? Math.round(groups.reduce((t, g) => t + g.size, 0) / groups.length * 10) / 10 : 0,
                smallest: groups.slice(0, 8), largest: [...groups].reverse().slice(0, 5) },
      attendance: { total: attRate[0].total, present: attRate[0].present, rate: attRate[0].total ? Math.round(attRate[0].present / attRate[0].total * 100) : null },
      lowAttendanceGroups: lowAtt,
      absentees: absentees.map(r => ({ id: r.id, name: nm(r), absences: r.absences, group: r.group_name })),
      overdue: overdue[0], staleLeads: staleLeads[0].n,
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Deeper portal analytics for the Statistics page (CEO only, like /api/statistics): who is
// actually using the portal, when, on what, and where it's weak. Test student excluded.
app.get('/api/statistics/portal', async (req, res) => {
  try {
    const roles = Array.isArray(req.user.roles) && req.user.roles.length ? req.user.roles : [req.user.title];
    if (!roles.includes('CEO')) return res.status(403).json({ error: 'CEO only.' });
    const TZ = `AT TIME ZONE 'Asia/Tashkent'`;
    // One row per (student, event time) across every kind of portal activity.
    const ACT = `
      SELECT student_id, completed_at AS at, 'practice' AS kind FROM vocab_practice_attempts
      UNION ALL SELECT student_id, completed_at, 'exam' FROM vocab_attempts
      UNION ALL SELECT student_id, revised_at, 'learn' FROM vocab_learn_progress
      UNION ALL SELECT student_id, created_at, 'points' FROM student_points`;
    const q = (sql, params) => pool.query(sql, params).then(r => r.rows);
    const [
      accounts, activeAgg, daily, hours, groupsAdopt, dormant, units, weakWords, exams, learn,
      topPoints, shop, supportByTeacher, supportByDow, feedback, kinds, accountsByMonth, examsByUnit, recentExams, fbRecent
    ] = await Promise.all([
      q(`SELECT COUNT(*)::int n FROM student_logins l JOIN students s ON s.id=l.student_id WHERE ${statScope('s')}`),
      q(`WITH a AS (SELECT student_id, MAX(at) last_at FROM (${ACT}) x GROUP BY student_id)
         SELECT COUNT(*) FILTER (WHERE last_at > NOW() - INTERVAL '7 days')::int d7,
                COUNT(*) FILTER (WHERE last_at > NOW() - INTERVAL '30 days')::int d30
         FROM a JOIN student_logins l ON l.student_id=a.student_id JOIN students s ON s.id=a.student_id WHERE ${statScope('s')}`),
      q(`SELECT to_char((at ${TZ})::date,'YYYY-MM-DD') AS day, COUNT(*)::int AS events, COUNT(DISTINCT student_id)::int AS students
         FROM (${ACT}) x JOIN students s ON s.id=x.student_id
         WHERE ${statScope('s')} AND at > NOW() - INTERVAL '30 days' GROUP BY 1 ORDER BY 1`),
      q(`SELECT EXTRACT(HOUR FROM (at ${TZ}))::int AS h, COUNT(*)::int AS n
         FROM (${ACT}) x JOIN students s ON s.id=x.student_id
         WHERE ${statScope('s')} AND at > NOW() - INTERVAL '60 days' GROUP BY 1 ORDER BY 1`),
      q(`WITH last AS (SELECT student_id, MAX(at) last_at FROM (${ACT}) x GROUP BY student_id)
         SELECT g.id, g.name, g.teacher,
                COUNT(s.id)::int members,
                COUNT(l.student_id)::int accounts,
                COUNT(*) FILTER (WHERE la.last_at > NOW() - INTERVAL '14 days')::int active
         FROM groups g
         JOIN LATERAL jsonb_array_elements_text(g.student_ids) sid(id) ON TRUE
         JOIN students s ON s.id=sid.id AND ${statScope('s')}
         LEFT JOIN student_logins l ON l.student_id=s.id
         LEFT JOIN last la ON la.student_id=s.id
         GROUP BY g.id, g.name, g.teacher HAVING COUNT(s.id) > 0 ORDER BY g.name`),
      q(`WITH last AS (SELECT student_id, MAX(at) last_at FROM (${ACT}) x GROUP BY student_id)
         SELECT s.id, s.first_name, s.last_name, la.last_at,
                (SELECT g.name FROM groups g WHERE g.student_ids @> to_jsonb(s.id::text) LIMIT 1) group_name
         FROM student_logins l JOIN students s ON s.id=l.student_id
         LEFT JOIN last la ON la.student_id=s.id
         WHERE ${statScope('s')} AND s.status='Active'
           AND (la.last_at IS NULL OR la.last_at < NOW() - INTERVAL '14 days')
         ORDER BY la.last_at ASC NULLS FIRST LIMIT 15`),
      q(`SELECT u.id, u.name, COUNT(*)::int attempts,
                ROUND(AVG(a.score::numeric / NULLIF(a.total,0)) * 100)::int avg_score,
                ROUND(100.0 * COUNT(*) FILTER (WHERE a.passed) / COUNT(*))::int pass_rate
         FROM vocab_practice_attempts a
         JOIN students s ON s.id=a.student_id AND ${statScope('s')}
         CROSS JOIN LATERAL jsonb_array_elements_text(a.unit_ids) uid(id)
         JOIN vocab_units u ON u.id=uid.id
         GROUP BY u.id, u.name HAVING COUNT(*) >= 3 ORDER BY attempts DESC`),
      q(`SELECT split_part(w.word_key,'::',1) unit_id, split_part(w.word_key,'::',2) word, u.name unit_name, COUNT(*)::int students
         FROM vocab_learn_weak w JOIN students s ON s.id=w.student_id AND ${statScope('s')}
         LEFT JOIN vocab_units u ON u.id = split_part(w.word_key,'::',1)
         GROUP BY 1,2,3 ORDER BY students DESC, word LIMIT 10`),
      q(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE a.passed)::int passed,
                COUNT(*) FILTER (WHERE a.terminated_reason IS NOT NULL)::int terminated,
                ROUND(AVG(a.score::numeric / NULLIF(a.total,0)) * 100)::int avg_score
         FROM vocab_attempts a JOIN students s ON s.id=a.student_id AND ${statScope('s')}`),
      q(`SELECT COUNT(DISTINCT p.student_id)::int students, COUNT(*)::int words,
                COUNT(*) FILTER (WHERE p.revised_at > NOW() - INTERVAL '30 days')::int words30
         FROM vocab_learn_progress p JOIN students s ON s.id=p.student_id AND ${statScope('s')}`),
      q(`SELECT s.id, s.first_name, s.last_name, SUM(p.points)::int points
         FROM student_points p JOIN students s ON s.id=p.student_id AND ${statScope('s')}
         GROUP BY s.id, s.first_name, s.last_name HAVING SUM(p.points) > 0 ORDER BY points DESC LIMIT 5`),
      q(`SELECT item_key, COUNT(*)::int n FROM student_shop_purchases pu JOIN students s ON s.id=pu.student_id AND ${statScope('s')} GROUP BY item_key`),
      q(`SELECT teacher, COUNT(*)::int booked, COUNT(*) FILTER (WHERE attended IS TRUE)::int attended,
                COUNT(*) FILTER (WHERE attended IS FALSE)::int missed
         FROM support_sessions WHERE booked_by='student' AND date >= CURRENT_DATE - 60 GROUP BY teacher ORDER BY booked DESC`),
      q(`SELECT EXTRACT(DOW FROM date)::int AS dow, COUNT(*)::int AS n FROM support_sessions WHERE date >= CURRENT_DATE - 90 GROUP BY 1`),
      q(`SELECT type, COUNT(*)::int n, COUNT(*) FILTER (WHERE read IS NOT TRUE)::int unread, COUNT(*) FILTER (WHERE reply IS NULL)::int unanswered FROM student_feedback GROUP BY type`),
      q(`SELECT kind, COUNT(*)::int n FROM (${ACT}) x JOIN students s ON s.id=x.student_id AND ${statScope('s')} WHERE at > NOW() - INTERVAL '30 days' GROUP BY kind`),
      q(`SELECT to_char(l.created_at,'YYYY-MM') AS month, COUNT(*)::int AS n FROM student_logins l JOIN students s ON s.id=l.student_id AND ${statScope('s')}
         WHERE l.created_at > NOW() - INTERVAL '6 months' GROUP BY 1 ORDER BY 1`),
      q(`SELECT u.name AS name, COUNT(*)::int AS attempts, ROUND(100.0 * COUNT(*) FILTER (WHERE a.passed) / COUNT(*))::int AS pass_rate
         FROM vocab_attempts a JOIN students s ON s.id=a.student_id AND ${statScope('s')}
         CROSS JOIN LATERAL jsonb_array_elements_text(a.unit_ids) uid(id) JOIN vocab_units u ON u.id=uid.id
         GROUP BY u.name HAVING COUNT(*) >= 2 ORDER BY pass_rate ASC LIMIT 8`),
      q(`SELECT s.id, s.first_name, s.last_name, a.score, a.total, a.passed, a.terminated_reason, a.completed_at
         FROM vocab_attempts a JOIN students s ON s.id=a.student_id AND ${statScope('s')} ORDER BY a.completed_at DESC LIMIT 10`),
      q(`SELECT type, message, student_name, created_at, reply IS NOT NULL AS replied FROM student_feedback ORDER BY created_at DESC LIMIT 5`),
    ]);

    const SHOP_NAMES = Object.fromEntries(Object.entries(SHOP_ITEMS).map(([k, v]) => [k, v.name]));
    const nameOf = r => `${r.last_name || ''} ${r.first_name || ''}`.trim();
    res.json({
      accounts: accounts[0].n,
      active7: activeAgg[0]?.d7 || 0,
      active30: activeAgg[0]?.d30 || 0,
      daily, hours,
      groups: groupsAdopt,
      dormant: dormant.map(r => ({ id: r.id, name: nameOf(r), group: r.group_name, lastAt: r.last_at })),
      units,
      weakWords,
      exams: exams[0],
      learn: learn[0],
      topPoints: topPoints.map(r => ({ name: nameOf(r), points: r.points })),
      shop: shop.map(r => ({ item: SHOP_NAMES[r.item_key] || r.item_key, n: r.n })),
      supportByTeacher, supportByDow, feedback,
      activityMix: Object.fromEntries(kinds.map(k => [k.kind, k.n])),
      accountsByMonth, examsByUnit,
      recentExams: recentExams.map(r => ({ id: r.id, name: nameOf(r), score: r.score, total: r.total, passed: r.passed, left: r.terminated_reason, at: r.completed_at })),
      fbRecent: fbRecent.map(r => ({ type: r.type, message: r.message, name: r.student_name, at: r.created_at, replied: r.replied })),
    });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: err.message || 'Server error' });
});

const PORT = process.env.PORT || 3000;
initDB().then(() => app.listen(PORT, () => {
  console.log(`TommyLC running on port ${PORT}`);

  // Monthly auto-charge: runs at 00:01 on the 1st of every month (Tashkent time)
  cron.schedule('1 0 1 * *', async () => {
    try {
      await runMonthlyCharge();
    } catch(e) {
      console.error('[Monthly charge] Error:', e.message);
    }
  }, { timezone: 'Asia/Tashkent' });
}));

async function runMonthlyCharge() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tashkent' }));
  const monthStr = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');

  const { rows: activeStudents } = await pool.query(
    `SELECT * FROM students WHERE status='Active' AND (archived IS NULL OR archived=FALSE)`
  );
  const { rows: allGroups } = await pool.query(
    `SELECT id, name, level, price, student_ids FROM groups`
  );
  const { rows: pricing } = await pool.query('SELECT * FROM pricing');
  const priceMap = {};
  pricing.forEach(p => { priceMap[p.level] = Number(p.price); });

  let processed = 0, skipped = 0, errors = 0;

  for (const s of activeStudents) {
    try {
      // Find all groups this student is enrolled in
      const studentGroups = allGroups.filter(g => (g.student_ids || []).includes(s.id));

      // Determine charges: one per group (using group price), or fall back to level price once
      let charges = [];
      if (studentGroups.length > 0) {
        for (const g of studentGroups) {
          const groupPrice = Math.abs(Number(g.price || 0));
          const levelPrice = Math.abs(priceMap[g.level] || priceMap[s.level] || 0);
          const price = groupPrice || levelPrice;
          if (price > 0) charges.push({ price, groupId: g.id, groupName: g.name });
        }
      } else {
        // Student not in any group — use their level price
        const price = Math.abs(priceMap[s.level] || 0);
        if (price > 0) charges.push({ price, groupId: null, groupName: null });
      }

      if (!charges.length) { skipped++; continue; }

      for (const charge of charges) {
        const existing = await pool.query(
          `SELECT id FROM invoices WHERE student_id=$1 AND month=$2 AND payment_type='Auto' AND group_id IS NOT DISTINCT FROM $3`,
          [s.id, monthStr, charge.groupId || null]
        );
        if (existing.rows.length > 0) continue;

        const invId  = 'inv-' + Date.now() + '-' + Math.random().toString(36).slice(2,6);
        const invNum = 'INV-' + Date.now().toString().slice(-6);
        const desc   = charge.groupName
          ? `Monthly charge — ${charge.groupName} (${monthStr})`
          : `Monthly charge — ${monthStr}`;
        await pool.query(
          `INSERT INTO invoices(id,number,student_id,group_id,month,description,total,status,payment_type)
           VALUES($1,$2,$3,$4,$5,$6,$7,'Pending','Auto')`,
          [invId, invNum, s.id, charge.groupId, monthStr, desc, charge.price]
        );
        const delta = invoiceBalanceContribution(charge.price, 'Pending', 'Auto', desc);
        await pool.query('UPDATE students SET balance=balance+$1 WHERE id=$2', [delta, s.id]);
        processed++;
      }
    } catch(e) {
      console.error(`[Monthly charge] Error for student ${s.id}:`, e.message);
      errors++;
    }
  }

  // Persist last run timestamp and result
  await pool.query(
    `INSERT INTO app_config(key,value) VALUES('monthly_charge_last_run',$1) ON CONFLICT(key) DO UPDATE SET value=$1`,
    [JSON.stringify({ month: monthStr, processed, skipped, errors, ts: new Date().toISOString() })]
  ).catch(()=>{});

  console.log(`[Monthly charge] Processed ${processed}, skipped ${skipped}, errors ${errors} for ${monthStr}`);
  return { processed, skipped, errors, month: monthStr };
}

