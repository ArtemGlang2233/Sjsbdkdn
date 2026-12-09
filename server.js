import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cfg } from './src/config.js';
import { get, run, upsertUser, now } from './src/db.js';
import { verifyInitData, safeEqual } from './src/auth.js';
import { ApiError } from './src/errors.js';
import { mines, upgrade, redeemPromo, leaderboard } from './src/games.js';
import { attachWs } from './src/ws.js';
import { startCrash, stopCrash, onCrashConnection } from './src/crash.js';
import { startBot, stopBot } from './src/bot.js';
import { adminRoute } from './src/admin.js';
import { withdrawItem, catalog as telegramGiftCatalog } from './src/tggifts.js';
import { createBalanceInvoice } from './src/payments.js';
import { pickaxe } from './src/pickaxe.js';
import { giveaway } from './src/giveaway.js';
import { cases } from './src/cases.js';
import { tasks } from './src/tasks.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const pub = (f) => path.join(root, 'public', f);

const SEC = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
function send(res, status, body, headers = {}) {
  const isJson = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, { ...SEC, 'cache-control': 'no-store', 'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 100_000) { reject(new ApiError(413, 'Слишком большой запрос')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new ApiError(400, 'Неверный JSON')); } });
    req.on('error', reject);
  });
}

// защита от подбора ключа админки
const fails = new Map();
function adminAuth(req) {
  const ip = req.socket.remoteAddress || '?', f = fails.get(ip);
  if (f && f.n >= 10 && now() - f.t < 600_000) throw new ApiError(429, 'Слишком много попыток, подожди 10 минут');
  const key = req.headers['x-admin-key'] || '';
  if (!cfg.adminKey || !key || !safeEqual(key, cfg.adminKey)) {
    fails.set(ip, { n: (f && now() - f.t < 600_000 ? f.n : 0) + 1, t: now() });
    throw new ApiError(401, 'Неверный ключ админа');
  }
  fails.delete(ip);
}

function authUser(req) {
  const tu = verifyInitData(req.headers['x-tg-init-data'], cfg.botToken);
  if (!tu) throw new ApiError(401, 'Открой приложение через Telegram');
  const { user } = upsertUser(tu);
  if (user.banned) throw new ApiError(403, 'Аккаунт заблокирован' + (user.ban_reason ? ': ' + user.ban_reason : ''));
  return user;
}

const userApi = {
  'GET /api/me': (u) => ({ id: u.id, name: u.name, username: u.username, balance: u.balance }),
  'GET /api/leaderboard': (u, _, q) => leaderboard(u, q.get('tab') || 'all'),
  'GET /api/mines/state': (u) => mines.state(u),
  'POST /api/mines/start': (u, b) => mines.start(u, b),
  'POST /api/mines/open': (u, b) => mines.open(u, b),
  'POST /api/mines/cash': (u) => mines.cash(u),
  'POST /api/upgrade/play': (u, b) => upgrade.play(u, b),
  'GET /api/upgrade/gifts': (u) => upgrade.gifts(u),
  'POST /api/upgrade/gift': (u, b) => upgrade.gift(u, b),
  'POST /api/upgrade/gift/sell': (u, b) => upgrade.sell(u, b),
  'POST /api/promo': (u, b) => redeemPromo(u.id, b.code),
  'POST /api/gifts/withdraw': (u, b) => withdrawItem(u.id, Number(b.item_id)),
  'POST /api/payments/invoice': (u, b) => createBalanceInvoice(u.id, Number(b.amount)),
  'GET /api/pickaxe/state': (u) => pickaxe.state(u),
  'POST /api/pickaxe/hit': (u, b) => pickaxe.hit(u, b),
  'POST /api/pickaxe/skip': (u) => pickaxe.skip(u),
  'GET /api/giveaway': (u) => giveaway.list(u.id),
  'POST /api/giveaway/create': (u, b) => giveaway.create(u.id, b),
  'POST /api/giveaway/buy': (u, b) => giveaway.buy(u.id, b),
  'GET /api/cases': () => cases.catalog(),
  'GET /api/cases/history': (u) => cases.history(u.id),
  'POST /api/cases/open': (u, b) => cases.open(u.id, b),
  'GET /api/tasks': (u) => tasks.state(u.id),
};

async function handler(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, key = `${req.method} ${p}`;
  try {
    if (req.method === 'GET' && p === '/health') return send(res, 200, { ok: true });
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, fs.readFileSync(pub('index.html')), { 'content-type': 'text/html; charset=utf-8' });
    if (req.method === 'GET' && (p === '/admin' || p === '/admin/' || p === '/panel' || p === '/panel/')) return send(res, 200, fs.readFileSync(pub('admin.html')), { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' });
    if (req.method === 'GET' && (p === '/gifts' || p === '/gifts/')) return send(res, 200, fs.readFileSync(pub('gifts.html')), { 'content-type': 'text/html; charset=utf-8' });
    if (req.method === 'GET' && p.startsWith('/gift-stickers/')) {
      const name = path.basename(p);
      if (!/^\d+\.(tgs|webp|webm|png|bin)$/.test(name)) return send(res, 404, 'Not found');
      const file = path.join(root, 'data', 'gift-stickers', name);
      if (!fs.existsSync(file)) return send(res, 404, 'Not found');
      const types = { tgs: 'application/gzip', webp: 'image/webp', webm: 'video/webm', png: 'image/png', bin: 'application/octet-stream' };
      return send(res, 200, fs.readFileSync(file), { 'content-type': types[name.split('.').pop()], 'cache-control': 'public, max-age=604800, immutable' });
    }
    if (p.startsWith('/admin/api/')) {
      adminAuth(req);
      const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
      return send(res, 200, await adminRoute(req.method, p.slice('/admin/api'.length), body, url.searchParams));
    }
    if (req.method === 'GET' && p === '/api/gifts') {
      authUser(req);
      const raw = await telegramGiftCatalog();
      const gifts = raw.map((g) => ({
        id: String(g.id),
        title: g.title || g.sticker?.emoji || `Подарок ${String(g.id).slice(-5)}`,
        emoji: g.sticker?.emoji || '🎁',
        stars: Number(g.star_count || 0),
        limited: Number.isFinite(g.total_count),
        sold_out: Number.isFinite(g.remaining_count) && g.remaining_count <= 0,
        availability_total: Number.isFinite(g.total_count) ? g.total_count : null,
        availability_remains: Number.isFinite(g.remaining_count) ? g.remaining_count : null,
        availability_resale: null,
        resell_min_stars: null,
        upgrade_stars: Number.isFinite(g.upgrade_star_count) ? g.upgrade_star_count : null,
        upgrade_variants: null,
        auction: false,
        background: null,
        sticker: null,
        sticker_type: null,
        resale_lots_available_via_bot: false,
      }));
      return send(res, 200, { gifts, count: gifts.length, source: 'Telegram Bot API getAvailableGifts', resale_supported: false });
    }
    if (req.method === 'GET' && /^\/api\/gifts\/\d+\/resale$/.test(p)) {
      authUser(req);
      return send(res, 200, { supported: false, reason: 'BOT_TOKEN не предоставляет доступ к индивидуальным NFT-лотам на вторичной продаже. API_ID/API_HASH не включены, пользовательская авторизация не используется.', lots: [], next_offset: null, attributes: null, attributes_available: false });
    }
    const fn = userApi[key];
    if (fn) {
      const u = authUser(req);
      const body = req.method === 'POST' ? await readBody(req) : {};
      return send(res, 200, await fn(u, body, url.searchParams));
    }
    send(res, 404, { error: 'Не найдено' });
  } catch (e) {
    if (e instanceof ApiError) return send(res, e.status, { error: e.message, ...e.extra });
    console.error(key, e);
    send(res, 500, { error: 'Ошибка сервера' });
  }
}

export async function start({ port = cfg.port } = {}) {
  const server = http.createServer(handler);
  const ws = attachWs(server, '/ws', onCrashConnection);
  await new Promise((r) => server.listen(port, r));
  startCrash();
  await startBot().catch((e) => console.error('Бот не запустился:', e.message));
  console.log(`✅ Сервер: http://localhost:${server.address().port}  ·  админка: /admin`);
  return { server, port: server.address().port, stop: () => { stopBot(); stopCrash(); ws.stop(); server.close(); server.closeAllConnections?.(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!cfg.adminKey) console.warn('⚠ ADMIN_KEY не задан — веб-админка недоступна');
  start();
}
