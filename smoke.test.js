import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const TOKEN = '123456:TEST-TOKEN';
// мок Telegram Bot API
const calls = [];
const tgMock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c));
  req.on('end', () => {
    const method = req.url.split('/').pop(), p = b ? JSON.parse(b) : {};
    calls.push({ method, p });
    const result = method === 'getMe' ? { id: 1, username: 'testbot' }
      : method === 'createInvoiceLink' ? 'https://t.me/$test-invoice' 
      : method === 'getAvailableGifts' ? { gifts: [{ id: '5170145012310081615', star_count: 15, sticker: { emoji: '💝' } }] }
      : method === 'getMyStarBalance' ? { amount: 500 } : true;
    if (method === 'sendMessage' && p.chat_id === 666) { res.writeHead(403); return res.end(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' })); }
    res.end(JSON.stringify({ ok: true, result }));
  });
});
await new Promise((r) => tgMock.listen(0, r));

process.env.BOT_TOKEN = TOKEN;
process.env.DB_PATH = ':memory:';
process.env.ADMIN_KEY = 'secret-admin-key-123';
process.env.ADMIN_IDS = '42';
process.env.WEBAPP_URL = 'https://example.test'; // Mini App URL is required for /start button tests
process.env.BOT_POLLING = '0';
process.env.TG_API_BASE = `http://127.0.0.1:${tgMock.address().port}`;
process.env.CRASH_WAIT_MS = '400';
process.env.PORT = '0';

const { start } = await import('../server.js');
const { signInitData } = await import('../src/auth.js');
const { get, run } = await import('../src/db.js');
const { handleUpdate } = await import('../src/bot.js');
const { deriveCrash, multAt, _test, stopCrash, startCrash } = await import('../src/crash.js');

let srv, base;
const init = (id, name = 'Alice') => signInitData({ id, first_name: name, username: 'u' + id }, TOKEN);
const user = (id, method, path, body) => fetch(base + path, { method, headers: { 'x-tg-init-data': init(id), 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(async (r) => ({ s: r.status, j: await r.json() }));
const admin = (method, path, body, key = process.env.ADMIN_KEY) => fetch(base + '/admin/api' + path, { method, headers: { 'x-admin-key': key, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(async (r) => ({ s: r.status, j: await r.json() }));

before(async () => { srv = await start({ port: 0 }); base = `http://127.0.0.1:${srv.port}`; });
after(() => { srv.stop(); tgMock.close(); });

test('авторизация: без/с подделанной initData — 401', async () => {
  assert.equal((await fetch(base + '/api/me')).status, 401);
  const r = await fetch(base + '/api/me', { headers: { 'x-tg-init-data': init(1).replace('hash=', 'hash=0') } });
  assert.equal(r.status, 401);
  assert.equal((await user(1, 'GET', '/api/me')).j.balance, 0);
});

test('админка: ключ обязателен, выдача/списание звёзд, бан', async () => {
  assert.equal((await admin('GET', '/stats', null, 'wrong')).s, 401);
  await user(10, 'GET', '/api/me');
  assert.equal((await admin('POST', '/users/lookup', { username: '@u10' })).j.user.id, 10);
  assert.equal((await admin('POST', '/users/10/balance', { delta: 1000 })).j.balance, 1000);
  assert.equal((await admin('POST', '/users/10/balance', { delta: -300 })).j.balance, 700);
  assert.equal((await admin('POST', '/users/10/balance', { delta: -99999 })).s, 400);   // нельзя уйти в минус
  await admin('POST', '/users/10/ban', { banned: true, reason: 'test' });
  assert.equal((await user(10, 'GET', '/api/me')).s, 403);
  await admin('POST', '/users/10/ban', { banned: false });
  assert.equal((await user(10, 'GET', '/api/me')).j.balance, 700);
});

test('Telegram Stars: создание XTR invoice, pre-checkout и идемпотентное зачисление', async () => {
  await user(88, 'GET', '/api/me');
  const invoice = await user(88, 'POST', '/api/payments/invoice', { amount: 75 });
  assert.equal(invoice.s, 200);
  assert.equal(invoice.j.url, 'https://t.me/$test-invoice');
  const payload = calls.filter((c) => c.method === 'createInvoiceLink').at(-1).p.payload;
  const { handleUpdate } = await import('../src/bot.js');
  calls.length = 0;
  await handleUpdate({ pre_checkout_query: { id: 'pc1', from: { id: 88 }, currency: 'XTR', total_amount: 75, invoice_payload: payload } });
  assert.equal(calls.find((c) => c.method === 'answerPreCheckoutQuery').p.ok, true);
  const update = { message: { chat: { id: 88 }, from: { id: 88 }, successful_payment: { currency: 'XTR', total_amount: 75, invoice_payload: payload, telegram_payment_charge_id: 'charge-88' } } };
  await handleUpdate(update);
  assert.equal(get('SELECT balance FROM users WHERE id=88').balance, 75);
  await handleUpdate(update);
  assert.equal(get('SELECT balance FROM users WHERE id=88').balance, 75);
});

test('мины: ставка, открытие, кэшаут, проигрыш', async () => {
  await user(11, 'GET', '/api/me'); await admin('POST', '/users/11/balance', { delta: 1000 });
  assert.equal((await user(11, 'POST', '/api/mines/start', { amount: 100, mines: 3 })).j.balance, 900);
  assert.equal((await user(11, 'POST', '/api/mines/start', { amount: 100, mines: 3 })).s, 409);
  const g = JSON.parse(get('SELECT layout FROM mines WHERE user_id=11').layout);
  const safe = [...Array(25).keys()].find((i) => !g.includes(i));
  const o = await user(11, 'POST', '/api/mines/open', { cell: safe });
  assert.equal(o.j.hit, false);
  const c = await user(11, 'POST', '/api/mines/cash');
  assert.ok(c.j.win >= 100 && c.j.balance === 900 + c.j.win && Array.isArray(c.j.mines));
  await user(11, 'POST', '/api/mines/start', { amount: 50, mines: 1 });
  const m2 = JSON.parse(get('SELECT layout FROM mines WHERE user_id=11').layout)[0];
  const lose = await user(11, 'POST', '/api/mines/open', { cell: m2 });
  assert.equal(lose.j.hit, true);
  assert.equal(get('SELECT COUNT(*) n FROM mines WHERE user_id=11').n, 0);
});

test('апгрейд: звёзды, подарки, продажа', async () => {
  await user(12, 'GET', '/api/me'); await admin('POST', '/users/12/balance', { delta: 500 });
  await user(12, 'GET', '/api/me');
  const beforePlay = get('SELECT balance FROM users WHERE id=12').balance;
  const p = await user(12, 'POST', '/api/upgrade/play', { amount: 100, chance: 50 });
  assert.ok(typeof p.j.roll === 'number' && p.j.balance === beforePlay - 100 + (p.j.won ? p.j.win + 2 : 0));
  assert.equal((await user(12, 'POST', '/api/upgrade/play', { amount: 10, chance: 99 })).s, 400);
  await admin('POST', '/users/12/gift', { gift: 1, count: 2 });                       // 2 × Мишка = 100★
  const inv = (await user(12, 'GET', '/api/upgrade/gifts')).j.inventory;
  assert.equal(inv.length, 2);
  const s = await user(12, 'POST', '/api/upgrade/gift/sell', { item_ids: [inv[0].id] });
  assert.equal(s.j.gain, 45);
  const up = await user(12, 'POST', '/api/upgrade/gift', { item_ids: [inv[1].id], target: 2 });
  assert.equal(typeof up.j.won, 'boolean');
  assert.equal((await user(12, 'POST', '/api/upgrade/gift/sell', { item_ids: [inv[0].id] })).s, 404);   // чужого/удалённого нет
});

test('промокоды: звёзды + подарок, повтор и лимит', async () => {
  assert.equal((await admin('POST', '/promos', { code: 'hello', stars: 25, gift: 3, max_uses: 1 })).j.code, 'HELLO');
  await user(13, 'GET', '/api/me'); await user(14, 'GET', '/api/me');
  const r = await user(13, 'POST', '/api/promo', { code: 'hello' });
  assert.equal(r.j.balance, 25); assert.equal(r.j.gift.id, 3);
  assert.equal((await user(13, 'POST', '/api/promo', { code: 'HELLO' })).s, 400);
  assert.equal((await user(14, 'POST', '/api/promo', { code: 'HELLO' })).s, 400);      // лимит 1
});

test('бот: /start приветствие с кнопкой, админ-команды только для ADMIN_IDS', async () => {
  calls.length = 0;
  await handleUpdate({ update_id: 1, message: { chat: { id: 77, type: 'private' }, from: { id: 77, first_name: 'Bob' }, text: '/start' } });
  const w = calls.find((c) => c.method === 'sendMessage');
  assert.match(w.p.text, /Bob/);
  await handleUpdate({ update_id: 2, message: { chat: { id: 77, type: 'private' }, from: { id: 77 }, text: '/give 77 1000' } });
  assert.equal(get('SELECT balance FROM users WHERE id=77').balance, 0);             // не админ
  await handleUpdate({ update_id: 3, message: { chat: { id: 42, type: 'private' }, from: { id: 42, first_name: 'Adm' }, text: '/give 77 1000' } });
  assert.equal(get('SELECT balance FROM users WHERE id=77').balance, 1000);
  calls.length = 0;
  await handleUpdate({ update_id: 4, message: { chat: { id: 77, type: 'private' }, from: { id: 77 }, text: '/panel' } });
  assert.match(calls.find((c) => c.method === 'sendMessage').p.text, /только администраторам/i);
  calls.length = 0;
  await handleUpdate({ update_id: 5, message: { chat: { id: 42, type: 'private' }, from: { id: 42 }, text: '/panel' } });
  assert.match(calls.find((c) => c.method === 'sendMessage').p.reply_markup.inline_keyboard[0][0].url, /\/panel$/);
});

test('рассылка: доходит до тех, кто нажал /start, блокировки помечаются', async () => {
  run("INSERT OR IGNORE INTO users(id,name,started,created,last_seen) VALUES(666,'Blocker',1,0,0)");
  calls.length = 0;
  const r = await admin('POST', '/broadcast', { text: '<b>Привет всем</b>' });
  assert.ok(r.j.total >= 2);
  for (let i = 0; i < 100 && get('SELECT status FROM broadcasts WHERE id=?', r.j.id).status !== 'done'; i++) await new Promise((x) => setTimeout(x, 100));
  const b = get('SELECT * FROM broadcasts WHERE id=?', r.j.id);
  assert.equal(b.status, 'done'); assert.equal(b.blocked, 1); assert.equal(b.sent, r.j.total - 1);
  assert.equal(get('SELECT blocked_bot FROM users WHERE id=666').blocked_bot, 1);
});

test('TG-подарки: каталог, отправка, вывод из инвентаря с откатом', async () => {
  const cat = await admin('GET', '/tg/gifts');
  assert.equal(cat.j.stars, 500); assert.equal(cat.j.gifts[0].id, '5170145012310081615');
  calls.length = 0;
  assert.equal((await admin('POST', '/tg/send', { user_id: 13, tg_gift_id: '5170145012310081615', text: 'hi' })).s, 200);
  assert.equal(calls[0].method, 'sendGift'); assert.equal(calls[0].p.user_id, 13);
  await admin('POST', '/users/13/gift', { gift: 2 });
  const item = get('SELECT id FROM inventory WHERE user_id=13 AND gift=2').id;
  assert.equal((await user(13, 'POST', '/api/gifts/withdraw', { item_id: item })).s, 400);   // нет маппинга
  await admin('POST', '/tg/map', { gift: 2, tg_gift_id: '5170145012310081615' });
  assert.equal((await user(13, 'POST', '/api/gifts/withdraw', { item_id: item })).s, 200);
  assert.equal(get('SELECT COUNT(*) n FROM inventory WHERE id=?', item).n, 0);
  await handleUpdate({ update_id: 9, business_connection: { id: 'bc1', user: { id: 42 }, is_enabled: true, rights: { can_transfer_and_upgrade_gifts: true } } });
  assert.equal((await admin('GET', '/tg/business')).j.connections[0].can_transfer, 1);
});

test('краш: честный хэш, ставка, авто-вывод, рейтинг', async () => {
  assert.equal(multAt(0), 1);
  assert.ok(deriveCrash('a'.repeat(64)) >= 1);
  await user(20, 'GET', '/api/me'); await admin('POST', '/users/20/balance', { delta: 1000 });
  _test.force = 1.1; stopCrash(); startCrash();     // быстрый раунд (крэш на 1.10x за ~1.2с)
  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
  const got = [];
  ws.onmessage = (e) => got.push(JSON.parse(e.data));
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ t: 'auth', initData: init(20) }));
  const wait = (f, ms = 15000) => new Promise((res, rej) => { const t0 = Date.now(); const iv = setInterval(() => { const m = got.find(f); if (m) { clearInterval(iv); res(m); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout')); } }, 20); });
  const hello = await wait((m) => m.t === 'hello');
  assert.equal(hello.balance, 1000);
  await wait((m) => m.t === 'wait' && m.id > hello.round.id - 1 && m.startsAt > Date.now());   // дождаться окна ставок
  got.length = 0;
  ws.send(JSON.stringify({ t: 'bet', amount: 100, auto: 1.01 }));
  await wait((m) => m.t === 'bet_ok');
  const crash = await wait((m) => m.t === 'crash');
  const crypto = await import('node:crypto');
  const rnd = get('SELECT hash FROM crash_rounds WHERE seed=?', crash.seed);
  assert.equal(crypto.createHash('sha256').update(crash.seed).digest('hex'), rnd.hash);   // seed подтверждает hash
  assert.equal(crash.mult, 1.1);
  _test.force = null;
  await new Promise((r) => setTimeout(r, 300));
  const bal = get('SELECT balance FROM users WHERE id=20').balance;
  assert.equal(bal, 900 + Math.floor(100 * 1.01));   // авто-вывод на 1.01x сработал
  ws.close();
  const lb = await user(20, 'GET', '/api/leaderboard?tab=all');
  assert.ok(Array.isArray(lb.j.items));
});

test('главная и админка отдаются, APP_API подставлен', async () => {
  const html = await (await fetch(base + '/')).text();
  assert.ok(html.includes('window.APP_API=location.origin'));
  assert.equal((await fetch(base + '/admin')).status, 200);
  assert.equal((await fetch(base + '/panel')).status, 200);
  assert.equal((await fetch(base + '/gifts')).status, 200);
  assert.equal((await fetch(base + '/api/gifts')).status, 401); // WebApp initData обязателен
});

test('розыгрыши: создание, покупка билетов, серверный выбор победителя и возврат банка', async () => {
  await user(501, 'GET', '/api/me'); await user(502, 'GET', '/api/me');
  await admin('POST', '/users/501/balance', { delta: 5000 });
  await admin('POST', '/users/502/balance', { delta: 500 });
  const made = await user(501, 'POST', '/api/giveaway/create', { prizeIndex: 0, price: 10, durationIndex: 0 });
  assert.equal(made.s, 200); assert.equal(made.j.balance, 4950);
  const id = made.j.game.id;
  const buy = await user(502, 'POST', '/api/giveaway/buy', { id, count: 3 });
  assert.equal(buy.s, 200); assert.equal(buy.j.balance, 470);
  assert.equal(buy.j.game.bank, 30);
  assert.equal((await user(502, 'POST', '/api/giveaway/buy', { id, count: 100 })).s, 400);
  run('UPDATE giveaways SET ends_at=? WHERE id=?', Date.now() - 1, id);
  const settled = await user(502, 'GET', '/api/giveaway');
  const done = settled.j.history.find(x => x.id === id);
  assert.ok(done); assert.equal(done.state, 'done'); assert.equal(done.winnerId, 502);
  assert.equal(get('SELECT balance FROM users WHERE id=502').balance, 520);
  assert.equal(get('SELECT balance FROM users WHERE id=501').balance, 4980);
  const again = await user(502, 'GET', '/api/giveaway');
  assert.equal(get('SELECT balance FROM users WHERE id=502').balance, 520);
  assert.equal(again.j.history.find(x => x.id === id).winnerId, 502);
});

test('кирка: серверная ставка, результат, пропуск и постоянная статистика', async () => {
  await user(91, 'GET', '/api/me'); await admin('POST', '/users/91/balance', { delta: 1000 });
  const st = await user(91, 'GET', '/api/pickaxe/state');
  assert.equal(st.s, 200); assert.equal(st.j.balance, 1000);
  const hit = await user(91, 'POST', '/api/pickaxe/hit', { costIndex: 0 });
  assert.equal(hit.s, 200); assert.ok(hit.j.balance >= 997);
  assert.ok(Number.isInteger(hit.j.difficulty));
  const skip = await user(91, 'POST', '/api/pickaxe/skip', {});
  assert.equal(skip.s, 200); assert.equal(skip.j.balance, hit.j.balance - 5);
  assert.equal((await user(91, 'POST', '/api/pickaxe/hit', { costIndex: 99 })).s, 400);
  const final = await user(91, 'GET', '/api/pickaxe/state');
  assert.equal(final.j.spent, 8); assert.equal(final.j.balance, skip.j.balance);
});

test('кейсы и задания: серверное открытие, выдача приза, автонаграда и прогресс', async () => {
  await user(701, 'GET', '/api/me'); await admin('POST', '/users/701/balance', { delta: 10000 });
  const catalog = await user(701, 'GET', '/api/cases');
  assert.deepEqual(catalog.j.cases.map(x => x.id), ['start', 'boost', 'elite']);
  const opened = await user(701, 'POST', '/api/cases/open', { id: 'start' });
  assert.equal(opened.s, 200);
  assert.ok(['stars', 'gift'].includes(opened.j.reward.kind));
  assert.equal(get('SELECT COUNT(*) n FROM case_openings WHERE user_id=701').n, 1);
  let state = await user(701, 'GET', '/api/tasks');
  assert.equal(state.j.tasks.find(x => x.id === 30).completed, true);
  for (let i = 1; i < 10; i++) assert.equal((await user(701, 'POST', '/api/cases/open', { id: 'start' })).s, 200);
  state = await user(701, 'GET', '/api/tasks');
  assert.equal(state.j.tasks.find(x => x.id === 61).completed, true);
  assert.equal(state.j.tasks.find(x => x.id === 61).progress, 10);
  assert.equal((await user(701, 'POST', '/api/cases/open', { id: 'not-a-case' })).s, 404);
  assert.equal((await user(701, 'GET', '/api/cases/history')).j.items.length, 10);
});

test('каталог подарков работает только через BOT_TOKEN, без MTProto', async () => {
  const r = await user(991, 'GET', '/api/gifts');
  assert.equal(r.s, 200);
  assert.equal(r.j.source, 'Telegram Bot API getAvailableGifts');
  assert.equal(r.j.gifts.length, 1);
  assert.equal(r.j.gifts[0].stars, 15);
  const resale = await user(991, 'GET', '/api/gifts/5170145012310081615/resale');
  assert.equal(resale.s, 200);
  assert.equal(resale.j.supported, false);
  assert.deepEqual(resale.j.lots, []);
});
