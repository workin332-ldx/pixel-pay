// PIXEL PAY — подключение к бэкенду. Подключается ОДНОЙ строкой в index.html перед </body>:
//   <script src="pixel-pay-integration.js"></script>
// Что делает: добавляет выбор способа оплаты, создаёт заказ на сервере, показывает реквизиты и статус заказа.
(function () {
  // === ЕДИНСТВЕННОЕ, ЧТО НУЖНО ПОМЕНЯТЬ: адрес Worker после деплоя ===
  const API = 'https://pixel-pay-api.ВАШ_АККАУНТ.workers.dev';
  const MAX_RUB = 9400;            // лимит поставщика автовыдачи 9433 ₽
  const LS = 'pixelpay_order';
  const METHOD_LABELS = { bank_transfer: 'Банковский перевод' };
  const STATUS = { CREATED: 'Заказ создан', PENDING_PAYMENT: 'Ожидаем оплату', PAID: 'Оплата подтверждена', PROCESSING: 'Пополняем Steam…',
    COMPLETED: 'Готово: Steam пополнен', FAILED: 'Ошибка выполнения, мы разбираемся', REFUNDED: 'Возврат средств', CANCELLED: 'Заказ отменён' };

  const el = (tag, attrs = {}, text) => { const e = document.createElement(tag); Object.assign(e, attrs); if (text != null) e.textContent = text; return e; };
  let timer = null, box = null;

  function ensureBox(form) { if (!box) { box = el('div', { className: 'card', id: 'payPanel' }); box.style.marginTop = '22px'; form.closest('.card').after(box); } return box; }
  function copyBtn(value) {
    const b = el('button', { type: 'button', className: 'chip' }, 'Копировать');
    b.onclick = async () => { try { await navigator.clipboard.writeText(value); b.textContent = 'Скопировано'; setTimeout(() => (b.textContent = 'Копировать'), 1500); } catch { b.textContent = 'Выдели вручную'; } };
    return b;
  }
  function row(label, value, copy) {
    const r = el('div', { className: 'total-row' }); r.append(el('span', {}, label), el('strong', {}, value));
    if (copy) { r.append(copyBtn(copy)); r.style.alignItems = 'center'; } return r;
  }
  function render(form, orderId, token, d) {
    const b = ensureBox(form); b.replaceChildren();
    b.append(el('h3', {}, 'Заказ ' + d.orderId), el('p', { className: 'subtext' }, STATUS[d.status] || d.status));
    const i = d.instructions;
    if (d.status === 'PENDING_PAYMENT' && i) {
      const t = el('div', { className: 'total-box' });
      t.append(row('Сумма к переводу', i.amountRub + ' ₽', String(i.amountRub)));
      i.rows.forEach(([k, v]) => t.append(row(k, v, v)));
      t.append(row('Комментарий к переводу', i.comment, i.comment));
      b.append(el('h3', {}, i.title), t);
      if (i.note) b.append(el('p', { className: 'notice' }, i.note));
      b.append(el('p', { className: 'notice' }, 'Переводи точную сумму и обязательно укажи номер заказа в комментарии. Заказ выполняется только после того, как оплата поступит на счёт и будет проверена: скриншот чека не нужен.'));
      const btn = el('button', { className: 'btn btn-primary full', type: 'button' }, 'Я оплатил(а)');
      btn.onclick = async () => { btn.disabled = true;
        try { await fetch(`${API}/api/orders/${orderId}/claim?token=${encodeURIComponent(token)}`, { method: 'POST' }); btn.textContent = 'Отметка принята, проверяем поступление'; } catch { btn.disabled = false; } };
      b.append(btn);
    } else if (d.status === 'PENDING_PAYMENT') {
      b.append(el('p', { className: 'notice' }, 'Реквизиты пока недоступны. Свяжись с поддержкой и назови номер заказа.'));
    }
    b.append(el('p', { className: 'notice' }, 'Сохрани номер заказа: ' + d.orderId));
  }
  async function poll(form, orderId, token) {
    try {
      const d = await (await fetch(`${API}/api/orders/${orderId}?token=${encodeURIComponent(token)}`)).json();
      if (!d.success) { localStorage.removeItem(LS); clearInterval(timer); return; }
      render(form, orderId, token, d);
      if (['COMPLETED', 'REFUNDED', 'CANCELLED'].includes(d.status)) { clearInterval(timer); localStorage.removeItem(LS); }
    } catch (e) { console.error(e); }
  }
  function track(form, orderId, token) {
    try { localStorage.setItem(LS, JSON.stringify({ orderId, token })); } catch {}
    clearInterval(timer); poll(form, orderId, token); timer = setInterval(() => poll(form, orderId, token), 10000);
  }

  function setup() {
    const form = document.getElementById('orderForm'); if (!form) return;
    const amountInput = document.getElementById('amount'), msg = document.getElementById('formMessage');
    amountInput.max = MAX_RUB; amountInput.step = 50; amountInput.min = 100;

    // выбор способа оплаты
    const sel = el('select', { id: 'method', name: 'method', required: true });
    sel.style.cssText = 'width:100%;border:1px solid rgba(140,180,235,.2);border-radius:12px;padding:14px 15px;color:var(--text);background:#080f1e';
    form.querySelector('.total-box').before(el('label', { htmlFor: 'method' }, 'Способ оплаты'), sel);
    fetch(API + '/api/methods').then(r => r.json()).then(d => d.methods.forEach(m => sel.add(new Option(METHOD_LABELS[m] || m, m)))).catch(() => {});

    // тексты-заглушки
    document.querySelectorAll('p,span').forEach(n => {
      if (n.children.length) return;
      if (n.textContent.includes('Добавь ссылку на свой Telegram')) n.textContent = 'Если что-то пошло не так, напиши нам и укажи номер заказа.';
      if (n.textContent.includes('после настройки контакта')) n.textContent = 'Переведи точную сумму по реквизитам с номером заказа в комментарии.';
    });

    let idemKey = crypto.randomUUID();
    // capture + stopImmediatePropagation: старый обработчик формы больше не срабатывает
    form.addEventListener('submit', async event => {
      event.preventDefault(); event.stopImmediatePropagation();
      const login = document.getElementById('steamLogin').value.trim(), amount = Number(amountInput.value), method = sel.value;
      msg.style.display = 'block';
      if (API.includes('ВАШ_АККАУНТ')) { msg.textContent = 'Сервер ещё не подключён: укажи адрес API в pixel-pay-integration.js'; return; }
      if (!/^[a-zA-Z0-9_-]{2,64}$/.test(login) || !Number.isInteger(amount) || amount < 100 || amount > MAX_RUB || amount % 50 !== 0 || !method) {
        msg.textContent = `Проверь логин, способ оплаты и сумму (100–${MAX_RUB} ₽, шаг 50).`; return;
      }
      const button = form.querySelector('button[type="submit"]'); button.disabled = true; button.textContent = 'Создаём заказ...';
      try {
        const res = await fetch(API + '/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey }, body: JSON.stringify({ steamLogin: login, amount, method }) });
        const r = await res.json();
        if (!res.ok || !r.success) throw new Error(r.error || 'Ошибка');
        msg.textContent = 'Заказ ' + r.orderId + ' создан. Реквизиты для оплаты ниже.';
        track(form, r.orderId, r.token);
        form.reset(); amountInput.value = 1000; amountInput.dispatchEvent(new Event('input')); idemKey = crypto.randomUUID();
        box && box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (e) { msg.textContent = 'Не удалось создать заказ: ' + e.message; }
      finally { button.disabled = false; button.textContent = 'Сформировать заявку ↗'; }
    }, true);

    try { const s = JSON.parse(localStorage.getItem(LS) || 'null'); if (s && !API.includes('ВАШ_АККАУНТ')) track(form, s.orderId, s.token); } catch {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup); else setup();
})();
