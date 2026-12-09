// Telegram-подарки через Bot API (по токену бота).
//  • sendGift           — обычный подарок из каталога Telegram, оплачивается Stars с баланса БОТА
//  • business-методы    — NFT (уникальные) подарки: только если бот подключён к Telegram Business-аккаунту
//                         (Настройки → Telegram для бизнеса → Чат-боты) с правом на подарки.
import { call } from './tg.js';
import { get, all, run, tx, now, giftById } from './db.js';
import { ApiError } from './errors.js';

export const catalog = async () => (await call('getAvailableGifts')).gifts || [];
export const botStars = async () => { try { return (await call('getMyStarBalance')).amount; } catch { return null; } };

export async function sendTgGift(userId, tgGiftId, text) {
  const p = { user_id: userId, gift_id: String(tgGiftId) };
  if (text) p.text = String(text).slice(0, 128);
  await call('sendGift', p);
}

/** Вывод предмета из инвентаря игры в настоящий Telegram-подарок. */
export async function withdrawItem(userId, itemId) {
  const row = tx(() => {
    const r = get('SELECT id, gift FROM inventory WHERE id=? AND user_id=?', itemId, userId);
    if (!r) throw new ApiError(404, 'Подарок не найден');
    const m = get('SELECT tg_gift_id FROM tg_gift_map WHERE gift=?', r.gift);
    if (!m) throw new ApiError(400, 'Этот подарок пока нельзя вывести в Telegram');
    run('DELETE FROM inventory WHERE id=?', r.id);            // резервируем до ответа Telegram
    return { ...r, tg: m.tg_gift_id };
  });
  try {
    await sendTgGift(userId, row.tg, giftById(row.gift)?.name);
  } catch (e) {
    run('INSERT INTO inventory(id,user_id,gift,ts) VALUES(?,?,?,?)', row.id, userId, row.gift, now());   // откат
    throw new ApiError(502, 'Не удалось отправить подарок: ' + e.message);
  }
  return { ok: true, gift: giftById(row.gift) };
}

/* ---------- Business: NFT и подарки аккаунта ---------- */
export function saveBusinessConnection(bc) {
  const r = bc.rights || {};
  run(`INSERT INTO business(id,user_id,can_transfer,enabled,ts) VALUES(?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET can_transfer=excluded.can_transfer, enabled=excluded.enabled, ts=excluded.ts`,
    bc.id, bc.user?.id ?? 0, r.can_transfer_and_upgrade_gifts ? 1 : 0, bc.is_enabled === false ? 0 : 1, now());
}
export const connections = () => all('SELECT * FROM business ORDER BY ts DESC');

export async function ownedGifts(connectionId, offset = '') {
  return call('getBusinessAccountGifts', { business_connection_id: connectionId, offset, limit: 50 });
}
/** Передать подарок (в т.ч. NFT) пользователю. starCount — плата за передачу, если Telegram её требует. */
export async function transferOwnedGift(connectionId, ownedGiftId, toUserId, starCount = 0) {
  const p = { business_connection_id: connectionId, owned_gift_id: ownedGiftId, new_owner_chat_id: toUserId };
  if (starCount > 0) p.star_count = starCount;
  await call('transferGift', p);
}
