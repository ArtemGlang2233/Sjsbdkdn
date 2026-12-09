import crypto from 'node:crypto';
import { cfg } from './config.js';
import { get, all, run, tx, addBalance, recordResult, now } from './db.js';
import { verifyInitData } from './auth.js';
import { upsertUser } from './db.js';

const K = 0.00008;                                       // mult = e^(K·t_ms) — как в index.html
const CAP = 10000, EDGE = 0.97;
export const multAt = (t) => Math.max(1, Math.floor(Math.exp(K * Math.max(0, t)) * 100) / 100);
export const deriveCrash = (seed) => {                    // проверяемо: sha256(seed) показывается до раунда
  const h = crypto.createHmac('sha256', seed).update('crash').digest('hex').slice(0, 13);
  const r = parseInt(h, 16) / 2 ** 52;
  return Math.min(CAP, Math.max(1, Math.floor((100 * EDGE) / (1 - r)) / 100));
};

/** Только для автотестов: принудительный множитель раундов. В проде всегда null. */
export const _test = { force: null };

const clients = new Set();            // {conn, user}
const history = [];                   // новые сначала
let round = null, timer = null, stopped = false, betsTimer = null;

const sendUser = (uid, msg) => { for (const c of clients) if (c.user.id === uid) c.conn.send(msg); };
const balOf = (uid) => get('SELECT balance FROM users WHERE id=?', uid)?.balance ?? 0;
const broadcast = (msg) => { const s = JSON.stringify(msg); for (const c of clients) c.conn.send(s); };

function betsFor(uid) {
  if (!round) return [];
  return [...round.bets.values()].sort((a, b) => b.amount - a.amount).slice(0, 60)
    .map((b) => ({ n: b.name, a: b.amount, m: b.cash, w: b.cash != null ? b.win : null, me: b.uid === uid }));
}
function pushBets() {
  if (betsTimer) return;
  betsTimer = setTimeout(() => { betsTimer = null; for (const c of clients) c.conn.send({ t: 'bets', bets: betsFor(c.user.id) }); }, 150);
}
const pub = () => ({ id: round.id, hash: round.hash, phase: round.phase, startsAt: round.startsAt, startedAt: round.startedAt });

function newRound() {
  if (stopped) return;
  const seed = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(seed).digest('hex');
  const mult = _test.force ?? deriveCrash(seed);
  const id = Number(run('INSERT INTO crash_rounds(hash,seed,mult,ts) VALUES(?,?,?,?)', hash, seed, mult, now()).lastInsertRowid);
  round = { id, seed, hash, mult, crashT: Math.log(mult) / K, phase: 'wait', startsAt: now() + cfg.crashWaitMs, startedAt: 0, bets: new Map() };
  broadcast({ t: 'wait', id, hash, startsAt: round.startsAt, now: now() });
  timer = setTimeout(startRun, cfg.crashWaitMs);
}
function startRun() {
  round.phase = 'run'; round.startedAt = now();
  broadcast({ t: 'run', startedAt: round.startedAt });
  tick();
}
function cashout(b, mult) {
  if (b.cash != null) return;
  const win = Math.floor(b.amount * mult);
  tx(() => {
    addBalance(b.uid, win, 'crash:win');
    run('UPDATE crash_bets SET cash_mult=?, win=?, settled=1 WHERE round_id=? AND user_id=?', mult, win, round.id, b.uid);
    recordResult(b.uid, 'crash', win - b.amount);
  });
  b.cash = mult; b.win = win;
  sendUser(b.uid, { t: 'cash_ok', mult, win });
  sendUser(b.uid, { t: 'balance', balance: balOf(b.uid) });
  pushBets();
}
function tick() {
  if (stopped) return;
  const t = now() - round.startedAt, m = multAt(t);
  for (const b of round.bets.values()) if (b.cash == null && b.auto && b.auto <= round.mult && m >= b.auto) cashout(b, b.auto);
  if (t >= round.crashT) return crash();
  timer = setTimeout(tick, 40);
}
function crash() {
  round.phase = 'crash';
  for (const b of round.bets.values()) if (b.cash == null && b.auto && b.auto <= round.mult) cashout(b, b.auto);
  tx(() => {
    for (const b of round.bets.values()) if (b.cash == null) {
      run('UPDATE crash_bets SET settled=1 WHERE round_id=? AND user_id=?', round.id, b.uid);
      recordResult(b.uid, 'crash', -b.amount);
    }
  });
  history.unshift(round.mult); history.length = Math.min(history.length, 20);
  broadcast({ t: 'crash', mult: round.mult, seed: round.seed });
  pushBets();
  timer = setTimeout(newRound, 3500);
}

/** Раунды, прерванные падением сервера: возвращаем ставки. */
function recover() {
  const open = all('SELECT round_id, user_id, amount FROM crash_bets WHERE settled=0');
  tx(() => { for (const b of open) { addBalance(b.user_id, b.amount, 'crash:refund'); run('UPDATE crash_bets SET settled=1 WHERE round_id=? AND user_id=?', b.round_id, b.user_id); } });
  history.length = 0;
  for (const r of all('SELECT mult FROM crash_rounds ORDER BY id DESC LIMIT 20')) history.push(r.mult);
}

export function startCrash() { stopped = false; recover(); newRound(); }
export function stopCrash() { stopped = true; clearTimeout(timer); for (const c of clients) c.conn.close(); }
export function kickUser(uid) { for (const c of [...clients]) if (c.user.id === uid) c.conn.close(); }

function handle(c, m) {
  const uid = c.user.id;
  const err = (msg) => c.conn.send({ t: 'err', msg });
  const u = get('SELECT banned FROM users WHERE id=?', uid);
  if (!u || u.banned) { c.conn.send({ t: 'err', msg: 'Аккаунт заблокирован', fatal: true }); return c.conn.close(); }
  switch (m.t) {
    case 'ping': return c.conn.send({ t: 'pong', c: m.c, s: now() });
    case 'bet': {
      if (round.phase !== 'wait') return err('Приём ставок закрыт');
      if (round.bets.has(uid)) return err('Ставка уже сделана');
      const amount = Math.floor(Number(m.amount));
      if (!(amount >= cfg.minBet && amount <= cfg.maxBet)) return err(`Ставка: от ${cfg.minBet} до ${cfg.maxBet} ★`);
      let auto = null;
      if (m.auto != null) { auto = Math.floor(Number(m.auto) * 100) / 100; if (!(auto >= 1.01 && auto <= CAP)) return err('Авто-вывод: от 1.01x'); }
      const ok = tx(() => {
        if (addBalance(uid, -amount, 'crash:bet') === null) return false;
        run('INSERT INTO crash_bets(round_id,user_id,amount,auto) VALUES(?,?,?,?)', round.id, uid, amount, auto);
        return true;
      });
      if (!ok) return err('Недостаточно звёзд');
      round.bets.set(uid, { uid, name: c.user.name, amount, auto, cash: null, win: 0 });
      sendUser(uid, { t: 'bet_ok', amount, auto });
      sendUser(uid, { t: 'balance', balance: balOf(uid) });
      return pushBets();
    }
    case 'cancel': {
      const b = round.bets.get(uid);
      if (round.phase !== 'wait' || !b) return err('Нечего отменять');
      tx(() => { addBalance(uid, b.amount, 'crash:cancel'); run('DELETE FROM crash_bets WHERE round_id=? AND user_id=?', round.id, uid); });
      round.bets.delete(uid);
      sendUser(uid, { t: 'cancel_ok' });
      sendUser(uid, { t: 'balance', balance: balOf(uid) });
      return pushBets();
    }
    case 'cash': {
      const b = round.bets.get(uid);
      if (!b || b.cash != null) return err('Нет активной ставки');
      if (round.phase !== 'run') return err('Раунд не идёт');
      const t = now() - round.startedAt;
      if (t >= round.crashT) return err('Ракета уже улетела');
      return cashout(b, multAt(t));
    }
  }
}

export function onCrashConnection(conn) {
  let client = null;
  const authTimer = setTimeout(() => { if (!client) conn.close(); }, 10000);
  let n = 0, win = now();
  conn.onmessage = (text) => {
    if (now() - win > 1000) { win = now(); n = 0; }
    if (++n > 20) return conn.close();
    let m; try { m = JSON.parse(text); } catch { return; }
    if (!client) {
      if (m.t !== 'auth') return conn.close();
      const tu = verifyInitData(m.initData, cfg.botToken);
      if (!tu) { conn.send({ t: 'err', msg: 'Нет доступа', fatal: true }); return conn.close(); }
      const { user } = upsertUser(tu);
      if (user.banned) { conn.send({ t: 'err', msg: 'Аккаунт заблокирован', fatal: true }); return conn.close(); }
      client = { conn, user: { id: user.id, name: user.name } };
      clients.add(client); clearTimeout(authTimer);
      return conn.send({ t: 'hello', now: now(), min: cfg.minBet, max: cfg.maxBet, history: [...history], balance: balOf(user.id), round: pub(), bets: betsFor(user.id) });
    }
    handle(client, m);
  };
  conn.onclose = () => { clearTimeout(authTimer); if (client) clients.delete(client); };
}
