import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createOrder, paymentInstructions, claimPaid, getOrder, transition } from '../src/core.js';

function makeDb() {
  const s = new DatabaseSync(':memory:'); s.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  return { prepare: sql => { const st = s.prepare(sql); let a = [];
    const o = { bind: (...x) => { a = x; return o; }, run: async () => ({ meta: { changes: Number(st.run(...a).changes) } }),
      first: async () => st.get(...a) ?? null, all: async () => ({ results: st.all(...a) }) }; return o; } };
}
const env = { COMMISSION_PERCENT: '5', PAYMENT_METHODS: 'bank_transfer', BANK_DETAILS: JSON.stringify({ title: 'T', rows: [['Банк', 'MBANK']], note: 'n' }) };
const mk = async () => { const db = makeDb(); const { order } = await createOrder(db, env, { steamLogin: 'abc', amount: 1000, method: 'bank_transfer' }, 'k'); return { db, order }; };

test('инструкция по оплате: точная сумма с комиссией и номер заказа в комментарии', async () => {
  const { order } = await mk(); const i = paymentInstructions(order, env);
  assert.equal(i.amountRub, 1050); assert.equal(i.comment, order.id); assert.deepEqual(i.rows, [['Банк', 'MBANK']]);
});
test('без реквизитов или после оплаты инструкции нет', async () => {
  const { db, order } = await mk();
  assert.equal(paymentInstructions(order, { ...env, BANK_DETAILS: '' }), null);
  assert.equal(paymentInstructions(order, { ...env, BANK_DETAILS: '{bad' }), null);
  await transition(db, order.id, 'CANCELLED'); assert.equal(paymentInstructions(await getOrder(db, order.id), env), null);
});
test('«Я оплатил» НЕ меняет статус, только ставит флаг проверки (один раз)', async () => {
  const { db, order } = await mk();
  assert.equal((await claimPaid(db, order.id)).result, 'claimed');
  assert.equal((await claimPaid(db, order.id)).result, 'already_claimed');
  const o = await getOrder(db, order.id); assert.equal(o.status, 'PENDING_PAYMENT'); assert.equal(o.needs_review, 1);
});
