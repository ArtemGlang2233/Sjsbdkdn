import { cfg } from './config.js';

export class TgError extends Error {
  constructor(msg, code, retryAfter) { super(msg); this.code = code; this.retryAfter = retryAfter; }
}

/** Вызов Bot API. Токен берётся из BOT_TOKEN и нигде больше не светится. */
export async function call(method, params = {}) {
  if (!cfg.botToken) throw new TgError('BOT_TOKEN не задан', 0);
  let res;
  try {
    res = await fetch(`${cfg.tgApi}/bot${cfg.botToken}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
      signal: AbortSignal.timeout(method === 'getUpdates' ? 45000 : 20000),
    });
  } catch (e) { throw new TgError('Нет связи с Telegram: ' + e.message, 0); }
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new TgError(j.description || `HTTP ${res.status}`, j.error_code || res.status, j.parameters?.retry_after);
  return j.result;
}

export const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
