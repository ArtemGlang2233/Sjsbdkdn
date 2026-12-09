import { cfg } from './config.js';
import { get, all, run, tx, addBalance, getSetting, setSetting, giftById, GIFTS, now } from './db.js';
import { ApiError } from './errors.js';
import { startBroadcast, isRunning } from './broadcast.js';
import { kickUser } from './crash.js';
import { catalog, botStars, sendTgGift, connections, ownedGifts, transferOwnedGift } from './tggifts.js';
import { botInfo, DEFAULT_WELCOME, sendWelcome, welcomeText, welcomeButton } from './bot.js';

const bad = (m, s = 400) => { throw new ApiError(s, m); };
const uid = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) bad('Неверный ID'); return n; };
const needUser = (id) => get('SELECT * FROM users WHERE id=?', id) || bad('Игрок не найден', 404);
const pubUser = (u) => ({ id: u.id, username: u.username, name: u.name, balance: u.balance, banned: !!u.banned, ban_reason: u.ban_reason, started: !!u.started, blocked_bot: !!u.blocked_bot, created: u.created, last_seen: u.last_seen });

const routes = [
  ['GET', /^\/stats$/, () => {
    const u = get('SELECT COUNT(*) n, COALESCE(SUM(balance),0) bal, COALESCE(SUM(banned),0) banned, COALESCE(SUM(started),0) started FROM users');
    const day = now() - 864e5;
    return { users: u.n, banned: u.banned, started: u.started, balance_total: u.bal, active_24h: get('SELECT COUNT(*) n FROM users WHERE last_seen>?', day).n,
      profit_24h: get('SELECT COALESCE(-SUM(delta),0) s FROM results WHERE ts>?', day).s, items: get('SELECT COUNT(*) n FROM inventory').n,
      bot: botInfo()?.username || null, gifts: GIFTS };
  }],
  ['GET', /^\/users$/, (_, __, q) => {
    const s = (q.get('q') || '').trim().replace(/^@/, '');
    const lim = Math.min(100, +q.get('limit') || 30), off = Math.max(0, +q.get('offset') || 0);
    const rows = s
      ? all('SELECT * FROM users WHERE id=? OR username LIKE ? OR name LIKE ? ORDER BY last_seen DESC LIMIT ? OFFSET ?', Number(s) || -1, `%${s}%`, `%${s}%`, lim, off)
      : all('SELECT * FROM users ORDER BY last_seen DESC LIMIT ? OFFSET ?', lim, off);
    return { users: rows.map(pubUser) };
  }],
  ['POST', /^\/users\/lookup$/, (_, b) => {
    const raw = String(b.username || b.query || '').trim();
    if (!raw) bad('Укажи Telegram ID или @username');
    const username = raw.replace(/^@/, '').toLowerCase();
    const u = /^\d+$/.test(username)
      ? get('SELECT * FROM users WHERE id=?', Number(username))
      : get('SELECT * FROM users WHERE lower(username)=?', username);
    if (!u) bad('Игрок не найден. Он должен хотя бы раз запустить бота (/start).', 404);
    return { user: pubUser(u) };
  }],
  ['GET', /^\/users\/(\d+)$/, ([id]) => {
    const u = needUser(+id);
    return { user: pubUser(u), inventory: all('SELECT id, gift FROM inventory WHERE user_id=?', u.id).map((i) => ({ id: i.id, ...giftById(i.gift) })),
      ledger: all('SELECT delta, reason, ts FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 15', u.id) };
  }],
  // выдать / забрать / установить звёзды
  ['POST', /^\/users\/(\d+)\/balance$/, ([id], b) => {
    needUser(+id);
    let delta = Math.trunc(Number(b.delta));
    if (b.set != null) delta = Math.trunc(Number(b.set)) - get('SELECT balance FROM users WHERE id=?', +id).balance;
    if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 1e9) bad('Неверная сумма');
    const nb = addBalance(+id, delta, 'admin:balance');
    if (nb === null) bad('У игрока недостаточно звёзд');
    return { balance: nb };
  }],
  ['POST', /^\/users\/(\d+)\/ban$/, ([id], b) => {
    needUser(+id);
    const ban = b.banned ? 1 : 0;
    run('UPDATE users SET banned=?, ban_reason=? WHERE id=?', ban, ban ? String(b.reason || '').slice(0, 200) || null : null, +id);
    if (ban) kickUser(+id);
    return { banned: !!ban };
  }],
  // выдать подарок из каталога игры
  ['POST', /^\/users\/(\d+)\/gift$/, ([id], b) => {
    needUser(+id);
    const g = giftById(b.gift) || bad('Неверный подарок'), n = Math.min(50, Math.max(1, Math.trunc(+b.count) || 1));
    tx(() => { for (let i = 0; i < n; i++) run('INSERT INTO inventory(user_id,gift,ts) VALUES(?,?,?)', +id, g.id, now()); });
    return { gift: g, count: n };
  }],
  ['DELETE', /^\/inventory\/(\d+)$/, ([id]) => ({ deleted: run('DELETE FROM inventory WHERE id=?', +id).changes })],

  // промокоды (звёзды и/или подарок)
  ['GET', /^\/promos$/, () => ({ promos: all('SELECT * FROM promos ORDER BY created DESC') })],
  ['POST', /^\/promos$/, (_, b) => {
    const code = String(b.code || '').trim().toUpperCase(), stars = Math.trunc(+b.stars) || 0, gift = b.gift ? (giftById(b.gift) ? +b.gift : bad('Неверный подарок')) : null;
    if (!/^[A-Z0-9_-]{2,32}$/.test(code)) bad('Код: 2–32 символа A-Z, 0-9, _ или -');
    if (stars < 0 || (stars === 0 && !gift)) bad('Укажи звёзды и/или подарок');
    const max = Math.trunc(+b.max_uses) || null, exp = b.expires ? Date.parse(b.expires) || bad('Неверная дата') : null;
    if (get('SELECT 1 FROM promos WHERE code=?', code)) bad('Такой промокод уже есть');
    run('INSERT INTO promos(code,stars,gift,max_uses,expires,created) VALUES(?,?,?,?,?,?)', code, stars, gift, max, exp, now());
    return { code };
  }],
  ['DELETE', /^\/promos\/([A-Za-z0-9_-]+)$/, ([c]) => ({ deleted: run('DELETE FROM promos WHERE code=?', c.toUpperCase()).changes })],

  // рассылка
  ['POST', /^\/broadcast$/, (_, b) => {
    const text = String(b.text || '').trim();
    if (!text || text.length > 4000) bad('Текст: от 1 до 4000 символов');
    const bt = String(b.button_text || '').trim(), bu = String(b.button_url || '').trim();
    if ((bt || bu) && !/^https?:\/\//.test(bu)) bad('Ссылка кнопки должна начинаться с https://');
    try { return startBroadcast({ text, buttonText: bt, buttonUrl: bu }); } catch (e) { bad(e.message, 409); }
  }],
  ['GET', /^\/broadcasts$/, () => ({ running: isRunning(), items: all('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 20') })],

  // приветствие бота
  ['GET', /^\/settings$/, () => ({ welcome_text: welcomeText(), welcome_button: welcomeButton(), welcome_photo: getSetting('welcome_photo', ''), webapp_url: cfg.webappUrl })],
  ['POST', /^\/settings$/, (_, b) => {
    for (const k of ['welcome_text', 'welcome_button', 'welcome_photo']) if (typeof b[k] === 'string') setSetting(k, b[k].slice(0, 3500));
    return { ok: true };
  }],
  ['POST', /^\/settings\/test-welcome$/, async (_, b) => { await sendWelcome(uid(b.user_id), 'Тест'); return { ok: true }; }],

  // Telegram-подарки (по токену бота) и NFT (через Business)
  ['GET', /^\/tg\/gifts$/, async () => ({
    stars: await botStars(), gifts: (await catalog()).map((g) => ({ id: g.id, stars: g.star_count, upgrade: g.upgrade_star_count || 0, left: g.remaining_count ?? null, emoji: g.sticker?.emoji || '🎁' })),
    map: all('SELECT * FROM tg_gift_map') })],
  ['POST', /^\/tg\/map$/, (_, b) => {
    const g = giftById(b.gift) || bad('Неверный подарок игры');
    if (!b.tg_gift_id) run('DELETE FROM tg_gift_map WHERE gift=?', g.id);
    else run('INSERT INTO tg_gift_map(gift,tg_gift_id) VALUES(?,?) ON CONFLICT(gift) DO UPDATE SET tg_gift_id=excluded.tg_gift_id', g.id, String(b.tg_gift_id));
    return { ok: true };
  }],
  ['POST', /^\/tg\/send$/, async (_, b) => { needUser(uid(b.user_id)); await sendTgGift(+b.user_id, b.tg_gift_id || bad('Выбери подарок'), b.text); return { ok: true }; }],
  ['GET', /^\/tg\/business$/, () => ({ connections: connections() })],
  ['GET', /^\/tg\/owned$/, async (_, __, q) => ownedGifts(q.get('connection') || bad('Нужен connection'), q.get('offset') || '')],
  ['POST', /^\/tg\/transfer$/, async (_, b) => {
    needUser(uid(b.user_id));
    await transferOwnedGift(b.connection || bad('Нужен connection'), b.owned_gift_id || bad('Нужен подарок'), +b.user_id, Math.max(0, Math.trunc(+b.star_count) || 0));
    return { ok: true };
  }],
];

export async function adminRoute(method, path, body, query) {
  for (const [m, re, fn] of routes) {
    if (m !== method) continue;
    const mt = path.match(re);
    if (mt) return fn(mt.slice(1), body, query);
  }
  throw new ApiError(404, 'Не найдено');
}
