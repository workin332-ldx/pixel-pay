export const ADMIN_HTML = `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>PIXEL PAY — админка</title>
<style>body{font:14px system-ui;background:#070b16;color:#f3f7ff;margin:0;padding:16px}input,select,button{font:inherit;padding:8px;border-radius:8px;border:1px solid #345;background:#0e1628;color:#fff}button{cursor:pointer}table{width:100%;border-collapse:collapse;margin-top:12px}td,th{padding:6px;border-bottom:1px solid #234;text-align:left;font-size:13px}.r{color:#ffc65c}pre{white-space:pre-wrap;background:#0e1628;padding:10px;border-radius:8px}.wrap{overflow-x:auto}</style>
<h2>PIXEL PAY — админка</h2>
<div><input id=tok type=password placeholder="ADMIN_TOKEN"> <button id=go>Войти</button></div>
<div style="margin-top:10px"><input id=q placeholder="ID или логин"> <select id=st><option value="">все статусы</option><option>CREATED</option><option>PENDING_PAYMENT</option><option>PAID</option><option>PROCESSING</option><option>COMPLETED</option><option>FAILED</option><option>REFUNDED</option><option>CANCELLED</option></select> <label><input type=checkbox id=rv> проблемные</label> <button id=find>Найти</button></div>
<div style="margin-top:10px"><b>Автосверка по выписке (CSV из MBusiness)</b><br><input type=file id=stf accept=".csv,.txt"> <button id=sti>Импортировать</button> <span id=stm></span></div>
<div class=wrap><table id=t></table></div><pre id=d></pre>
<script>
const $=id=>document.getElementById(id);let T=sessionStorage.getItem('t')||'';$('tok').value=T;
const api=(p,o={})=>fetch(p,{...o,headers:{authorization:'Bearer '+T,'content-type':'application/json'}}).then(r=>r.json());
async function list(){const p=new URLSearchParams();if($('q').value)p.set('q',$('q').value.trim());if($('st').value)p.set('status',$('st').value);if($('rv').checked)p.set('review','1');
const r=await api('/api/admin/orders?'+p);const t=$('t');t.replaceChildren();if(!r.orders){t.textContent=r.error||'ошибка';return}
const h=t.insertRow();['ID','Логин','К оплате ₽','Статус','Платёж','Ошибка'].forEach(x=>{const c=document.createElement('th');c.textContent=x;h.appendChild(c)});
r.orders.forEach(o=>{const row=t.insertRow();[o.id,o.steam_login,o.total_kop/100,o.status,o.provider_payment_id||'',o.last_error||''].forEach(v=>row.insertCell().textContent=v);if(o.needs_review)row.className='r';row.style.cursor='pointer';row.onclick=()=>show(o.id)})}
async function show(id){const r=await api('/api/admin/orders/'+id);const d=$('d');d.replaceChildren();d.append(JSON.stringify(r,null,2)+'\\n\\n');
for(const [a,l] of [['confirm-payment','Подтвердить оплату (по выписке)'],['retry','Повторить выдачу'],['complete','Выдано вручную'],['fail','Ошибка'],['refund','Возврат'],['cancel','Отменить'],['clear-review','Снять флаг']]){const b=document.createElement('button');b.textContent=l;b.onclick=async()=>{const body={};body.note=prompt('Комментарий')||'';if(a==='confirm-payment'){body.bankRef=prompt('Номер операции в банке');if(!body.bankRef)return}
const x=await api('/api/admin/orders/'+id+'/'+a,{method:'POST',body:JSON.stringify(body)});alert(JSON.stringify(x));show(id);list()};d.append(b,' ')}}
$('sti').onclick=async()=>{const f=$('stf').files[0];if(!f){$('stm').textContent='выбери файл';return}
const r=await fetch('/api/admin/import-statement',{method:'POST',headers:{authorization:'Bearer '+T},body:await f.text()}).then(x=>x.json());
$('stm').textContent=r.ok?('строк '+r.rows+', подтверждено '+r.paid.length+', дублей '+r.duplicate+', без заказа '+r.noOrder+', на проверку '+r.review.length):(r.error||'ошибка');list()};
$('go').onclick=()=>{T=$('tok').value;sessionStorage.setItem('t',T);list()};$('find').onclick=list;
</script></html>`;
