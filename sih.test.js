import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createOrder, handlePaymentEvent, fulfill, pollProcessing, getOrder } from '../src/core.js';
import { createSihProvider } from '../src/providers/steam.js';

function makeDb() {
  const s = new DatabaseSync(':memory:');
  s.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  return { raw: s, prepare: sql => { const st = s.prepare(sql); let a = [];
    const o = { bind: (...x) => { a = x; return o; }, run: async () => ({ meta: { changes: Number(st.run(...a).changes) } }),
      first: async () => st.get(...a) ?? null, all: async () => ({ results: st.all(...a) }) }; return o; } };
}
// Поддельный SIH: ответы в формате из официальной документации
function fakeSih(script = {}) {
  const calls = [];
  const f = async (url, init) => {
    const path = new URL(url).pathname.replace('/p/api/v1.0/steam', ''); const body = JSON.parse(init.body);
    calls.push([path, body]);
    const h = script[path]; const r = typeof h === 'function' ? h(body, calls) : h;
    if (r instanceof Error) throw r;
    return { status: r.http ?? 200, json: async () => r.data };
  };
  f.calls = calls; f.count = p => calls.filter(c => c[0] === p).length; return f;
}
const ok = { '/check': { data: { success: true, transactionId: 'tx-0123456789' } }, '/pay': { data: { status: 'success' } } };
const env = { COMMISSION_PERCENT: '5', PAYMENT_METHODS: 'mock', SIH_API_KEY: 'k' };
const sleep = async () => {};
const setup = async (amount = 1000, script = ok) => {
  const db = makeDb(); const { order } = await createOrder(db, env, { steamLogin: 'igb53', amount, method: 'mock' }, 'k' + Math.random());
  await handlePaymentEvent(db, 'mock', { eventId: 'e', orderId: order.id, paymentId: 'p', amountKop: order.total_kop, currency: 'RUB', status: 'paid' });
  const f = fakeSih(script); return { db, order, f, steam: createSihProvider(env, { fetchImpl: f, sleep }) };
};

test('SIH: успешная автовыдача, ref сохранён, сумма в рублях без комиссии', async () => {
  const { db, order, f, steam } = await setup();
  assert.equal((await fulfill(db, steam, order.id)).result, 'completed');
  const o = await getOrder(db, order.id); assert.equal(o.status, 'COMPLETED'); assert.equal(o.fulfillment_ref, 'tx-0123456789');
  assert.deepEqual(f.calls.find(c => c[0] === '/pay')[1], { steamUsername: 'igb53', amount: 1000, currency: 'RUB', transactionId: 'tx-0123456789' });
});
test('SIH: аккаунт не найден -> FAILED, оплата поставщику не отправлялась', async () => {
  const { db, order, f, steam } = await setup(1000, { '/check': { data: { success: false, message: 'Steam account not found' } } });
  assert.equal((await fulfill(db, steam, order.id)).result, 'failed');
  assert.equal(f.count('/pay'), 0); assert.equal((await getOrder(db, order.id)).status, 'FAILED');
});
test('SIH: не хватает баланса -> FAILED; после пополнения повтор идёт с ТЕМ ЖЕ transactionId', async () => {
  let funded = false;
  const { db, order, f, steam } = await setup(1000, { ...ok,
    '/pay': () => funded ? { data: { status: 'success' } } : { http: 400, data: { success: false, error: 'Not enough balance' } },
    '/pay/status': { data: { status: 'created' } } });
  assert.equal((await fulfill(db, steam, order.id)).result, 'failed');
  funded = true;
  assert.equal((await fulfill(db, steam, order.id)).result, 'completed');
  assert.equal(f.count('/check'), 1); assert.equal(f.count('/pay'), 2);
  assert.ok(f.calls.filter(c => c[0] === '/pay').every(c => c[1].transactionId === 'tx-0123456789'));
});
test('SIH: таймаут pay -> проверка pay/status, повторной оплаты нет', async () => {
  const { db, order, f, steam } = await setup(1000, { ...ok, '/pay': new Error('timeout'), '/pay/status': { data: { status: 'success' } } });
  assert.equal((await fulfill(db, steam, order.id)).result, 'completed'); assert.equal(f.count('/pay'), 1);
});
test('SIH: статус unknown -> PROCESSING + ручная проверка, заказ не теряется; cron потом завершает', async () => {
  let st = 'unknown';
  const { db, order, f, steam } = await setup(1000, { ...ok, '/pay': new Error('timeout'), '/pay/status': () => ({ data: { status: st, message: 'm' } }) });
  assert.equal((await fulfill(db, steam, order.id)).result, 'pending');
  let o = await getOrder(db, order.id); assert.equal(o.status, 'PROCESSING'); assert.equal(o.needs_review, 1);
  assert.equal((await fulfill(db, steam, order.id)).result, 'skipped'); assert.equal(f.count('/pay'), 1);
  st = 'success'; await pollProcessing(db, steam);
  o = await getOrder(db, order.id); assert.equal(o.status, 'COMPLETED'); assert.equal(o.needs_review, 0);
});
test('SIH: сбой между check и pay -> cron доплачивает тем же transactionId (идемпотентно)', async () => {
  const { db, order, f, steam } = await setup(1000, { ...ok, '/pay/status': { data: { status: 'created' } } });
  await db.prepare("UPDATE orders SET status='PROCESSING', fulfillment_ref='tx-0123456789', updated_at='2020-01-01T00:00:00.000Z' WHERE id=?").bind(order.id).run();
  await pollProcessing(db, steam);
  assert.equal(f.count('/check'), 0); assert.equal(f.count('/pay'), 1); assert.equal((await getOrder(db, order.id)).status, 'COMPLETED');
});
test('SIH: сумма вне лимитов 50..9433 -> ручное выполнение, запросов к поставщику нет', async () => {
  const { db, order, f, steam } = await setup(10000);
  assert.equal((await fulfill(db, steam, order.id)).result, 'manual'); assert.equal(f.calls.length, 0);
  assert.equal((await getOrder(db, order.id)).status, 'PROCESSING');
});
test('SIH: 429 на check -> ждём retryAfter и повторяем (ничего не списано)', async () => {
  let n = 0; const { db, order, f, steam } = await setup(1000, { ...ok, '/check': () => ++n === 1 ? { http: 429, data: { success: false, retryAfter: 10 } } : ok['/check'] });
  assert.equal((await fulfill(db, steam, order.id)).result, 'completed'); assert.equal(f.count('/check'), 2);
});
test('SIH: без SIH_API_KEY адаптер не создаётся', () => assert.throws(() => createSihProvider({})));
