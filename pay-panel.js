// Панель оплаты переводом. Положи файл рядом с index.html и подключи перед основным <script>:
//   <script src="pay-panel.js"></script>
// Использование: PixelPayPanel.init('https://<твой-worker>.workers.dev'); PixelPayPanel.show(orderId, token);
(function () {
  const LS = 'pixelpay_order';
  let API = '', timer = null, box = null;
  const el = (tag, attrs = {}, text) => { const e = document.createElement(tag); Object.assign(e, attrs); if (text != null) e.textContent = text; return e; };
  const STATUS = { CREATED: 'Заказ создан', PENDING_PAYMENT: 'Ожидаем оплату', PAID: 'Оплата подтверждена', PROCESSING: 'Пополняем Steam…',
    COMPLETED: 'Готово: Steam пополнен', FAILED: 'Ошибка выполнения, мы разбираемся', REFUNDED: 'Возврат средств', CANCELLED: 'Заказ отменён' };

  function ensureBox() {
    if (box) return box;
    box = el('div', { className: 'card', id: 'payPanel' });
    box.style.marginTop = '22px';
    const form = document.getElementById('orderForm');
    form.closest('.card').after(box);
    return box;
  }
  function copyBtn(value) {
    const b = el('button', { type: 'button', className: 'chip' }, 'Копировать');
    b.onclick = async () => { try { await navigator.clipboard.writeText(value); b.textContent = 'Скопировано'; setTimeout(() => (b.textContent = 'Копировать'), 1500); } catch { b.textContent = 'Выдели вручную'; } };
    return b;
  }
  function row(label, value, copy) {
    const r = el('div', { className: 'total-row' });
    r.append(el('span', {}, label), el('strong', {}, value));
    if (copy) { r.append(copyBtn(copy)); r.style.alignItems = 'center'; }
    return r;
  }
  function render(orderId, token, d) {
    const b = ensureBox(); b.replaceChildren();
    b.append(el('h3', {}, 'Заказ ' + d.orderId));
    b.append(el('p', { className: 'subtext' }, STATUS[d.status] || d.status));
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
      btn.onclick = async () => {
        btn.disabled = true;
        try { await fetch(`${API}/api/orders/${orderId}/claim?token=${encodeURIComponent(token)}`, { method: 'POST' }); btn.textContent = 'Отметка принята, проверяем поступление'; }
        catch { btn.disabled = false; }
      };
      b.append(btn);
    } else if (d.status === 'PENDING_PAYMENT') {
      b.append(el('p', { className: 'notice' }, 'Реквизиты пока недоступны. Свяжись с поддержкой и назови номер заказа.'));
    }
    b.append(el('p', { className: 'notice' }, 'Сохрани номер заказа: ' + d.orderId));
    b.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  async function poll(orderId, token) {
    try {
      const r = await fetch(`${API}/api/orders/${orderId}?token=${encodeURIComponent(token)}`);
      const d = await r.json();
      if (!r.ok || !d.success) { localStorage.removeItem(LS); return; }
      render(orderId, token, d);
      if (['COMPLETED', 'REFUNDED', 'CANCELLED'].includes(d.status)) { clearInterval(timer); localStorage.removeItem(LS); }
    } catch (e) { console.error(e); }
  }
  window.PixelPayPanel = {
    init(api) { API = api.replace(/\/$/, ''); try { const s = JSON.parse(localStorage.getItem(LS) || 'null'); if (s) this.show(s.orderId, s.token); } catch {} },
    show(orderId, token) {
      try { localStorage.setItem(LS, JSON.stringify({ orderId, token })); } catch {}
      clearInterval(timer); poll(orderId, token); timer = setInterval(() => poll(orderId, token), 10000);
    },
  };
})();
