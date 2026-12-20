import { newOrderId, newToken } from './crypto.js';

export const ALLOWED = {
  CREATED: ['PENDING_PAYMENT', 'CANCELLED'],
  PENDING_PAYMENT: ['PAID', 'CANCELLED'],
  PAID: ['PROCESSING', 'REFUNDED'],
  PROCESSING: ['COMPLETED', 'FAILED', 'REFUNDED'],
  FAILED: ['PROCESSING', 'REFUNDED'],
  COMPLETED: ['REFUNDED'],
  REFUNDED: [], CANCELLED: [],
};
const PATCHABLE = new Set(['provider_payment_id', 'fulfillment_ref', 'needs_review', 'last_error', 'paid_at']);
const now = () => new Date().toISOString();

export async function logEvent(db, orderId, type, detail) {
  await db.prepare('INSERT INTO order_events (order_id, ts, type, detail) VALUES (?,?,?,?)')
    .bind(orderId, now(), type, detail == null ? null : JSON.stringify(detail)).run();
}
export const getOrder = (db, id) => db.prepare('SELECT * FROM orders WHERE id=?').bind(id).first();

// Атомарная смена статуса (compare-and-set). Возвращает true, только если ЭТОТ вызов выиграл.
export async function transition(db, id, to, { from, patch = {}, note } = {}) {
  const allowedFrom = from ?? Object.keys(ALLOWED).filter(s => ALLOWED[s].includes(to));
  const keys = Object.keys(patch);
  for (const k of keys) if (!PATCHABLE.has(k)) throw new Error('bad patch key ' + k);
  const sql = `UPDATE orders SET status=?, updated_at=?${keys.map(k => `, ${k}=?`).join('')} WHERE id=? AND status IN (${allowedFrom.map(() => '?').join(',')})`;
  const res = await db.prepare(sql).bind(to, now(), ...keys.map(k => patch[k]), id, ...allowedFrom).run();
  const won = (res.meta?.changes ?? 0) === 1;
  if (won) await logEvent(db, id, 'STATUS_' + to, note ?? null);
  return won;
}
export async function flagReview(db, id, reason, detail) {
  await db.prepare('UPDATE orders SET needs_review=1, last_error=?, updated_at=? WHERE id=?').bind(reason, now(), id).run();
  await logEvent(db, id, 'NEEDS_REVIEW', { reason, ...detail });
}

export function validateOrderInput({ steamLogin, amount, method }, env) {
  const login = String(steamLogin ?? '').trim();
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(login)) return { error: 'Неверный логин Steam' };
  const rub = Number(amount);
  if (!Number.isInteger(rub) || rub < 100 || rub > 100000 || rub % 50 !== 0)
    return { error: 'Сумма: целое число от 100 до 100 000 ₽, шаг 50' };
  const methods = (env.PAYMENT_METHODS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!methods.includes(method)) return { error: 'Способ оплаты недоступен' };
  return { login, rub, method };
}
export function calcMoney(rub, percent) {
  const amount_kop = rub * 100;
  const fee_kop = Math.round(amount_kop * percent / 100);
  return { amount_kop, fee_kop, total_kop: amount_kop + fee_kop };
}

// Сумму считает ТОЛЬКО сервер. Повторная отправка с тем же idempotencyKey вернёт тот же заказ.
export async function createOrder(db, env, input, idempotencyKey) {
  const v = validateOrderInput(input, env);
  if (v.error) return { error: v.error };
  if (idempotencyKey) {
    const ex = await db.prepare('SELECT * FROM orders WHERE idempotency_key=?').bind(idempotencyKey).first();
    if (ex) return { order: ex, duplicate: true };
  }
  const m = calcMoney(v.rub, Number(env.COMMISSION_PERCENT || 5));
  const id = newOrderId(), token = newToken(), ts = now();
  try {
    await db.prepare(`INSERT INTO orders (id, public_token, idempotency_key, steam_login, amount_kop, fee_kop, total_kop, currency, method, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,'RUB',?,'CREATED',?,?)`)
      .bind(id, token, idempotencyKey || null, v.login, m.amount_kop, m.fee_kop, m.total_kop, v.method, ts, ts).run();
  } catch (e) { // гонка двух одинаковых запросов
    const ex = idempotencyKey && await db.prepare('SELECT * FROM orders WHERE idempotency_key=?').bind(idempotencyKey).first();
    if (ex) return { order: ex, duplicate: true };
    throw e;
  }
  await logEvent(db, id, 'CREATED', { method: v.method, total_kop: m.total_kop });
  await transition(db, id, 'PENDING_PAYMENT', { from: ['CREATED'] });
  return { order: await getOrder(db, id) };
}

// Обработка подтверждённого события оплаты. Идемпотентна.
export async function handlePaymentEvent(db, providerName, ev) {
  const ins = await db.prepare('INSERT OR IGNORE INTO webhook_events (provider, event_id, received_at) VALUES (?,?,?)')
    .bind(providerName, ev.eventId, now()).run();
  if ((ins.meta?.changes ?? 0) === 0) return { result: 'duplicate_event' };
  try {
    const order = await getOrder(db, ev.orderId);
    if (!order) return { result: 'unknown_order' };
    await logEvent(db, order.id, 'PAYMENT_EVENT', { eventId: ev.eventId, status: ev.status, amountKop: ev.amountKop });
    if (ev.status !== 'paid') return { result: 'not_paid', status: ev.status };
    if (ev.currency !== order.currency || ev.amountKop !== order.total_kop) {
      await flagReview(db, order.id, 'AMOUNT_OR_CURRENCY_MISMATCH', { got: [ev.amountKop, ev.currency], expected: [order.total_kop, order.currency] });
      return { result: 'mismatch' };
    }
    if (order.provider_payment_id && order.provider_payment_id !== ev.paymentId) {
      await flagReview(db, order.id, 'DIFFERENT_PAYMENT_ID', { paymentId: ev.paymentId });
      return { result: 'payment_id_conflict' };
    }
    let won;
    try {
      won = await transition(db, order.id, 'PAID', { from: ['PENDING_PAYMENT'], patch: { provider_payment_id: ev.paymentId, paid_at: now() } });
    } catch (e) { // UNIQUE: этот платёж уже привязан к другому заказу
      await flagReview(db, order.id, 'PAYMENT_ID_ALREADY_USED', { paymentId: ev.paymentId });
      return { result: 'payment_id_used' };
    }
    if (won) return { result: 'paid' };
    const cur = await getOrder(db, order.id);
    if (cur.status === 'CANCELLED') { await flagReview(db, order.id, 'PAID_AFTER_CANCEL', {}); return { result: 'paid_after_cancel' }; }
    return { result: 'already_processed', status: cur.status };
  } catch (e) {
    // чтобы провайдер повторил доставку, снимаем отметку о событии
    await db.prepare('DELETE FROM webhook_events WHERE provider=? AND event_id=?').bind(providerName, ev.eventId).run();
    throw e;
  }
}

// Выдача товара. Из PAID (или FAILED при повторе админом). Параллельные вызовы: выполнит ровно один.
async function twoPhase(db, steam, order) {
  const rub = order.amount_kop / 100;
  if (steam.limits && (rub < steam.limits.minRub || rub > steam.limits.maxRub)) return { state: 'manual' };
  let ref = order.fulfillment_ref;
  if (ref) { // продолжение после сбоя/повтора: сначала узнаём статус, оплату НЕ повторяем вслепую
    const s = await steam.status(ref);
    if (s.state === 'done') return { state: 'done', ref };
    if (s.state === 'unknown' || s.state === 'expired') return { state: 'pending', ref, review: true, error: s.error || s.state };
    if (s.state === 'failed') ref = null; // поставщик откатил платёж: можно начать заново
  }
  if (!ref) {
    const p = await steam.prepare({ steamLogin: order.steam_login });
    if (p.error) return { state: 'failed', error: p.error }; // аккаунт не найден и т.п.; ничего не списано
    ref = p.ref;
    await db.prepare('UPDATE orders SET fulfillment_ref=? WHERE id=?').bind(ref, order.id).run(); // сохраняем ДО оплаты
  }
  const r = await steam.pay({ ref, steamLogin: order.steam_login, amountRub: rub });
  return { ...r, ref };
}

export async function fulfill(db, steam, orderId) {
  const order = await getOrder(db, orderId);
  if (!order || !['PAID', 'FAILED'].includes(order.status)) return { result: 'skipped', status: order?.status };
  if (steam.checkBalance) {
    const bal = await steam.checkBalance();
    if (bal < order.amount_kop) { await flagReview(db, orderId, 'SUPPLIER_BALANCE_LOW', { bal }); return { result: 'balance_low' }; }
  }
  if (!(await transition(db, orderId, 'PROCESSING', { from: ['PAID', 'FAILED'], patch: { needs_review: 0 } }))) return { result: 'skipped' };
  let r;
  try {
    r = steam.prepare ? await twoPhase(db, steam, order)
      : await steam.topup({ orderId, steamLogin: order.steam_login, amountKop: order.amount_kop });
  } catch (e) {
    // исход неизвестен: НЕ повторяем отправку, ждём ручной проверки (деньги получены, заказ остаётся PROCESSING)
    await flagReview(db, orderId, 'SUPPLIER_ERROR_UNKNOWN_OUTCOME', { message: String(e.message || e) });
    return { result: 'unknown_outcome' };
  }
  if (r.state === 'done') { await transition(db, orderId, 'COMPLETED', { from: ['PROCESSING'], patch: { fulfillment_ref: r.ref ?? order.fulfillment_ref ?? null } }); return { result: 'completed' }; }
  if (r.state === 'failed') { await transition(db, orderId, 'FAILED', { from: ['PROCESSING'], patch: { needs_review: 1, last_error: r.error ?? 'supplier failed' } }); return { result: 'failed' }; }
  await logEvent(db, orderId, r.state === 'manual' ? 'MANUAL_FULFILLMENT_REQUIRED' : 'SUPPLIER_PENDING', { ref: r.ref ?? null });
  if (r.review) await flagReview(db, orderId, 'SUPPLIER_OUTCOME_UNCLEAR', { error: r.error });
  return { result: r.state };
}

// Опрос зависших заказов (cron): PROCESSING с сохранённым ref.
// created + давно (сбой между check и pay) -> доплатить с тем же transactionId: по документации SIH он идемпотентен.
export async function pollProcessing(db, steam, { limit = 10, staleMs = 120000 } = {}) {
  if (!steam.status || !steam.prepare) return [];
  const { results } = await db.prepare("SELECT id, steam_login, amount_kop, fulfillment_ref, updated_at FROM orders WHERE status='PROCESSING' AND fulfillment_ref IS NOT NULL ORDER BY updated_at LIMIT ?").bind(limit).all();
  const out = [];
  for (const o of results) {
    let s = await steam.status(o.fulfillment_ref);
    if (s.state === 'created' && Date.now() - Date.parse(o.updated_at) > staleMs) {
      const r = await steam.pay({ ref: o.fulfillment_ref, steamLogin: o.steam_login, amountRub: o.amount_kop / 100 });
      s = { state: r.state === 'pending' ? 'unknown' : r.state, error: r.error };
    }
    if (s.state === 'done') { await transition(db, o.id, 'COMPLETED', { from: ['PROCESSING'], patch: { needs_review: 0 } }); out.push([o.id, 'completed']); }
    else if (s.state === 'failed') { await transition(db, o.id, 'FAILED', { from: ['PROCESSING'], patch: { needs_review: 1, last_error: s.error || 'provider rejected' } }); out.push([o.id, 'failed']); }
    else { if (s.state === 'unknown' || s.state === 'expired') await flagReview(db, o.id, 'SUPPLIER_OUTCOME_UNCLEAR', { error: s.error }); out.push([o.id, s.state]); }
  }
  return out;
}

// ---- Оплата переводом на реквизиты (ручное подтверждение по выписке) ----
// Реквизиты лежат в переменной BANK_DETAILS: {"title":"MBANK","rows":[["Получатель","..."],["Карта/счёт","..."]],"note":"..."}
export function paymentInstructions(order, env) {
  if (order.status !== 'PENDING_PAYMENT' || order.method !== 'bank_transfer') return null;
  let d = null;
  try { d = JSON.parse(env.BANK_DETAILS || 'null'); } catch { d = null; }
  if (!d || !Array.isArray(d.rows)) return null;
  return { title: String(d.title || 'Банковский перевод'), rows: d.rows, note: d.note || null, amountRub: order.total_kop / 100, comment: order.id };
}
// Клиент нажал «Я оплатил»: статус НЕ меняется, заказ только попадает в очередь на проверку по выписке.
export async function claimPaid(db, id) {
  const o = await getOrder(db, id);
  if (!o || o.status !== 'PENDING_PAYMENT') return { result: 'ignored' };
  if (o.needs_review && o.last_error === 'CLIENT_CLAIMS_PAID') return { result: 'already_claimed' };
  await flagReview(db, id, 'CLIENT_CLAIMS_PAID', {});
  return { result: 'claimed' };
}

// ---- Автосверка по банковской выписке (CSV из MBusiness) ----
import { sha256Hex } from './crypto.js';

export function parseCsv(text) {
  text = String(text).replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const count = ch => first.split(ch).length - 1;
  const delim = [';', ',', '\t'].sort((a, b) => count(b) - count(a))[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}
export function parseAmountKop(cell) {
  const s = String(cell).replace(/[\s\u00a0]/g, '');
  if (!/^\d+([.,]\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s.replace(',', '.')) * 100);
}

// Строка выписки подтверждает оплату, только если: найден ровно один номер заказа, одна из сумм в строке
// равна сумме заказа, указана валюта (STATEMENT_CURRENCY_TOKEN, по умолчанию RUB). Остальное: в проверку.
export async function importStatement(db, csvText, env) {
  const summary = { rows: 0, paid: [], duplicate: 0, noOrder: 0, review: [] };
  const token = (env.STATEMENT_CURRENCY_TOKEN ?? 'RUB').toUpperCase();
  for (const cells of parseCsv(csvText).slice(1)) {
    summary.rows++;
    const text = cells.join(' | ');
    const ids = [...new Set(text.toUpperCase().match(/PP-[A-Z0-9]{12}/g) || [])];
    if (ids.length === 0) { summary.noOrder++; continue; }
    if (ids.length > 1) { summary.review.push({ row: summary.rows, reason: 'MULTIPLE_ORDER_IDS' }); continue; }
    const order = await getOrder(db, ids[0]);
    if (!order) { summary.review.push({ row: summary.rows, reason: 'UNKNOWN_ORDER', id: ids[0] }); continue; }
    if (!['PENDING_PAYMENT', 'CANCELLED'].includes(order.status) && order.provider_payment_id) { summary.duplicate++; continue; }
    const amounts = cells.map(parseAmountKop).filter(x => x !== null);
    const currencyOk = !token || text.toUpperCase().includes(token) || text.includes('₽');
    if (!amounts.includes(order.total_kop) || !currencyOk) {
      await flagReview(db, order.id, 'STATEMENT_AMOUNT_OR_CURRENCY_MISMATCH', { row: summary.rows, expected: order.total_kop, currencyOk });
      summary.review.push({ row: summary.rows, reason: 'AMOUNT_OR_CURRENCY', id: order.id }); continue;
    }
    const pid = 'stmt:' + (await sha256Hex(cells.map(c => c.trim()).join('|'))).slice(0, 24);
    const r = await handlePaymentEvent(db, 'statement', { eventId: pid, orderId: order.id, paymentId: pid, amountKop: order.total_kop, currency: 'RUB', status: 'paid' });
    if (r.result === 'paid') summary.paid.push(order.id);
    else if (['duplicate_event', 'already_processed'].includes(r.result)) summary.duplicate++;
    else summary.review.push({ row: summary.rows, reason: r.result, id: order.id });
  }
  return summary;
}

// Запуск выдачи для оплаченных заказов (cron и после импорта выписки). Параллельность безопасна (CAS в fulfill).
export async function fulfillPaid(db, steam, limit = 3) {
  const { results } = await db.prepare("SELECT id FROM orders WHERE status='PAID' ORDER BY paid_at LIMIT ?").bind(limit).all();
  const out = [];
  for (const o of results) out.push([o.id, (await fulfill(db, steam, o.id)).result]);
  return out;
}
