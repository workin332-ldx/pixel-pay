// Поставщики пополнения Steam.
// Интерфейс "двухфазный" (как в SIH): prepare -> pay -> status. Ref (transactionId) сохраняется в БД
// ДО оплаты, поэтому после сбоя сервера выдача продолжается через status(), а не повторной оплатой.
//   limits: { minRub, maxRub }                 вне лимитов заказ уходит в ручное выполнение
//   prepare({steamLogin}) -> { ref } | { error }                      (ничего не списывается)
//   pay({ref, steamLogin, amountRub}) -> { state:'done'|'failed'|'pending', review?, error? }
//   status(ref) -> { state:'created'|'done'|'failed'|'unknown'|'expired', error? }
//
// Адаптер SIH написан ТОЛЬКО по официальной документации https://docs.sih.app/steam-refill-api/
// (check / pay / pay/status). Ограничения из документации: RUB, 50..9433 ₽, лимит запросов
// check/pay, комиссия SIH 6% (с кэшбэком 0.5% по умолчанию), оплата с баланса SIH.

const manual = {
  async topup() { return { state: 'manual' }; },
  async status() { return { state: 'unknown' }; },
};

export function createSihProvider(env, { fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  if (!env.SIH_API_KEY) throw new Error('SIH_API_KEY not set');
  const base = env.SIH_BASE_URL || 'https://core.steaminventoryhelper.com';

  async function call(path, body, { retries429 = 2 } = {}) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetchImpl(base + path, {
        method: 'POST', signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json', 'api-key': env.SIH_API_KEY },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      // 429: запрос не выполнялся, безопасно повторить после retryAfter
      if (res.status === 429 && attempt < retries429) { await sleep((Number(data.retryAfter) || 10) * 1000 + 200); continue; }
      return { http: res.status, data };
    }
  }
  const mapStatus = d => {
    if (d.status === 'success') return { state: 'done' };
    if (d.status === 'created') return { state: 'created' };
    if (d.status === 'failed') return { state: 'failed', error: d.message };
    if (d.status === 'unknown') return { state: 'unknown', error: d.message };
    if (/Invalid or expired/i.test(d.error || '')) return { state: 'expired', error: d.error };
    return { state: 'unknown', error: d.error || d.message || 'unexpected status response' };
  };

  return {
    limits: { minRub: 50, maxRub: 9433 },
    async prepare({ steamLogin }) {
      const { http, data } = await call('/p/api/v1.0/steam/check', { steamUsername: steamLogin });
      if (http === 200 && data.success && data.transactionId) return { ref: data.transactionId };
      return { error: data.message || data.error || `check failed (${http})` }; // ничего не списано
    },
    async status(ref) {
      const { http, data } = await call('/p/api/v1.0/steam/pay/status', { transactionId: ref });
      if (http >= 500 || http === 429) throw new Error('status unavailable ' + http);
      return mapStatus(data);
    },
    async pay({ ref, steamLogin, amountRub }) {
      let r;
      try {
        r = await call('/p/api/v1.0/steam/pay', { steamUsername: steamLogin, amount: amountRub, currency: 'RUB', transactionId: ref });
      } catch (e) { r = null; } // таймаут/сеть: исход неясен -> только status, повторять pay нельзя по документации
      if (r && r.data.status === 'success') return { state: 'done' };
      if (r && r.data.error === 'Not enough balance') return { state: 'failed', error: 'SUPPLIER_BALANCE_LOW', retryable: true };
      // во всех остальных случаях истину говорит pay/status (до 3 опросов, лимит 1 запрос/2 с)
      for (let i = 0; i < 3; i++) {
        await sleep(2200);
        try {
          const s = mapStatus((await call('/p/api/v1.0/steam/pay/status', { transactionId: ref })).data);
          if (s.state === 'done') return { state: 'done' };
          if (s.state === 'failed') return { state: 'failed', error: s.error || 'provider rejected' };
          if (s.state === 'unknown' || s.state === 'expired') return { state: 'pending', review: true, error: s.error || 'unknown outcome' };
        } catch { /* повторим */ }
      }
      return { state: 'pending', review: true, error: 'outcome not confirmed' };
    },
  };
}

export function getSteamProvider(env, opts) {
  const name = env.STEAM_PROVIDER || 'manual';
  if (name === 'manual') return manual;
  if (name === 'sih') return createSihProvider(env, opts);
  throw new Error(`Steam provider "${name}" is not implemented.`);
}
