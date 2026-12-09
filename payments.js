import crypto from 'node:crypto';
import { call } from './tg.js';
import { get, run, tx, addBalance, now } from './db.js';
import { ApiError } from './errors.js';

/** Создаёт одноразовый invoice-link для пополнения внутреннего игрового баланса. */
export async function createBalanceInvoice(userId, amount) {
  amount = Math.trunc(amount);
  if (!Number.isInteger(amount) || amount < 1 || amount > 10000) throw new ApiError(400, 'Можно купить от 1 до 10000 ⭐ за один платёж');
  const payload = 'balance_' + crypto.randomUUID().replaceAll('-', '');
  run("INSERT INTO star_orders(payload,user_id,amount,status,created) VALUES(?,?,?,'pending',?)", payload, userId, amount, now());
  try {
    const url = await call('createInvoiceLink', {
      title: 'Пополнение игрового баланса',
      description: `Зачисление ${amount} ⭐ на баланс мини-приложения`,
      payload,
      currency: 'XTR',
      prices: [{ label: `${amount} игровых звёзд`, amount }],
      provider_token: ''
    });
    return { url, amount, payload };
  } catch (e) {
    run("UPDATE star_orders SET status='failed' WHERE payload=? AND status='pending'", payload);
    throw new ApiError(502, 'Telegram не создал счёт: ' + e.message);
  }
}

export async function handlePreCheckout(q) {
  const order = get('SELECT * FROM star_orders WHERE payload=?', String(q.invoice_payload || ''));
  const ok = !!order && order.status === 'pending' && order.user_id === q.from.id &&
    q.currency === 'XTR' && Number(q.total_amount) === order.amount;
  await call('answerPreCheckoutQuery', {
    pre_checkout_query_id: q.id,
    ok,
    ...(ok ? {} : { error_message: 'Счёт недействителен или уже использован. Создай новый счёт.' })
  });
}

/** Зачисляем только по подтверждённому successful_payment, с идемпотентностью по charge id. */
export function handleSuccessfulPayment(message) {
  const payment = message.successful_payment;
  if (!payment || payment.currency !== 'XTR') return false;
  return tx(() => {
    const order = get('SELECT * FROM star_orders WHERE payload=?', String(payment.invoice_payload || ''));
    if (!order || order.status !== 'pending' || order.user_id !== message.from.id || order.amount !== Number(payment.total_amount)) return false;
    const charge = String(payment.telegram_payment_charge_id || '');
    if (!charge) return false;
    const result = addBalance(order.user_id, order.amount, 'telegram-stars-payment:' + charge);
    if (result === null) throw new Error('Не удалось зачислить платёж');
    run("UPDATE star_orders SET status='paid', charge_id=?, paid=? WHERE payload=? AND status='pending'", charge, now(), order.payload);
    return { userId: order.user_id, amount: order.amount, balance: result };
  });
}
