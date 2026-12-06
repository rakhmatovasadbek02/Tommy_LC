// HTML-escape user-supplied text before it goes into an innerHTML template.
function esc(s) { return String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
// ══════════════════════════════════════════
// Tommy LC — Student Portal shared helpers
// Deliberately separate from shared.js (staff app): a different session storage key
// (lc_student_session) so a student's login can never collide with a staff login in the
// same browser, and no dependency on the staff nav/permission system.
// ══════════════════════════════════════════
const SP_API = '';

// ── Portal customization: an accent-color theme, swappable from the Settings screen
// (student-account.html). Everything in student-shared.css is already built on the
// --accent/--accent-dark/--accent-light custom properties, so re-theming the whole app is
// just overriding those three at the root — no per-component styling needed.
// 'default' ("Standard") is the portal's original red look and always listed first, but
// the actual default a student who's never opened Settings sees is computed automatically
// from today's date — see spAutoTheme() below. Themes may also warm/cool the page
// background and border tone (bg/border) — optional, falling back to the portal's
// original neutral values — and carry a pair of drifting particle emoji.
const SP_BG_DEFAULT = '#fafbfc', SP_BORDER_DEFAULT = '#e5e7eb';
const SP_THEMES = {
  default:  { name: 'Standard',     accent: '#b81c1c', accentDark: '#8f1515', accentLight: '#fff5f5' },
  autumn:   { name: 'Autumn 🍂',    accent: '#b5541e', accentDark: '#7a3712', accentLight: '#fdeee0', bg: '#faf3e8', border: '#ecdcc4', particles: ['🍂','🍁'] },
  winter:   { name: 'Winter ❄️',    accent: '#0284c7', accentDark: '#075985', accentLight: '#f0f9ff', bg: '#f4f9fd', border: '#dceaf5', particles: ['❄️','☃️'] },
  spring:   { name: 'Spring 🌸',    accent: '#d6488a', accentDark: '#a52f66', accentLight: '#fdf1f6', bg: '#fbf5f8', border: '#f3dce7', particles: ['🌸','🌷'] },
  summer:   { name: 'Summer ☀️',    accent: '#0d9488', accentDark: '#115e59', accentLight: '#f0fdfa', bg: '#f2fcfb', border: '#d7f0ec', particles: ['☀️','🌻'] },
  halloween:{ name: 'Halloween 🎃',  accent: '#e8600a', accentDark: '#9a3f12', accentLight: '#fff1e2', bg: '#fdf0e4', border: '#f2d9bc', particles: ['🎃','👻'] },
  newyear:  { name: 'New Year 🎉',  accent: '#c9971f', accentDark: '#8a6816', accentLight: '#fdf6e3', bg: '#fefaf0', border: '#f0e2b8', particles: ['🎉','🎆'] },
  ramadan:  { name: 'Ramadan 🌙',   accent: '#0f7a5c', accentDark: '#0b5943', accentLight: '#e8f7f1', bg: '#f4faf8', border: '#d8ece4', particles: ['🌙','🏮'] },
  // Shop-only: hidden from the Settings picker (see renderSettings in
  // student-account.html) until the matching item ("vipgold") is bought with points.
  vipgold:  { name: 'VIP Gold ✨',   accent: '#c9a227', accentDark: '#8a6d13', accentLight: '#fdf8e8', bg: '#fffdf5', border: '#f0e4bb', particles: ['✨','💎'], premium: true },
};

// ── Auto-default theme: the meteorological (Northern-hemisphere) season for today, unless
// a holiday window is active, in which case the holiday wins. "5 days before/after the
// holiday" is a ±5-day window around a single date (Halloween, New Year) or around the
// whole span for a multi-day holiday (Ramadan — its window is 5 days before it starts
// through 5 days after it ends, not just around one day of it).
const SP_MS_DAY = 86400000;
function spSeasonForDate(d) {
  const m = d.getMonth(); // 0 = Jan
  if (m === 11 || m <= 1) return 'winter';       // Dec, Jan, Feb
  if (m >= 2 && m <= 4) return 'spring';         // Mar, Apr, May
  if (m >= 5 && m <= 7) return 'summer';         // Jun, Jul, Aug
  return 'autumn';                                // Sep, Oct, Nov
}
// True if `now` falls within `windowDays` of month/day (1-based month) in any of last
// year/this year/next year — handles a holiday near the year boundary (New Year) without
// special-casing the wraparound.
function spNearAnnualDate(now, month, day, windowDays) {
  const y = now.getFullYear();
  for (const yr of [y - 1, y, y + 1]) {
    const diffDays = Math.round((now - new Date(yr, month - 1, day)) / SP_MS_DAY);
    if (Math.abs(diffDays) <= windowDays) return true;
  }
  return false;
}
// First-day-of-Ramadan (Gregorian) by year — shifts ~11 days earlier every year since it
// follows the lunar Hijri calendar, so this needs a new row added every so often (source:
// widely-published moon-sighting estimates; exact day can vary ±1 by region/sighting).
const SP_RAMADAN_START = {
  2024: '2024-03-11', 2025: '2025-03-01', 2026: '2026-02-18', 2027: '2027-02-08',
  2028: '2028-01-28', 2029: '2029-01-17', 2030: '2030-01-06',
};
function spInRamadanWindow(now) {
  for (const key in SP_RAMADAN_START) {
    const start = new Date(SP_RAMADAN_START[key] + 'T00:00:00');
    const end = new Date(start.getTime() + 29 * SP_MS_DAY); // Ramadan is 29 or 30 days
    if (now >= new Date(start.getTime() - 5 * SP_MS_DAY) && now <= new Date(end.getTime() + 5 * SP_MS_DAY)) return true;
  }
  return false;
}
function spAutoTheme() {
  const now = new Date();
  if (spInRamadanWindow(now)) return 'ramadan';
  if (spNearAnnualDate(now, 10, 31, 5)) return 'halloween'; // Oct 31
  if (spNearAnnualDate(now, 1, 1, 5)) return 'newyear';     // Jan 1
  return spSeasonForDate(now);
}
// Only a student's own explicit pick is ever stored — spAutoTheme() is recomputed fresh
// on every load for anyone who hasn't opened Settings, so their portal actually changes
// look as the real-world season/holiday changes instead of freezing at whatever it was
// the first time they logged in.
function spGetTheme() { try { return localStorage.getItem('lc_student_theme') || spAutoTheme(); } catch { return spAutoTheme(); } }

// The logo art (logo.png) is a fixed red-on-white raster image — the only way to re-tint
// it per theme without redrawing it is a CSS hue-rotate filter, which works well here
// specifically because white/gray pixels have no saturation and are untouched by a hue
// shift, so only the red re-tints. Computed from each theme's own accent color (relative
// to the default red the logo was drawn in) instead of a hand-maintained degree table, so
// a new theme added to SP_THEMES later needs no extra logo-specific work.
function spHexHue(hex) {
  const r = parseInt(hex.slice(1,3),16)/255, g = parseInt(hex.slice(3,5),16)/255, b = parseInt(hex.slice(5,7),16)/255;
  const max = Math.max(r,g,b), min = Math.min(r,g,b), d = max-min;
  if (d === 0) return 0;
  let h;
  if (max === r) h = ((g-b)/d) % 6;
  else if (max === g) h = (b-r)/d + 2;
  else h = (r-g)/d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}
const SP_LOGO_BASE_HUE = spHexHue(SP_THEMES.default.accent);

function spApplyTheme(key) {
  const t = SP_THEMES[key] || SP_THEMES.default;
  const root = document.documentElement.style;
  root.setProperty('--accent', t.accent);
  root.setProperty('--accent-dark', t.accentDark);
  root.setProperty('--accent-light', t.accentLight);
  root.setProperty('--bg', t.bg || SP_BG_DEFAULT);
  root.setProperty('--border', t.border || SP_BORDER_DEFAULT);
  root.setProperty('--logo-hue', (spHexHue(t.accent) - SP_LOGO_BASE_HUE) + 'deg');
  spSetSeasonalParticles(t.particles);
}
function spSetTheme(key) { try { localStorage.setItem('lc_student_theme', key); } catch {} spApplyTheme(key); }

// A handful of drifting emoji, fixed to the viewport and non-interactive — the "detail"
// that makes a season feel like an atmosphere rather than just a different accent color.
// Rebuilt (or removed) every call rather than left alone when already present, since
// switching between two seasonal themes needs to swap which emoji are falling, not just
// leave whichever ran first.
function spSetSeasonalParticles(particles) {
  const old = document.getElementById('spSeasonParticles');
  if (old) old.remove();
  if (!particles || !particles.length || !document.body) return;
  const box = document.createElement('div');
  box.id = 'spSeasonParticles';
  box.className = 'sp-season-particles';
  box.setAttribute('aria-hidden', 'true');
  let html = '';
  for (let i = 0; i < 14; i++) {
    const left = Math.round(Math.random() * 100);
    const duration = (10 + Math.random() * 9).toFixed(1);
    const delay = (Math.random() * duration).toFixed(1);
    const drift = Math.round(Math.random() * 70 - 35);
    const size = 14 + Math.round(Math.random() * 12);
    const emoji = particles[i % particles.length];
    html += `<span class="sp-particle" style="left:${left}%;font-size:${size}px;animation-duration:${duration}s;animation-delay:-${delay}s;--drift:${drift}px">${emoji}</span>`;
  }
  box.innerHTML = html;
  document.body.appendChild(box);
}

// Applied immediately (before the page's own header/content render) so there's no flash
// of the default red before a saved theme kicks in.
spApplyTheme(spGetTheme());

function spGetSession() {
  try { return JSON.parse(localStorage.getItem('lc_student_session') || 'null'); } catch { return null; }
}
function spSetSession(data) {
  try { localStorage.setItem('lc_student_session', JSON.stringify(data)); } catch {}
}
function spLogout() {
  try { localStorage.removeItem('lc_student_session'); } catch {}
  window.location.replace('student-login.html');
}
function spRequireAuth() {
  if (!spGetSession()) { window.location.replace('student-login.html'); throw new Error('redirect'); }
}
function spAuthHeaders(extra) {
  const h = extra || {};
  const s = spGetSession();
  if (s && s.token) h['Authorization'] = 'Bearer ' + s.token;
  return h;
}
async function spHandleRes(r) {
  if (r.status === 401) { spLogout(); throw new Error('Session expired — please sign in again.'); }
  if (!r.ok) { const e = await r.json().catch(()=>({})); throw new Error(e.error || r.statusText); }
  return r.json();
}
async function spGet(path) {
  return spHandleRes(await fetch(SP_API + path, { headers: spAuthHeaders() }));
}
async function spPost(path, data) {
  return spHandleRes(await fetch(SP_API + path, { method:'POST', headers: spAuthHeaders({'Content-Type':'application/json'}), body: JSON.stringify(data||{}) }));
}
async function spPut(path, data) {
  return spHandleRes(await fetch(SP_API + path, { method:'PUT', headers: spAuthHeaders({'Content-Type':'application/json'}), body: JSON.stringify(data||{}) }));
}
async function spDelete(path) {
  return spHandleRes(await fetch(SP_API + path, { method:'DELETE', headers: spAuthHeaders() }));
}

function spEscapeHtml(s) { return String(s==null?'':s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
// For a value embedded as a single-quoted JS string literal inside a double-quoted HTML
// attribute (e.g. onclick="fn('${spJsStrAttr(word)}')") — spEscapeHtml() alone turns '
// into &#39;, which the browser HTML-decodes back to ' when parsing the attribute,
// landing an unescaped quote mid-string and breaking the onclick with a silent JS syntax
// error (e.g. an answer option like "o'clock"). JS-escape the backslash/quote first, then
// HTML-escape only the attribute-breaking chars, leaving the JS-escaped quote alone.
function spJsStrAttr(s) {
  return String(s==null?'':s)
    .replace(/\\/g,'\\\\').replace(/'/g,"\\'")
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Guided tour: spotlights the real buttons (Vocab tab → unit picker → Start Practice,
// Support tab → day picker → a time slot → Profile tab) instead of just describing them.
// Multi-page — progress is persisted in localStorage so "Next" can navigate to the next
// page and pick the tour back up there. Shown once automatically on first Home load
// (lc_student_tutorial_seen), replayable anytime via the "?" button next to Sign Out.
const SP_TOUR_STEPS = [
  { page: 'student-portal.html', title: 'Welcome to Tommy LC!', body: "Quick tour — your stats, the leaderboard, vocabulary, support sessions, and customizing your portal." },
  { page: 'student-portal.html', selector: '#statsCard', fallbackSelector: '.sp-title', title: 'Your Stats', body: 'Attendance and vocab pass rate at a glance, updated automatically.' },
  { page: 'student-portal.html', selector: '#leaderboardCard', fallbackSelector: '.sp-title', title: 'Group Leaderboard', body: "See how you rank against your group. Passing graded vocab tests earns points that move you up." },
  { page: 'student-portal.html', selector: '#spTabbar a.sp-tab[href="student-vocab.html"]', title: 'Practice Vocabulary', body: 'Tap Vocab any time you want to practice — no teacher needed to start.' },
  { page: 'student-vocab.html', selector: '.sp-mode-row', title: 'Two ways to study', body: 'Practice Mode is a timed, scored quiz. Learning Mode is untimed self-study — flashcards, fill-in-the-letters, or multiple choice, and you can revise just a handful of words at a time.' },
  { page: 'student-vocab.html', selector: '#unitList', title: 'Pick your units', body: 'Check one or more units you want to practice.' },
  { page: 'student-vocab.html', selector: '#startPracticeBtn', title: 'Start the quiz', body: 'Then tap Start Practice to begin. Results only save to your own history — no pressure.' },
  { page: 'student-vocab.html', selector: '#spTabbar a.sp-tab[href="student-support.html"]', title: 'Book a Support Session', body: 'Tap Support to book one-on-one time with a teacher.' },
  { page: 'student-support.html', selector: '.sp-day-tabs', fallbackSelector: '#bookCard', title: 'Choose a day', body: 'Pick Today, Tomorrow, or another day to see the open times.' },
  { page: 'student-support.html', selector: '.sp-slot-row', fallbackSelector: '#slotDays', title: 'Book a time', body: 'Tap any open time slot — you\'ll add a topic and confirm on the next two screens.' },
  { page: 'student-support.html', selector: '#spTabbar a.sp-tab[href="student-account.html"]', title: 'Your Profile', body: "Check your group, schedule, and points history here anytime." },
  { page: 'student-account.html', selector: '.sp-settings-btn', title: 'Make it yours', body: "That's it! Tap the gear icon here to upload a profile picture, pick a portal theme, or change your password." },
];
function spTourSeen() { try { return !!localStorage.getItem('lc_student_tutorial_seen'); } catch { return true; } }
function spTourMarkSeen() { try { localStorage.setItem('lc_student_tutorial_seen', '1'); } catch {} }
function spTourActive() { try { return localStorage.getItem('lc_student_tour_active') === '1'; } catch { return false; } }
function spTourGetStep() { try { return parseInt(localStorage.getItem('lc_student_tour_step'), 10); } catch { return NaN; } }
function spTourSetStep(i) { try { localStorage.setItem('lc_student_tour_step', String(i)); localStorage.setItem('lc_student_tour_active', '1'); } catch {} }
function spCurrentPage() { return location.pathname.split('/').pop() || 'student-portal.html'; }

let _spTourCleanup = null; // removes the resize/scroll listeners tracking the current spotlighted element

function spTourClose(markSeen) {
  try { localStorage.removeItem('lc_student_tour_active'); } catch {}
  if (markSeen) spTourMarkSeen();
  if (_spTourCleanup) { _spTourCleanup(); _spTourCleanup = null; }
  const el = document.getElementById('spTourRoot');
  if (el) el.remove();
}

function spTourGoTo(i) {
  if (i < 0) return;
  if (i >= SP_TOUR_STEPS.length) { spTourClose(true); return; }
  spTourSetStep(i);
  const step = SP_TOUR_STEPS[i];
  if (step.page !== spCurrentPage()) { window.location.href = step.page; return; }
  spTourRenderStep(i);
}

// Called on load by every student page — a no-op unless a multi-page tour is mid-flight
// and this is the page its current step belongs on.
function spResumeTourIfActive() {
  if (!spTourActive()) return;
  const i = spTourGetStep();
  if (!Number.isInteger(i) || i < 0 || i >= SP_TOUR_STEPS.length) return;
  if (SP_TOUR_STEPS[i].page !== spCurrentPage()) return;
  spTourRenderStep(i);
}

function spStartTutorial() {
  spTourSetStep(0);
  if (spCurrentPage() !== SP_TOUR_STEPS[0].page) { window.location.href = SP_TOUR_STEPS[0].page; return; }
  spTourRenderStep(0);
}
// Auto-shown once on Home, a beat after the page's own content has rendered.
function spMaybeAutoStartTutorial() { if (!spTourSeen() && !spTourActive()) setTimeout(spStartTutorial, 500); }

function spTourRenderStep(i) {
  if (_spTourCleanup) { _spTourCleanup(); _spTourCleanup = null; }
  const old = document.getElementById('spTourRoot'); if (old) old.remove();
  const step = SP_TOUR_STEPS[i];
  const root = document.createElement('div');
  root.id = 'spTourRoot';
  document.body.appendChild(root);

  function actionsHtml() {
    const isLast = i === SP_TOUR_STEPS.length - 1;
    const dots = SP_TOUR_STEPS.map((_, n) => `<span class="sp-tour-dot${n === i ? ' on' : ''}"></span>`).join('');
    return `
      <div class="sp-tour-dots">${dots}</div>
      <div class="sp-tour-actions">
        <button class="sp-btn sp-btn-outline" id="spTourBack">${i > 0 ? 'Back' : 'Skip'}</button>
        <button class="sp-btn sp-btn-primary" id="spTourNext">${isLast ? 'Done' : 'Next'}</button>
      </div>`;
  }
  function bindActions() {
    document.getElementById('spTourNext').onclick = () => spTourGoTo(i + 1);
    document.getElementById('spTourBack').onclick = () => { if (i > 0) spTourGoTo(i - 1); else spTourClose(true); };
  }
  function positionCard(r) {
    const card = document.getElementById('spTourCard');
    if (!card) return;
    requestAnimationFrame(() => {
      const cw = card.offsetWidth, ch = card.offsetHeight, vw = window.innerWidth, vh = window.innerHeight;
      let top = r.bottom + 16;
      if (top + ch > vh - 16) top = Math.max(16, r.top - ch - 16);
      let left = r.left + r.width / 2 - cw / 2;
      left = Math.max(16, Math.min(left, vw - cw - 16));
      card.style.top = top + 'px';
      card.style.left = left + 'px';
    });
  }
  function draw(target) {
    if (!target) {
      root.innerHTML = `
        <div class="sp-tour-overlay sp-tour-center">
          <div class="sp-tour-card">
            <div class="sp-tour-title">${spEscapeHtml(step.title)}</div>
            <div class="sp-tour-body">${spEscapeHtml(step.body)}</div>
            ${actionsHtml()}
          </div>
        </div>`;
      bindActions();
      return;
    }
    const r = target.getBoundingClientRect();
    const pad = 8;
    root.innerHTML = `
      <div class="sp-tour-overlay"></div>
      <div class="sp-tour-hole" style="top:${r.top - pad}px;left:${r.left - pad}px;width:${r.width + pad * 2}px;height:${r.height + pad * 2}px;"></div>
      <div class="sp-tour-card sp-tour-pin" id="spTourCard">
        <div class="sp-tour-title">${spEscapeHtml(step.title)}</div>
        <div class="sp-tour-body">${spEscapeHtml(step.body)}</div>
        ${actionsHtml()}
      </div>`;
    bindActions();
    positionCard(r);
    const onReflow = () => {
      const el = document.querySelector(step.selector) || target;
      const nr = el.getBoundingClientRect();
      const hole = root.querySelector('.sp-tour-hole');
      if (hole) { hole.style.top = (nr.top - pad) + 'px'; hole.style.left = (nr.left - pad) + 'px'; hole.style.width = (nr.width + pad * 2) + 'px'; hole.style.height = (nr.height + pad * 2) + 'px'; }
      positionCard(nr);
    };
    window.addEventListener('resize', onReflow);
    window.addEventListener('scroll', onReflow, true);
    _spTourCleanup = () => { window.removeEventListener('resize', onReflow); window.removeEventListener('scroll', onReflow, true); };
  }

  // Async content (unit list, open slots) may not have rendered yet — poll briefly for
  // the target selector, falling back to a wider container, then to a plain centered card.
  function findTarget(attemptsLeft, cb) {
    if (!step.selector) return cb(null);
    const el = document.querySelector(step.selector);
    if (el) { el.scrollIntoView({ block: 'center' }); setTimeout(() => cb(el), 260); return; }
    if (attemptsLeft <= 0) {
      const fb = step.fallbackSelector && document.querySelector(step.fallbackSelector);
      if (fb) { fb.scrollIntoView({ block: 'center' }); setTimeout(() => cb(fb), 260); return; }
      return cb(null);
    }
    setTimeout(() => findTarget(attemptsLeft - 1, cb), 150);
  }
  findTarget(20, draw); // ~3s of polling
}

// ── Feedback modal: suggestion or complaint, sent straight to the CEO. Available from
// every page via the header button.
function spOpenFeedback() {
  const old = document.getElementById('spFeedbackRoot'); if (old) old.remove();
  const root = document.createElement('div');
  root.id = 'spFeedbackRoot';
  document.body.appendChild(root);
  let type = 'suggestion';
  let draft = '';
  let view = 'new';   // 'new' | 'mine' (the student's messages and CEO replies)
  let mine = null;

  function close() { root.remove(); }
  function keepDraft() { const t = document.getElementById('spFbMessage'); if (t) draft = t.value; }
  async function send() {
    const btn = document.getElementById('spFbSend');
    const message = document.getElementById('spFbMessage').value.trim();
    if (!message) { spToast('Write a message first.', 'error'); return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    try {
      await spPost('/api/student/feedback', { type, message });
      spToast('Sent — thanks for letting us know!');
      close();
    } catch (e) {
      spToast(e.message, 'error');
      btn.disabled = false; btn.textContent = 'Send';
    }
  }
  function fmt(d) { return new Date(d).toLocaleString('en-GB', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit', hour12:false }); }
  async function loadMine() {
    try { mine = await spGet('/api/student/feedback'); } catch (e) { mine = { items: [], unreadReplies: 0 }; }
    keepDraft(); draw();
  }
  async function openMine() {
    keepDraft(); view = 'mine'; draw();
    if (mine && mine.unreadReplies) {
      try { await spPut('/api/student/feedback/seen'); mine.unreadReplies = 0; spSetFeedbackDot(0); if (view === 'mine') drawMine(); } catch (e) {}
    }
  }
  function drawMine() {
    root.innerHTML = `
      <div class="sp-modal-overlay" id="spFbOverlay">
        <div class="sp-modal-card">
          <div class="sp-modal-title">Suggestion or Complaint</div>
          ${tabsHtml()}
          <div class="sp-fb-list">
            ${!mine ? '<div class="sp-fb-empty">Loading…</div>' : !mine.items.length ? '<div class="sp-fb-empty">You haven\'t sent any messages yet.</div>' : mine.items.map(it => `
              <div class="sp-fb-item">
                <div class="sp-fb-item-top"><span>${it.type === 'complaint' ? '⚠️ Complaint' : '💡 Suggestion'}</span><span>${fmt(it.createdAt)}</span></div>
                <div class="sp-fb-msg">${spEscapeHtml(it.message)}</div>
                ${it.reply ? `<div class="sp-fb-reply"><div class="sp-fb-reply-head">Reply · ${fmt(it.repliedAt)}</div>${spEscapeHtml(it.reply)}</div>` : '<div class="sp-fb-pending">No reply yet</div>'}
              </div>`).join('')}
          </div>
          <div class="sp-tour-actions"><button class="sp-btn sp-btn-outline" id="spFbCancel">Close</button></div>
        </div>
      </div>`;
    bindCommon();
  }
  function tabsHtml() {
    const unread = mine ? mine.unreadReplies : 0;
    return `<div class="sp-fb-toggle">
      <button type="button" class="sp-fb-toggle-btn${view==='new'?' on':''}" id="spFbTabNew">✍️ New message</button>
      <button type="button" class="sp-fb-toggle-btn${view==='mine'?' on':''}" id="spFbTabMine">💬 Replies${unread ? ` (${unread})` : ''}</button>
    </div>`;
  }
  function bindCommon() {
    document.getElementById('spFbTabNew').onclick = () => { view = 'new'; draw(); };
    document.getElementById('spFbTabMine').onclick = openMine;
    document.getElementById('spFbCancel').onclick = close;
    document.getElementById('spFbOverlay').addEventListener('click', e => { if (e.target.id === 'spFbOverlay') close(); });
  }
  function draw() {
    if (view === 'mine') { drawMine(); return; }
    root.innerHTML = `
      <div class="sp-modal-overlay" id="spFbOverlay">
        <div class="sp-modal-card">
          <div class="sp-modal-title">Suggestion or Complaint</div>
          ${tabsHtml()}
          <div class="sp-modal-sub">This goes straight to the CEO — no one else sees it.</div>
          <div class="sp-fb-toggle">
            <button type="button" class="sp-fb-toggle-btn${type==='suggestion'?' on':''}" id="spFbSuggestion">💡 Suggestion</button>
            <button type="button" class="sp-fb-toggle-btn${type==='complaint'?' on':''}" id="spFbComplaint">⚠️ Complaint</button>
          </div>
          <div class="sp-form-group">
            <label>Your message</label>
            <textarea class="sp-input" id="spFbMessage" rows="5" maxlength="2000" placeholder="${type==='complaint' ? 'What went wrong?' : 'What would make the portal or classes better?'}"></textarea>
          </div>
          <div class="sp-tour-actions">
            <button class="sp-btn sp-btn-outline" id="spFbCancel">Cancel</button>
            <button class="sp-btn sp-btn-primary" id="spFbSend">Send</button>
          </div>
        </div>
      </div>`;
    document.getElementById('spFbMessage').value = draft;
    document.getElementById('spFbSuggestion').onclick = () => { keepDraft(); type = 'suggestion'; draw(); };
    document.getElementById('spFbComplaint').onclick = () => { keepDraft(); type = 'complaint'; draw(); };
    document.getElementById('spFbSend').onclick = send;
    bindCommon();
    document.getElementById('spFbMessage').focus();
  }
  draw();
  loadMine();
}

// Unread-reply dot on the header's feedback button.
function spSetFeedbackDot(n) {
  const dot = document.getElementById('spFbDot');
  if (dot) dot.style.display = n ? '' : 'none';
}
async function spRefreshFeedbackDot() {
  try { const d = await spGet('/api/student/feedback'); spSetFeedbackDot(d.unreadReplies); } catch (e) {}
}

function spInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '') + (parts[1]?.[0] || '')).toUpperCase() || '?';
}

function spToast(message, type) {
  let box = document.getElementById('spToastContainer');
  if (!box) { box = document.createElement('div'); box.id = 'spToastContainer'; box.className = 'sp-toast-container'; document.body.appendChild(box); }
  const t = document.createElement('div');
  t.className = 'sp-toast' + (type === 'error' ? ' sp-toast-error' : '');
  t.textContent = message;
  box.appendChild(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 250); }, 3200);
}

// Renders the lightweight top bar (brand + sign out) into #spHeader, if present, and the
// bottom tab bar — the app's primary section navigation — into #spTabbar, if present.
// Split in two (rather than one combined header) to match the "Tommy LC Student App"
// design: a slim brand bar up top, navigation as an app-style tab bar at the bottom.
// The Party tab only appears once the party is switched on (sign-up open) or a game is live.
// The flag is cached so the tab bar renders instantly; spRefreshPartyFlag re-checks it.
function spPartyOn() { try { return localStorage.getItem('lc_party_on') === '1'; } catch { return false; } }
async function spRefreshPartyFlag(activeKey) {
  try {
    const d = await spGet('/api/student/party');
    const on = !!(d.info && d.info.enabled && !d.signupBefore) || !!d.game;
    if (on !== spPartyOn()) { try { localStorage.setItem('lc_party_on', on ? '1' : '0'); } catch {} spRenderHeader(activeKey, true); }
  } catch {}
}
function spRenderHeader(activeKey, noRefresh) {
  if (!noRefresh) setTimeout(() => spRefreshPartyFlag(activeKey), 0);
  const top = document.getElementById('spHeader');
  if (top) {
    const s = spGetSession();
    top.innerHTML = `
      <div class="sp-header-inner">
        <a href="student-portal.html" class="sp-brand">
          <img class="sp-brand-mark" src="logo.png" alt="Tommy LC">
          <span class="sp-brand-text">Tommy LC</span>
        </a>
        <div class="sp-header-right">
          <span class="sp-header-name">${spEscapeHtml(s ? s.name : '')}</span>
          <button class="sp-logout-btn" onclick="spOpenFeedback()" title="Suggest an idea or send a complaint"><i class="fas fa-comment-dots"></i><span class="sp-dot" id="spFbDot" style="display:none"></span></button>
          <button class="sp-logout-btn" onclick="spStartTutorial()" title="Take the tour"><i class="fas fa-circle-question"></i></button>
          <button class="sp-logout-btn" onclick="spLogout()" title="Sign out"><i class="fas fa-arrow-right-from-bracket"></i></button>
        </div>
      </div>`;
    spRefreshFeedbackDot();
  }
  const tabs = document.getElementById('spTabbar');
  if (tabs) {
    const items = [
      { key: 'home', href: 'student-portal.html', icon: 'fa-house', label: 'Home' },
      { key: 'profile', href: 'student-account.html', icon: 'fa-user', label: 'Profile' },
      { key: 'vocab', href: 'student-vocab.html', icon: 'fa-lightbulb', label: 'Vocab' },
      { key: 'support', href: 'student-support.html', icon: 'fa-comments', label: 'Support' },
      ...(spPartyOn() ? [{ key: 'party', href: 'student-party.html', icon: 'fa-champagne-glasses', label: 'Party' }] : []),
    ];
    tabs.innerHTML = `
      <div class="sp-tabbar-inner">
        ${items.map(it => `<a href="${it.href}" class="sp-tab${activeKey===it.key?' on':''}"><i class="fas ${it.icon}"></i>${esc(it.label)}</a>`).join('')}
      </div>`;
  }
}
