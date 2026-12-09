import crypto from 'node:crypto';
import { cfg } from './config.js';
import { get, all, run, tx, addBalance, recordResult, now, GIFTS, giftById } from './db.js';
import { ApiError } from './errors.js';
import { trackTask } from './tasks.js';

export const rand = () => crypto.randomInt(0, 2 ** 48 - 1) / 2 ** 48; // [0,1)
const bad = (m, s = 400, x) => { throw new ApiError(s, m, x); };
const int = (v) => (Number.isInteger(v) ? v : Math.floor(Number(v)));
const betOk = (a) => { a = int(a); if (!(a >= cfg.minBet && a <= cfg.maxBet)) bad(`Ставка: от ${cfg.minBet} до ${cfg.maxBet} ★`); return a; };

/* ====================== МИНЫ ====================== */
const N = 25, EDGE = 0.97, CAP = 10000;
export const minesMult = (k, m) => { let r = EDGE; for (let i = 0; i < k; i++) r *= (N - i) / (N - m - i); return Math.min(CAP, r); };

function layoutFor(m) {
  const cells = [...Array(N).keys()];
  for (let i = N - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [cells[i], cells[j]] = [cells[j], cells[i]]; }
  return cells.slice(0, m).sort((a, b) => a - b);
}
const gameOf = (uid) => { const g = get('SELECT * FROM mines WHERE user_id=?', uid); return g && { amount: g.amount, mines: g.mines, layout: JSON.parse(g.layout), opened: JSON.parse(g.opened) }; };

export const mines = {
  state(u) {
    const g = gameOf(u.id), bal = get('SELECT balance FROM users WHERE id=?', u.id).balance;
    return { balance: bal, min: cfg.minBet, max: cfg.maxBet, game: g ? { mines: g.mines, amount: g.amount, opened: g.opened } : null };
  },
  start(u, { amount, mines: m }) {
    amount = betOk(amount); m = int(m);
    if (!(m >= 1 && m <= 24)) bad('Мин: от 1 до 24');
    return tx(() => {
      if (gameOf(u.id)) bad('Сначала закончи текущую игру', 409, { resume: true });
      const balance = addBalance(u.id, -amount, 'mines:bet');
      if (balance === null) bad('Недостаточно звёзд');
      run('INSERT INTO mines(user_id,amount,mines,layout,opened) VALUES(?,?,?,?,?)', u.id, amount, m, JSON.stringify(layoutFor(m)), '[]');
      return { balance };
    });
  },
  open(u, { cell }) {
    cell = int(cell);
    if (!(cell >= 0 && cell < N)) bad('Неверная клетка');
    return tx(() => {
      const g = gameOf(u.id);
      if (!g) bad('Игра не найдена', 404);
      if (g.opened.includes(cell)) bad('Клетка уже открыта');
      if (g.layout.includes(cell)) {
        run('DELETE FROM mines WHERE user_id=?', u.id);
        recordResult(u.id, 'mines', -g.amount);
        return { hit: true, mines: g.layout, balance: get('SELECT balance FROM users WHERE id=?', u.id).balance };
      }
      g.opened.push(cell);
      if (g.opened.length === N - g.mines) return payout(u, g, true);
      run('UPDATE mines SET opened=? WHERE user_id=?', JSON.stringify(g.opened), u.id);
      return { hit: false, opened: g.opened.length, done: false };
    });
  },
  cash(u) {
    return tx(() => {
      const g = gameOf(u.id);
      if (!g) bad('Игра не найдена', 404);
      if (!g.opened.length) bad('Сначала открой хотя бы одну клетку');
      return payout(u, g, false);
    });
  },
};
function payout(u, g, done) {
  const k = g.opened.length, mult = minesMult(k, g.mines), win = Math.floor(g.amount * mult);
  const balance = addBalance(u.id, win, 'mines:win');
  run('DELETE FROM mines WHERE user_id=?', u.id);
  recordResult(u.id, 'mines', win - g.amount);
  return { hit: false, done, opened: k, mult, win, balance, mines: g.layout };
}

/* ====================== АПГРЕЙД ====================== */
const SELL = 0.9;
const invOf = (uid) => all('SELECT id, gift AS g FROM inventory WHERE user_id=? ORDER BY id', uid);
const ids = (v) => { if (!Array.isArray(v) || !v.length || v.length > 200) bad('Выбери подарки'); return [...new Set(v.map(Number))].filter(Number.isInteger); };

export const upgrade = {
  play(u, { amount, chance }) {
    amount = betOk(amount); chance = Math.round(Number(chance) * 100) / 100;
    if (!(chance >= 1 && chance <= 90)) bad('Шанс: от 1% до 90%');
    return tx(() => {
      if (addBalance(u.id, -amount, 'upgrade:bet') === null) bad('Недостаточно звёзд');
      const roll = rand(), won = roll < chance / 100;
      const win = won ? Math.floor(amount * EDGE * 100 / chance) : 0;
      let balance = get('SELECT balance FROM users WHERE id=?', u.id).balance;
      if (won) balance = addBalance(u.id, win, 'upgrade:win');
      recordResult(u.id, 'upgrade', win - amount);
      if (won) trackTask(u.id, 'upgrade_win');
      return { roll, won, win, balance: get('SELECT balance FROM users WHERE id=?', u.id).balance };
    });
  },
  gifts: (u) => ({ inventory: invOf(u.id) }),
  gift(u, { item_ids, target }) {
    const list = ids(item_ids), t = giftById(target);
    if (!t) bad('Выбери цель');
    return tx(() => {
      const rows = list.map((id) => get('SELECT id, gift FROM inventory WHERE id=? AND user_id=?', id, u.id));
      if (rows.some((r) => !r)) bad('Подарок не найден', 404);
      const sum = rows.reduce((s, r) => s + giftById(r.gift).price, 0);
      if (!(t.price > sum && sum * EDGE * 100 / t.price >= 1)) bad('Цель не подходит');
      const chance = Math.min(90, sum * EDGE * 100 / t.price);
      for (const r of rows) run('DELETE FROM inventory WHERE id=?', r.id);
      const roll = rand(), won = roll < chance / 100;
      if (won) run('INSERT INTO inventory(user_id,gift,ts) VALUES(?,?,?)', u.id, t.id, now());
      recordResult(u.id, 'upgrade', won ? t.price - sum : -sum);
      return { roll, won, inventory: invOf(u.id) };
    });
  },
  sell(u, { item_ids }) {
    const list = ids(item_ids);
    return tx(() => {
      let gain = 0;
      for (const id of list) {
        const r = get('SELECT id, gift FROM inventory WHERE id=? AND user_id=?', id, u.id);
        if (!r) bad('Подарок не найден', 404);
        run('DELETE FROM inventory WHERE id=?', r.id);
        gain += Math.floor(giftById(r.gift).price * SELL);
      }
      const balance = addBalance(u.id, gain, 'gift:sell');
      return { inventory: invOf(u.id), balance, gain };
    });
  },
};

/* ====================== ПРОМОКОДЫ ====================== */
export function redeemPromo(uid, raw) {
  const code = String(raw || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,32}$/.test(code)) bad('Неверный промокод');
  return tx(() => {
    const p = get('SELECT * FROM promos WHERE code=?', code);
    if (!p) bad('Промокод не найден', 404);
    if (p.expires && p.expires < now()) bad('Срок промокода истёк');
    if (p.max_uses && p.used >= p.max_uses) bad('Промокод закончился');
    if (get('SELECT 1 FROM promo_uses WHERE code=? AND user_id=?', code, uid)) bad('Ты уже активировал этот промокод');
    run('INSERT INTO promo_uses(code,user_id,ts) VALUES(?,?,?)', code, uid, now());
    run('UPDATE promos SET used=used+1 WHERE code=?', code);
    let balance = get('SELECT balance FROM users WHERE id=?', uid).balance;
    if (p.stars > 0) balance = addBalance(uid, p.stars, 'promo:' + code);
    if (p.gift) run('INSERT INTO inventory(user_id,gift,ts) VALUES(?,?,?)', uid, p.gift, now());
    return { stars: p.stars, gift: p.gift ? giftById(p.gift) || null : null, balance };
  });
}

/* ====================== РЕЙТИНГ ====================== */
export function leaderboard(u, tab) {
  const d = new Date(), day = (d.getUTCDay() + 6) % 7;                    // 0 = понедельник
  const weekStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
  const resetIn = Math.max(1, 7 - day);
  if (tab !== 'all') return { items: [], resetIn, myRank: null };         // PVP и 777 пока считаются в приложении локально
  const rows = all(`SELECT r.user_id id, SUM(r.delta) profit, u.name, u.photo FROM results r JOIN users u ON u.id=r.user_id
                    WHERE r.ts>=? AND u.banned=0 GROUP BY r.user_id HAVING profit>0 ORDER BY profit DESC LIMIT 100`, weekStart);
  const items = rows.map((r) => ({ name: r.name, profit: r.profit, photo: r.photo || undefined, me: r.id === u.id }));
  const idx = rows.findIndex((r) => r.id === u.id);
  return { items, resetIn, myRank: idx >= 0 ? idx + 1 : null };
}

export { GIFTS };
