/* PIXEL PAY — создание и отслеживание заказов. Секретов здесь нет: вся логика оплаты на сервере. */
(() => {
  'use strict';
  const script = document.currentScript;
  const API = (script && script.dataset.api || '').replace(/\/$/, '');
  const LS_KEY = 'pixelpay.order';
  const POLL_MS = 5000;
  const TERMINAL = new Set(['completed', 'failed', 'expired']);
  const LABELS = {
    pending_payment: ['Ожидаем оплату', 'Переведите точную сумму по реквизитам. Заказ выполняется только после того, как оплата подтверждена на стороне сервиса.'],
    paid: ['Оплата подтверждена', 'Платёж получен. Заказ передан на выполнение.'],
    fulfilling: ['Пополняем Steam', 'Заказ выполняется. Обычно это занимает несколько минут.'],
    completed: ['Заказ выполнен', 'Баланс Steam пополнен.'],
    failed: ['Ошибка заказа', 'Платёж не прошёл или заказ не удалось выполнить. Напишите в поддержку с номером заказа.'],
    expired: ['Время оплаты истекло', 'Создайте новый заказ. Если вы уже оплатили — напишите в поддержку с номером заказа.'],
  };
  const ERRORS = {
    invalid_login: 'Проверьте логин: 3–32 символа, латиница, цифры и «_».',
    invalid_amount: 'Недопустимая сумма пополнения.',
    rate_limited: 'Слишком много заказов. Попробуйте позже.',
    busy: 'Сейчас много заказов. Попробуйте через несколько минут.',
    payments_not_configured: 'Приём оплаты временно недоступен.',
    payment_create_failed: 'Не удалось создать платёж. Попробуйте ещё раз.',
  };

  const form = document.querySelector('[data-pp-form]') || document.querySelector('#order form');
  if (!form || !API) { console.error('[PixelPay] форма не найдена или не задан data-api'); return; }
  const loginInput = form.querySelector('[data-pp-login]') || form.querySelector('input[type="text"], input:not([type])');
  const amountInput = form.querySelector('[data-pp-amount]') || form.querySelector('input[type="number"], input[inputmode="numeric"]');
  const submitBtn = form.querySelector('[type="submit"], button');
  if (!loginInput || !amountInput) { console.error('[PixelPay] не найдены поля логина/суммы'); return; }

  /* --- панель статуса (создаётся из JS, существующая вёрстка не меняется) --- */
  const panel = document.createElement('div');
  panel.className = 'pp-status';
  panel.hidden = true;
  panel.setAttribute('role', 'status');
  panel.setAttribute('aria-live', 'polite');
  panel.innerHTML = '<div class="pp-status__badge"></div><div class="pp-status__text"></div>' +
    '<div class="pp-status__meta"></div><div class="pp-status__info" hidden></div><a class="pp-status__pay" hidden>Перейти к оплате</a>' +
    '<button type="button" class="pp-status__new" hidden>Новый заказ</button>';
  form.insertAdjacentElement('afterend', panel);
  const $ = s => panel.querySelector(s);
  const err = document.createElement('div');
  err.className = 'pp-error'; err.hidden = true; err.setAttribute('role', 'alert');
  form.appendChild(err);
  const showError = m => { err.textContent = m || ''; err.hidden = !m; };

  /* --- API --- */
  async function api(path, opts) {
    let res;
    try { res = await fetch(API + path, opts); }
    catch (e) { console.error('[PixelPay] network', e); throw { code: 'network' }; }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { console.error('[PixelPay] api error', res.status, data); throw { code: data.error || 'http_' + res.status, status: res.status }; }
    return data;
  }

  /* --- хранилище (только id + токен доступа к просмотру статуса) --- */
  const save = o => { try { localStorage.setItem(LS_KEY, JSON.stringify(o)); } catch {} };
  const load = () => { try { return JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch { return null; } };
  const clear = () => { try { localStorage.removeItem(LS_KEY); } catch {} };

  /* --- отслеживание --- */
  let timer = null;
  function render(o) {
    const [title, text] = LABELS[o.status] || [o.status, ''];
    panel.hidden = false;
    panel.dataset.status = o.status;
    $('.pp-status__badge').textContent = title;
    $('.pp-status__text').textContent = text;
    $('.pp-status__meta').textContent =
      `Заказ PP-${o.id.slice(0, 8)} · логин ${o.steamLogin} · пополнение ${o.amount} ₽ · к оплате ${Number(o.total).toFixed(2)} ₽`;
    renderInstructions(o);
    const pay = $('.pp-status__pay');
    pay.hidden = !o.paymentUrl;
    if (o.paymentUrl) {
      let ok = false;
      try { ok = new URL(o.paymentUrl).protocol === 'https:'; } catch {}
      if (ok) pay.href = o.paymentUrl; else pay.hidden = true;
    }
    $('.pp-status__new').hidden = !TERMINAL.has(o.status);
  }
  function renderInstructions(o) {
    const info = $('.pp-status__info');
    info.replaceChildren();
    const i = o.instructions;
    if (i) {
      const amount = Number(i.amount).toFixed(2);
      const t = document.createElement('p');
      t.textContent = `Переведите ровно ${amount} ₽ по СБП на номер ${i.phone} (${i.bank}), получатель: ${i.recipient}. ` +
        `В комментарии укажите: ${i.comment}. Копейки в сумме нужны, чтобы найти ваш платёж — не округляйте.`;
      info.appendChild(t);
      const qr = String(i.qrUrl || '');
      if (/^https:\/\/\S+$/.test(qr) || /^[\w\-./]+\.(png|jpe?g|webp|svg)$/i.test(qr) && !qr.includes('..')) {
        const img = document.createElement('img');
        img.className = 'pp-status__qr'; img.src = qr; img.alt = 'QR-код СБП для перевода';
        img.addEventListener('error', () => img.remove());
        info.appendChild(img);
        const n = document.createElement('p');
        n.textContent = 'После сканирования QR вручную введите точную сумму из подсказки выше — в QR сумма не задана.';
        info.appendChild(n);
      }
      [['Скопировать номер', i.phone], ['Скопировать сумму', amount]].forEach(([label, val]) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'pp-status__copy'; b.textContent = label;
        b.addEventListener('click', async () => {
          try { await navigator.clipboard.writeText(val); b.textContent = 'Скопировано'; } catch { b.textContent = val; }
        });
        info.appendChild(b);
      });
    }
    info.hidden = !i;
  }
  async function poll(ref) {
    clearTimeout(timer);
    try {
      const o = await api(`/orders/${encodeURIComponent(ref.orderId)}?token=${encodeURIComponent(ref.token)}`);
      render(o);
      if (!TERMINAL.has(o.status)) timer = setTimeout(() => poll(ref), POLL_MS);
    } catch (e) {
      if (e.status === 404) { clear(); panel.hidden = true; return; }
      $('.pp-status__text').textContent = 'Не удаётся получить статус. Повторяем попытку…';
      panel.hidden = false;
      timer = setTimeout(() => poll(ref), POLL_MS * 2);
    }
  }
  $('.pp-status__new').addEventListener('click', () => { clear(); clearTimeout(timer); panel.hidden = true; form.hidden = false; });

  /* --- отправка формы --- */
  form.addEventListener('submit', async ev => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    showError('');
    const steamLogin = loginInput.value.trim();
    const amount = Number(String(amountInput.value).replace(/\s/g, ''));
    if (!/^[A-Za-z0-9_]{3,32}$/.test(steamLogin)) return showError(ERRORS.invalid_login);
    if (!Number.isInteger(amount) || amount < 100 || amount > 50000) return showError('Сумма: от 100 до 50 000 ₽, целое число.');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const r = await api('/orders', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steamLogin, amount }),
      });
      const ref = { orderId: r.orderId, token: r.token };
      save(ref);
      poll(ref);
      let ok = false;
      try { ok = new URL(r.paymentUrl).protocol === 'https:'; } catch {}
      if (ok) window.location.assign(r.paymentUrl);
    } catch (e) {
      showError(ERRORS[e.code] || (e.code === 'network' ? 'Нет связи с сервером.' : 'Не удалось создать заказ.'));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }, true);

  const saved = load();
  if (saved && saved.orderId && saved.token) poll(saved);
})();
