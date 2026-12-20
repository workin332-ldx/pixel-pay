import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createOrder, handlePaymentEvent, fulfill, getOrder, transition } from '../src/core.js';
import { hmacHex, safeEqual } from '../src/crypto.js';
import { getPaymentProvider } from '../src/providers/payment.js';

// D1-совместимая обёртка над SQLite (для тестов)
function makeDb() {
  const s = new DatabaseSync(':memory:');
  s.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  return { prepare: sql => { const st = s.prepare(sql); let a = [];
    const o = { bind: (...x) => { a = x; return o; },
      run: async () => { const r = st.run(...a); return { meta: { changes: Number(r.changes) } }; },
      first: async () => st.get(...a) ?? null, all: async () => ({ results: st.all(...a) }) }; return o; } };
}
const env = { COMMISSION_PERCENT: '5', PAYMENT_METHODS: 'mock' };
const input = { steamLogin: 'player123', amount: 1000, method: 'mock' };
const ev = (o, extra = {}) => ({ eventId: 'e1', orderId: o.id, paymentId: 'pay1', amountKop: o.total_kop, currency: 'RUB', status: 'paid', ...extra });
const okSteam = (calls = []) => ({ topup: async x => { calls.push(x); return { state: 'done', ref: 'r1' }; } });

test('сумма и комиссия считаются на сервере в копейках', async () => {
  const { order } = await createOrder(makeDb(), env, input, 'k1');
  assert.equal(order.total_kop, 105000); assert.equal(order.fee_kop, 5000); assert.equal(order.status, 'PENDING_PAYMENT');
});
test('невалидные входные данные отклоняются', async () => {
  const db = makeDb();
  for (const bad of [{ ...input, amount: 99 }, { ...input, amount: 1025 }, { ...input, amount: 1000.5 }, { ...input, steamLogin: 'a b' }, { ...input, method: 'x' }])
    assert.ok((await createOrder(db, env, bad, null)).error);
});
test('повторная отправка заказа (тот же ключ) не создаёт дубль', async () => {
  const db = makeDb();
  const a = await createOrder(db, env, input, 'same'), b = await createOrder(db, env, input, 'same');
  assert.equal(a.order.id, b.order.id); assert.ok(b.duplicate);
});
test('успешная оплата -> выдача ровно один раз, даже при повторном вебхуке', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k'); const calls = [];
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order))).result, 'paid');
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order))).result, 'duplicate_event');
  await Promise.all([fulfill(db, okSteam(calls), order.id), fulfill(db, okSteam(calls), order.id)]);
  await fulfill(db, okSteam(calls), order.id);
  assert.equal(calls.length, 1); assert.equal((await getOrder(db, order.id)).status, 'COMPLETED');
});
test('другой eventId того же платежа не даёт повторной выдачи', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k');
  await handlePaymentEvent(db, 'mock', ev(order));
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order, { eventId: 'e2' }))).result, 'already_processed');
});
test('несовпадение суммы: заказ НЕ оплачен, помечен на проверку', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k');
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order, { amountKop: 100 }))).result, 'mismatch');
  const o = await getOrder(db, order.id); assert.equal(o.status, 'PENDING_PAYMENT'); assert.equal(o.needs_review, 1);
  assert.equal((await fulfill(db, okSteam(), order.id)).result, 'skipped');
});
test('неверная валюта отклоняется', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k');
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order, { currency: 'USD' }))).result, 'mismatch');
});
test('неуспешная и отменённая оплата не выполняют заказ', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k');
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order, { status: 'failed' }))).result, 'not_paid');
  assert.equal((await fulfill(db, okSteam(), order.id)).result, 'skipped');
  await transition(db, order.id, 'CANCELLED');
  assert.equal((await handlePaymentEvent(db, 'mock', ev(order, { eventId: 'e9' }))).result, 'paid_after_cancel');
  assert.equal((await getOrder(db, order.id)).status, 'CANCELLED');
});
test('один платёж нельзя привязать к двум заказам', async () => {
  const db = makeDb(); const a = (await createOrder(db, env, input, 'a')).order, b = (await createOrder(db, env, input, 'b')).order;
  await handlePaymentEvent(db, 'mock', ev(a));
  assert.equal((await handlePaymentEvent(db, 'mock', ev(b, { eventId: 'e2' }))).result, 'payment_id_used');
  assert.equal((await getOrder(db, b.id)).status, 'PENDING_PAYMENT');
});
test('ошибка поставщика: деньги не теряются, заказ FAILED', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k');
  await handlePaymentEvent(db, 'mock', ev(order));
  assert.equal((await fulfill(db, { topup: async () => ({ state: 'failed', error: 'x' }) }, order.id)).result, 'failed');
  const o = await getOrder(db, order.id); assert.equal(o.status, 'FAILED'); assert.equal(o.needs_review, 1);
});
test('сбой/исключение при выдаче: повторной отправки нет, ручная проверка', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k'); const calls = [];
  await handlePaymentEvent(db, 'mock', ev(order));
  assert.equal((await fulfill(db, { topup: async () => { throw new Error('timeout'); } }, order.id)).result, 'unknown_outcome');
  assert.equal((await fulfill(db, okSteam(calls), order.id)).result, 'skipped'); // уже PROCESSING
  assert.equal(calls.length, 0); const o = await getOrder(db, order.id); assert.equal(o.status, 'PROCESSING'); assert.equal(o.needs_review, 1);
});
test('низкий баланс поставщика: выдача не начинается', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k'); await handlePaymentEvent(db, 'mock', ev(order));
  const r = await fulfill(db, { checkBalance: async () => 0, topup: async () => assert.fail('no') }, order.id);
  assert.equal(r.result, 'balance_low'); assert.equal((await getOrder(db, order.id)).status, 'PAID');
});
test('ручной режим: остаётся PROCESSING до подтверждения админом', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k'); await handlePaymentEvent(db, 'mock', ev(order));
  assert.equal((await fulfill(db, { topup: async () => ({ state: 'manual' }) }, order.id)).result, 'manual');
  assert.equal((await getOrder(db, order.id)).status, 'PROCESSING');
});
test('недопустимые переходы статусов блокируются', async () => {
  const db = makeDb(); const { order } = await createOrder(db, env, input, 'k');
  assert.equal(await transition(db, order.id, 'COMPLETED'), false);
  assert.equal(await transition(db, order.id, 'PROCESSING'), false);
});
test('поддельный вебхук (неверная подпись) отклоняется', async () => {
  const e = { ENV: 'test', PAYMENT_PROVIDER: 'mock', MOCK_WEBHOOK_SECRET: 's3cret' }; const p = getPaymentProvider(e); const body = '{"eventId":"1"}';
  const good = new Request('http://x', { method: 'POST', headers: { 'x-signature': await hmacHex('s3cret', body) }, body });
  assert.equal((await p.verifyWebhook(good, body, e)).eventId, '1');
  for (const sig of ['deadbeef', '', await hmacHex('wrong', body)])
    await assert.rejects(p.verifyWebhook(new Request('http://x', { method: 'POST', headers: { 'x-signature': sig }, body }), body, e));
  await assert.rejects(p.verifyWebhook(good, body, { ...e, ENV: 'production' })); // mock выключен в production
});
test('safeEqual', () => { assert.ok(safeEqual('a', 'a')); assert.ok(!safeEqual('a', 'ab')); assert.ok(!safeEqual(null, 'x')); });
