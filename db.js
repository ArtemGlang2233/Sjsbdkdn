import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';

if (cfg.dbPath !== ':memory:') fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
// node:sqlite есть только в Node 22.5+. На Node 20 берём better-sqlite3 (API совместим).
let DatabaseSync;
try { ({ DatabaseSync } = await import('node:sqlite')); }
catch {
  try { DatabaseSync = (await import('better-sqlite3')).default; console.warn('node:sqlite недоступен (Node ' + process.versions.node + ') — используется better-sqlite3'); }
  catch { console.error('Нужен Node.js 22.13+ либо установленный пакет better-sqlite3 (npm install).'); process.exit(1); }
}
export const db = new DatabaseSync(cfg.dbPath);

db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT, name TEXT, photo TEXT,
  balance INTEGER NOT NULL DEFAULT 0 CHECK(balance>=0),
  banned INTEGER NOT NULL DEFAULT 0, ban_reason TEXT,
  referrer INTEGER, started INTEGER NOT NULL DEFAULT 0, blocked_bot INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL, last_seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, delta INTEGER, reason TEXT, ts INTEGER);
CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id);
CREATE TABLE IF NOT EXISTS results(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, game TEXT, delta INTEGER, ts INTEGER);
CREATE INDEX IF NOT EXISTS results_ts ON results(ts);
CREATE TABLE IF NOT EXISTS inventory(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, gift INTEGER, ts INTEGER);
CREATE INDEX IF NOT EXISTS inv_user ON inventory(user_id);
CREATE TABLE IF NOT EXISTS mines(user_id INTEGER PRIMARY KEY, amount INTEGER, mines INTEGER, layout TEXT, opened TEXT);
CREATE TABLE IF NOT EXISTS crash_rounds(id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT, seed TEXT, mult REAL, ts INTEGER);
CREATE TABLE IF NOT EXISTS crash_bets(round_id INTEGER, user_id INTEGER, amount INTEGER, auto REAL, cash_mult REAL, win INTEGER DEFAULT 0, settled INTEGER DEFAULT 0, PRIMARY KEY(round_id,user_id));
CREATE TABLE IF NOT EXISTS promos(code TEXT PRIMARY KEY, stars INTEGER NOT NULL DEFAULT 0, gift INTEGER, max_uses INTEGER, used INTEGER NOT NULL DEFAULT 0, expires INTEGER, created INTEGER);
CREATE TABLE IF NOT EXISTS promo_uses(code TEXT, user_id INTEGER, ts INTEGER, PRIMARY KEY(code,user_id));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS broadcasts(id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, ts INTEGER, total INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0, status TEXT);
CREATE TABLE IF NOT EXISTS tg_gift_map(gift INTEGER PRIMARY KEY, tg_gift_id TEXT);
CREATE TABLE IF NOT EXISTS business(id TEXT PRIMARY KEY, user_id INTEGER, can_transfer INTEGER, enabled INTEGER, ts INTEGER);
CREATE TABLE IF NOT EXISTS pickaxe_state(user_id INTEGER PRIMARY KEY, difficulty INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0, won INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS pickaxe_inventory(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, prize INTEGER NOT NULL, multiplier INTEGER NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS pickaxe_inventory_user ON pickaxe_inventory(user_id, id DESC);
CREATE TABLE IF NOT EXISTS giveaways(id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, emoji TEXT NOT NULL, prize_name TEXT NOT NULL, prize_value INTEGER NOT NULL, ticket_price INTEGER NOT NULL, ends_at INTEGER NOT NULL, status TEXT NOT NULL, winner_id INTEGER, winner_name TEXT, created_at INTEGER NOT NULL, settled_at INTEGER);
CREATE INDEX IF NOT EXISTS giveaways_status_end ON giveaways(status, ends_at);
CREATE TABLE IF NOT EXISTS giveaway_players(giveaway_id TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, tickets INTEGER NOT NULL, stars INTEGER NOT NULL, PRIMARY KEY(giveaway_id,user_id));
CREATE INDEX IF NOT EXISTS giveaway_players_game ON giveaway_players(giveaway_id, stars DESC);
CREATE TABLE IF NOT EXISTS star_orders(payload TEXT PRIMARY KEY, user_id INTEGER NOT NULL, amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', charge_id TEXT UNIQUE, created INTEGER NOT NULL, paid INTEGER);
CREATE INDEX IF NOT EXISTS star_orders_user ON star_orders(user_id, created);
CREATE TABLE IF NOT EXISTS case_openings(id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER NOT NULL,case_id TEXT NOT NULL,reward_kind TEXT NOT NULL,reward_value INTEGER NOT NULL,ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS case_openings_user ON case_openings(user_id,id DESC);
CREATE TABLE IF NOT EXISTS task_progress(user_id INTEGER NOT NULL,task_id INTEGER NOT NULL,progress INTEGER NOT NULL DEFAULT 0,completed INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,PRIMARY KEY(user_id,task_id));
`);

const cache = new Map();
const prep = (sql) => cache.get(sql) || (cache.set(sql, db.prepare(sql)), cache.get(sql));
export const get = (sql, ...a) => prep(sql).get(...a);
export const all = (sql, ...a) => prep(sql).all(...a);
export const run = (sql, ...a) => prep(sql).run(...a);

let depth = 0;
export function tx(fn) {
  if (depth) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth--; }
}

export const now = () => Date.now();

/** Изменить баланс. Вернёт новый баланс или null (нет юзера / не хватает звёзд). */
export function addBalance(id, delta, reason) {
  delta = Math.trunc(delta);
  const r = run('UPDATE users SET balance=balance+? WHERE id=? AND balance+?>=0', delta, id, delta);
  if (!r.changes) return null;
  run('INSERT INTO ledger(user_id,delta,reason,ts) VALUES(?,?,?,?)', id, delta, reason, now());
  return get('SELECT balance FROM users WHERE id=?', id).balance;
}
export const recordResult = (id, game, delta) =>
  run('INSERT INTO results(user_id,game,delta,ts) VALUES(?,?,?,?)', id, game, Math.trunc(delta), now());

export function upsertUser(u, { started = false } = {}) {
  const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);
  const t = now();
  const ex = get('SELECT id FROM users WHERE id=?', u.id);
  if (ex) {
    run('UPDATE users SET username=?, name=?, photo=COALESCE(?,photo), last_seen=?, started=MAX(started,?), blocked_bot=CASE WHEN ?=1 THEN 0 ELSE blocked_bot END WHERE id=?',
      u.username || null, name, u.photo_url || null, t, started ? 1 : 0, started ? 1 : 0, u.id);
    return { user: get('SELECT * FROM users WHERE id=?', u.id), isNew: false };
  }
  run('INSERT INTO users(id,username,name,photo,started,created,last_seen) VALUES(?,?,?,?,?,?,?)',
    u.id, u.username || null, name, u.photo_url || null, started ? 1 : 0, t, t);
  return { user: get('SELECT * FROM users WHERE id=?', u.id), isNew: true };
}

export const getSetting = (k, d = '') => get('SELECT value FROM settings WHERE key=?', k)?.value ?? d;
export const setSetting = (k, v) => run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, String(v));

// каталог подарков мини-приложения (тот же, что GIFTS в index.html)
export const GIFTS = [
  [1, 'Мишка', '🧸', 50], [2, 'Сердце', '💝', 100], [3, 'Роза', '🌹', 150], [4, 'Торт', '🎂', 250],
  [5, 'Букет', '💐', 400], [6, 'Кубок', '🏆', 800], [7, 'Кольцо', '💍', 1500], [8, 'Ракета', '🚀', 3000],
  [9, 'Алмаз', '💎', 6000], [10, 'Корона', '👑', 12000],
].map(([id, name, emoji, price]) => ({ id, name, emoji, price }));
export const giftById = (id) => GIFTS.find((g) => g.id === +id);
