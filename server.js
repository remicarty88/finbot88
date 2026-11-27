// Запуск: IIKO_LOGIN=Angel IIKO_PASS=... node server.js   (Node 18+, без зависимостей)
// Telegram-бот подключается в приложении: Настройки → Telegram-уведомления
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const HOST = process.env.IIKO_HOST || 'https://neon-takshkent-co.iiko.it';
const LOGIN = process.env.IIKO_LOGIN, PASS = process.env.IIKO_PASS, PORT = process.env.PORT || 3000;
if (!LOGIN || !PASS) { console.error('Задайте IIKO_LOGIN и IIKO_PASS'); process.exit(1); }

let token = null;
async function raw(p, opt) {
  const r = await fetch(HOST + p, opt), t = await r.text();
  if (!r.ok) throw new Error(r.status + ' ' + t.slice(0, 200));
  return t;
}
async function getKey() {
  if (!token) {
    const hash = crypto.createHash('sha1').update(PASS).digest('hex');
    token = (await raw('/resto/api/auth?login=' + encodeURIComponent(LOGIN) + '&pass=' + hash)).trim();
  }
  return token;
}
async function api(p, opt) {
  const go = async () => raw(p + (p.includes('?') ? '&' : '?') + 'key=' + await getKey(), opt);
  try { return await go(); } catch (e) { if (/^40[13]/.test(e.message)) { token = null; return go(); } throw e; }
}
const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
function rows(xml, tag) {
  const out = [], re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g'); let m;
  while ((m = re.exec(xml))) {
    const o = {}; m[1].replace(/<(\w+)>([^<]*)<\/\1>/g, (_, k, v) => { o[k] = unesc(v); }); out.push(o);
  }
  return out;
}
const day = d => d.toISOString().slice(0, 10);
function range(q) {
  const to = q.get('to') || day(new Date(Date.now() + 864e5));
  const from = q.get('from') || day(new Date(Date.now() - 14 * 864e5));
  return { from, to };
}

async function staff(q) {
  const { from, to } = range(q);
  const [emp, roles, att] = await Promise.all([
    api('/resto/api/employees'), api('/resto/api/employees/roles'),
    api(`/resto/api/employees/attendance?from=${from}&to=${to}`)]);
  const roleName = Object.fromEntries(rows(roles, 'role').map(r => [r.id, r.name]));
  const people = {};
  rows(emp, 'employee').forEach(e => {
    people[e.id] = { id: e.id, name: e.name || e.login || e.id, role: roleName[e.mainRoleId] || e.mainRoleCode || '', shifts: [] };
  });
  rows(att, 'attendance').forEach(a => {
    const p = people[a.employeeId]; if (!p) return;
    p.shifts.push({ from: a.dateFrom, to: a.dateTo || null, dept: a.departmentName || '', role: roleName[a.roleId] || '' });
  });
  return Object.values(people).filter(p => p.shifts.length);
}

async function olap(q, t) {
  const { from, to } = range(q);
  const body = {
    reportType: 'SALES', buildSummary: false,
    groupByRowFields: ['OpenDate.Typed', 'OrderNum', 'OpenTime', 'Cashier', 'Department', 'OrderDeleted', 'Storned', ...t.fields],
    aggregateFields: ['DishSumInt', 'DishDiscountSumInt', ...t.aggs],
    filters: { 'OpenDate.Typed': { filterType: 'DateRange', periodType: 'CUSTOM', from: from + 'T00:00:00.000', to: to + 'T00:00:00.000', includeLow: true, includeHigh: false } }
  };
  // без этих фильтров iiko по умолчанию отдаёт только неудалённое — удалений в отчёте просто нет
  body.filters.OrderDeleted = { filterType: 'IncludeValues', values: ['NOT_DELETED', 'DELETED'] };
  if (t.fields.includes('DeletedWithWriteoff'))
    body.filters.DeletedWithWriteoff = { filterType: 'IncludeValues', values: ['NOT_DELETED', 'DELETED_WITH_WRITEOFF', 'DELETED_WITHOUT_WRITEOFF'] };
  const res = JSON.parse(await api('/resto/api/v2/reports/olap', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  return res.data || [];
}
// поле «Время печати блюда»: пусто → блюдо удалили до отправки на кухню (можно переопределить через PRINT_FIELD)
const PRINT = process.env.PRINT_FIELD || 'DishServicePrintTime';
// поле «Касса» (1, 2, 3): если в вашем iiko оно называется иначе, задайте CASH_FIELD
const CASH = process.env.CASH_FIELD || 'CashRegisterName';
// от полного набора полей к минимальному: если iiko не принимает поле, пробуем меньше
const TIERS = [
  { fields: ['TableNum', 'DishName', 'DeletedWithWriteoff', 'AuthUser', 'OrderDiscount.Type', PRINT, CASH], aggs: ['DishAmountInt'] },
  { fields: ['TableNum', 'DishName', 'DeletedWithWriteoff', 'AuthUser', 'OrderDiscount.Type', PRINT], aggs: ['DishAmountInt'] },
  { fields: ['TableNum', 'DishName', 'DeletedWithWriteoff', PRINT], aggs: ['DishAmountInt'] },
  { fields: ['TableNum', 'DishName', 'DeletedWithWriteoff', 'AuthUser', 'OrderDiscount.Type'], aggs: ['DishAmountInt'] },
  { fields: ['TableNum', 'DishName', 'DeletedWithWriteoff'], aggs: ['DishAmountInt'] },
  { fields: [], aggs: [] }
];
// Акции, которые не считаются подозрительными: блюдо подходит по маске, время открытия заказа в окне [from; to) часов, скидка в пределах min–max.
// Переопределить: PROMOS='[{"name":"Кальян","dish":"кальян","from":1,"to":15,"min":0.29,"max":0.35}]'
const PROMOS = (() => {
  try { if (process.env.PROMOS) return JSON.parse(process.env.PROMOS).map(p => ({ ...p, re: new RegExp(p.dish, 'i') })); } catch (e) { console.error('PROMOS:', e.message); }
  return [{ name: 'Кальян', re: /кальян/i, from: 1, to: 15, min: 0.29, max: 0.35 },
          { name: 'Тарификация PS-5', re: /ps-?5|кабинк/i, from: 1, to: 15, min: 0.29, max: 0.35 }];
})();
const STAFF = /стаф|staff|сотрудн/i;   // скидка для персонала никогда не считается акцией
const promoOf = (dish, time, ratio, dname) => {
  const h = +String(time).slice(11, 13);
  if (STAFF.test(dname || '')) return null;
  return PROMOS.find(p => p.re.test(dish) && h >= p.from && h < p.to && ratio >= p.min && ratio <= p.max);
};
const opKey = o => [o.time, o.order, o.type, o.dish, o.qty, o.sum, o.kd].join('|');
async function danger(q, withSales) {
  let rows, tier = 0, err;
  for (; tier < TIERS.length; tier++) {
    try { rows = await olap(q, TIERS[tier]); break; } catch (e) { err = e; if (!/^409/.test(e.message)) throw e; }
  }
  if (!rows) throw err;
  const ops = [], f = TIERS[tier].fields, hasPrint = f.includes(PRINT);
  // если время печати пустое у всех удалений, поле бесполезно — ничего не переклассифицируем
  const dels = rows.filter(r => r.DeletedWithWriteoff && r.DeletedWithWriteoff !== 'NOT_DELETED');
  const printUseful = hasPrint && dels.some(r => r[PRINT]);
  rows.forEach(r => {
    const sum = +r.DishSumInt || 0, disc = sum - (+r.DishDiscountSumInt || 0);
    const base = { time: r.OpenTime, order: r.OrderNum, table: r.TableNum || '', dish: r.DishName || '', qty: +r.DishAmountInt || 0,
      reg: r[CASH] || '', cashier: r.Cashier || '—', auth: r.AuthUser || '', dept: r.Department || '', sum, discount: disc, discountName: disc > 0 ? (r['OrderDiscount.Type'] || 'Не указано') : '', pct: sum > 0 && disc > 0 ? Math.round(disc / sum * 100) : 0, kd: disc };
    const nod = { ...base, discount: 0, discountName: '', pct: 0 };   // у удалений скидку не показываем: это не скидка, а убранная позиция
    const item = r.DeletedWithWriteoff && r.DeletedWithWriteoff !== 'NOT_DELETED';
    const st = r.Storned === true || /^true$/i.test(r.Storned);
    const pv = r[PRINT], empty = pv == null || /^\s*(|null|none|-|—|0|0001-01-01.*|1970-01-01.*)\s*$/i.test(String(pv));
    // «Удаление со списанием» всегда настоящее (блюдо уже готовили), его не прячем; «без списания» с пустой печатью = неотпечатанное
    const unprinted = item && printUseful && empty && /WITHOUT/i.test(r.DeletedWithWriteoff);
    if (unprinted) ops.push({ ...nod, type: 'Удаление', severity: 'low' });
    else if (item) ops.push({ ...nod, type: /WITHOUT/i.test(r.DeletedWithWriteoff) ? 'Удаление без списания' : 'Удаление со списанием', severity: 'high' });
    else if (r.OrderDeleted === 'DELETED') ops.push({ ...nod, type: 'Удалённый заказ', severity: 'high' });
    else if (st) ops.push({ ...nod, type: 'Сторно', severity: 'high' });
    else if (sum > 0 && disc > 0 && promoOf(base.dish, r.OpenTime, disc / sum, base.discountName)) ops.push({ ...base, type: 'Скидка по акции', severity: 'low' });   // ночная/дневная акция — не тревога
    else if (sum > 0 && disc / sum >= 0.3) ops.push({ ...base, type: 'Скидка от 30%', severity: 'mid' });
    else if (disc > 0) ops.push({ ...base, type: 'Скидка', severity: 'mid' });   // любая скидка (10, 15, 20%…) — в списке «Важные»
  });
  ops.sort((a, b) => String(b.time).localeCompare(String(a.time)));
  ops.forEach(o => { o.id = opKey(o); });
  // к операции/продаже подклеиваем остаток товара на складах её филиала: «этаж · остаток»
  let stk = null;
  if (ops.length || withSales) try { stk = await stockData(); } catch (e) { console.error('stock → операции:', e.message); }
  if (stk) ops.forEach(o => { const hit = stk.index[o.dept] && stk.index[o.dept][norm(o.dish || '')]; if (hit) { o.stock = hit.a; o.floor = hit.stores.join(', '); } });
  // продажи напитков/снеков (то, что лежит на основных складах) — для уведомлений о продажах
  const sales = [];
  if (withSales && stk) rows.forEach(r => {
    if (r.DeletedWithWriteoff && r.DeletedWithWriteoff !== 'NOT_DELETED') return;   // удалённые позиции — не продажа
    if (r.Storned === true || /^true$/i.test(r.Storned)) return;                   // сторно
    if (r.OrderDeleted === 'DELETED') return;                                      // удалённый заказ
    const sum = +r.DishSumInt || 0, qty = +r.DishAmountInt || 0;
    if (sum <= 0 || qty <= 0) return;
    const dish = r.DishName || '', dept = r.Department || '';
    const hit = stk.index[dept] && stk.index[dept][norm(dish)];
    if (!hit) return;                                                              // только позиции с основных складов (напитки/снеки)
    sales.push({ time: r.OpenTime, order: r.OrderNum, table: r.TableNum || '', dish, qty, reg: r[CASH] || '',
      cashier: r.Cashier || '—', auth: '', dept, sum, discount: 0, kd: 0, type: 'Продажа', severity: 'sale',
      stock: hit.a, floor: hit.stores.join(', ') });
  });
  sales.sort((a, b) => String(a.time).localeCompare(String(b.time)));
  sales.forEach(o => { o.id = opKey(o); });
  const lack = [];
  if (!f.includes(PRINT)) lack.push('нет времени печати блюда: неотпечатанные удаления не отличить от настоящих');
  if (!f.includes(CASH)) lack.push('нет номера кассы: фильтр по кассам недоступен');
  if (!f.includes('AuthUser')) lack.push('нет данных о том, кто подтвердил, и названия скидки');
  if (!f.includes('DishName')) lack.push('нет стола и блюда');
  const note = lack.length ? 'iiko не принял часть полей отчёта (' + lack.join('; ') + ')' : '';
  const mx = a => a.reduce((m, x) => x > m ? x : m, '');
  const dayK = {}; rows.forEach(r => { const d = String(r['OpenDate.Typed'] || '').slice(0, 10); dayK[d] = (dayK[d] || 0) + 1; });
  const dr = rows.filter(r => (+r.DishSumInt || 0) - (+r.DishDiscountSumInt || 0) > 0), discBy = {};
  dr.forEach(r => { const k = (r.AuthUser || r.Cashier || '—') + (r.AuthUser && r.Cashier && r.AuthUser !== r.Cashier ? ' (касса: ' + r.Cashier + ')' : ''); discBy[k] = (discBy[k] || 0) + 1; });
  const stats = { tier, rows: rows.length, latest: mx(rows.map(r => String(r.OpenTime || ''))), days: dayK, disc: dr.length, discLatest: mx(dr.map(r => String(r.OpenTime || ''))), discBy, from: q.get ? q.get('from') : '', to: q.get ? q.get('to') : '' };
  return { ops, note, stats, ...(withSales ? { sales } : {}), ...(q.get && q.get('debug') ? { used: f, sample: rows.filter(r => r.DeletedWithWriteoff && r.DeletedWithWriteoff !== 'NOT_DELETED').slice(0, 15) } : {}) };
}

// состав заказа: что пробили, помимо удалённого блюда
async function order(q) {
  const num = q.get('num'), d = (q.get('date') || '').slice(0, 10), dept = q.get('dept') || '', time = q.get('time') || '';
  if (!num || !/^\d{4}-\d\d-\d\d$/.test(d)) throw new Error('Нужны номер заказа и дата');
  const t0 = new Date(d + 'T12:00:00Z').getTime();
  // бизнес-дата заказа может отличаться от даты открытия (ночные заказы), поэтому берём сутки до и после
  const from = day(new Date(t0 - 864e5)), to = day(new Date(t0 + 2 * 864e5));
  const run = async (fields, useDept) => {
    const filters = {
      'OpenDate.Typed': { filterType: 'DateRange', periodType: 'CUSTOM', from: from + 'T00:00:00.000', to: to + 'T00:00:00.000', includeLow: true, includeHigh: false },
      OrderNum: { filterType: 'IncludeValues', values: [/^\d+$/.test(num) ? +num : num] },   // номер заказа в iiko — число
      OrderDeleted: { filterType: 'IncludeValues', values: ['NOT_DELETED', 'DELETED'] },
      DeletedWithWriteoff: { filterType: 'IncludeValues', values: ['NOT_DELETED', 'DELETED_WITH_WRITEOFF', 'DELETED_WITHOUT_WRITEOFF'] }
    };
    if (useDept) filters.Department = { filterType: 'IncludeValues', values: [dept] };
    const res = JSON.parse(await api('/resto/api/v2/reports/olap', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reportType: 'SALES', buildSummary: false, groupByRowFields: ['OrderNum', 'OpenTime', ...fields],
        aggregateFields: ['DishAmountInt', 'DishSumInt', 'DishDiscountSumInt'], filters }) }));
    return res.data || [];
  };
  let data = [], withPrint = true, err;
  search: for (const useDept of dept ? [true, false] : [false])
    for (const f of [['DishName', 'DeletedWithWriteoff', PRINT], ['DishName', 'DeletedWithWriteoff']]) {
      try { const r = await run(f, useDept); withPrint = f.includes(PRINT); if (r.length) { data = r; break search; } }
      catch (e) { err = e; }
    }
  if (!data.length && err) throw err;
  // тот самый чек: совпадает номер, заведение и время открытия
  if (time && data.length) {
    let pick = data.filter(r => r.OpenTime === time);
    if (!pick.length) {
      const T = Date.parse(time); let best = null, bd = Infinity;
      data.forEach(r => { const x = Math.abs(Date.parse(r.OpenTime) - T); if (x < bd) { bd = x; best = r.OpenTime; } });
      if (best && bd < 36e5) pick = data.filter(r => r.OpenTime === best);
    }
    if (pick.length) data = pick;
  }
  const lines = data.map(r => {
    const sum = +r.DishSumInt || 0, del = r.DeletedWithWriteoff && r.DeletedWithWriteoff !== 'NOT_DELETED';
    const state = !del ? 'ok' : /WITHOUT/i.test(r.DeletedWithWriteoff) ? (withPrint && !r[PRINT] ? 'unp' : 'del_wo') : 'del_w';
    return { dish: r.DishName || '', qty: +r.DishAmountInt || 0, sum, disc: del ? 0 : Math.max(0, sum - (+r.DishDiscountSumInt || 0)), state };
  }).sort((a, b) => (a.state !== 'ok') - (b.state !== 'ok'));
  return { lines, total: lines.filter(l => l.state === 'ok').reduce((t, l) => t + l.sum - l.disc, 0) };
}

// ───── Остатки на складах: iiko отдаёт остаток по каждому складу и товару ─────
// Справочники (склады, подразделения, товары) меняются редко — кэшируем на 10 минут.
const p2 = n => String(n).padStart(2, '0');
const stamp = (d = new Date()) => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
const pick = (xml, tags) => { for (const t of tags) { const r = rows(xml, t); if (r.length) return r; } return []; };
const catGet = async (...paths) => { for (const p of paths) { try { const t = await api(p); if (t && t.trim()) return t; } catch (e) {} } return ''; };
let catCache = null, prodCache = null;
async function catalogs() {
  if (catCache && Date.now() - catCache.at < 6e5) return catCache;
  const [st, dp] = await Promise.all([
    catGet('/resto/api/corporation/stores?revisionFrom=-1&includeDeleted=true', '/resto/api/corporation/stores?revisionFrom=-1'),
    catGet('/resto/api/corporation/departments?revisionFrom=-1', '/resto/api/corporation/departments/?revisionFrom=-1')]);
  const items = {};
  const add = o => { if (o.id) items[o.id] = { name: o.name || o.code || o.id, parent: o.parentId || '', type: String(o.type || '').toUpperCase() }; };
  pick(st, ['corporateItemDto', 'item', 'store']).forEach(add);
  pick(dp, ['corporateItemDto', 'item', 'department']).forEach(add);
  catCache = { at: Date.now(), items };
  return catCache;
}
async function productNames() {
  if (prodCache && Date.now() - prodCache.at < 6e5) return prodCache.map;
  const map = {};
  try {
    const arr = JSON.parse(await api('/resto/api/v2/entities/products/list'));
    (Array.isArray(arr) ? arr : []).forEach(p => { if (p && p.id) map[p.id] = p.name || p.code || p.id; });
  } catch (e) { console.error('products:', e.message); }
  prodCache = { at: Date.now(), map };
  return map;
}
// склад → подразделение (филиал): поднимаемся по parentId до узла-подразделения
const deptOf = (items, id) => { let x = items[id], n = 0; while (x && n++ < 10) { if (/DEPARTMENT|SALEPOINT|CENTRALOFFICE/.test(x.type)) return x.name; x = items[x.parent]; } return ''; };
// нормализация названия товара: «Лёд» = «лед», «Coca-Cola» = «coca cola» — чтобы сопоставить продажу и остаток
const norm = s => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// остаток показываем компактно: до 3 знаков после запятой, с запятой как в iiko
const fqty = x => String(Math.round((+x || 0) * 1000) / 1000).replace('.', ',');
// какие склады учитывать в остатках при продаже (названия как в iiko, через запятую); пусто = все склады
const STOCK_STORES = (process.env.STOCK_STORES || 'Neon 1 Основной склад,Neon 2 Основной склад,Neon 3 Основной склад')
  .split(',').map(s => norm(s)).filter(Boolean);
const inStockStores = name => !STOCK_STORES.length || STOCK_STORES.includes(norm(name));
const storeOrder = name => { const i = STOCK_STORES.indexOf(norm(name)); return i < 0 ? 99 : i; };
async function fetchStock(at) {
  const [{ items }, names] = await Promise.all([catalogs(), productNames()]);
  const text = await api('/resto/api/v2/reports/balance/stores?timestamp=' + encodeURIComponent(at));
  let raw = null; try { raw = JSON.parse(text); } catch (e) {}
  if (!Array.isArray(raw)) raw = pick(text, ['item', 'balanceStore', 'balanceStoreDto']);
  if (!Array.isArray(raw)) throw new Error('iiko ответил неожиданно: ' + String(text).slice(0, 160));
  const stores = {}, index = {};
  raw.forEach(r => {
    const sid = r.store || r.Store, pid = r.product || r.Product;
    const amount = +(r.amount != null ? r.amount : r.Amount) || 0, sum = +(r.sum != null ? r.sum : r.Sum) || 0;
    if (!sid || (amount === 0 && sum === 0)) return;   // пустые позиции в отчёт не тащим
    const dept = deptOf(items, sid) || 'Без филиала';
    const store = String((items[sid] && items[sid].name) || sid).trim(), prod = names[pid] || pid;
    // один и тот же склад iiko может встретиться в справочнике несколько раз — сливаем по названию
    const sk = norm(store) || sid;
    const S2 = stores[sk] || (stores[sk] = { name: store, items: [], total: 0 });
    S2.items.push({ n: prod, a: amount, s: sum }); S2.total += sum;                  // n — товар, a — остаток, s — сумма
    // в остатках при продаже учитываем только «основные» склады (STOCK_STORES) — их и показываем у блюда
    if (inStockStores(store)) {
      const D = index[dept] || (index[dept] = {}), I = D[norm(prod)];
      if (I) { I.a += amount; if (!I.stores.includes(store)) { I.stores.push(store); I.stores.sort((a, b) => storeOrder(a) - storeOrder(b)); } }
      else D[norm(prod)] = { a: amount, stores: [store] };
    }
  });
  // на страницу «Склад» отдаём только напитки/снеки — склады из STOCK_STORES (Neon 1/2/3 Основной склад)
  const list = Object.values(stores).filter(s => inStockStores(s.name))
    .map(s => { s.items.sort((a, b) => b.a - a.a || b.s - a.s); return s; })
    .sort((a, b) => storeOrder(a.name) - storeOrder(b.name) || a.name.localeCompare(b.name, 'ru', { numeric: true }));
  return {
    at, index, stores: list,
    count: list.reduce((t, s) => t + s.items.length, 0),
    total: list.reduce((t, s) => t + s.total, 0)
  };
}
// отчёт по остаткам тянем не чаще раза в минуту: он тяжёлый, а операции спрашивают его постоянно
let stockCache = null;
async function stockData(at) {
  if (!at && stockCache && Date.now() - stockCache.cachedAt < 6e4) return stockCache;
  const d = await fetchStock(at || stamp());
  d.cachedAt = Date.now();
  if (!at) stockCache = d;
  return d;
}
async function stock(q) {
  const at = (q.get && q.get('at')) || '';
  const d = await stockData(at);
  return { at: d.at, count: d.count, total: d.total, stores: d.stores };
}

// ───── Telegram: бот подключается в «Настройках» по токену, подписка через /start ─────
// Переменные нужны только для первого запуска (дальше всё хранится в tg.json): TG_TOKEN, TG_CHAT, TG_SEVERITY=high,mid
// Прочее: TG_POLL_MIN=2 (как часто проверять iiko), STATE_DIR (где хранить файлы)
const DIR = process.env.STATE_DIR || __dirname;
const TG_FILE = path.join(DIR, 'tg.json'), STATE = path.join(DIR, 'tg-sent.json');
const TG_POLL = (+process.env.TG_POLL_MIN || 2) * 60e3;
let tg = { token: '', bot: null, sev: ['high', 'mid'], subs: [], offset: 0 };
try { tg = { ...tg, ...JSON.parse(fs.readFileSync(TG_FILE, 'utf8')) }; }
catch (e) {                                                           // первый запуск: берём из переменных окружения
  tg.token = process.env.TG_TOKEN || '';
  if (process.env.TG_SEVERITY) tg.sev = process.env.TG_SEVERITY.split(',');
  if (process.env.TG_CHAT) tg.subs.push({ id: String(process.env.TG_CHAT), name: 'Из TG_CHAT', username: '' });
}
const saveTg = () => { try { fs.writeFileSync(TG_FILE, JSON.stringify(tg), { mode: 0o600 }); } catch (e) { console.error('TG:', e.message); } };
let sent = null;                                                      // Set ключей уже обработанных операций
try { sent = new Set(JSON.parse(fs.readFileSync(STATE, 'utf8'))); } catch (e) {}
const save = () => { try { fs.writeFileSync(STATE, JSON.stringify([...sent].slice(-5000))); } catch (e) {} };
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const money = x => Math.round(x).toLocaleString('ru-RU');
const ICON = { high: '🔴', mid: '🟠', low: '🟡' };
// токен наружу не отдаётся
const tgState = () => ({ connected: !!(tg.token && tg.bot), bot: tg.bot, severity: tg.sev.includes('mid') ? 'mid' : 'high', subs: tg.subs });

async function tgCall(method, payload, tok = tg.token) {
  const r = await fetch(`https://api.telegram.org/bot${tok}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload || {}) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) { const e = new Error('TG ' + (j.error_code || r.status) + ' ' + (j.description || '')); e.code = j.error_code; throw e; }
  return j.result;
}
async function tgSend(chat, text) {
  try { await tgCall('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }); return true; }
  catch (e) {
    if (e.code === 403) { tg.subs = tg.subs.filter(s => s.id !== String(chat)); saveTg(); }   // бот заблокирован → убираем подписчика
    console.error('TG:', e.message); return false;
  }
}
const when = t => { const m = String(t).match(/(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)/); return m ? `${m[3]}.${m[2]} · ${m[4]}:${m[5]}` : String(t); };
const where = o => [o.dept, o.reg && (/касс/i.test(o.reg) ? '' : 'касса ') + o.reg].filter(Boolean).join(' · ');
const LINE = '─'.repeat(14);
const card = o => [
  where(o) && `🏪 ${esc(where(o))}`,
  `🧾 Заказ №${esc(o.order)}${o.table ? ' · стол ' + esc(o.table) : ''}`,
  o.dish ? `🍽 ${esc(o.dish)}${o.qty > 1 ? ' ×' + o.qty : ''} — <b>${money(o.sum)} сум</b>` : `💰 ${money(o.sum)} сум`,
  o.stock != null && `🏬 ${esc(o.floor)} · остаток ${fqty(o.stock)}`,
  o.discount > 0 && `🏷 <b>${esc(o.discountName || 'Скидка')}</b> · −${money(o.discount)} сум${o.pct ? ' (' + o.pct + '%)' : ''}`,
  `👤 ${esc(o.cashier)}${o.auth && o.auth !== o.cashier ? ' · подтвердил ' + esc(o.auth) : ''}`,
  `🕐 ${when(o.time)}`
].filter(Boolean).join('\n');
const fmt = o => `${ICON[o.severity] || '⚪'} <b>${esc(o.type)}</b>\n${LINE}\n${card(o)}`;
const fmtMark = (o, st) => `${st === 'ok' ? '✅ <b>Проверено</b>' : '🔎 <b>Нужно разобраться</b>'} · ${esc(o.type)}\n${LINE}\n${card(o)}`;
const fmtSale = o => `🛒 <b>${esc(o.type)}</b>\n${LINE}\n${card(o)}`;

// Приём /start и /stop: кто нажал Start, тот получает уведомления
let tgGen = 0;
async function tgUpdates(my) {
  while (my === tgGen && tg.token) {
    try {
      const upd = await tgCall('getUpdates', { offset: tg.offset, timeout: 25, allowed_updates: ['message'] });
      if (my !== tgGen) return;
      for (const x of upd) {
        tg.offset = x.update_id + 1;
        const m = x.message; if (!m || m.chat.type !== 'private') continue;
        const id = String(m.chat.id), t = (m.text || '').trim();
        if (/^\/start/.test(t)) {
          if (!tg.subs.some(s => s.id === id)) tg.subs.push({ id, name: [m.from.first_name, m.from.last_name].filter(Boolean).join(' '), username: m.from.username || '' });
          saveTg(); await tgSend(id, 'Готово. Сюда будут приходить опасные операции и продажи напитков/снеков. Отписаться: /stop');
        } else if (/^\/stop/.test(t)) {
          tg.subs = tg.subs.filter(s => s.id !== id); saveTg(); await tgSend(id, 'Вы отписались. Чтобы вернуться, нажмите /start');
        }
      }
      if (upd.length) saveTg();
    } catch (e) { if (e.code === 401) { tg.bot = null; saveTg(); console.error('TG: токен больше не действует'); return; } console.error('TG:', e.message); await sleep(5000); }
  }
}
async function tgStart() {
  const my = ++tgGen;
  if (!tg.token) return;
  try {
    if (!tg.bot) { const b = await tgCall('getMe'); tg.bot = { username: b.username, name: b.first_name }; saveTg(); }
    await tgCall('deleteWebhook').catch(() => {});
    tgUpdates(my);
  } catch (e) { console.error('TG:', e.message); }
}

// ───── отметки «проверено / разобраться»: общие для всех, хранятся в marks.json ─────
const MARKS = path.join(DIR, 'marks.json');
let marks = {};
try { marks = JSON.parse(fs.readFileSync(MARKS, 'utf8')); } catch (e) {}
const saveMarks = () => {
  const k = Object.keys(marks); if (k.length > 3000) k.sort((a, b) => String(marks[a].at).localeCompare(String(marks[b].at))).slice(0, k.length - 3000).forEach(x => delete marks[x]);
  try { fs.writeFileSync(MARKS, JSON.stringify(marks)); } catch (e) { console.error('marks:', e.message); }
};
const readBody = (req, lim = 2e4) => new Promise((ok, no) => { let d = ''; req.on('data', c => { d += c; if (d.length > lim) { req.destroy(); no(new Error('Слишком большой запрос')); } }); req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { no(e); } }); });
async function notifyMark(o, st) { if (!(tg.token && tg.bot)) return; for (const x of [...tg.subs]) { await tgSend(x.id, fmtMark(o, st)); await sleep(60); } }

let busy = false;
async function pollTg() {
  if (busy || !(tg.token && tg.bot)) return;
  busy = true;
  try {
    // окно в 2 дня назад, чтобы не потерять операции из-за часовых поясов; дубли отсекает sent
    const q = new URLSearchParams({ from: day(new Date(Date.now() - 2 * 864e5)) });
    const { ops, sales } = await danger(q, true);
    // опасные операции — по уровню важности; продажи напитков/снеков — всегда
    const all = [...ops.map(o => [o, opKey(o), fmt(o), o.severity]), ...(sales || []).map(o => [o, o.id, fmtSale(o), 'sale'])]
      .sort((a, b) => String(a[0].time).localeCompare(String(b[0].time)));   // старые → новые
    const list = all.filter(([, , , sev]) => sev === 'sale' || tg.sev.includes(sev));
    if (!sent) { sent = new Set(all.map(x => x[1])); save(); console.log('TG: базовая линия, пропущено ' + sent.size + ' старых сообщений'); return; }
    if (tg.subs.length) for (const [o, k, text] of list) {
      if (sent.has(k)) continue;
      let ok = 0;
      for (const s of [...tg.subs]) { if (await tgSend(s.id, text)) ok++; await sleep(60); }
      if (!ok) throw new Error('сообщение не получил ни один подписчик, повтор в следующем цикле');
      sent.add(k); save();
      await sleep(1100);                                              // лимит Telegram ~1 сообщ/сек в один чат
    }
    all.forEach(x => sent.add(x[1])); save();                         // остальное (без подписчиков или другой уровень) считаем просмотренным
  } finally { busy = false; }
}
async function tgLoop() {
  try { await pollTg(); } catch (e) { console.error('TG:', e.message); }
  setTimeout(tgLoop, TG_POLL);
}
tgStart(); tgLoop();

async function tgApi(req, res, u, send) {
  const J = (c, b) => send(c, 'application/json', JSON.stringify(b));
  try {
    let d = ''; for await (const c of req) d += c;
    const b = d ? JSON.parse(d) : {}, sub = u.pathname.slice('/api/telegram'.length);
    if (req.method === 'GET' && !sub) return J(200, tgState());
    if (req.method === 'POST' && !sub) {
      const token = String(b.token || '').trim();
      let bot; try { bot = await tgCall('getMe', {}, token); }
      catch (e) { throw new Error(e.code ? 'Токен не подошёл. Скопируйте его из @BotFather целиком.' : 'Не удалось связаться с Telegram: ' + e.message); }
      if (token !== tg.token) { tg.subs = []; tg.offset = 0; }
      tg.token = token; tg.bot = { username: bot.username, name: bot.first_name }; sent = null; saveTg();
      await tgStart(); pollTg().catch(e => console.error('TG:', e.message));   // сразу фиксируем текущие операции как старые
      return J(200, tgState());
    }
    if (req.method === 'POST' && sub === '/severity') { tg.sev = b.severity === 'mid' ? ['high', 'mid'] : ['high']; saveTg(); return J(200, tgState()); }
    if (req.method === 'POST' && sub === '/test') {
      if (!tg.subs.length) throw new Error('Нет подписчиков: сначала нажмите Start в боте.');
      for (const s of [...tg.subs]) await tgSend(s.id, '✅ Тестовое уведомление. Всё работает.');
      return J(200, tgState());
    }
    if (req.method === 'DELETE' && !sub) { tgGen++; tg = { ...tg, token: '', bot: null, subs: [], offset: 0 }; saveTg(); return J(200, tgState()); }
    if (req.method === 'DELETE' && sub.startsWith('/subs/')) {
      const id = decodeURIComponent(sub.slice(6)); tg.subs = tg.subs.filter(s => s.id !== id); saveTg(); tgSend(id, 'Вас отключили от уведомлений.');
      return J(200, tgState());
    }
    J(404, { error: 'Не найдено' });
  } catch (e) { J(400, { error: e.message }); }
}

// ───── Приход накладных: фото → распознавание (OpenRouter/Gemini) → сопоставление с номенклатурой → проводка в iiko ─────
// Ключ сервиса, выбранные поставщик/склад и запомненные сопоставления товаров хранятся в invoice.json
const INV_FILE = path.join(DIR, 'invoice.json');
const INV_MODEL_DEF = process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-super-vl:free';
// бесплатные модели OpenRouter помечены «:free» — ключ выдаётся бесплатно на openrouter.ai/keys
const INV_PROVIDERS = [
  { id: 'openrouter', name: 'OpenRouter (бесплатно)', model: INV_MODEL_DEF, keyUrl: 'https://openrouter.ai/keys',
    hint: 'Войдите на openrouter.ai через Google и создайте ключ — бесплатно. Модели с пометкой «:free» не требуют денег.',
    models: ['nvidia/nemotron-3.5-super-vl:free', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free', 'inclusionai/ling-3.2-flash:free', 'particle-ai/particle-1:free'] },
  { id: 'gemini', name: 'Google Gemini', model: process.env.GEMINI_MODEL || 'gemini-2.5-flash', keyUrl: 'https://aistudio.google.com/app/apikey',
    hint: 'Создайте ключ в Google AI Studio.',
    models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'] }
];
let inv = { provider: 'openrouter', apiKey: process.env.OPENROUTER_API_KEY || process.env.GEMINI_API_KEY || '', model: INV_MODEL_DEF, supplier: '', store: '', aliases: {}, packs: {} };
try {
  const j = JSON.parse(fs.readFileSync(INV_FILE, 'utf8'));
  inv = { ...inv, ...j };
  if (!j.apiKey && j.geminiKey) inv.apiKey = j.geminiKey;   // переносим ключ из старой версии
  if (!j.provider) inv.provider = 'openrouter';
} catch (e) {}
if (!inv.aliases || typeof inv.aliases !== 'object') inv.aliases = {};
// packs: сколько штук в одной упаковке для товара (по id) — чтобы «3 блока по 12» считалось как 36 шт
if (!inv.packs || typeof inv.packs !== 'object') inv.packs = {};
delete inv.geminiKey;
const invState = () => ({ hasKey: !!inv.apiKey, provider: inv.provider, model: inv.model, supplier: inv.supplier || '', store: inv.store || '', providers: INV_PROVIDERS });
const saveInv = () => { try { fs.writeFileSync(INV_FILE, JSON.stringify(inv), { mode: 0o600 }); } catch (e) { console.error('invoice:', e.message); } };
const xesc = s => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

// справочники для накладных: поставщики, единицы измерения, товары, склады — меняются редко, кэш 10 минут
let supCache = null, unitCache = null, prodFullCache = null, storeCache = null;
async function suppliersList() {
  if (supCache && Date.now() - supCache.at < 6e5) return supCache.list;
  const xml = await api('/resto/api/suppliers');
  const list = rows(xml, 'employee')
    .map(e => ({ id: e.id || '', name: String(e.name || '').replace(/^"|"$/g, '').trim(), code: e.code || '' }))
    .filter(s => s.id && s.name).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  supCache = { at: Date.now(), list };
  return list;
}
async function unitsList() {
  if (unitCache && Date.now() - unitCache.at < 6e5) return unitCache.list;
  let raw = [];
  try { raw = JSON.parse(await api('/resto/api/v2/entities/list?rootType=MeasureUnit')); } catch (e) { console.error('units:', e.message); }
  const list = (Array.isArray(raw) ? raw : []).map(u => ({ id: u.id, name: u.name || '' })).filter(u => u.id);
  unitCache = { at: Date.now(), list };
  return list;
}
async function productsFull() {
  if (prodFullCache && Date.now() - prodFullCache.at < 6e5) return prodFullCache.list;
  let raw = [];
  try { raw = JSON.parse(await api('/resto/api/v2/entities/products/list')); } catch (e) { console.error('products:', e.message); }
  const list = (Array.isArray(raw) ? raw : []).filter(p => p && p.id && p.deleted !== true)
    .map(p => ({ id: p.id, name: p.name || p.code || p.id, num: p.num || '', code: p.code || '', unit: p.mainUnit || '' }));
  prodFullCache = { at: Date.now(), list };
  return list;
}
async function storesList() {
  if (storeCache && Date.now() - storeCache.at < 6e5) return storeCache.list;
  const xml = await catGet('/resto/api/corporation/stores?revisionFrom=-1&includeDeleted=true', '/resto/api/corporation/stores?revisionFrom=-1');
  const list = pick(xml, ['corporateItemDto', 'item', 'store'])
    .map(s => ({ id: s.id || '', name: String(s.name || '').trim(), type: String(s.type || '').toUpperCase() }))
    .filter(s => s.id && /STORE/.test(s.type)).sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
  storeCache = { at: Date.now(), list };
  return list;
}
// сопоставление названия из накладной с товаром iiko:
//   запомненное → точное (без учёта пробелов и знаков) → умное похожее («с полуслова», опечатки, порядок слов, лишние слова)
const ivWords = s => norm(s).split(' ').filter(w => w.length > 1);
const ivKey = s => norm(s).replace(/ /g, '');            // «Масло 5 л» и «масло5л» — одно и то же
const ivWmatch = (a, b) => a === b || (a.length >= 3 && b.startsWith(a)) || (b.length >= 3 && a.startsWith(b));
// доля совпадения двух строк (1 — одинаковые, 0 — совсем разные), устойчива к опечаткам в буквах
function levRatio(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return 0;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i; const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1));
    const t = prev; prev = cur; cur = t;
  }
  return 1 - prev[n] / Math.max(m, n);
}
// лёгкое «однокоренное» сведение: перчатки / перчатка / перчатками → «перчатк»
const IV_END = /(ыми|ими|ого|его|ому|ему|ыми|ые|ие|ых|их|ая|яя|ое|ее|ой|ый|ий|ов|ев|ам|ям|ах|ях|ом|ем|а|я|о|е|ы|и|у|ю|ь)$/;
const ivStem = w => (w.length > 4 ? w.replace(IV_END, '') : w);
// слова про цвет, размер и состояние почти не влияют на суть товара и мешают сравнению — не учитываем их
const IV_STOP = /^(черн|бел|красн|син|зелен|желт|сер|серебр|оранж|розов|голуб|коричн|прозрач|цветн|больш|мален|средн|узк|широк|микро|мини|макси|нов|стар|одноразов|многоразов)/;
const ivCore = ws => [...new Set(ws.map(ivStem).filter(w => w && !IV_STOP.test(w)))];
// насколько слова из накладной покрываются словами товара iiko (0…1): важнее, чтобы нашлись слова накладной
function ivOverlap(A, B) {
  if (!A.length || !B.length) return 0;
  let hit = 0;
  for (const a of A) { for (const b of B) { if (a === b || ivWmatch(a, b)) { hit++; break; } } }
  return (hit / A.length) * 0.6 + (hit / B.length) * 0.4;
}
const IV_AUTO = 0.9;    // столько совпадения хватает, чтобы подставить товар без пометки «проверьте»
const IV_ASK = 0.55;    // от этого порога товар подставляем сами, но помечаем, что нужно проверить
const IV_SUG = 0.34;    // ниже этого — товар не подставляем, только предлагаем варианты
function ivMatcher(products, aliases) {
  const byId = new Map(), byKey = new Map(), pack = [];
  products.forEach(p => {
    const key = ivKey(p.name), words = [...new Set(ivWords(p.name))];
    byId.set(p.id, p);
    if (key && !byKey.has(key)) byKey.set(key, p);
    pack.push({ p, key, words, stems: [...new Set(words.map(ivStem))], core: ivCore(words) });
  });
  return rawName => {
    const key = ivKey(rawName);
    if (!key) return { status: 'none', candidates: [] };
    const aid = aliases[key]; if (aid && byId.has(aid)) return { status: 'alias', product: byId.get(aid) };
    if (byKey.has(key)) return { status: 'exact', product: byKey.get(key) };
    const words = [...new Set(ivWords(rawName))], stems = [...new Set(words.map(ivStem))], core = ivCore(words);
    const sc = [];
    for (const it of pack) {
      let s = Math.max(ivOverlap(words, it.words), ivOverlap(stems, it.stems));
      if (core.length && it.core.length) {                        // совпадение «по сути»: ключевые слова нашли пару
        let hit = 0;
        for (const a of core) { for (const b of it.core) { if (a === b || ivWmatch(a, b)) { hit++; break; } } }
        const r = hit / core.length;
        s = Math.max(s, r >= 1 ? 0.92 : r * 0.8);                 // вся суть совпала → почти наверняка этот товар
      }
      if (s < IV_AUTO && Math.abs(it.key.length - key.length) <= 4) s = Math.max(s, levRatio(key, it.key));
      if (s >= IV_SUG) sc.push([it.p, s]);
    }
    if (!sc.length) return { status: 'none', candidates: [] };
    sc.sort((a, b) => b[1] - a[1]);
    const best = sc[0][1], candidates = sc.slice(0, 8).map(x => x[0]);
    const score = Math.round(Math.min(1, best) * 100);
    if (best >= IV_AUTO) return { status: 'exact', product: sc[0][0], score, candidates };
    if (best >= IV_ASK) return { status: 'fuzzy', product: sc[0][0], score, candidates };
    return { status: 'none', score, candidates };
  };
}
// единица из накладной: «блок/уп/кор» → считаем упаковками, иначе поштучно
const IV_PACK = /(блок|упак|уп\.|упаков|кор\.|короб|ящ|пач|меш|рул|набор|пакет|паллет|палет|контейнер|кассет|бокс)/i;
const ivIsPack = u => IV_PACK.test(String(u || ''));
// числа в накладных пишут по-разному: «10 000», «10 000,50», «10,000.50», «10000 сум», «1 234,5 ₽»
const ivNum = v => {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  let s = String(v == null ? '' : v).replace(/[\s\u00a0]/g, '').replace(/[^\d.,+-]/g, '');
  if (!s) return 0;
  const c = s.lastIndexOf(','), d = s.lastIndexOf('.');
  if (c >= 0 && d >= 0) s = c > d ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (c >= 0) s = (s.length - c - 1 === 3 && s.length > 4) ? s.replace(/,/g, '') : s.replace(',', '.');
  else if (d >= 0 && s.length - d - 1 === 3 && s.length > 4) s = s.replace(/\./g, '');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
};
// распознавание накладной: фото (зрение) или текст/таблица Excel — OpenRouter (по умолчанию есть бесплатные модели) или Google Gemini
const INV_SCHEMA = '{"supplier":"поставщик или пусто","documentNumber":"номер или пусто","date":"YYYY-MM-DD или пусто","items":[{"name":"товар","qty":число,"unit":"единица из накладной: шт, блок, упак, кор, кг, л","pack":число,"price":цена за единицу,"sum":сумма строки}]}';
const INV_TAIL = 'Только товарные позиции: без итогов, НДС и скидок. Числа без пробелов и валюты, разделитель — точка. ' +
  'Обязательно заполняй price (цена за единицу) и sum (сумма строки) в КАЖДОЙ позиции. Если в накладной видно только сумму строки — посчитай price как sum ÷ qty; если видно только цену — посчитай sum как price × qty. ' +
  'Числа пиши цифрами, без пробелов, валюты и знаков: «10 000» → 10000, «10 000,50» → 10000.5, «15 000 сум» → 15000. ' +
  'qty — количество ровно так, как написано в накладной (написано «3 блока» → qty:3), а unit — единица из накладной (шт, блок, упак, кор, пач, меш, кг, л). ' +
  'Если указано, сколько штук в одной упаковке («3 блока по 12», «упак. 10 шт», «кор 20»), поставь это число в pack, иначе pack:0. ' +
  'Название товара приведи к понятному полному виду: раскрывай сокращения и дополняй смысл из контекста (например «перч. черн.» → «перчатки черные», «салф. бум.» → «салфетки бумажные»), но не выдумывай то, чего нет.';
const INV_PROMPT = 'На фото — накладная, счёт или список товаров. Верни строго JSON без пояснений:\n' + INV_SCHEMA + '\n' + INV_TAIL;
const INV_PROMPT_TXT = 'Ниже накладная, счёт или список товаров текстом (колонки разделены табуляцией, как в Excel). Верни строго JSON без пояснений:\n' + INV_SCHEMA + '\n' +
  'Сам разберись, где название товара, где количество, где цена и сумма: колонки могут идти в любом порядке и иметь любые подписи. ' + INV_TAIL;
const xun = s => unesc(String(s)).replace(/&apos;/g, "'");
// ── минимальный читатель xlsx (это zip): нужны только общие строки и первый лист
function zipRead(buf) {
  const out = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return out;
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < n && p + 46 <= buf.length; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(start, start + csize);
    try { out[name] = method === 0 ? raw : zlib.inflateRawSync(raw); } catch (e) {}
    p += 46 + nlen + elen + clen;
  }
  return out;
}
const xlCol = ref => { let n = 0; for (const ch of String(ref).replace(/\d/g, '')) n = n * 26 + (ch.toUpperCase().charCodeAt(0) - 64); return n - 1; };
function xlsxText(buf) {
  const files = zipRead(buf);
  const shared = [];
  if (files['xl/sharedStrings.xml']) {
    const xml = files['xl/sharedStrings.xml'].toString('utf8');
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/g))
      shared.push([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => xun(x[1])).join(''));
  }
  const names = Object.keys(files).filter(f => /^xl\/worksheets\/sheet\d*\.xml$/.test(f)).sort();
  const sheet = names.find(f => /sheet1\.xml$/.test(f)) || names[0];
  if (!sheet) return '';
  const xml = files[sheet].toString('utf8'), lines = [];
  for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1], inner = cm[2] || '';
      const t = (/t="([^"]+)"/.exec(attrs) || [])[1] || '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
      let val = '';
      if (t === 's') val = v ? (shared[+v[1]] || '') : '';
      else if (t === 'inlineStr') val = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => xun(x[1])).join('');
      else val = v ? xun(v[1]) : '';
      const ref = (/r="([A-Z]+\d+)"/.exec(attrs) || [])[1];
      cells[ref ? xlCol(ref) : cells.length] = val.replace(/\s+/g, ' ').trim();
    }
    for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = '';
    if (cells.join('').trim()) lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}
function pickJson(t) {
  const s = String(t || '').trim().replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(s); } catch (e) {}
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (e) {} }
  throw new Error('Не удалось разобрать ответ AI');
}
// inp: {data, mime} — фото, либо {text} — текст/таблица
async function aiParse(inp) {
  if (!inv.apiKey) throw new Error('Не задан ключ ' + (inv.provider === 'gemini' ? 'Gemini' : 'OpenRouter') + ' — добавьте его на странице «Приход накладной».');
  const isImg = !!inp.data;
  const prompt = isImg ? INV_PROMPT : INV_PROMPT_TXT + '\n\nДанные:\n' + String(inp.text || '').slice(0, 120000);
  let txt = '';
  if (inv.provider === 'gemini') {
    const parts = isImg ? [{ text: prompt }, { inline_data: { mime_type: inp.mime, data: inp.data } }] : [{ text: prompt }];
    const body = { contents: [{ parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } };
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(inv.model || 'gemini-2.5-flash') + ':generateContent?key=' + encodeURIComponent(inv.apiKey),
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Gemini: ' + ((j.error && j.error.message) || ('HTTP ' + r.status)));
    txt = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || '').join('');
  } else {
    const content = isImg ? [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: 'data:' + inp.mime + ';base64,' + inp.data } }] : [{ type: 'text', text: prompt }];
    const body = { model: inv.model || INV_MODEL_DEF, messages: [{ role: 'user', content }], temperature: 0 };
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + inv.apiKey, 'HTTP-Referer': 'http://localhost', 'X-Title': 'NEON OLOV' },
      body: JSON.stringify(body)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('OpenRouter: ' + (((j.error || {}).message) || ('HTTP ' + r.status)));
    txt = String((((j.choices || [])[0] || {}).message || {}).content || '');
  }
  return pickJson(txt) || {};
}

async function invoiceApi(req, res, u, send) {
  const J = (c, b) => send(c, 'application/json', JSON.stringify(b));
  const sub = u.pathname.slice('/api/invoice'.length);
  try {
    if (req.method === 'GET' && (!sub || sub === '/config'))
      return J(200, invState());
    if (req.method === 'GET' && sub === '/catalog') {
      const [suppliers, units, products, stores] = await Promise.all([suppliersList(), unitsList(), productsFull(), storesList()]);
      return J(200, { suppliers, units, products, stores });
    }
    if (req.method !== 'POST') return J(405, { error: 'Метод не поддерживается' });
    if (sub === '/config') {
      const b = await readBody(req);
      if ('apiKey' in b) inv.apiKey = String(b.apiKey || '').trim();
      if ('provider' in b && INV_PROVIDERS.some(p => p.id === b.provider)) inv.provider = b.provider;
      if ('model' in b) inv.model = String(b.model || '').trim() || INV_MODEL_DEF;
      if ('supplier' in b) inv.supplier = String(b.supplier || '');
      if ('store' in b) inv.store = String(b.store || '');
      saveInv();
      return J(200, invState());
    }
    if (sub === '/parse') {
      const b = await readBody(req, 1.6e7);
      let inp;
      if (b.image) {
        const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(b.image));
        if (!m) throw new Error('Прикрепите фото накладной');
        if (Buffer.byteLength(m[2], 'base64') > 6e6) throw new Error('Фото слишком большое — уменьшите размер');
        inp = { data: m[2], mime: m[1] };
      } else if (b.file && b.file.data) {
        const m = /^data:([^;]*);base64,(.+)$/i.exec(String(b.file.data));
        if (!m) throw new Error('Не удалось прочитать файл');
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 8e6) throw new Error('Файл больше 8 МБ — пришлите файл меньшего размера');
        const name = String(b.file.name || '').toLowerCase();
        if (/\.xlsx$/.test(name)) {
          const t = xlsxText(buf);
          if (!t) throw new Error('В файле Excel не нашлось таблицы — проверьте, что данные на первом листе');
          inp = { text: t };
        } else if (/\.xls$/.test(name)) throw new Error('Старый формат .xls не поддержан — пересохраните файл как .xlsx или .csv');
        else inp = { text: buf.toString('utf8') };
      } else if (b.text) {
        const t = String(b.text).trim();
        if (!t) throw new Error('Вставьте текст накладной');
        inp = { text: t };
      } else throw new Error('Прикрепите фото, файл Excel/CSV или вставьте текст накладной');
      const parsed = await aiParse(inp);
      const [products, units] = await Promise.all([productsFull(), unitsList()]);
      const unitByName = {}; units.forEach(x => { unitByName[norm(x.name)] = x.id; });
      const match = ivMatcher(products, inv.aliases);
      const items = (Array.isArray(parsed.items) ? parsed.items : []).map((it, i) => {
        const raw = String(it.name || '').trim(), r = match(raw);
        const p = r.product, qty = ivNum(it.qty), unit = String(it.unit || '').trim();
        // единица учёта: «шт» — количество как есть, «упак/блок/кор» — количество умножается на число штук в упаковке
        const mode = ivIsPack(unit) ? 'pack' : 'piece';
        const aiPack = ivNum(it.pack);
        const pack = aiPack > 1 ? aiPack : (p && inv.packs[p.id] ? +inv.packs[p.id] : 0);
        const amount = mode === 'pack' ? qty * (pack > 0 ? pack : 1) : qty;
        // если в накладной есть только цена или только сумма строки — считаем недостающее
        let price = ivNum(it.price), sum = ivNum(it.sum);
        if (!price && sum && qty) price = sum / qty;
        if (!sum && price && qty) sum = price * qty;
        return {
          i, raw, qty, unit, mode, pack, amount,
          price, sum,
          status: r.status, score: r.score || 0,
          productId: p ? p.id : '', productName: p ? p.name : '',
          unitId: p && p.unit ? p.unit : (unitByName[norm(unit)] || ''),
          candidates: (r.candidates || []).map(x => ({ id: x.id, name: x.name }))
        };
      });
      return J(200, { supplier: String(parsed.supplier || '').trim(), documentNumber: String(parsed.documentNumber || '').trim(), date: String(parsed.date || '').trim(), items });
    }
    if (sub === '/post') {
      const b = await readBody(req, 4e5);
      const supplier = String(b.supplier || '').trim(), store = String(b.store || '').trim();
      const num = String(b.documentNumber || '').trim();
      let date = String(b.date || '').trim().replace('T', ' ').slice(0, 19);
      if (/^\d{4}-\d\d-\d\d$/.test(date)) date += ' ' + stamp().slice(11);
      if (!supplier) throw new Error('Выберите поставщика');
      if (!store) throw new Error('Выберите склад');
      if (!num) throw new Error('Укажите номер накладной');
      const dm = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/.exec(date);
      if (!dm) throw new Error('Некорректная дата накладной');
      const dateIncoming = dm[3] + '.' + dm[2] + '.' + dm[1] + ' ' + dm[4] + ':' + dm[5] + ':' + dm[6];   // iiko ждёт dd.MM.yyyy HH:mm:ss
      // количество: если строка пришла «упаковками», умножаем на число штук в упаковке; иначе берём как есть
      const items = (Array.isArray(b.items) ? b.items : []).map(it => {
        const qty = +it.qty || 0, pack = +it.pack || 0;
        const amount = it.mode === 'pack' ? qty * (pack > 0 ? pack : 1) : (+it.amount || qty);
        return { raw: String(it.raw || ''), productId: String(it.productId || ''), qty, pack, amount, unitId: String(it.unitId || ''), price: +it.price || 0 };
      }).filter(it => it.productId && it.amount > 0);
      if (!items.length) throw new Error('Нет ни одной позиции с выбранным товаром и количеством');
      const body = items.map((it, ix) => {
        const unit = it.unitId ? '<amountUnit>' + xesc(it.unitId) + '</amountUnit>' : '';
        // <sum> iiko не считает сама из amount × price — передаём явно, иначе в накладной сумма позиции остаётся 0
        const sum = +((it.amount * it.price).toFixed(2));
        // <num> — обязательный номер позиции в накладной: без него iiko отвечает «item does not have position number»
        return '<item><num>' + (ix + 1) + '</num><store>' + xesc(store) + '</store><product>' + xesc(it.productId) + '</product>' + unit +
          '<amount>' + it.amount + '</amount><price>' + it.price + '</price><sum>' + sum + '</sum></item>';
      }).join('');
      // без <status> документ создаётся непроведённым — проведение пользователь делает в iiko вручную
      const xml = '<?xml version="1.0" encoding="UTF-8"?><document>' +
        '<dateIncoming>' + xesc(dateIncoming) + '</dateIncoming>' +
        '<supplier>' + xesc(supplier) + '</supplier>' +
        '<defaultStore>' + xesc(store) + '</defaultStore>' +
        '<documentNumber>' + xesc(num) + '</documentNumber>' +
        '<items>' + body + '</items></document>';
      const ans = String(await api('/resto/api/documents/import/incomingInvoice', { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body: xml })).trim();
      // iiko даже при ошибке может ответить 200 и телом «false» — это не успех, накладная не создана
      if (!ans || /^false$/i.test(ans)) throw new Error('iiko не принял накладную' + (ans ? ' (ответ «false»)' : ' (пустой ответ)') + ' — проверьте поставщика, склад и товары');
      // запоминаем сопоставления и размер упаковки, чтобы в следующих накладных подставлялось автоматически
      let learned = 0, saved = 0;
      items.forEach(it => {
        const n = ivKey(it.raw || '');
        if (n && it.productId && inv.aliases[n] !== it.productId) { inv.aliases[n] = it.productId; learned++; }
        if (it.productId && it.pack > 1 && +inv.packs[it.productId] !== it.pack) { inv.packs[it.productId] = it.pack; saved++; }
      });
      if (learned || saved) saveInv();
      return J(200, { ok: true, learned, saved, response: ans.slice(0, 300) });
    }
    J(404, { error: 'Не найдено' });
  } catch (e) { J(400, { error: e.message }); }
}


// ───── Зарплата: ставки, премии, штрафы, авансы, выплаты — общие для всех устройств, хранятся в payroll.json ─────
// Записи не удаляются физически: «отмена» только помечает запись (del), чтобы осталась история.
const PAYF = path.join(DIR, 'payroll.json'), PAY_KINDS = ['shift', 'advance', 'bonus', 'fine', 'payout'];
// Фото и подпись получателя: для аванса и выплаты обязательны, лежат файлами в proofs/ (в payroll.json только флаг proof)
const PROOFS = path.join(DIR, 'proofs'), PROOF_KINDS = ['advance', 'payout'];
let pay = { rates: {}, entries: [] };
try { const j = JSON.parse(fs.readFileSync(PAYF, 'utf8')); pay = { rates: j.rates || {}, entries: Array.isArray(j.entries) ? j.entries : [] }; } catch (e) {}
const savePay = () => {
  try { fs.writeFileSync(PAYF + '.tmp', JSON.stringify(pay)); fs.renameSync(PAYF + '.tmp', PAYF); }
  catch (e) { console.error('payroll:', e.message); throw new Error('Не удалось сохранить на сервере: ' + e.message); }
};
async function payApi(req, u, send) {
  const J = (c, b) => send(c, 'application/json', JSON.stringify(b)), sub = u.pathname.slice('/api/payroll'.length);
  if (req.method === 'GET' && !sub) return J(200, pay);
  if (req.method !== 'POST') return J(405, { error: 'Метод не поддерживается' });
  try {
    const b = await readBody(req, sub === '/entry' ? 4e6 : 2e4), amount = Math.round(+b.amount);
    if (sub === '/rate') {
      const id = String(b.id || '').slice(0, 100);
      if (!id) throw new Error('Не указан сотрудник');
      if (!(amount >= 0 && amount <= 1e11)) throw new Error('Некорректная сумма');
      if (amount) pay.rates[id] = { type: b.type === 'hour' ? 'hour' : 'shift', amount, name: String(b.name || '').slice(0, 100) };
      else delete pay.rates[id];                                       // 0 или пусто = убрать ставку
    } else if (sub === '/entry') {
      const emp = String(b.emp || '').slice(0, 100), date = String(b.date || '');
      if (!emp) throw new Error('Не указан сотрудник');
      if (!PAY_KINDS.includes(b.kind)) throw new Error('Неизвестный тип записи');
      if (!(amount > 0 && amount <= 1e11)) throw new Error('Введите сумму больше нуля');
      if (!/^\d{4}-\d\d-\d\d$/.test(date)) throw new Error('Некорректная дата');
      const qty = Math.round(+b.qty * 100) / 100;                       // для доп. смены: сколько смен (можно 0,5)
      if (b.kind === 'shift' && !(qty > 0 && qty <= 100)) throw new Error('Количество смен: от 0,01 до 100');
      const eid = crypto.randomBytes(6).toString('hex');
      let proof = false;
      if (PROOF_KINDS.includes(b.kind)) {
        const P1 = 'data:image/jpeg;base64,', P2 = 'data:image/png;base64,', ph = String(b.photo || ''), sg = String(b.sig || '');
        if (!ph.startsWith(P1)) throw new Error('Нужно фото получателя');
        if (!sg.startsWith(P2)) throw new Error('Нужна подпись получателя');
        const pb = Buffer.from(ph.slice(P1.length), 'base64'), sb = Buffer.from(sg.slice(P2.length), 'base64');
        if (pb.length < 2e3 || pb.length > 1.5e6 || sb.length < 200 || sb.length > 5e5 || pb[0] !== 0xFF || pb[1] !== 0xD8 || sb[0] !== 0x89 || sb[1] !== 0x50) throw new Error('Фото или подпись некорректны');
        try { fs.mkdirSync(PROOFS, { recursive: true }); fs.writeFileSync(path.join(PROOFS, eid + '.jpg'), pb); fs.writeFileSync(path.join(PROOFS, eid + '-sig.png'), sb); }
        catch (e) { throw new Error('Не удалось сохранить фото: ' + e.message); }
        proof = true;
      }
      pay.entries.push({ id: eid, emp, name: String(b.name || '').slice(0, 100), kind: b.kind, amount, ...(b.kind === 'shift' ? { qty } : {}), date, note: String(b.note || '').slice(0, 200), at: new Date().toISOString(), ...(proof ? { proof: true } : {}) });
    } else if (sub === '/void') {
      const e = pay.entries.find(x => x.id === b.id);
      if (!e) throw new Error('Запись не найдена');
      e.del = new Date().toISOString();
    } else return J(404, { error: 'Не найдено' });
    savePay();
    return J(200, pay);
  } catch (e) { return J(400, { error: e.message }); }
}

// ───── Вход по PIN-коду ─────  (PIN: переменная APP_PIN, по умолчанию 1188)
const PIN_HASH = crypto.createHash('sha256').update(String(process.env.APP_PIN || '1188')).digest();
const SESS_FILE = path.join(__dirname, 'sessions.json');
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');
let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8')); } catch (e) {}
const saveSess = () => {
  const now = Date.now(); for (const k in sessions) if (sessions[k] < now) delete sessions[k];
  try { fs.writeFileSync(SESS_FILE, JSON.stringify(sessions)); } catch (e) {}
};
saveSess();
const cookieOf = (req, name) => { for (const c of (req.headers.cookie || '').split(';')) { const i = c.indexOf('='); if (i > 0 && c.slice(0, i).trim() === name) return decodeURIComponent(c.slice(i + 1).trim()); } return ''; };
const authed = req => { const sid = cookieOf(req, 'sid'); if (!sid) return false; const h = sha(sid), e = sessions[h]; if (!e) return false; if (e < Date.now()) { delete sessions[h]; saveSess(); return false; } return true; };
const clientIp = req => (process.env.TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
const tries = new Map();   // ip → { n, lvl, until }  — защита от подбора: 5 ошибок → пауза 30 с, дальше 1, 2, 4… минут (до 10)
const retryIn = ip => { const t = tries.get(ip); return t && t.until > Date.now() ? Math.ceil((t.until - Date.now()) / 1000) : 0; };
setInterval(() => { const now = Date.now(); for (const [k, v] of tries) if (v.until < now - 36e5 && v.n === 0) tries.delete(k); }, 6e5).unref();
const setCookie = (req, sid, maxAge) => 'sid=' + sid + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, type, data) => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' }); res.end(data); };
  try {
    if (u.pathname === '/api/session') return send(200, 'application/json', JSON.stringify({ ok: authed(req), retry: retryIn(clientIp(req)) }));
    if (u.pathname === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req), wait = retryIn(ip);
      if (wait) return send(429, 'application/json', JSON.stringify({ error: 'Слишком много попыток', retry: wait }));
      const b = await readBody(req), t = tries.get(ip) || { n: 0, lvl: 0, until: 0 };
      const good = crypto.timingSafeEqual(crypto.createHash('sha256').update(String(b.pin || '')).digest(), PIN_HASH);
      if (!good) {
        t.n++; let retry = 0, left = 5 - t.n;
        if (t.n >= 5) { retry = Math.min(600, 30 * 2 ** t.lvl); t.lvl++; t.n = 0; t.until = Date.now() + retry * 1000; left = 0; }
        tries.set(ip, t);
        return send(401, 'application/json', JSON.stringify({ error: 'Неверный PIN-код', left, retry }));
      }
      tries.delete(ip);
      const sid = crypto.randomBytes(32).toString('hex'), ttl = b.remember ? 30 * 864e2 : 12 * 36e2;
      sessions[sha(sid)] = Date.now() + ttl * 1000; saveSess();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': setCookie(req, sid, ttl) });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (u.pathname === '/api/logout') {
      const sid = cookieOf(req, 'sid'); if (sid) { delete sessions[sha(sid)]; saveSess(); }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': setCookie(req, '', 0) });
      return res.end('{"ok":true}');
    }
    if (u.pathname.startsWith('/api/') && !authed(req)) return send(401, 'application/json', JSON.stringify({ error: 'auth' }));
    if (u.pathname === '/api/staff') return send(200, 'application/json', JSON.stringify(await staff(u.searchParams)));
    if (u.pathname === '/api/order') return send(200, 'application/json', JSON.stringify(await order(u.searchParams)));
    if (u.pathname === '/api/stock') return send(200, 'application/json', JSON.stringify(await stock(u.searchParams)));
    if (u.pathname === '/api/mark' && req.method === 'POST') {
      const b = await readBody(req), id = String(b.id || '').slice(0, 400), st = b.s === 'ok' || b.s === 'todo' ? b.s : '';
      if (!id) throw new Error('Нет id операции');
      if (st) marks[id] = { s: st, at: new Date().toISOString() }; else delete marks[id];
      saveMarks();
      if (st && b.op && typeof b.op === 'object') notifyMark(b.op, st).catch(e => console.error('TG:', e.message));
      return send(200, 'application/json', JSON.stringify({ marks }));
    }
    if (u.pathname === '/api/danger') return send(200, 'application/json', JSON.stringify({ ...(await danger(u.searchParams)), marks }));
    const pm = /^\/api\/payroll\/proof\/([0-9a-f]{12})\/(photo|sig)$/.exec(u.pathname);
    if (pm && req.method === 'GET') {
      const f = path.join(PROOFS, pm[1] + (pm[2] === 'photo' ? '.jpg' : '-sig.png'));
      if (!fs.existsSync(f)) return send(404, 'application/json', JSON.stringify({ error: 'Нет файла' }));
      res.writeHead(200, { 'Content-Type': pm[2] === 'photo' ? 'image/jpeg' : 'image/png', 'Cache-Control': 'private, max-age=86400' });
      return res.end(fs.readFileSync(f));
    }
    if (u.pathname.startsWith('/api/payroll')) return payApi(req, u, send);
    if (u.pathname.startsWith('/api/invoice')) return invoiceApi(req, res, u, send);
    if (u.pathname.startsWith('/api/telegram')) return tgApi(req, res, u, send);
    send(200, 'text/html', fs.readFileSync(path.join(__dirname, 'index.html')));
  } catch (e) { send(500, 'application/json', JSON.stringify({ error: e.message })); }
}).listen(PORT, () => console.log('http://localhost:' + PORT));

const bye = async () => { try { if (token) await raw('/resto/api/logout?key=' + token); } catch (e) {} process.exit(); };
process.on('SIGINT', bye); process.on('SIGTERM', bye);
