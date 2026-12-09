import crypto from 'node:crypto';
import { get, all, run, tx, addBalance, recordResult, now, giftById } from './db.js';
import { ApiError } from './errors.js';
import { trackTask } from './tasks.js';

const CASES = [
  { id: 'start', name: 'Start', price: 100, drops: [{ kind: 'stars', value: 25, weight: 45 }, { kind: 'stars', value: 75, weight: 30 }, { kind: 'gift', value: 1, weight: 20 }, { kind: 'gift', value: 2, weight: 5 }] },
  { id: 'boost', name: 'Boost', price: 500, drops: [{ kind: 'stars', value: 100, weight: 40 }, { kind: 'stars', value: 350, weight: 30 }, { kind: 'gift', value: 3, weight: 20 }, { kind: 'gift', value: 4, weight: 10 }] },
  { id: 'elite', name: 'Elite', price: 1500, drops: [{ kind: 'stars', value: 500, weight: 35 }, { kind: 'stars', value: 1200, weight: 30 }, { kind: 'gift', value: 6, weight: 25 }, { kind: 'gift', value: 7, weight: 10 }] },
];
const bad = (m, s = 400) => { throw new ApiError(s, m); };
const pick = (drops) => { const total = drops.reduce((n, x) => n + x.weight, 0); let n = crypto.randomInt(total); for (const d of drops) { n -= d.weight; if (n < 0) return d; } return drops.at(-1); };

export const cases = {
  catalog() { return { cases: CASES.map(({ id, name, price }) => ({ id, name, price })) }; },
  open(uid, { id }) {
    const c = CASES.find((x) => x.id === id); if (!c) bad('Кейс не найден', 404);
    return tx(() => {
      if (addBalance(uid, -c.price, `case:${c.id}:open`) === null) bad('Недостаточно звёзд');
      const d = pick(c.drops); let reward;
      if (d.kind === 'stars') { const balance = addBalance(uid, d.value, `case:${c.id}:reward`); reward = { kind: 'stars', amount: d.value, balance }; }
      else { const gift = giftById(d.value); if (!gift) bad('Ошибка приза', 500); const result = run('INSERT INTO inventory(user_id,gift,ts) VALUES(?,?,?)', uid, gift.id, now()); reward = { kind: 'gift', gift, inventory_id: Number(result.lastInsertRowid), balance: get('SELECT balance FROM users WHERE id=?', uid).balance }; }
      run('INSERT INTO case_openings(user_id,case_id,reward_kind,reward_value,ts) VALUES(?,?,?,?,?)', uid, c.id, d.kind, d.value, now());
      trackTask(uid, 'case_any'); trackTask(uid, `case_${c.id}`);
      recordResult(uid, 'cases', (d.kind === 'stars' ? d.value : giftById(d.value).price) - c.price);
      return { case: { id: c.id, name: c.name }, reward, balance: get('SELECT balance FROM users WHERE id=?', uid).balance, tasks: all('SELECT task_id,progress,completed FROM task_progress WHERE user_id=?', uid) };
    });
  },
  history(uid) { return { items: all('SELECT case_id,reward_kind,reward_value,ts FROM case_openings WHERE user_id=? ORDER BY id DESC LIMIT 30', uid) }; },
};
