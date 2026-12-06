// New Year party: RSVP + live games (Quiz, Mafia).
// Game state lives in memory (one party, one game at a time, short-lived); RSVPs, the
// party details and the quiz questions are persisted. Students poll GET /api/student/party
// every ~1.5s; staff drive the game from party.html. Phase changes that depend on time
// (quiz question timeout) are applied lazily by tick() on every read — no timers.
module.exports = function (app, pool) {
  pool.query(`CREATE TABLE IF NOT EXISTS party_rsvps (
    student_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())`).catch(e => console.warn('[party]', e.message));

  const DEFAULT_QUIZ = [
    { q: 'In which country did the tradition of New Year fireworks begin?', options: ['China', 'Italy', 'Brazil', 'Spain'], correct: 0 },
    { q: 'What do people in Spain eat at midnight on New Year’s Eve?', options: ['12 grapes', '12 olives', '12 cookies', '12 cherries'], correct: 0 },
    { q: 'Which song is traditionally sung at midnight in English-speaking countries?', options: ['Jingle Bells', 'Auld Lang Syne', 'Happy Birthday', 'Yesterday'], correct: 1 },
    { q: 'Which city hosts the famous Times Square Ball Drop?', options: ['London', 'Sydney', 'New York', 'Paris'], correct: 2 },
    { q: 'Which is the first big city to welcome the New Year (Sydney, Moscow, Tashkent, London)?', options: ['Moscow', 'Tashkent', 'London', 'Sydney'], correct: 3 },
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

  let game = null; // null | quiz | mafia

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
  function quizView(g, sid, isHost) {
    const q = g.questions[g.qi];
    const v = { type: 'quiz', phase: g.phase, joined: g.players.has(sid), playerCount: g.players.size,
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
      v.board = quizBoard(g, 5);
    }
    if (g.phase === 'finished') v.board = quizBoard(g, 10);
    v.myScore = g.scores[sid] || 0;
    if (g.phase === 'lobby' || isHost) v.players = [...g.players.values()];
    return v;
  }

  /* ───────── MAFIA ───────── */
  const alive = g => [...g.players.entries()].filter(([, p]) => p.alive);
  const aliveByRole = (g, r) => alive(g).filter(([, p]) => p.role === r);
  function mafiaNew(players) {
    const ids = shuffle([...players.keys()]);
    const n = ids.length;
    const mafiaN = Math.max(1, Math.floor(n / 4));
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
  function mafiaTick(g) {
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
  function mafiaView(g, sid, isHost) {
    mafiaTick(g);
    const me = g.phase === 'lobby' ? null : g.players.get(sid);
    const v = { type: 'mafia', me: sid, phase: g.phase, joined: g.players.has(sid), playerCount: g.players.size, round: g.round,
      log: g.log.slice(-8), winner: g.winner || null };
    if (g.phase === 'lobby') v.players = [...g.players.values()];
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
    return v;
  }

  /* ───────── shared ───────── */
  function gameView(sid, isHost) {
    if (!game) return null;
    return game.type === 'quiz' ? (quizTick(game), quizView(game, sid, isHost)) : mafiaView(game, sid, isHost);
  }

  /* ───────── student routes ───────── */
  app.get('/api/student/party', async (req, res) => {
    try {
      const sid = req.student.id;
      const [info, mine, cnt] = await Promise.all([
        getCfg('party_info', { enabled: false }),
        pool.query('SELECT 1 FROM party_rsvps WHERE student_id=$1', [sid]),
        pool.query('SELECT COUNT(*)::int n FROM party_rsvps'),
      ]);
      res.json({ info, going: !!mine.rows[0], goingCount: cnt.rows[0].n, game: gameView(sid, false) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/student/party/rsvp', async (req, res) => {
    try {
      const info = await getCfg('party_info', { enabled: false });
      if (!info.enabled) return res.status(400).json({ error: 'Sign-up is not open yet.' });
      await pool.query('INSERT INTO party_rsvps(student_id) VALUES($1) ON CONFLICT DO NOTHING', [req.student.id]);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.delete('/api/student/party/rsvp', async (req, res) => {
    try { await pool.query('DELETE FROM party_rsvps WHERE student_id=$1', [req.student.id]); res.json({ ok: true }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/student/party/join', (req, res) => {
    if (!game || game.phase !== 'lobby') return res.status(400).json({ error: 'No game is open to join.' });
    const name = nameOf(req.student);
    game.players.set(req.student.id, name);
    res.json({ ok: true });
  });
  app.post('/api/student/party/answer', (req, res) => {
    try { if (!game || game.type !== 'quiz') throw new Error('No quiz running.'); quizAnswer(game, req.student.id, req.body.choice); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/student/party/act', (req, res) => {
    try { if (!game || game.type !== 'mafia') throw new Error('No game running.'); mafiaAct(game, req.student.id, String(req.body.target)); res.json({ ok: true }); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });

  /* ───────── staff routes (staff token; writes need the 'students' permission) ───────── */
  app.get('/api/party/admin', async (req, res) => {
    try {
      const [info, quiz, rs] = await Promise.all([
        getCfg('party_info', { enabled: false }), getCfg('party_quiz', DEFAULT_QUIZ),
        pool.query(`SELECT s.id, s.first_name, s.last_name, r.created_at,
            (SELECT string_agg(g.name, ', ') FROM groups g WHERE g.student_ids @> to_jsonb(s.id::text)) AS groups
          FROM party_rsvps r JOIN students s ON s.id = r.student_id ORDER BY r.created_at`),
      ]);
      res.json({ info, quiz, rsvps: rs.rows.map(r => ({ id: r.id, name: nameOf(r), groups: r.groups || '', at: r.created_at })),
        game: game ? gameView('__host__', true) : null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.put('/api/party/info', async (req, res) => {
    try {
      const b = req.body || {};
      await setCfg('party_info', { enabled: !!b.enabled, title: String(b.title || '').slice(0, 120), date: String(b.date || ''),
        time: String(b.time || ''), place: String(b.place || '').slice(0, 200), note: String(b.note || '').slice(0, 500) });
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
      if (type === 'quiz') {
        const questions = await getCfg('party_quiz', DEFAULT_QUIZ);
        game = { type: 'quiz', phase: 'lobby', players: new Map(), questions, qi: 0, answers: [], scores: {} };
      } else if (type === 'mafia') {
        game = { type: 'mafia', phase: 'lobby', players: new Map(), round: 1, log: [], private: {}, votes: {}, night: null, winner: null };
      } else return res.status(400).json({ error: 'Unknown game.' });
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
      } else {
        mafiaTick(g);
        if (g.phase === 'lobby') {
          if (g.players.size < 4) throw new Error('Mafia needs at least 4 players.');
          g.players = mafiaNew(g.players); pushLog(g, 'The game begins. Night falls…'); startNight(g);
        } else if (g.phase === 'night') resolveNight(g);
        else if (g.phase === 'day') { g.phase = 'vote'; g.votes = {}; pushLog(g, 'Time to vote.'); }
        else if (g.phase === 'vote') resolveVote(g);
        else throw new Error('The game is over.');
      }
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ error: e.message }); }
  });
  app.post('/api/party/game/close', (req, res) => { game = null; res.json({ ok: true }); });
};
