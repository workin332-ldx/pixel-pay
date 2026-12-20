import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createOrder, importStatement, fulfillPaid, getOrder, parseCsv, parseAmountKop } from '../src/core.js';

function makeDb() {
  const s = new DatabaseSync(':memory:'); s.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  return { prepare: sql => { const st = s.prepare(sql); let a = [];
    const o = { bind: (...x) => { a = x; return o; }, run: async () => ({ meta: { changes: Number(st.run(...a).changes) } }),
      first: async () => st.get(...a) ?? null, all: async () => ({ results: st.all(...a) }) }; return o; } };
}
const env = { COMMISSION_PERCENT: '5', PAYMENT_METHODS: 'bank_transfer' };
const mk = async (db, amount = 1000) => (await createOrder(db, env, { steamLogin: 'abc', amount, method: 'bank_transfer' }, 'k' + Math.random())).order;
const H = 'Дата;Описание;Сумма;Валюта\n';

test('парсер CSV: кавычки, разделители, десятичная запятая', () => {
  assert.deepEqual(parseCsv('a;b\n"x;y";2\n')[1], ['x;y', '2']);
  assert.equal(parseAmountKop('1 050,00'), 105000); assert.equal(parseAmountKop('1050.5'), 105050); assert.equal(parseAmountKop('abc'), null);
});
test('строка выписки с номером заказа и верной суммой подтверждает оплату, повторный импорт не дублирует', async () => {
  const db = makeDb(); const o = await mk(db);
  const csv = H + `20.12.2026;Перевод ${o.id} Steam;1 050,00;RUB\n20.12.2026;Прочее;500,00;RUB\n`;
  const r1 = await importStatement(db, csv, env);
  assert.deepEqual(r1.paid, [o.id]); assert.equal(r1.noOrder, 1);
  assert.equal((await getOrder(db, o.id)).status, 'PAID');
  const r2 = await importStatement(db, csv, env); assert.equal(r2.paid.length, 0); assert.equal(r2.duplicate, 1);
});
test('неверная сумма: заказ не оплачен, помечен на проверку', async () => {
  const db = makeDb(); const o = await mk(db);
  const r = await importStatement(db, H + `1;${o.id};900,00;RUB\n`, env);
  assert.equal(r.paid.length, 0); assert.equal(r.review[0].reason, 'AMOUNT_OR_CURRENCY');
  const x = await getOrder(db, o.id); assert.equal(x.status, 'PENDING_PAYMENT'); assert.equal(x.needs_review, 1);
});
test('другая валюта в строке (не RUB) не подтверждает оплату', async () => {
  const db = makeDb(); const o = await mk(db);
  const r = await importStatement(db, H + `1;${o.id};1 050,00;KGS\n`, env);
  assert.equal(r.paid.length, 0); assert.equal((await getOrder(db, o.id)).status, 'PENDING_PAYMENT');
});
test('несколько номеров заказов в одной строке и неизвестный заказ: в проверку', async () => {
  const db = makeDb(); const a = await mk(db), b = await mk(db);
  const r = await importStatement(db, H + `1;${a.id} ${b.id};1 050,00;RUB\n2;PP-AAAAAAAAAAAA;1 050,00;RUB\n`, env);
  assert.equal(r.paid.length, 0); assert.deepEqual(r.review.map(x => x.reason), ['MULTIPLE_ORDER_IDS', 'UNKNOWN_ORDER']);
});
test('fulfillPaid: оплаченные заказы выдаются автоматически, ровно один раз', async () => {
  const db = makeDb(); const o = await mk(db); let calls = 0;
  await importStatement(db, H + `1;${o.id};1 050,00;RUB\n`, env);
  const steam = { topup: async () => { calls++; return { state: 'done', ref: 'r' }; } };
  await fulfillPaid(db, steam); await fulfillPaid(db, steam);
  assert.equal(calls, 1); assert.equal((await getOrder(db, o.id)).status, 'COMPLETED');
});
