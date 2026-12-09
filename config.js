import fs from 'node:fs';

// мини-загрузчик .env (без зависимостей)
const envFile = new URL('../.env', import.meta.url);
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const e = process.env;
const num = (v, d) => (Number.isFinite(+v) && v !== '' && v !== undefined ? +v : d);

export const cfg = {
  botToken: e.BOT_TOKEN || '',
  // адрес берём из WEBAPP_URL, а на Render/Railway определяем сами
  webappUrl: (e.WEBAPP_URL || e.RENDER_EXTERNAL_URL || (e.RAILWAY_PUBLIC_DOMAIN ? 'https://' + e.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/$/, ''),
  adminKey: e.ADMIN_KEY || '',
  adminIds: (e.ADMIN_IDS || '').split(',').map((s) => +s.trim()).filter(Boolean),
  port: num(e.PORT, 3000),
  dbPath: e.DB_PATH || './data/app.db',
  tgApi: (e.TG_API_BASE || 'https://api.telegram.org').replace(/\/$/, ''),
  polling: e.BOT_POLLING !== '0',
  startBonus: num(e.START_BONUS, 0),
  minBet: num(e.MIN_BET, 1),
  maxBet: num(e.MAX_BET, 100000),
  crashWaitMs: num(e.CRASH_WAIT_MS, 6000),
};
