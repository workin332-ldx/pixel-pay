// Интерфейс платёжного провайдера. Реальный адаптер пишется ТОЛЬКО по официальной
// документации выбранного провайдера (подпись вебхука, эндпоинты). Здесь ничего не выдумано.
//
//   verifyWebhook(request, rawBody, env) -> { eventId, orderId, paymentId, amountKop, currency, status }
//        бросает Error, если подпись неверна.  status: 'paid' | 'failed' | 'cancelled' | 'pending'
//   fetchPayment(paymentId, env) -> тот же объект, но из СЕРВЕРНОГО API провайдера (не из вебхука)
//   createPayment(order, env) -> { paymentId, payUrl }   (необязательно)
import { hmacHex, safeEqual } from '../crypto.js';

// Тестовый провайдер для локальной разработки. В production отключён.
const mock = {
  async verifyWebhook(request, rawBody, env) {
    if (env.ENV === 'production') throw new Error('mock provider disabled in production');
    if (!env.MOCK_WEBHOOK_SECRET) throw new Error('MOCK_WEBHOOK_SECRET not set');
    const expected = await hmacHex(env.MOCK_WEBHOOK_SECRET, rawBody);
    if (!safeEqual(expected, request.headers.get('x-signature'))) throw new Error('bad signature');
    const b = JSON.parse(rawBody);
    return { eventId: String(b.eventId), orderId: String(b.orderId), paymentId: String(b.paymentId),
             amountKop: Number(b.amountKop), currency: String(b.currency), status: String(b.status) };
  },
  async fetchPayment(paymentId, env) { return null; }, // в mock серверной сверки нет
};

// Оплата переводом на реквизиты: вебхуков нет, оплату подтверждает администратор по банковской выписке.
const manualBank = {
  async verifyWebhook() { throw new Error('manual_bank has no webhooks'); },
  async fetchPayment() { return null; },
};

export function getPaymentProvider(env) {
  const name = env.PAYMENT_PROVIDER;
  if (name === 'manual_bank') return { name, ...manualBank };
  if (name === 'mock') return { name, ...mock };
  throw new Error(`Payment provider "${name}" is not implemented. Write an adapter from the provider's official docs.`);
}
