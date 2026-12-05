// Seen online rooms. Authoritative server; clients only see their own hand/character.
const { WebSocketServer } = require('ws');
const pad = (n) => String(n).padStart(2, '0');
const ids = (p, n) => Array.from({ length: n }, (_, i) => `${p}_${pad(i + 1)}`);
const MSG = ids('msg', 40), CHR = ids('chr', 20), REP = ids('rep', 60);
const WIN = 7, HAND = 5;
const shuffle = (a) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
const rooms = new Map();
const tok = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
const draw = (r, k, src) => { if (!r.deck[k].length) r.deck[k] = shuffle(src); return r.deck[k].shift(); };
const code = () => { let c; do { c = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(c)); return c; };

function pub(r) {
  return {
    code: r.code, phase: r.phase, round: r.round, admin: r.admin, message: r.message,
    players: r.players.map((p, i) => ({ id: i, name: p.name, score: p.score, played: !!r.plays[i], connected: !!p.ws })),
    replies: r.phase === 'guess' || r.phase === 'judge' ? r.order.map((i) => ({ id: i, reply: r.plays[i].reply })) : [],
    revealed: r.phase === 'judge' ? r.order.map((i) => ({ id: i, author: i, character: r.plays[i].character })) : [],
  };
}
function send(ws, o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
function broadcast(r) {
  r.players.forEach((p, i) => send(p.ws, { t: 'state', you: i, state: pub(r), hand: p.hand, character: r.plays[i] ? r.plays[i].character : p.character || null, secret: r.phase === 'play' ? p.character : null }));
}
function startRound(r) {
  r.phase = 'play'; r.plays = {}; r.guesses = {}; r.message = draw(r, 'msg', MSG);
  r.players.forEach((p, i) => { p.character = i === r.admin ? null : draw(r, 'chr', CHR); });
  broadcast(r);
}
function maybeAdvance(r) {
  const need = r.players.map((_, i) => i).filter((i) => i !== r.admin && r.players[i].ws);
  if (r.phase === 'play' && need.every((i) => r.plays[i])) {
    r.order = shuffle(Object.keys(r.plays).map(Number)); r.phase = 'guess'; broadcast(r);
  } else if (r.phase === 'guess') {
    const g = r.players.map((_, i) => i).filter((i) => r.players[i].ws);
    if (g.every((i) => r.guesses[i])) { r.phase = 'judge'; broadcast(r); }
  }
}
function finish(r, funny) {
  // seen point: correct guess of an author for a reply. like point: admin's pick.
  for (const [gi, gs] of Object.entries(r.guesses)) for (const [replyOwner, guess] of Object.entries(gs)) if (+replyOwner !== +gi && +guess === +replyOwner) r.players[+gi].score++;
  if (r.plays[funny]) r.players[funny].score++;
  const top = Math.max(...r.players.map((p) => p.score));
  if (top >= WIN) { r.phase = 'end'; r.winner = r.players.findIndex((p) => p.score === top); broadcast(r); return; }
  r.round++; r.admin = (r.admin + 1) % r.players.length;
  startRound(r);
}

const http = require('http');
const PORT = process.env.PORT || 8787;
const httpServer = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('seen ok'); });
const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(PORT);
wss.on('connection', (ws) => {
  ws.room = null; ws.pid = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const r = ws.room;
    if (m.t === 'create') {
      const room = { code: code(), phase: 'lobby', players: [], admin: 0, round: 1, plays: {}, guesses: {}, order: [], deck: { msg: shuffle(MSG), chr: shuffle(CHR), rep: shuffle(REP) } };
      rooms.set(room.code, room);
      room.players.push({ name: String(m.name || 'لاعب').slice(0, 20), score: 0, hand: [], ws, token: tok() });
      ws.room = room; ws.pid = 0; send(ws, { t: 'joined', code: room.code, token: room.players[0].token }); broadcast(room);
    } else if (m.t === 'join') {
      const room = rooms.get(String(m.code));
      if (!room) return send(ws, { t: 'error', msg: 'room_not_found' });
      if (room.phase !== 'lobby') return send(ws, { t: 'error', msg: 'already_started' });
      if (room.players.length >= 8) return send(ws, { t: 'error', msg: 'room_full' });
      room.players.push({ name: String(m.name || 'لاعب').slice(0, 20), score: 0, hand: [], ws, token: tok() });
      ws.room = room; ws.pid = room.players.length - 1; send(ws, { t: 'joined', code: room.code, token: room.players[ws.pid].token }); broadcast(room);
    } else if (m.t === 'rejoin') {
      const room = rooms.get(String(m.code));
      const i = room ? room.players.findIndex((p) => p.token && p.token === m.token) : -1;
      if (i < 0) return send(ws, { t: 'error', msg: 'room_not_found' });
      const old = room.players[i].ws; if (old && old !== ws) { old.room = null; try { old.close(); } catch {} }
      room.players[i].ws = ws; ws.room = room; ws.pid = i; broadcast(room);
    } else if (r && m.t === 'start' && ws.pid === 0 && r.phase === 'lobby' && r.players.length >= 3) {
      r.players.forEach((p) => { p.hand = Array.from({ length: HAND }, () => draw(r, 'rep', REP)); });
      startRound(r);
    } else if (r && m.t === 'play' && r.phase === 'play' && ws.pid !== r.admin && !r.plays[ws.pid]) {
      const p = r.players[ws.pid];
      if (!p.hand.includes(m.card)) return;
      p.hand = p.hand.filter((c) => c !== m.card); p.hand.push(draw(r, 'rep', REP));
      r.plays[ws.pid] = { reply: m.card, character: p.character };
      broadcast(r); maybeAdvance(r);
    } else if (r && m.t === 'guess' && r.phase === 'guess' && !r.guesses[ws.pid] && m.guesses && typeof m.guesses === 'object') {
      r.guesses[ws.pid] = m.guesses; broadcast(r); maybeAdvance(r);
    } else if (r && m.t === 'funny' && r.phase === 'judge' && ws.pid === r.admin && r.plays[m.player]) {
      finish(r, +m.player);
    }
  });
  ws.on('close', () => {
    const r = ws.room; if (!r) return;
    if (r.players[ws.pid].ws !== ws) return;
    r.players[ws.pid].ws = null;
    if (r.players.every((p) => !p.ws)) setTimeout(() => { if (r.players.every((p) => !p.ws)) rooms.delete(r.code); }, 600000);
    else { broadcast(r); maybeAdvance(r); }
  });
});
console.log('seen server on', PORT);
