import { call, TgError } from './tg.js';
import { get, all, run, now } from './db.js';

let running = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isRunning = () => running;

/** Рассылка всем, кто запускал бота (/start) и не заблокировал его. ~25 сообщений/сек. */
export function startBroadcast({ text, buttonText, buttonUrl }, gap = 40) {
  if (running) throw new Error('Другая рассылка ещё идёт');
  const users = all('SELECT id FROM users WHERE started=1 AND blocked_bot=0 AND banned=0');
  const id = Number(run('INSERT INTO broadcasts(text,ts,total,status) VALUES(?,?,?,?)', text, now(), users.length, 'running').lastInsertRowid);
  running = true;
  (async () => {
    let sent = 0, failed = 0, blocked = 0;
    const markers = { reply_markup: buttonText && buttonUrl ? { inline_keyboard: [[{ text: buttonText, url: buttonUrl }]] } : undefined };
    for (let i = 0; i < users.length; i++) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await call('sendMessage', { chat_id: users[i].id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...markers });
          sent++; break;
        } catch (e) {
          if (e instanceof TgError && e.code === 429) { await sleep((e.retryAfter || 3) * 1000 + 200); continue; }
          if (e instanceof TgError && (e.code === 403 || /chat not found|deactivated/i.test(e.message))) { blocked++; run('UPDATE users SET blocked_bot=1 WHERE id=?', users[i].id); }
          else failed++;
          break;
        }
      }
      if ((i + 1) % 20 === 0) run('UPDATE broadcasts SET sent=?, failed=?, blocked=? WHERE id=?', sent, failed, blocked, id);
      await sleep(gap);
    }
    run('UPDATE broadcasts SET sent=?, failed=?, blocked=?, status=? WHERE id=?', sent, failed, blocked, 'done', id);
    running = false;
  })().catch((e) => { running = false; run("UPDATE broadcasts SET status=? WHERE id=?", 'error: ' + e.message, id); });
  return { id, total: users.length };
}
export const broadcastInfo = (id) => get('SELECT * FROM broadcasts WHERE id=?', id);
