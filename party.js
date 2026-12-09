// New Year party: RSVP + live games (Quiz, Mafia, Sea Battle).
// Game state lives in memory (one party, one game at a time, short-lived); RSVPs, the
// party details and the quiz questions are persisted. Students poll GET /api/student/party
// every ~1.5s; staff drive the game from party.html. Phase changes that depend on time
// (quiz question timeout) are applied lazily by tick() on every read — no timers.
module.exports = function (app, pool) {
  pool.query(`CREATE TABLE IF NOT EXISTS party_rsvps (
    student_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())`)
    .then(() => pool.query('ALTER TABLE party_rsvps ADD COLUMN IF NOT EXISTS checked_in_at TIMESTAMPTZ'))
    .then(() => pool.query(`CREATE TABLE IF NOT EXISTS party_removed (
      student_id TEXT PRIMARY KEY, reason TEXT, removed_at TIMESTAMPTZ DEFAULT NOW())`))
    .catch(e => console.warn('[party]', e.message));

  // The sign-up list and game controls are for administration only: CEO, Head Admin, Manager, Admin.
  // (Mounted at /api/party, after the global staff-auth middleware has set req.user.)
  const ADMIN_TITLES = ['ceo', 'head admin', 'manager', 'admin'];
  app.use('/api/party', (req, res, next) => {
    const u = req.user || {};
    const roles = (Array.isArray(u.roles) && u.roles.length ? u.roles : [u.title]).map(r => String(r || '').trim().toLowerCase());
    if (!roles.some(r => ADMIN_TITLES.includes(r))) return res.status(403).json({ error: 'The party list is only available to CEO, Manager and Admin accounts.' });
    next();
  });

  const DEFAULT_QUIZ = [
    { q: 'In which country did the tradition of New Year fireworks begin?', options: ['China', 'Italy', 'Brazil', 'Spain'], correct: 0 },
    { q: 'What do people in Spain eat at midnight on New Year’s Eve?', options: ['12 grapes', '12 olives', '12 cookies', '12 cherries'], correct: 0 },
    { q: 'Which song is traditionally sung at midnight in English-speaking countries?', options: ['Jingle Bells', 'Auld Lang Syne', 'Happy Birthday', 'Yesterday'], correct: 1 },
    { q: 'Which city hosts the famous Times Square Ball Drop?', options: ['London', 'Sydney', 'New York', 'Paris'], correct: 2 },
    { q: 'Which is the first big city to welcome the New Year (Sydney, Moscow, Tashkent, London)?', options: ['Moscow', 'Tashkent', 'London', 'Sydney'], correct: 3 },
    { q: 'What is the traditional New Year’s Eve drink that “pops”?', options: ['Champagne', 'Milk', 'Tea', 'Lemonade'], correct: 0 },
    { q: 'Which animal is the symbol of the year 2027 in the Chinese zodiac?', options: ['Goat', 'Rabbit', 'Dragon', 'Pig'], correct: 0 },
    { q: 'What do we usually make on 1 January to improve our lives?', options: ['A resolution', 'A revolution', 'A reservation', 'A recipe'], correct: 0 },
    { q: 'Choose the correct sentence.', options: ['I will travel next year.', 'I travel will next year.', 'I will travelling next year.', 'I am will travel next year.'], correct: 0 },
    { q: 'Which word means "the night before a holiday"?', options: ['Eve', 'Even', 'Evening', 'Ever'], correct: 0 },
    { q: 'Complete: "Happy New ___!"', options: ['Year', 'Years', 'Yearly', 'Yeah'], correct: 0 },
    { q: 'Which month comes right after December?', options: ['January', 'November', 'February', 'October'], correct: 0 },
    { q: 'What is the past simple of "make"?', options: ['made', 'maked', 'making', 'makes'], correct: 0 },
    { q: 'What is the opposite of "begin"?', options: ['end', 'start', 'open', 'join'], correct: 0 },
    { q: 'Which of these is something you hang on a New Year tree?', options: ['Ornaments', 'Ornaments’ roots', 'Pillows', 'Plates'], correct: 0 },
    { q: 'How many months are there in a year?', options: ['12', '10', '13', '11'], correct: 0 },
    { q: 'Choose the correct form: "She ___ a gift for you yesterday."', options: ['bought', 'buyed', 'buys', 'buying'], correct: 0 },
  ];
  const QUESTION_SECONDS = 20;

  async function getCfg(key, fallback) {
    try {
      const r = await pool.query('SELECT value FROM app_config WHERE key=$1', [key]);
      return r.rows[0] ? JSON.parse(r.rows[0].value) : fallback;
    } catch { return fallback; }
  }
  async function setCfg(key, val) {
    await pool.query(`INSERT INTO app_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$2`, [key, JSON.stringify(val)]);
  }
  const nameOf = s => `${s.first_name || ''} ${s.last_name || ''}`.trim();
  const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

  // Shuffle each question's options (and track the correct index) so a default list isn't "always A".
  const shuffleOptions = qs => qs.map(q => {
    const idx = shuffle(q.options.map((_, i) => i));
    return { ...q, options: idx.map(i => q.options[i]), correct: idx.indexOf(q.correct) };
  });
  // The host's own saved questions keep their order; the built-in starter set gets shuffled options.
  const getQuestions = async () => { const saved = await getCfg('party_quiz', null); return saved || shuffleOptions(DEFAULT_QUIZ); };
  let game = null, gameSeq = 0, botSeq = 0;
  // Pre-registration for games: checked-in students tap a game to queue; the host opens that game
  // and everyone queued is put straight into its lobby. In memory (a server restart empties it).
  const queues = { battle: new Map(), mafia: new Map() };
  const lastResults = new Map(); // student id -> { game, text } from the most recent finished game
  const GAME_LABEL = { battle: 'Quiz', mafia: 'Mafia', quiz: 'Quiz' };
  function resultFor(g, sid) {
    if (g.type === 'battle') {
      const t = teamOf(g, sid); if (!t || g.phase !== 'over') return null;
      return g.winner === 'draw' ? 'It was a draw' : g.winner === t ? 'Your team won 🏆' : 'Your team lost — good game!';
    }
    if (g.type === 'mafia') {
      const p = g.players.get(sid); if (!p || !p.role || g.phase !== 'over') return null;
      return `You were ${p.role} — ${g.winner === 'town' ? 'the town won' : 'the mafia won'}`;
    }
    if (g.type === 'quiz' && g.phase === 'finished' && g.players.has(sid)) return `Rank ${quizRank(g, sid)} of ${g.players.size}`;
    return null;
  }
  function finishGame() { // remember each player's result so their phone can show it on the waiting screen
    if (!game) return;
    const ids = game.type === 'battle' ? [...game.teams.A.members.keys(), ...game.teams.B.members.keys()] : [...game.players.keys()];
    for (const id of ids) { const text = resultFor(game, id); if (text) lastResults.set(id, { game: GAME_LABEL[game.type], text }); }
  }
  function adoptQueue(g) {
    const q = queues[g.type]; if (!q) return;
    if (g.type === 'mafia') for (const [id, name] of q) g.players.set(id, name);
    else for (const [id, name] of shuffle([...q])) { // battle: balance the two teams, players can still switch
      const t = g.teams.A.members.size <= g.teams.B.members.size ? 'A' : 'B'; g.teams[t].members.set(id, name);
    }
    q.clear();
  } // null | quiz | mafia

  /* ───────── QUIZ ───────── */
  function quizTick(g) {
    if (g.phase !== 'question') return;
    const answered = Object.keys(g.answers[g.qi] || {}).length;
    if (Date.now() >= g.endsAt || (g.players.size && answered >= g.players.size)) g.phase = 'reveal';
  }
  function quizStartQuestion(g) {
    g.phase = 'question'; g.startedAt = Date.now(); g.endsAt = g.startedAt + QUESTION_SECONDS * 1000;
    g.answers[g.qi] = {};
  }
  function quizBoard(g, n) {
    return [...g.players.entries()].map(([id, name]) => ({ id, name, score: g.scores[id] || 0 }))
      .sort((a, b) => b.score - a.score).slice(0, n).map((r, i) => ({ ...r, rank: i + 1 }));
  }
  function quizAnswer(g, sid, choice) {
    quizTick(g);
    if (g.phase !== 'question' || !g.players.has(sid)) throw new Error('Not accepting answers right now.');
    const ans = g.answers[g.qi];
    if (ans[sid]) throw new Error('Already answered.');
    const q = g.questions[g.qi];
    const ok = Number(choice) === q.correct;
    const pts = ok ? Math.round(500 + 500 * (1 - Math.min(1, (Date.now() - g.startedAt) / (QUESTION_SECONDS * 1000)))) : 0;
    ans[sid] = { choice: Number(choice), pts };
    g.scores[sid] = (g.scores[sid] || 0) + pts;
    quizTick(g);
  }
  function quizRank(g, sid) {
    const all = [...g.players.keys()].sort((a, b) => (g.scores[b] || 0) - (g.scores[a] || 0));
    const i = all.indexOf(sid); return i < 0 ? null : i + 1;
  }
  function quizView(g, sid, isHost) { // isHost: host/big-screen views may show everyone's names; students never do
    const q = g.questions[g.qi];
    const v = { type: 'quiz', id: g.id, phase: g.phase, joined: g.players.has(sid), playerCount: g.players.size,
      qIndex: g.qi, qTotal: g.questions.length };
    if (g.phase === 'question') {
      v.question = { q: q.q, options: q.options };
      v.msLeft = Math.max(0, g.endsAt - Date.now());
      v.totalMs = QUESTION_SECONDS * 1000;
      v.answered = Object.keys(g.answers[g.qi]).length;
      v.myAnswer = g.answers[g.qi][sid] ? g.answers[g.qi][sid].choice : null;
    }
    if (g.phase === 'reveal') {
      const a = g.answers[g.qi];
      v.question = { q: q.q, options: q.options };
      v.correct = q.correct;
      v.counts = q.options.map((_, i) => Object.values(a).filter(x => x.choice === i).length);
      v.myAnswer = a[sid] ? a[sid].choice : null;
      v.myPoints = a[sid] ? a[sid].pts : 0;
      if (isHost) v.board = quizBoard(g, 5);
    }
    if (g.phase === 'finished' && isHost) v.board = quizBoard(g, 10);
    v.myRank = quizRank(g, sid);
    v.myScore = g.scores[sid] || 0;
    if (isHost) v.players = [...g.players.values()];
    return v;
  }

  /* ───────── MAFIA ───────── */
  const alive = g => [...g.players.entries()].filter(([, p]) => p.alive);
  const aliveByRole = (g, r) => alive(g).filter(([, p]) => p.role === r);
  function mafiaNew(players, count) {
    const ids = shuffle([...players.keys()]);
    const n = ids.length;
    const maxM = Math.max(1, Math.ceil(n / 2) - 1);
    const mafiaN = count ? Math.min(maxM, Math.max(1, Number(count))) : Math.max(1, Math.floor(n / 4));
    const roles = {};
    ids.forEach((id, i) => {
      roles[id] = i < mafiaN ? 'mafia' : i === mafiaN ? 'doctor' : (i === mafiaN + 1 && n >= 6) ? 'detective' : 'civilian';
    });
    const m = new Map();
    for (const [id, name] of players) m.set(id, { name, role: roles[id], alive: true });
    return m;
  }
  function pushLog(g, text) { g.log.push({ round: g.round, text }); }
  function startNight(g) {
    g.phase = 'night'; g.night = { kills: {}, save: null, check: null }; g.votes = {};
  }
  function nightDone(g) {
    const needMafia = aliveByRole(g, 'mafia').every(([id]) => g.night.kills[id]);
    const needDoc = aliveByRole(g, 'doctor').every(() => g.night.save);
    const needDet = aliveByRole(g, 'detective').every(() => g.night.check);
    return needMafia && needDoc && needDet;
  }
  function checkWin(g) {
    const m = aliveByRole(g, 'mafia').length, others = alive(g).length - m;
    if (m === 0) { g.phase = 'over'; g.winner = 'town'; pushLog(g, 'All mafia have been found. The town wins!'); return true; }
    if (m >= others) { g.phase = 'over'; g.winner = 'mafia'; pushLog(g, 'The mafia outnumber the town. The mafia wins!'); return true; }
    return false;
  }
  function plurality(votes) {
    const c = {};
    for (const t of Object.values(votes)) if (t && t !== 'skip') c[t] = (c[t] || 0) + 1;
    const max = Math.max(0, ...Object.values(c));
    if (!max) return null;
    const top = Object.keys(c).filter(k => c[k] === max);
    return top.length === 1 ? top[0] : null; // a tie eliminates nobody
  }
  function resolveNight(g) {
    const kills = Object.values(g.night.kills);
    let victim = null;
    if (kills.length) {
      const c = {}; kills.forEach(t => c[t] = (c[t] || 0) + 1);
      const max = Math.max(...Object.values(c));
      victim = shuffle(Object.keys(c).filter(k => c[k] === max))[0];
    }
    const chk = g.night.check;
    if (chk) {
      for (const [did] of aliveByRole(g, 'detective')) {
        (g.private[did] = g.private[did] || []).push(`Night ${g.round}: ${g.players.get(chk).name} is ${g.players.get(chk).role === 'mafia' ? 'MAFIA' : 'NOT mafia'}.`);
      }
    }
    if (victim && victim === g.night.save) pushLog(g, 'Night passed. Somebody was attacked, but the doctor saved them — nobody died.');
    else if (victim) { g.players.get(victim).alive = false; pushLog(g, `Night passed. ${g.players.get(victim).name} was killed (${g.players.get(victim).role}).`); }
    else pushLog(g, 'Night passed. Nobody died.');
    if (!checkWin(g)) g.phase = 'day';
  }
  function resolveVote(g) {
    const t = plurality(g.votes);
    if (t) { g.players.get(t).alive = false; pushLog(g, `The town voted out ${g.players.get(t).name} (${g.players.get(t).role}).`); }
    else pushLog(g, 'The vote was tied or skipped — nobody was eliminated.');
    if (!checkWin(g)) { g.round++; startNight(g); }
  }
  // ── Rehearsal bots (host adds them in a lobby): they answer, act and vote on their own.
  const isBot = id => String(id).startsWith('bot_');
  const pick = arr => arr[Math.floor(Math.random() * arr.length)];
  function mafiaBots(g) {
    if (g.phase === 'night') {
      const al = alive(g);
      for (const [id, p] of al) {
        if (!isBot(id)) continue;
        if (p.role === 'mafia' && !g.night.kills[id]) { const t = al.filter(([, q]) => q.role !== 'mafia'); if (t.length) g.night.kills[id] = pick(t)[0]; }
        else if (p.role === 'doctor' && !g.night.save) g.night.save = pick(al)[0];
        else if (p.role === 'detective' && !g.night.check) g.night.check = pick(al)[0];
      }
    } else if (g.phase === 'vote') {
      const al = alive(g);
      for (const [id] of al) if (isBot(id) && !g.votes[id]) { const t = al.filter(([x]) => x !== id); g.votes[id] = t.length && Math.random() < .85 ? pick(t)[0] : 'skip'; }
    }
  }
  function mafiaTick(g) {
    mafiaBots(g);
    if (g.phase === 'night' && nightDone(g)) resolveNight(g);
    else if (g.phase === 'vote' && alive(g).every(([id]) => g.votes[id])) resolveVote(g);
  }
  function mafiaAct(g, sid, target) {
    mafiaTick(g);
    const me = g.players.get(sid);
    if (!me || !me.alive) throw new Error('You are not in play.');
    if (g.phase === 'vote') {
      if (target !== 'skip' && !(g.players.get(target) || {}).alive) throw new Error('Pick a living player.');
      g.votes[sid] = target;
    } else if (g.phase === 'night') {
      if (!(g.players.get(target) || {}).alive) throw new Error('Pick a living player.');
      if (me.role === 'mafia') { if (g.players.get(target).role === 'mafia') throw new Error('Pick someone outside the mafia.'); g.night.kills[sid] = target; }
      else if (me.role === 'doctor') g.night.save = target;
      else if (me.role === 'detective') g.night.check = target;
      else throw new Error('Civilians sleep at night.');
    } else throw new Error('Nothing to do right now.');
    mafiaTick(g);
  }
  function mafiaView(g, sid, isHost, screen) {
    mafiaTick(g);
    const me = g.phase === 'lobby' ? null : g.players.get(sid);
    const v = { type: 'mafia', id: g.id, me: sid, phase: g.phase, joined: g.players.has(sid), playerCount: g.players.size, round: g.round,
      log: g.log.slice(-8), winner: g.winner || null };
    if (g.phase === 'lobby') { if (isHost || screen) v.players = [...g.players.values()]; }
    else v.players = [...g.players.entries()].map(([id, p]) => ({ id, name: p.name, alive: p.alive,
      role: (isHost || g.phase === 'over' || (!p.alive) || (me && me.role === 'mafia' && p.role === 'mafia')) ? p.role : undefined }));
    if (me) {
      v.myRole = g.phase === 'lobby' ? null : me.role; v.myAlive = me.alive; v.private = g.private[sid] || [];
      if (me.alive) {
        if (g.phase === 'night' && me.role !== 'civilian') {
          const done = me.role === 'mafia' ? g.night.kills[sid] : me.role === 'doctor' ? g.night.save : g.night.check;
          v.action = { kind: me.role === 'mafia' ? 'kill' : me.role === 'doctor' ? 'save' : 'check', done: !!done };
        } else if (g.phase === 'vote') v.action = { kind: 'vote', done: !!g.votes[sid] };
      }
    }
    if (isHost && g.phase === 'night') v.nightProgress = { kills: Object.keys(g.night.kills).length, save: !!g.night.save, check: !!g.night.check };
    if (isHost && g.phase === 'vote') v.voted = Object.keys(g.votes).length;
    v.mafiaCount = g.mafiaCount;
    return v;
  }


  /* ───────── SEA BATTLE (2 teams, quiz answers earn shots) ───────── */
  const N = 10, FLEET = [5, 4, 3, 3, 2], SHOT_CAP = 3, FIRE_SECONDS = 30;
  const TEAM_NAME = { A: 'Red 🔴', B: 'Blue 🔵' }, OTHER = { A: 'B', B: 'A' };
  const ck = (r, c) => r + ',' + c;
  const coord = (r, c) => String.fromCharCode(65 + c) + (r + 1);
  const shipCells = s => { const o = []; for (let i = 0; i < s.len; i++) o.push(s.h ? [s.r, s.c + i] : [s.r + i, s.c]); return o; };
  function validFleet(ships) {
    if (!Array.isArray(ships) || ships.length !== FLEET.length) return null;
    if (ships.map(s => Number(s.len)).sort((a, b) => b - a).join() !== FLEET.join()) return null;
    const used = new Set(), out = [];
    for (const s of ships) {
      const sh = { len: Number(s.len), r: Number(s.r), c: Number(s.c), h: !!s.h };
      for (const [r, c] of shipCells(sh)) {
        if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0 || r >= N || c >= N || used.has(ck(r, c))) return null;
        used.add(ck(r, c));
      }
      out.push({ ...sh, cells: shipCells(sh) });
    }
    return out;
  }
  function randomFleet() {
    for (;;) {
      const used = new Set(), out = []; let ok = true;
      for (const len of FLEET) {
        let placed = false;
        for (let t = 0; t < 300 && !placed; t++) {
          const h = Math.random() < .5;
          const sh = { len, h, r: Math.floor(Math.random() * (h ? N : N - len + 1)), c: Math.floor(Math.random() * (h ? N - len + 1 : N)) };
          const cells = shipCells(sh);
          if (cells.some(([a, b]) => used.has(ck(a, b)))) continue;
          cells.forEach(([a, b]) => used.add(ck(a, b))); out.push({ ...sh, cells }); placed = true;
        }
        if (!placed) { ok = false; break; }
      }
      if (ok) return out;
    }
  }
  const newTeam = () => ({ members: new Map(), ships: null, ready: false, incoming: {}, shotsLeft: 0, earned: 0 });
  const isSunk = (t, ship) => ship.cells.every(([r, c]) => t.incoming[ck(r, c)] === 'hit');
  const sunkCount = t => (t.ships || []).filter(s => isSunk(t, s)).length;
  const hitCount = t => Object.values(t.incoming).filter(v => v === 'hit').length;
  const teamOf = (g, sid) => g.teams.A.members.has(sid) ? 'A' : g.teams.B.members.has(sid) ? 'B' : null;
  const bAllPlayers = g => g.teams.A.members.size + g.teams.B.members.size;

  function battleStartQuestion(g) {
    g.phase = 'question'; g.startedAt = Date.now(); g.endsAt = g.startedAt + QUESTION_SECONDS * 1000; g.answers[g.qi] = {};
  }
  function battleToFire(g) {
    const q = g.questions[g.qi], a = g.answers[g.qi] || {};
    for (const t of ['A', 'B']) {
      const n = [...g.teams[t].members.keys()].filter(id => a[id] && a[id].choice === q.correct).length;
      g.teams[t].earned = n; g.teams[t].shotsLeft = Math.min(SHOT_CAP, n);
    }
    pushB(g, `Question ${g.qi + 1}: ${TEAM_NAME.A} earned ${g.teams.A.shotsLeft} shot(s), ${TEAM_NAME.B} earned ${g.teams.B.shotsLeft}.`);
    g.phase = 'fire'; g.fireEnds = Date.now() + FIRE_SECONDS * 1000;
  }
  function pushB(g, text) { g.log.push({ text }); }
  function battleFinish(g) {
    g.phase = 'over';
    const a = sunkCount(g.teams.B), b = sunkCount(g.teams.A); // ships each team has sunk
    const ha = hitCount(g.teams.B), hb = hitCount(g.teams.A);
    g.winner = a !== b ? (a > b ? 'A' : 'B') : ha !== hb ? (ha > hb ? 'A' : 'B') : 'draw';
    pushB(g, g.winner === 'draw' ? 'The battle ends in a draw!' : `${TEAM_NAME[g.winner]} wins the battle!`);
  }
  function battleBots(g) {
    if (g.phase === 'question' && Date.now() - g.startedAt > 4000) {
      const a = g.answers[g.qi], q = g.questions[g.qi];
      for (const t of ['A', 'B']) for (const id of g.teams[t].members.keys())
        if (isBot(id) && !a[id]) a[id] = { choice: Math.random() < .55 ? q.correct : Math.floor(Math.random() * q.options.length) };
    }
    if (g.phase === 'fire') for (const t of ['A', 'B']) { // a team made only of bots fires its shots at random
      const T = g.teams[t];
      if (!T.members.size || ![...T.members.keys()].every(isBot) || T.shotsLeft <= 0) continue;
      const en = g.teams[OTHER[t]]; const free = [];
      for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (!en.incoming[ck(r, c)]) free.push([r, c]);
      while (T.shotsLeft > 0 && free.length && g.phase === 'fire') { const [r, c] = free.splice(Math.floor(Math.random() * free.length), 1)[0]; battleFire(g, [...T.members.keys()][0], r, c, true); }
    }
  }
  function battleTick(g) {
    if (g.__inBots) return; g.__inBots = true; try { battleBots(g); } finally { g.__inBots = false; }
    if (g.phase === 'question') {
      const total = bAllPlayers(g), answered = Object.keys(g.answers[g.qi] || {}).length;
      if (Date.now() >= g.endsAt || (total && answered >= total)) battleToFire(g);
    }
    if (g.phase === 'fire' && (Date.now() >= g.fireEnds || (g.teams.A.shotsLeft === 0 && g.teams.B.shotsLeft === 0))) g.phase = 'result';
  }
  function battleAnswer(g, sid, choice) {
    battleTick(g);
    if (g.phase !== 'question' || !teamOf(g, sid)) throw new Error('Not accepting answers right now.');
    if (g.answers[g.qi][sid]) throw new Error('Already answered.');
    g.answers[g.qi][sid] = { choice: Number(choice) };
    battleTick(g);
  }
  function battleFire(g, sid, r, c, fromBot) {
    if (!fromBot) battleTick(g);
    const t = teamOf(g, sid);
    if (g.phase !== 'fire' || !t) throw new Error('You can’t fire right now.');
    const me = g.teams[t], en = g.teams[OTHER[t]];
    if (me.shotsLeft <= 0) throw new Error('Your team has no shots left.');
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || c < 0 || r >= N || c >= N) throw new Error('Bad cell.');
    if (en.incoming[ck(r, c)]) throw new Error('Already fired there.');
    const ship = en.ships.find(s => s.cells.some(([a, b]) => a === r && b === c));
    en.incoming[ck(r, c)] = ship ? 'hit' : 'miss'; me.shotsLeft--;
    let msg = `${TEAM_NAME[t]} fired at ${coord(r, c)} — ${ship ? 'HIT' : 'miss'}`;
    if (ship && isSunk(en, ship)) msg += `, and sank a ${ship.len}-cell ship!`;
    pushB(g, msg);
    if (en.ships.every(s => isSunk(en, s))) { g.phase = 'over'; g.winner = t; pushB(g, `${TEAM_NAME[t]} destroyed the whole fleet and wins!`); }
    else if (!fromBot) battleTick(g);
  }
  function battleGrids(t, reveal) {
    const own = [], seen = [];
    const at = {}; (t.ships || []).forEach(s => s.cells.forEach(([r, c]) => at[ck(r, c)] = s));
    for (let r = 0; r < N; r++) {
      let o = '', e = '';
      for (let c = 0; c < N; c++) {
        const k = ck(r, c), inc = t.incoming[k], sh = at[k];
        o += sh ? (inc === 'hit' ? 'X' : 'S') : (inc === 'miss' ? 'o' : '.');
        e += inc === 'miss' ? 'o' : inc === 'hit' ? (isSunk(t, sh) ? '#' : 'X') : (reveal && sh ? 'S' : '.');
      }
      own.push(o); seen.push(e);
    }
    return { own, seen };
  }
  function battleView(g, sid, screen) {
    battleTick(g);
    const my = sid ? teamOf(g, sid) : null;
    const v = { type: 'battle', id: g.id, phase: g.phase, joined: !!my, myTeam: my, playerCount: bAllPlayers(g), qIndex: g.qi, qTotal: g.questions.length,
      winner: g.winner || null, log: g.log.slice(-8), N, fleet: FLEET,
      teams: {} };
    for (const t of ['A', 'B']) {
      const T = g.teams[t];
      v.teams[t] = { name: TEAM_NAME[t], count: T.members.size, ready: T.ready, sunkEnemy: sunkCount(g.teams[OTHER[t]]), fleetSize: FLEET.length,
        shotsLeft: T.shotsLeft, earned: T.earned };
      if (screen) v.teams[t].names = [...T.members.values()];
    }
    const q = g.questions[g.qi];
    if (g.phase === 'question') {
      v.question = { q: q.q, options: q.options }; v.msLeft = Math.max(0, g.endsAt - Date.now()); v.totalMs = QUESTION_SECONDS * 1000;
      v.answered = Object.keys(g.answers[g.qi]).length; v.myAnswer = sid && g.answers[g.qi][sid] ? g.answers[g.qi][sid].choice : null;
    }
    if (g.phase === 'fire' || g.phase === 'result') {
      v.question = { q: q.q, options: q.options }; v.correct = q.correct;
      v.myAnswer = sid && g.answers[g.qi][sid] ? g.answers[g.qi][sid].choice : null;
      if (g.phase === 'fire') { v.msLeft = Math.max(0, g.fireEnds - Date.now()); v.totalMs = FIRE_SECONDS * 1000; }
    }
    if (g.phase === 'placement' && my) { v.myFleet = g.teams[my].ships ? g.teams[my].ships.map(({ len, r, c, h }) => ({ len, r, c, h })) : null; }
    if (g.phase !== 'lobby' && g.phase !== 'placement') {
      const reveal = g.phase === 'over';
      const A = battleGrids(g.teams.A, reveal), B = battleGrids(g.teams.B, reveal);
      if (screen) { v.boards = { A: A.seen, B: B.seen }; }
      else if (my) { v.myBoard = (my === 'A' ? A : B).own; v.enemyBoard = (my === 'A' ? B : A).seen; v.myShots = g.teams[my].shotsLeft; }
    }
    return v;
  }

  /* ───────── shared ───────── */
  function gameView(sid, isHost, screen) {
    if (!game) return null;
    if (game.type === 'quiz') { quizTick(game); return quizView(game, sid, isHost); }
    if (game.type === 'battle') return battleView(game, sid === '__host__' ? null : sid, isHost);
    return mafiaView(game, sid, isHost, screen);
  }

  /* ───────── student routes ───────── */
  // Party start as epoch ms (Tashkent is UTC+5, no DST). Falls back to 00:00 when the time isn't a valid HH:MM.
  function startMs(info) {
    if (!info || !/^\d{4}-\d{2}-\d{2}$/.test(info.date || '')) return null;
    const m = /^(\d{1,2})[:.](\d{2})$/.exec(String(info.time || '').trim());
    const hh = m && +m[1] < 24 && +m[2] < 60 ? String(m[1]).padStart(2, '0') + ':' + m[2] : '00:00';
    return Date.parse(`${info.date}T${hh}:00+05:00`);
  }
  // Sign-up closes at the end of the deadline day (23:59:59 Tashkent).
  const deadlineMs = info => /^\d{4}-\d{2}-\d{2}$/.test(info.deadline || '') ? Date.parse(`${info.deadline}T23:59:59.999+05:00`) : null;
  // Hidden test accounts (students.is_test) skip the start-time gate so the whole flow can be rehearsed before the party.
  const timing = (info, student) => { const st = startMs(info); return { startsAt: st, deadlineAt: deadlineMs(info), serverNow: Date.now(), checkinOpen: st == null || Date.now() >= st || !!(student && student.is_test) }; };
  const todayTz = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' }); // YYYY-MM-DD
  // Inactive students (not enrolled in any group) can't register; hidden test accounts are exempt.
  async function inGroup(student) {
    if (student.is_test) return true;
    const r = await pool.query('SELECT 1 FROM groups WHERE student_ids @> to_jsonb($1::text) LIMIT 1', [student.id]);
    return r.rows.length > 0;
  }
  const shortName = s => `${s.first_name || ''} ${(s.last_name || '').slice(0, 1)}${s.last_name ? '.' : ''}`.trim();
  async function rsvpState(info, sid) {
    const [mine, all] = await Promise.all([
      pool.query('SELECT checked_in_at FROM party_rsvps WHERE student_id=$1', [sid]),
      pool.query(`SELECT s.first_name, s.last_name FROM party_rsvps r JOIN students s ON s.id=r.student_id ORDER BY r.created_at`),
    ]);
    const going = !!mine.rows[0], count = all.rows.length;
    const before = !!(info.opensAt && todayTz() < info.opensAt);
    const pastDeadline = !!(info.deadline && todayTz() > info.deadline);
    const full = !!(info.capacity && count >= info.capacity);
    return { going, checkedIn: !!(mine.rows[0] && mine.rows[0].checked_in_at), count, names: all.rows.map(shortName), before, ended: pastDeadline, closed: !going && (before || pastDeadline || full), closedWhy: before ? 'before' : pastDeadline ? 'deadline' : full ? 'full' : null };
  }
  app.get('/api/student/party', async (req, res) => {
    try {
      const sid = req.student.id;
      const info = await getCfg('party_info', { enabled: false });
      const st = await rsvpState(info, sid);
      const grouped = await inGroup(req.student);
      const removed = (await pool.query('SELECT reason, removed_at FROM party_removed WHERE student_id=$1', [sid])).rows[0] || null;
      res.json({ info, ...timing(info, req.student), queue: { battle: queues.battle.has(sid), mafia: queues.mafia.has(sid) }, queueCounts: { battle: queues.battle.size, mafia: queues.mafia.size }, lastResult: lastResults.get(sid) || null, signupBefore: st.before, regEnded: st.ended, eligible: grouped && Number(req.student.balance || 0) >= 0, notInGroup: !grouped, removed: removed && !st.going ? { reason: removed.reason, at: removed.removed_at } : null, going: st.going, checkedIn: st.checkedIn, goingCount: st.count, closed: st.closed, closedWhy: st.closedWhy, game: gameView(sid, false) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/student/party/rsvp', async (req, res) => {
    try {
      const info = await getCfg('party_info', { enabled: false });
      if (!info.enabled) return res.status(400).json({ error: 'Registration is not open yet.' });
      // Only students whose balance is not negative (zero counts as positive) may sign up (staff can still add anyone by hand).
      if (!(await inGroup(req.student))) return res.status(403).json({ error: 'Registration is only for active students who are enrolled in a group. Please contact the office.' });
      if (Number(req.student.balance || 0) < 0) return res.status(403).json({ error: 'Registration is only for students with a positive balance. Please contact the office.' });
      const st = await rsvpState(info, req.student.id);
      if (st.closed) return res.status(400).json({ error: st.closedWhy === 'full' ? 'Sorry, the party is full.' : st.closedWhy === 'before' ? `Registration opens on ${info.opensAt}.` : 'Registration has closed.' });
      await pool.query('INSERT INTO party_rsvps(student_id) VALUES($1) ON CONFLICT DO NOTHING', [req.student.id]);
      await pool.query('DELETE FROM party_removed WHERE student_id=$1', [req.student.id]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/student/party/checkin', async (req, res) => {
    try {
      const info = await getCfg('party_info', { enabled: false });
      if (!timing(info, req.student).checkinOpen) return res.status(400).json({ error: `Check-in opens on ${info.date}${info.time ? ' at ' + info.time : ''}.` });
      const r = await pool.query('UPDATE party_rsvps SET checked_in_at = COALESCE(checked_in_at, NOW()) WHERE student_id=$1', [req.student.id]);
      if (!r.rowCount) return res.status(400).json({ error: 'Register for the party first.' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.delete('/api/student/party/rsvp', async (req, res) => {
    try {
      // Cancelling is part of registration: it closes with the registration deadline.
      const info = await getCfg('party_info', { enabled: false });
      if (info.deadline && todayTz() > info.deadline) return res.status(400).json({ error: 'Registration has closed — you can no longer cancel your spot.' });
      await pool.query('DELETE FROM party_rsvps WHERE student_id=$1', [req.student.id]); res.json({ ok: true });
    }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/student/party/join', async (req, res) => {
    try {
      if (!game || game.phase !== 'lobby') return res.status(400).json({ error: 'No game is open to join.' });
      const ok = await pool.query('SELECT checked_in_at FROM party_rsvps WHERE student_id=$1', [req.student.id]);
      if (!ok.rows[0] || !ok.rows[0].checked_in_at) return res.status(403).json({ error: 'Press “I’m here” on the Party page to play.' });
      const name = nameOf(req.student), sid = req.student.id;
      if (game.type === 'battle') {
        const t = req.body && req.body.team;
        if (t !== 'A' && t !== 'B') return res.status(400).json({ error: 'Pick a team.' });
        game.teams.A.members.delete(sid); game.teams.B.members.delete(sid); game.teams[t].members.set(sid, name);
      } else game.players.set(sid, name);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/student/party/answer', (req, res) => {
    try {
      if (!game || (game.type !== 'quiz' && game.type !== 'battle')) throw new Error('No quiz running.');
      (game.type === 'quiz' ? quizAnswer : battleAnswer)(game, req.student.id, req.body.choice); res.json({ ok: true });
    }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/student/party/act', (req, res) => {
    try { if (!game || game.type !== 'mafia') throw new Error('No game running.'); mafiaAct(game, req.student.id, String(req.body.target)); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/student/party/queue', async (req, res) => {
    try {
      const sid = req.student.id, type = req.body.game, on = req.body.on !== false;
      if (!queues[type]) return res.status(400).json({ error: 'Unknown game.' });
      const ok = await pool.query('SELECT checked_in_at FROM party_rsvps WHERE student_id=$1', [sid]);
      if (!ok.rows[0] || !ok.rows[0].checked_in_at) return res.status(403).json({ error: 'Press “I’m here” first.' });
      if (on) {
        // if that game's lobby is already open, go straight in
        if (game && game.type === type && game.phase === 'lobby') {
          if (type === 'mafia') game.players.set(sid, nameOf(req.student));
          else if (!teamOf(game, sid)) game.teams[game.teams.A.members.size <= game.teams.B.members.size ? 'A' : 'B'].members.set(sid, nameOf(req.student));
        } else queues[type].set(sid, nameOf(req.student));
      } else {
        queues[type].delete(sid);
        if (game && game.type === type && game.phase === 'lobby') { if (type === 'mafia') game.players.delete(sid); else { game.teams.A.members.delete(sid); game.teams.B.members.delete(sid); } }
      }
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  const battleTeamOf = req => { if (!game || game.type !== 'battle') throw new Error('No battle running.'); const t = teamOf(game, req.student.id); if (!t) throw new Error('You are not on a team.'); return t; };
  app.post('/api/student/party/battle/place', (req, res) => {
    try {
      const t = battleTeamOf(req); if (game.phase !== 'placement') throw new Error('Placement is over.');
      if (game.teams[t].ready) throw new Error('Your team is already ready.');
      const fleet = validFleet(req.body.ships); if (!fleet) throw new Error('Invalid fleet — ships must fit the grid and not overlap.');
      game.teams[t].ships = fleet; res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/student/party/battle/ready', (req, res) => {
    try {
      const t = battleTeamOf(req); if (game.phase !== 'placement') throw new Error('Placement is over.');
      if (!game.teams[t].ships) throw new Error('Place all your ships first.');
      game.teams[t].ready = true; res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/student/party/battle/fire', (req, res) => {
    try { battleTeamOf(req); battleFire(game, req.student.id, Number(req.body.r), Number(req.body.c)); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* ───────── staff routes (staff token; writes need the 'students' permission) ───────── */
  app.get('/api/party/admin', async (req, res) => {
    try {
      const [info, quiz, rs] = await Promise.all([
        getCfg('party_info', { enabled: false }), getCfg('party_quiz', DEFAULT_QUIZ),
        pool.query(`SELECT s.id, s.first_name, s.last_name, s.phone, r.created_at, r.checked_in_at,
            (SELECT string_agg(g.name, ', ') FROM groups g WHERE g.student_ids @> to_jsonb(s.id::text)) AS groups
          FROM party_rsvps r JOIN students s ON s.id = r.student_id ORDER BY r.created_at`),
      ]);
      res.json({ info, quiz, rsvps: rs.rows.map(r => ({ id: r.id, name: nameOf(r), phone: r.phone || '', groups: r.groups || '', at: r.created_at, checkedIn: !!r.checked_in_at })),
        queues: { battle: [...queues.battle.values()], mafia: [...queues.mafia.values()] }, game: game ? gameView('__host__', true, true) : null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.put('/api/party/info', async (req, res) => {
    try {
      const b = req.body || {};
      await setCfg('party_info', { enabled: !!b.enabled, title: String(b.title || '').slice(0, 120), date: String(b.date || ''),
        time: String(b.time || ''), place: String(b.place || '').slice(0, 200), note: String(b.note || '').slice(0, 500),
        capacity: Math.max(0, parseInt(b.capacity, 10) || 0), opensAt: /^\d{4}-\d{2}-\d{2}$/.test(b.opensAt || '') ? b.opensAt : '', deadline: /^\d{4}-\d{2}-\d{2}$/.test(b.deadline || '') ? b.deadline : '' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/party/students', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      if (q.length < 2) return res.json([]);
      const r = await pool.query(`SELECT s.id, s.first_name, s.last_name FROM students s
        WHERE s.archived IS NOT TRUE AND s.is_test IS NOT TRUE AND s.status NOT IN ('Lead','Trial')
          AND (s.first_name || ' ' || s.last_name) ILIKE $1 ORDER BY s.first_name LIMIT 8`, ['%' + q + '%']);
      res.json(r.rows.map(x => ({ id: x.id, name: nameOf(x) })));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/party/rsvp', async (req, res) => {
    try {
      const st = await pool.query('SELECT 1 FROM students WHERE id=$1', [String(req.body.studentId || '')]);
      if (!st.rows[0]) return res.status(404).json({ error: 'Student not found.' });
      await pool.query('INSERT INTO party_rsvps(student_id) VALUES($1) ON CONFLICT DO NOTHING', [req.body.studentId]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/party/rsvp/:id/checkin', async (req, res) => {
    try {
      await pool.query(`UPDATE party_rsvps SET checked_in_at = ${req.body.value === false ? 'NULL' : 'COALESCE(checked_in_at, NOW())'} WHERE student_id=$1`, [req.params.id]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.delete('/api/party/rsvp/:id', async (req, res) => {
    try { await pool.query('DELETE FROM party_rsvps WHERE student_id=$1', [req.params.id]); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.put('/api/party/quiz', async (req, res) => {
    try {
      const qs = (req.body.questions || []).map(x => ({ q: String(x.q || '').trim(), options: (x.options || []).map(o => String(o).trim()), correct: Number(x.correct) }))
        .filter(x => x.q && x.options.length >= 2 && x.options.every(Boolean) && x.correct >= 0 && x.correct < x.options.length);
      if (!qs.length) return res.status(400).json({ error: 'Add at least one complete question.' });
      await setCfg('party_quiz', qs); res.json({ ok: true, count: qs.length });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/party/game/open', async (req, res) => {
    try {
      const type = req.body.type;
      finishGame();
      if (type === 'quiz') {
        const questions = await getQuestions();
        game = { type: 'quiz', phase: 'lobby', players: new Map(), questions, qi: 0, answers: [], scores: {} };
      } else if (type === 'mafia') {
        game = { type: 'mafia', phase: 'lobby', mafiaCount: null, players: new Map(), round: 1, log: [], private: {}, votes: {}, night: null, winner: null };
      } else if (type === 'battle') {
        const questions = await getQuestions();
        game = { type: 'battle', phase: 'lobby', teams: { A: newTeam(), B: newTeam() }, questions, qi: 0, answers: [], log: [], winner: null };
      } else return res.status(400).json({ error: 'Unknown game.' });
      game.id = ++gameSeq; adoptQueue(game);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/party/game/advance', (req, res) => {
    try {
      const g = game; if (!g) throw new Error('No game open.');
      if (g.type === 'quiz') {
        quizTick(g);
        if (g.phase === 'lobby') { if (!g.players.size) throw new Error('Nobody has joined yet.'); g.qi = 0; quizStartQuestion(g); }
        else if (g.phase === 'question') g.phase = 'reveal';
        else if (g.phase === 'reveal') { if (g.qi + 1 >= g.questions.length) g.phase = 'finished'; else { g.qi++; quizStartQuestion(g); } }
        else throw new Error('The quiz is finished.');
      } else if (g.type === 'battle') {
        battleTick(g);
        if (g.phase === 'lobby') {
          if (!g.teams.A.members.size || !g.teams.B.members.size) throw new Error('Both teams need at least one player.');
          g.phase = 'placement'; pushB(g, 'Place your ships!');
        } else if (g.phase === 'placement') {
          for (const t of ['A', 'B']) if (!g.teams[t].ready) { if (!g.teams[t].ships) g.teams[t].ships = randomFleet(); g.teams[t].ready = true; }
          battleStartQuestion(g);
        } else if (g.phase === 'question') battleToFire(g);
        else if (g.phase === 'fire') g.phase = 'result';
        else if (g.phase === 'result') { if (g.qi + 1 >= g.questions.length) battleFinish(g); else { g.qi++; battleStartQuestion(g); } }
        else throw new Error('The battle is over.');
      } else {
        mafiaTick(g);
        if (g.phase === 'lobby') {
          if (g.players.size < 4) throw new Error('Mafia needs at least 4 players.');
          g.players = mafiaNew(g.players, g.mafiaCount); pushLog(g, 'The game begins. Night falls…'); startNight(g);
        } else if (g.phase === 'night') resolveNight(g);
        else if (g.phase === 'day') { g.phase = 'vote'; g.votes = {}; pushLog(g, 'Time to vote.'); }
        else if (g.phase === 'vote') resolveVote(g);
        else throw new Error('The game is over.');
      }
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/party/game/bots', (req, res) => {
    if (!game || game.phase !== 'lobby' || game.type === 'quiz') return res.status(400).json({ error: 'Open a Quiz or Mafia lobby first.' });
    const n = Math.min(12, Math.max(1, parseInt(req.body.n, 10) || 4));
    for (let i = 0; i < n; i++) {
      const id = 'bot_' + (++botSeq), name = '🤖 Bot ' + botSeq;
      if (game.type === 'mafia') game.players.set(id, name);
      else game.teams[game.teams.A.members.size <= game.teams.B.members.size ? 'A' : 'B'].members.set(id, name);
    }
    res.json({ ok: true });
  });
  app.post('/api/party/game/config', (req, res) => {
    if (!game || game.type !== 'mafia' || game.phase !== 'lobby') return res.status(400).json({ error: 'Only available in the Mafia lobby.' });
    const n = parseInt(req.body.mafiaCount, 10); game.mafiaCount = n > 0 ? n : null; res.json({ ok: true });
  });
  // Big-screen (projector) view — staff-authenticated like the rest of /api/party/*, no hidden roles.
  app.get('/api/party/screen', async (req, res) => {
    try {
      const [info, c] = await Promise.all([getCfg('party_info', { enabled: false }), pool.query('SELECT COUNT(*)::int n FROM party_rsvps')]);
      res.json({ info, ...timing(info), goingCount: c.rows[0].n, game: game ? gameView('__screen__', game.type !== 'mafia', true) : null }); // mafia: never reveal living roles
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/party/game/close', (req, res) => { finishGame(); game = null; res.json({ ok: true }); });
};
