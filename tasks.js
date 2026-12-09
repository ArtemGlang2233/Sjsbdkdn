import { get, all, run, tx, addBalance, now, giftById } from './db.js';

// Only tasks with server-verifiable events are enabled. Other legacy tasks stay unavailable.
const TASKS = [
  { id: 16, title: 'Совершить успешный апгрейд', goal: 1, reward: 2, event: 'upgrade_win' },
  { id: 24, title: 'Сделать 3 успешных апгрейда', goal: 3, reward: 5, event: 'upgrade_win' },
  { id: 30, title: 'Открыть любой платный кейс', goal: 1, reward: 5, event: 'case_any' },
  { id: 61, title: 'Открыть 10 кейсов Start', goal: 10, reward: 33, event: 'case_start' },
  { id: 62, title: 'Открыть 5 кейсов Boost', goal: 5, reward: 50, event: 'case_boost' },
  { id: 63, title: 'Открыть 1 кейс Elite', goal: 1, reward: 30, event: 'case_elite' },
  { id: 67, title: 'Сделать 30 успешных апгрейдов', goal: 30, reward: 50, event: 'upgrade_win' },
  { id: 73, title: 'Сделать 50 успешных апгрейдов', goal: 50, reward: 100, event: 'upgrade_win' },
];
export function trackTask(uid, event, amount = 1) {
  for (const t of TASKS.filter(x => x.event === event)) {
    const row = get('SELECT progress,completed FROM task_progress WHERE user_id=? AND task_id=?', uid, t.id);
    if (row?.completed) continue;
    const progress = Math.min(t.goal, (row?.progress || 0) + amount);
    const completed = progress >= t.goal ? 1 : 0;
    run(`INSERT INTO task_progress(user_id,task_id,progress,completed,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(user_id,task_id) DO UPDATE SET progress=excluded.progress,completed=excluded.completed,updated=excluded.updated`, uid, t.id, progress, completed, now());
    if (completed) addBalance(uid, t.reward, `task:${t.id}:reward`);
  }
}
export const tasks = {
  state(uid) {
    const rows = all('SELECT task_id,progress,completed FROM task_progress WHERE user_id=?', uid);
    const map = new Map(rows.map(x => [x.task_id, x]));
    return { tasks: TASKS.map(t => ({ id: t.id, title: t.title, goal: t.goal, reward: t.reward, enabled: true, progress: map.get(t.id)?.progress || 0, completed: !!map.get(t.id)?.completed })),
      unavailable: 80 - TASKS.length, completed: rows.filter(x => x.completed).length,
      earned: all("SELECT COALESCE(SUM(delta),0) n FROM ledger WHERE user_id=? AND reason LIKE 'task:%'", uid)[0].n,
      balance: get('SELECT balance FROM users WHERE id=?', uid).balance };
  },
};
