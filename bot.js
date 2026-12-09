import { cfg } from './config.js';
import { call, esc, TgError } from './tg.js';
import { get, all, run, tx, addBalance, upsertUser, getSetting, setSetting, giftById, GIFTS, now } from './db.js';
import { redeemPromo } from './games.js';
import { withdrawItem, saveBusinessConnection } from './tggifts.js';
import { startBroadcast } from './broadcast.js';
import { kickUser } from './crash.js';
import { handlePreCheckout, handleSuccessfulPayment } from './payments.js';

const ce = (id, fb) => `<tg-emoji emoji-id="${id}">${fb}</tg-emoji>`;

export const DEFAULT_WELCOME =
  `Привет, {name} ${ce('5798587088077066898', '👋')}\n\n` +
  `<b>Добро пожаловать в игровой центр на звёзды ${ce('5422609593765241366', '⭐')}</b>\n\n` +
  `${ce('5379612946747921985', '🚀')} Краш · ${ce('5364052602357044385', '💣')} Мины · ` +
  `${ce('5453991094435997597', '🔼')} Апгрейд · ${ce('5767359209796537766', '🎁')} Подарки и розыгрыши\n\n` +
  'Жми кнопку ниже и играй. Есть промокод? Отправь /promo КОД';
const DEFAULT_BUTTON = 'Открыть Mini App';

// старые значения по умолчанию, которые могли сохраниться через админку, — не считаем их «своими»
const LEGACY_WELCOME = 'Привет, {name}! 👋\n\n<b>Добро пожаловать в игровой центр на звёзды ⭐</b>\n\n' +
  '🚀 Краш · 💣 Мины · 🔼 Апгрейд · 🎁 Подарки и розыгрыши\n\n' +
  'Жми кнопку ниже и играй. Есть промокод? Отправь /promo КОД';
export const welcomeText = () => { const t = getSetting('welcome_text', ''); return !t || t === LEGACY_WELCOME ? DEFAULT_WELCOME : t; };
export const welcomeButton = () => { const t = getSetting('welcome_button', ''); return !t || t === '🚀 Играть' ? DEFAULT_BUTTON : t; };

const isAdmin = (id) => cfg.adminIds.includes(id);
let me = null, running = false;
export const botInfo = () => me;

const say = (chat_id, text, extra = {}) =>
  call('sendMessage', { chat_id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra }).catch((e) => console.error('sendMessage', e.message));

const playMarkup = () => cfg.webappUrl
  ? { inline_keyboard: [[{ text: welcomeButton(), web_app: { url: cfg.webappUrl }, style: 'success' }]] }
  : undefined;

export async function sendWelcome(chatId, name) {
  const text = welcomeText().replaceAll('{name}', esc(name));
  const photo = getSetting('welcome_photo', '');
  const reply_markup = playMarkup();
  if (photo) {
    try { return await call('sendPhoto', { chat_id: chatId, photo, caption: text, parse_mode: 'HTML', reply_markup }); }
    catch (e) { console.error('welcome photo:', e.message); }
  }
  return say(chatId, text, { reply_markup });
}

function parseCmd(text) {
  const m = text.match(/^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
  return m ? { cmd: m[1].toLowerCase(), args: (m[2] || '').trim() } : null;
}

async function onMessage(msg) {
  if (msg.chat?.type !== 'private' || !msg.from || !msg.text) return;
  const c = parseCmd(msg.text);
  if (!c) return;
  const from = msg.from, chat = msg.chat.id;
  const { user, isNew } = upsertUser(from, { started: true });
  if (user.banned) return say(chat, '⛔ Аккаунт заблокирован.' + (user.ban_reason ? '\nПричина: ' + esc(user.ban_reason) : ''));

  if (c.cmd === 'start') {
    if (isNew) {
      if (cfg.startBonus > 0) addBalance(from.id, cfg.startBonus, 'start-bonus');
      const ref = c.args.match(/^ref_?(\d{4,15})$/)?.[1];
      if (ref && +ref !== from.id && get('SELECT 1 FROM users WHERE id=?', +ref)) run('UPDATE users SET referrer=? WHERE id=?', +ref, from.id);
    }
    return sendWelcome(chat, from.first_name || from.username || 'друг');
  }
  if (c.cmd === 'help') return say(chat, '/start — меню\n/balance — баланс\n/promo КОД — активировать промокод\n/gifts — мои подарки и вывод в Telegram');
  if (c.cmd === 'catalog') {
    if (!cfg.webappUrl) return say(chat, 'Каталог временно недоступен: не задан WEBAPP_URL.');
    return say(chat, '🎁 <b>Каталог Telegram Gifts</b>\nОткрой каталог подарков и лимитированных выпусков:', { reply_markup: { inline_keyboard: [[{ text: 'Открыть каталог 🎁', web_app: { url: cfg.webappUrl + '/gifts' } }]] } });
  }
  if (c.cmd === 'panel') {
    if (!isAdmin(from.id)) return say(chat, '⛔ Команда доступна только администраторам.');
    if (!cfg.webappUrl) return say(chat, 'Не задан WEBAPP_URL на сервере.');
    return say(chat, '🛡 <b>Панель управления</b>\nОткрой защищённую админ-панель:', { reply_markup: { inline_keyboard: [[{ text: 'Открыть /panel', url: cfg.webappUrl + '/panel' }]] } });
  }
  if (c.cmd === 'balance') return say(chat, `Баланс: <b>${user.balance}</b> ⭐`);
  if (c.cmd === 'promo') {
    if (!c.args) return say(chat, 'Отправь: /promo КОД');
    try {
      const r = redeemPromo(from.id, c.args);
      return say(chat, '✅ Промокод активирован!' + (r.stars ? `\n+${r.stars} ⭐` : '') + (r.gift ? `\n+ подарок ${r.gift.emoji} ${r.gift.name}` : '') + `\nБаланс: ${r.balance} ⭐`);
    } catch (e) { return say(chat, '❌ ' + esc(e.message)); }
  }
  if (c.cmd === 'gifts') {
    const inv = all('SELECT id, gift FROM inventory WHERE user_id=? ORDER BY id LIMIT 40', from.id);
    if (!inv.length) return say(chat, 'Подарков пока нет.');
    const rows = inv.map((i) => { const g = giftById(i.gift); return [{ text: `${g.emoji} ${g.name} — вывести в Telegram`, callback_data: 'wd:' + i.id }]; });
    return say(chat, '🎁 Твои подарки. Нажми, чтобы получить настоящий Telegram-подарок:', { reply_markup: { inline_keyboard: rows } });
  }
  if (isAdmin(from.id)) return adminCmd(chat, c);
}

async function adminCmd(chat, { cmd, args }) {
  const [a, b, ...rest] = args.split(/\s+/);
  const id = +a, n = Math.trunc(+b);
  switch (cmd) {
    case 'panel': {
      if (!cfg.webappUrl) return say(chat, 'Не задан WEBAPP_URL на сервере.');
      return say(chat, '🛡 <b>Админ-панель</b>', { reply_markup: { inline_keyboard: [[{ text: 'Открыть /panel', url: cfg.webappUrl + '/panel' }]] } });
    }
    case 'admin': return say(chat, '🛠 Админ-команды:\n/stats\n/give @username N — выдать ⭐\n/take @username N — забрать ⭐\n/ban ID [причина]\n/unban ID\n/gift ID НОМЕР(1-10) — подарок игроку\n/newpromo КОД ЗВЁЗДЫ [МАКС_АКТИВАЦИЙ] [ПОДАРОК]\n/broadcast ТЕКСТ — рассылка всем' + (cfg.webappUrl ? `\n\nВеб-панель: ${cfg.webappUrl}/panel` : ''));
    case 'stats': {
      const s = get('SELECT COUNT(*) n, COALESCE(SUM(balance),0) b, SUM(banned) bn FROM users');
      return say(chat, `👥 Игроков: ${s.n}\n⛔ В бане: ${s.bn || 0}\n⭐ Звёзд на балансах: ${s.b}`);
    }
    case 'give': case 'take': {
      const target = String(a || '').replace(/^@/, '');
      const player = /^\d+$/.test(target) ? get('SELECT * FROM users WHERE id=?', +target) : get('SELECT * FROM users WHERE lower(username)=lower(?)', target);
      if (!player || !n || n < 1) return say(chat, `Формат: /${cmd} @username N или /${cmd} ID N\nИгрок должен хотя бы раз запустить бота.`);
      const nb = addBalance(player.id, cmd === 'give' ? n : -n, 'admin:' + cmd);
      return say(chat, nb === null ? '❌ Недостаточно звёзд у игрока' : `✅ Баланс @${player.username || player.id}: ${nb} ⭐`);
    }
    case 'ban': case 'unban': {
      if (!id) return say(chat, `Формат: /${cmd} ID`);
      const r = run('UPDATE users SET banned=?, ban_reason=? WHERE id=?', cmd === 'ban' ? 1 : 0, cmd === 'ban' ? [b, ...rest].filter(Boolean).join(' ') || null : null, id);
      if (cmd === 'ban') kickUser(id);
      return say(chat, r.changes ? (cmd === 'ban' ? '⛔ Забанен' : '✅ Разбанен') : 'Игрок не найден');
    }
    case 'gift': {
      if (!id || !giftById(n)) return say(chat, 'Формат: /gift ID НОМЕР(1-10)\n' + GIFTS.map((g) => `${g.id}. ${g.emoji} ${g.name}`).join('\n'));
      if (!get('SELECT 1 FROM users WHERE id=?', id)) return say(chat, 'Игрок не найден');
      run('INSERT INTO inventory(user_id,gift,ts) VALUES(?,?,?)', id, n, now());
      return say(chat, `✅ Выдан подарок ${giftById(n).emoji} ${giftById(n).name}`);
    }
    case 'newpromo': {
      const code = (a || '').toUpperCase(), stars = Math.trunc(+b) || 0, max = Math.trunc(+rest[0]) || null, gift = giftById(rest[1]) ? +rest[1] : null;
      if (!/^[A-Z0-9_-]{2,32}$/.test(code) || (stars <= 0 && !gift)) return say(chat, 'Формат: /newpromo КОД ЗВЁЗДЫ [МАКС_АКТИВАЦИЙ] [ПОДАРОК]');
      run('INSERT OR REPLACE INTO promos(code,stars,gift,max_uses,used,created) VALUES(?,?,?,?,COALESCE((SELECT used FROM promos WHERE code=?),0),?)', code, stars, gift, max, code, now());
      return say(chat, `✅ Промокод ${code}: ${stars} ⭐${gift ? ' + подарок #' + gift : ''}${max ? ', активаций: ' + max : ''}`);
    }
    case 'broadcast': {
      if (!args) return say(chat, 'Формат: /broadcast ТЕКСТ (HTML-теги разрешены)');
      try { const r = startBroadcast({ text: args }); return say(chat, `📣 Рассылка запущена: получателей ${r.total}`); }
      catch (e) { return say(chat, '❌ ' + esc(e.message)); }
    }
  }
}

async function onCallback(q) {
  const data = q.data || '';
  if (!data.startsWith('wd:')) return call('answerCallbackQuery', { callback_query_id: q.id });
  const { user } = upsertUser(q.from, { started: true });
  if (user.banned) return call('answerCallbackQuery', { callback_query_id: q.id, text: 'Аккаунт заблокирован', show_alert: true });
  try {
    const r = await withdrawItem(q.from.id, +data.slice(3));
    await call('answerCallbackQuery', { callback_query_id: q.id, text: `Отправлено: ${r.gift.name} 🎁`, show_alert: true });
    if (q.message) call('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  } catch (e) {
    await call('answerCallbackQuery', { callback_query_id: q.id, text: e.message.slice(0, 190), show_alert: true }).catch(() => {});
  }
}

export async function handleUpdate(u) {
  try {
    if (u.pre_checkout_query) await handlePreCheckout(u.pre_checkout_query);
    else if (u.message?.successful_payment) {
      const paid = handleSuccessfulPayment(u.message);
      if (paid) await say(u.message.chat.id, `✅ Оплата прошла!
+${paid.amount} ⭐ на игровой баланс.
Баланс: <b>${paid.balance} ⭐</b>`);
    }
    else if (u.message) await onMessage(u.message);
    else if (u.callback_query) await onCallback(u.callback_query);
    else if (u.business_connection) saveBusinessConnection(u.business_connection);
  } catch (e) { console.error('update error:', e); }
}

export async function startBot() {
  if (!cfg.botToken) { console.warn('⚠ BOT_TOKEN не задан — бот и вход в приложение отключены'); return; }
  me = await call('getMe');
  console.log(`🤖 Бот @${me.username} подключён`);
  if (!cfg.polling) return;
  await call('deleteWebhook').catch(() => {});
  await call('setMyCommands', { commands: [
    { command: 'start', description: 'Открыть меню' }, { command: 'balance', description: 'Мой баланс' },
    { command: 'promo', description: 'Активировать промокод' }, { command: 'gifts', description: 'Мои подарки' }, { command: 'catalog', description: 'Каталог Telegram Gifts' }, { command: 'panel', description: 'Админ-панель (админы)' }] }).catch(() => {});
  if (cfg.webappUrl) await call('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: cfg.webappUrl } } }).catch(() => {});
  running = true;
  (async () => {
    let offset = 0;
    while (running) {
      try {
        const ups = await call('getUpdates', { offset, timeout: 30, allowed_updates: ['message', 'callback_query', 'business_connection', 'pre_checkout_query'] });
        for (const u of ups) { offset = u.update_id + 1; await handleUpdate(u); }
      } catch (e) {
        if (e instanceof TgError && e.code === 409) console.error('Конфликт getUpdates: бот уже запущен в другом месте');
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  })();
}
export const stopBot = () => { running = false; };
