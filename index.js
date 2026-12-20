import { getOrder, createOrder, paymentInstructions, claimPaid, handlePaymentEvent, fulfill, pollProcessing, importStatement, fulfillPaid, transition, flagReview, logEvent } from './core.js';
import { getPaymentProvider } from './providers/payment.js';
import { getSteamProvider } from './providers/steam.js';
import { safeEqual } from './crypto.js';
import { ADMIN_HTML } from './admin.js';

const json = (data, status, cors) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...cors } });
const rub = k => k / 100;
const publicView = o => ({ orderId: o.id, status: o.status, amountRub: rub(o.amount_kop), feeRub: rub(o.fee_kop), totalRub: rub(o.total_kop) });

async function notify(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text }),
    });
  } catch (e) { console.error('telegram', e.message); }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = { 'access-control-allow-origin': env.ALLOWED_ORIGIN, 'vary': 'origin',
      'access-control-allow-headers': 'content-type, idempotency-key, authorization', 'access-control-allow-methods': 'GET,POST,OPTIONS' };
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = url.pathname;
    try {
      if (path === '/admin') return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self' 'unsafe-inline'; connect-src 'self'" } });

      // ---- публичное API ----
      if (path === '/api/methods' && request.method === 'GET')
        return json({ methods: (env.PAYMENT_METHODS || '').split(',').filter(Boolean) }, 200, cors);

      if (path === '/api/orders' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        if (!body) return json({ success: false, error: 'bad json' }, 400, cors);
        const r = await createOrder(env.DB, env, body, request.headers.get('idempotency-key'));
        if (r.error) return json({ success: false, error: r.error }, 400, cors);
        if (!r.duplicate) ctx.waitUntil(notify(env, `Новый заказ ${r.order.id}: ${r.order.steam_login}, ${rub(r.order.amount_kop)} ₽, к оплате ${rub(r.order.total_kop)} ₽`));
        return json({ success: true, ...publicView(r.order), token: r.order.public_token, duplicate: !!r.duplicate }, r.duplicate ? 200 : 201, cors);
      }

      const m = path.match(/^\/api\/orders\/(PP-[A-Z0-9]+)(\/claim)?$/);
      if (m) {
        const o = await getOrder(env.DB, m[1]);
        if (!o || !safeEqual(o.public_token, url.searchParams.get('token'))) return json({ success: false, error: 'not found' }, 404, cors);
        if (!m[2] && request.method === 'GET')
          return json({ success: true, ...publicView(o), instructions: paymentInstructions(o, env) }, 200, cors);
        if (m[2] && request.method === 'POST') {
          const r = await claimPaid(env.DB, o.id);
          if (r.result === 'claimed') ctx.waitUntil(notify(env, `Заказ ${o.id}: клиент нажал «Я оплатил», сумма ${rub(o.total_kop)} ₽. Сверь выписку и подтверди в /admin`));
          return json({ success: true, result: r.result }, 200, cors);
        }
      }

      // ---- вебхук оплаты ----
      const w = path.match(/^\/api\/webhooks\/([a-z0-9_-]+)$/);
      if (w && request.method === 'POST') {
        const provider = getPaymentProvider(env);
        if (provider.name !== w[1]) return json({ error: 'unknown provider' }, 404, {});
        const raw = await request.text();
        let ev;
        try { ev = await provider.verifyWebhook(request, raw, env); }
        catch (e) { console.warn('webhook rejected', e.message); return json({ error: 'invalid signature' }, 401, {}); }
        // серверная сверка через API провайдера, если адаптер её поддерживает
        const confirmed = await provider.fetchPayment(ev.paymentId, env);
        if (confirmed && (confirmed.status !== ev.status || confirmed.amountKop !== ev.amountKop || confirmed.orderId !== ev.orderId))
          return json({ error: 'provider mismatch' }, 409, {});
        const r = await handlePaymentEvent(env.DB, provider.name, ev);
        if (r.result === 'paid') ctx.waitUntil((async () => {
          const f = await fulfill(env.DB, getSteamProvider(env), ev.orderId);
          await notify(env, `Заказ ${ev.orderId} оплачен. Выдача: ${f.result}`);
        })());
        if (['mismatch', 'payment_id_conflict', 'payment_id_used', 'paid_after_cancel'].includes(r.result)) ctx.waitUntil(notify(env, `⚠ Заказ ${ev.orderId}: ${r.result} — нужна ручная проверка`));
        return json({ ok: true, result: r.result }, 200, {});
      }

      // ---- админка ----
      if (path.startsWith('/api/admin/')) {
        const auth = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
        if (!env.ADMIN_TOKEN || !safeEqual(auth, env.ADMIN_TOKEN)) return json({ error: 'unauthorized' }, 401, {});
        if (path === '/api/admin/orders' && request.method === 'GET') {
          const q = url.searchParams.get('q'), st = url.searchParams.get('status'), rv = url.searchParams.get('review');
          const where = [], args = [];
          if (q) { where.push('(id=? OR steam_login=?)'); args.push(q, q); }
          if (st) { where.push('status=?'); args.push(st); }
          if (rv) where.push('needs_review=1');
          const { results } = await env.DB.prepare(`SELECT id,steam_login,amount_kop,total_kop,method,status,provider_payment_id,needs_review,last_error,created_at FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 200`).bind(...args).all();
          return json({ orders: results }, 200, {});
        }
        if (path === '/api/admin/import-statement' && request.method === 'POST') {
          const text = await request.text();
          if (text.length > 1_000_000) return json({ error: 'file too large' }, 413, {});
          const summary = await importStatement(env.DB, text, env);
          if (summary.paid.length) ctx.waitUntil(fulfillPaid(env.DB, getSteamProvider(env), 3).catch(e => console.error('fulfillPaid', e.message)));
          if (summary.review.length) ctx.waitUntil(notify(env, `Импорт выписки: ${summary.review.length} строк требуют проверки`));
          return json({ ok: true, ...summary }, 200, {});
        }
        const a = path.match(/^\/api\/admin\/orders\/(PP-[A-Z0-9]+)(?:\/([a-z-]+))?$/);
        if (a) {
          const [, id, action] = a;
          const o = await getOrder(env.DB, id);
          if (!o) return json({ error: 'not found' }, 404, {});
          if (!action && request.method === 'GET') {
            const { results } = await env.DB.prepare('SELECT ts,type,detail FROM order_events WHERE order_id=? ORDER BY id').bind(id).all();
            const { public_token, ...safe } = o;
            return json({ order: safe, events: results }, 200, {});
          }
          if (request.method !== 'POST') return json({ error: 'method' }, 405, {});
          const body = await request.json().catch(() => ({}));
          const note = String(body.note || '').slice(0, 300);
          let ok = false;
          if (action === 'confirm-payment') { // ручное подтверждение ПОСЛЕ сверки с банковской выпиской
            if (!body.bankRef) return json({ error: 'bankRef required' }, 400, {});
            ok = await transition(env.DB, id, 'PAID', { from: ['PENDING_PAYMENT'], patch: { provider_payment_id: 'manual:' + String(body.bankRef).slice(0, 80), paid_at: new Date().toISOString() }, note: { by: 'admin', note } });
            if (ok) ctx.waitUntil(fulfill(env.DB, getSteamProvider(env), id));
          } else if (action === 'complete') ok = await transition(env.DB, id, 'COMPLETED', { from: ['PROCESSING'], patch: { needs_review: 0 }, note: { by: 'admin', note } });
          else if (action === 'fail') ok = await transition(env.DB, id, 'FAILED', { from: ['PROCESSING'], patch: { needs_review: 1, last_error: note || 'admin' }, note: { by: 'admin', note } });
          else if (action === 'refund') ok = await transition(env.DB, id, 'REFUNDED', { patch: { needs_review: 0 }, note: { by: 'admin', note } });
          else if (action === 'cancel') ok = await transition(env.DB, id, 'CANCELLED', { note: { by: 'admin', note } });
          else if (action === 'retry') { const r = await fulfill(env.DB, getSteamProvider(env), id); return json({ result: r }, 200, {}); }
          else if (action === 'clear-review') { await env.DB.prepare('UPDATE orders SET needs_review=0 WHERE id=?').bind(id).run(); await logEvent(env.DB, id, 'REVIEW_CLEARED', { note }); ok = true; }
          else return json({ error: 'unknown action' }, 404, {});
          return json({ ok }, ok ? 200 : 409, {});
        }
      }
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      console.error('unhandled', e.stack || e.message);
      return json({ success: false, error: 'internal error' }, 500, cors);
    }
  },
  async scheduled(event, env, ctx) {
    const steam = getSteamProvider(env);
    ctx.waitUntil((async () => {
      try { await pollProcessing(env.DB, steam); } catch (e) { console.error('poll', e.message); }
      try { await fulfillPaid(env.DB, steam, 3); } catch (e) { console.error('fulfillPaid', e.message); }
    })());
  },
};
