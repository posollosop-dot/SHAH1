// Шашлычная №1 — единый API для Vercel (serverless + Neon).
// Те же маршруты, что у локального server.py: /api/menu, /api/orders,
// /api/orders/track, /api/qr.svg, /api/admin/*
// Состояние: одна таблица sh1_state(id=1, data jsonb) в Neon (DATABASE_URL).
// Без DATABASE_URL — временное состояние в памяти (для демо; сбрасывается при cold start).
import { createRequire } from 'module';
import { neon } from '@neondatabase/serverless';
import QRCode from 'qrcode';
import webPush from 'web-push';

const require = createRequire(import.meta.url);
const seed = require('../seed_menu.json');

export const config = { api: { bodyParser: false } };

const ADMIN_PIN = () => process.env.ADMIN_PIN || '2026';
const STATUSES = [
  ['received', 'Заказ получен'], ['confirmed', 'Подтверждён'], ['cooking', 'Готовится на мангале'],
  ['packing', 'Упаковывается'], ['courier', 'Передан курьеру'], ['delivered', 'Доставлен'],
  ['cancelled', 'Отменён'],
];
const STATUS_LABEL = Object.fromEntries(STATUSES);
const DEFAULT_SETTINGS = {
  name: 'Шашлычная №1',
  phone: '+7 (4742) 41-37-74',
  pickupAddress: 'г. Липецк, проспект 60 лет СССР, 37',
  hours: 'Круглосуточно',
  freeFrom: 1500,
  deliveryNote: 'Доставка от 1 500 ₽ — бесплатно. Дальние районы (Сокол, НЛМК, ЛТЗ, Опытная) — доплата 250 ₽, точную сумму подтвердит оператор.',
  paymentNote: 'Наличными или картой при получении. Онлайн-оплаты на сайте нет — заказ подтверждает оператор по телефону.',
  cookDefaultMin: 45,
  publicUrl: 'https://xn-----1-43dnnk5atqgfmc3af7iqab8dc.xn--p1ai',
  zones: 'Основной зал|Столы у мангала|Летняя терраса',
  reserveNote: 'Бронь подтверждаем по телефону. Для компаний от 10 человек и банкетов позвоните нам — подберём посадку.',
};

const RESERVE_LABELS = { new: 'Новая бронь', confirmed: 'Подтверждено', cancelled: 'Отменено', done: 'Завершено' };
function reserveView(r) {
  return { id: r.id, code: r.code || '', name: r.name, phone: r.phone, date: r.date, time: r.time, guests: r.guests, zone: r.zone || '', comment: r.comment || '', status: r.status, created_at: r.created_at };
}

function seedState() {
  return {
    categories: seed.categories,
    products: seed.products.map(p => ({
      id: p.id, category: p.cat, name: p.name, descr: p.descr || '', composition: p.comp || '',
      weight: p.weight || '', price: p.price, unit: p.unit || 'pc', min: p.min ?? 1, step: p.step ?? 1,
      image: p.img || '', temp_photo: true, hit: !!p.hit, available: true,
    })),
    settings: { ...DEFAULT_SETTINGS },
    orders: [],
    reservations: [],
    audit: [],
    pushSubs: [],
    seq: 0,
  };
}

// ---------- хранение ----------
const hasDb = () => !!process.env.DATABASE_URL;
let memoryState = null;
let inited = false;
function sql() { return neon(process.env.DATABASE_URL); }
async function initDb() {
  if (inited || !hasDb()) return;
  await sql()`CREATE TABLE IF NOT EXISTS sh1_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`;
  inited = true;
}
async function loadState() {
  if (!hasDb()) {
    if (!memoryState) memoryState = seedState();
    return memoryState;
  }
  await initDb();
  const rows = await sql()`SELECT data FROM sh1_state WHERE id = 1`;
  if (!rows.length) {
    const s = seedState();
    await saveState(s);
    return s;
  }
  const data = rows[0].data;
  return typeof data === 'string' ? JSON.parse(data) : data;
}
async function saveState(state) {
  if (!hasDb()) { memoryState = state; return state; }
  await initDb();
  await sql()`INSERT INTO sh1_state (id, data) VALUES (1, ${JSON.stringify(state)}::jsonb)
             ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`;
  return state;
}

// ---------- утилиты ----------
function nowStr() {
  const d = new Date(Date.now() + 3 * 3600e3); // Липецк = Москва (UTC+3)
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}
const digits = s => String(s || '').replace(/\D/g, '');
function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 6_000_000) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf-8')) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function telegramConfigured() { return !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID); }
async function telegramNotify(text) {
  if (!telegramConfigured()) return { configured: false, sent: false };
  try {
    const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text }),
    });
    return { configured: true, sent: r.status === 200 };
  } catch (e) { return { configured: true, sent: false, error: String(e.message || e).slice(0, 200) }; }
}
function slugify(s) {
  const tr = {а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ё:'yo',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'h',ц:'ts',ч:'ch',ш:'sh',щ:'sch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya'};
  return String(s).toLowerCase().split('').map(ch => tr[ch] ?? ch).join('').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'product';
}
function audit(state, action, details) {
  state.audit.push({ id: state.audit.length + 1, action, details: String(details || '').slice(0, 500), created_at: nowStr() });
}
function orderView(o, admin) {
  const v = {
    id: o.id, number: o.number, name: o.name, phone: o.phone, fulfillment: o.fulfillment,
    address: o.address || {}, comment: o.comment || '', items: o.items || [],
    subtotal: o.subtotal, delivery_fee: o.delivery_fee, delivery_fee_tbd: !!o.delivery_fee_tbd,
    total: o.total, payment: o.payment, desired_time: o.desired_time, status: o.status,
    status_label: STATUS_LABEL[o.status] || o.status, cancel_reason: o.cancel_reason || '',
    created_at: o.created_at, updated_at: o.updated_at, history: o.history || [], statuses: STATUSES,
  };
  if (admin) { v.internal_comment = o.internal_comment || ''; v.cook_actual_min = o.cook_actual_min ?? null; }
  return v;
}
function statsOf(state) {
  const today = nowStr().slice(0, 10);
  const rows = state.orders || [];
  const active = rows.filter(r => r.status !== 'cancelled');
  const todayRows = active.filter(r => (r.created_at || '').slice(0, 10) === today);
  const revenueToday = todayRows.reduce((s, r) => s + r.total, 0);
  const popular = {};
  for (const r of active) for (const it of r.items || []) {
    popular[it.name] = (popular[it.name] || 0) + (it.unit === '100g' ? it.qty / 100 : it.qty);
  }
  const top = Object.entries(popular).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, qty]) => ({ name, qty }));
  const last7 = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() + 3 * 3600e3 - i * 86400e3);
    const p = n => String(n).padStart(2, '0');
    const ds = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
    const dr = active.filter(r => (r.created_at || '').slice(0, 10) === ds);
    last7.push({ date: ds, count: dr.length, revenue: dr.reduce((s, r) => s + r.total, 0) });
  }
  return {
    new: rows.filter(r => r.status === 'received').length,
    inwork: rows.filter(r => ['confirmed', 'cooking', 'packing', 'courier'].includes(r.status)).length,
    todayCount: rows.filter(r => (r.created_at || '').slice(0, 10) === today).length,
    revenueToday,
    avgCheck: todayRows.length ? revenueToday / todayRows.length : 0,
    cancelled: rows.filter(r => r.status === 'cancelled').length,
    popular: top,
    last7,
  };
}

function pushConfigured() { return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY); }
let _vapidDone = false;
function configurePush() {
  if (_vapidDone || !pushConfigured()) return;
  webPush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:zakaz@shashlik-lipetsk.ru', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
  _vapidDone = true;
}
async function sendPushToOrder(state, number, bodyText) {
  const subs = (state.pushSubs || []).filter(s => String(s.number) === String(number));
  if (!subs.length || !pushConfigured()) return { configured: pushConfigured(), sent: 0 };
  configurePush();
  const payload = JSON.stringify({ title: 'Шашлычная №1', body: bodyText, icon: '/assets/icon-192.png', badge: '/assets/icon-192.png', tag: `sh1-order-${number}`, url: '/' });
  let sent = 0; const dead = new Set();
  for (const s of subs) {
    try { await webPush.sendNotification(s.subscription, payload, { TTL: 86400, urgency: 'high' }); sent++; }
    catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) dead.add(s.endpoint);
      audit(state, 'push_failed', `заказ №${number}: ${String(e && e.message || e).slice(0, 120)}`);
    }
  }
  if (dead.size) state.pushSubs = state.pushSubs.filter(s => !dead.has(s.endpoint));
  if (subs.length) audit(state, 'push_sent', `заказ №${number}: доставлено ${sent}/${subs.length}`);
  return { configured: true, sent };
}

async function sendPushToOwners(state, bodyText) {
  const subs = (state.pushSubs || []).filter(s => s.role === 'owner');
  if (!subs.length || !pushConfigured()) return { configured: pushConfigured(), sent: 0 };
  configurePush();
  const payload = JSON.stringify({ title: 'Шашлычная №1 — новый заказ', body: bodyText, icon: '/assets/icon-192.png', badge: '/assets/icon-192.png', tag: 'sh1-owner-new-order', url: '/#admin' });
  let sent = 0; const dead = new Set();
  for (const s of subs) {
    try { await webPush.sendNotification(s.subscription, payload, { TTL: 86400, urgency: 'high' }); sent++; }
    catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) dead.add(s.endpoint);
      audit(state, 'push_failed', `владельцу (новые заказы): ${String(e && e.message || e).slice(0, 120)}`);
    }
  }
  if (dead.size) state.pushSubs = state.pushSubs.filter(s => !dead.has(s.endpoint));
  if (subs.length) audit(state, 'push_sent', `владельцу (новые заказы): доставлено ${sent}/${subs.length}`);
  return { configured: true, sent };
}

// ---------- обработчик ----------
export default async function handler(req, res) {
  const url = new URL(req.url || '/', 'http://local');
  const path = url.pathname;
  const method = req.method || 'GET';
  try {
    // QR (SVG): ?url=... или домен из настроек + /menu
    if (path === '/api/qr.svg') {
      const state = await loadState();
      const text = (url.searchParams.get('url') || '').trim() || ((state.settings.publicUrl || '').replace(/\/+$/, '') + '/menu');
      const svg = await QRCode.toString(text, { type: 'svg', margin: 2, color: { dark: '#17120d', light: '#ffffff' } });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'no-store');
      return res.end(svg);
    }

    if (path === '/api/push/config' && method === 'GET')
      return send(res, 200, { enabled: pushConfigured(), publicKey: process.env.VAPID_PUBLIC_KEY || '' });
    if (path === '/api/push/subscribe' && method === 'POST') {
      const b = await readBody(req);
      const sub = b.subscription || {};
      if (!String(sub.endpoint || '').startsWith('https://') || !(sub.keys || {}).p256dh) return send(res, 400, { error: 'Некорректная подписка' });
      const state = await loadState();
      state.pushSubs = state.pushSubs || [];
      state.pushSubs = state.pushSubs.filter(s => s.endpoint !== sub.endpoint);
      const role = b.role === 'owner' ? 'owner' : 'client';
      state.pushSubs.push({ endpoint: sub.endpoint, subscription: sub, role, number: role === 'owner' ? '' : String(b.number || ''), phone: digits(b.phone).slice(-10), created_at: nowStr() });
      audit(state, 'push_subscribed', `заказ №${b.number || ''}`);
      await saveState(state);
      return send(res, 200, { ok: true, linked: role === 'owner' ? '' : String(b.number || ''), role });
    }
    if (path === '/api/push/unsubscribe' && method === 'POST') {
      const b = await readBody(req);
      const state = await loadState();
      state.pushSubs = (state.pushSubs || []).filter(s => s.endpoint !== b.endpoint);
      await saveState(state);
      return send(res, 200, { ok: true });
    }

    if (path === '/api/menu' && method === 'GET') {
      const state = await loadState();
      return send(res, 200, {
        categories: state.categories,
        products: state.products.filter(p => p.available !== false),
        settings: state.settings,
        storage: hasDb() ? 'neon' : 'memory',
      });
    }

    if (path === '/api/orders/track' && method === 'GET') {
      const state = await loadState();
      const number = (url.searchParams.get('number') || '').trim();
      const phone = digits(url.searchParams.get('phone') || '');
      if (!number || phone.length < 10) return send(res, 400, { error: 'Укажите номер заказа и телефон' });
      const o = (state.orders || []).find(x => String(x.number) === number);
      if (!o || digits(o.phone).slice(-10) !== phone.slice(-10)) return send(res, 404, { error: 'Заказ с таким номером и телефоном не найден' });
      return send(res, 200, { order: orderView(o, false) });
    }

    if (path === '/api/orders' && method === 'POST') {
      const b = await readBody(req);
      const state = await loadState();
      const cust = b.customer || {};
      const name = String(cust.name || '').trim();
      const phone = String(cust.phone || '').trim();
      if (name.length < 2) return send(res, 400, { error: 'Укажите имя' });
      if (digits(phone).length < 10) return send(res, 400, { error: 'Укажите телефон полностью' });
      const fulfillment = b.fulfillment || 'delivery';
      if (!['delivery', 'pickup'].includes(fulfillment)) return send(res, 400, { error: 'Неверный способ получения' });
      const addr = b.address || {};
      if (fulfillment === 'delivery' && !(String(addr.street || '').trim() && String(addr.house || '').trim()))
        return send(res, 400, { error: 'Для доставки укажите улицу и номер дома' });
      const itemsIn = b.items || [];
      if (!itemsIn.length) return send(res, 400, { error: 'Корзина пуста' });
      const byId = Object.fromEntries(state.products.map(p => [p.id, p]));
      const items = []; let subtotal = 0;
      for (const li of itemsIn) {
        const p = byId[li.pid];
        if (!p || p.available === false) return send(res, 400, { error: `Товар недоступен: ${li.pid}` });
        let qty = parseFloat(li.qty);
        if (!Number.isFinite(qty)) return send(res, 400, { error: 'Некорректное количество' });
        let eff, qtyLabel;
        if (p.unit === '100g') {
          if (qty < p.min || qty % 100 !== 0) return send(res, 400, { error: `«${p.name}»: минимум ${p.min} г, шаг 100 г` });
          eff = p.price * qty / 100; qtyLabel = `${qty} г`;
        } else {
          if (qty < 1 || qty !== Math.trunc(qty)) return send(res, 400, { error: `«${p.name}»: количество — целое число от 1` });
          qty = Math.trunc(qty); eff = p.price * qty; qtyLabel = `${qty} шт.`;
        }
        const extras = []; let exSum = 0;
        for (const ex of li.extras || []) {
          const ep = byId[ex.pid];
          if (!ep || ep.available === false) return send(res, 400, { error: 'Доп. позиция недоступна' });
          const eq = Math.max(1, parseInt(ex.qty) || 1);
          extras.push({ pid: ep.id, name: ep.name, price: ep.price, qty: eq, weight: ep.weight });
          exSum += ep.price * eq;
        }
        const total = eff + exSum; subtotal += total;
        items.push({ pid: p.id, name: p.name, unit: p.unit, qty, qty_label: qtyLabel, price: p.price, effective: eff, weight: p.weight, extras, comment: String(li.comment || '').trim().slice(0, 300), total });
      }
      const freeFrom = parseFloat(state.settings.freeFrom) || 0;
      let fee, tbd;
      if (fulfillment === 'pickup' || subtotal >= freeFrom) { fee = 0; tbd = false; } else { fee = null; tbd = true; }
      const payment = b.payment || 'card_on_delivery';
      if (!['card_on_delivery', 'cash_on_delivery'].includes(payment)) return send(res, 400, { error: 'Доступна только оплата при получении' });
      const id = ++state.seq;
      const order = {
        id, number: String(id), name, phone, fulfillment, address: addr,
        comment: String(b.comment || '').trim().slice(0, 500), items,
        subtotal, delivery_fee: fee, delivery_fee_tbd: tbd, total: subtotal + (fee || 0),
        payment, desired_time: String(b.desiredTime || 'asap').slice(0, 30),
        status: 'received', cancel_reason: '', internal_comment: '', cook_actual_min: null,
        created_at: nowStr(), updated_at: nowStr(),
        history: [{ status: 'received', note: 'Заказ создан на сайте', created_at: nowStr() }],
      };
      state.orders.push(order);
      audit(state, 'order_created', `Заказ №${order.number} на ${Math.round(order.total)} ₽`);
      await saveState(state);
      const tg = await telegramNotify(`Новый заказ №${order.number}\n${name}, ${phone}\n${fulfillment} · ${Math.round(order.total)} ₽\n` + items.map(i => `• ${i.name} × ${i.qty_label}`).join('\n'));
      await sendPushToOwners(state, `Заказ №${order.number} на ${Math.round(order.total)} ₽ · ${name} · ${phone}`);
      await saveState(state);
      return send(res, 200, { order: orderView(order, false), telegram: tg });
    }

    if (path === '/api/reservations' && method === 'POST') {
      const b = await readBody(req);
      const state = await loadState();
      state.reservations = state.reservations || [];
      const name = String(b.name || '').trim();
      const phone = String(b.phone || '').trim();
      const date = String(b.date || '').trim();
      const time = String(b.time || '').trim();
      const guests = parseInt(b.guests, 10);
      const comment = String(b.comment || '').trim().slice(0, 500);
      let zone = String(b.zone || '').trim().slice(0, 60);
      if (name.length < 2) return send(res, 400, { error: 'Укажите имя' });
      if (digits(phone).length < 10) return send(res, 400, { error: 'Укажите телефон полностью' });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { error: 'Укажите дату' });
      if (date < nowStr().slice(0, 10)) return send(res, 400, { error: 'Дата уже прошла — выберите другую' });
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return send(res, 400, { error: 'Укажите время' });
      if (!Number.isFinite(guests) || guests < 1 || guests > 30) return send(res, 400, { error: 'Укажите число гостей (1–30)' });
      const zones = String(state.settings.zones || '').split('|').map(z => z.trim()).filter(Boolean);
      if (zones.length && !zones.includes(zone)) zone = zones[0];
      const code = 'BRN-' + (1000 + ((state.reservations.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1) % 9000));
      const r = { id: ++state.seq, code, name: name.slice(0, 80), phone: phone.slice(0, 30), date, time, guests, zone, comment, status: 'new', created_at: nowStr() };
      state.reservations.push(r);
      audit(state, 'reservation_created', `Бронь ${code}: ${date} ${time}, ${guests} гост.`);
      await saveState(state);
      await telegramNotify(`Новая бронь столика ${code}\n${name}, ${phone}\n${date} в ${time} · ${guests} гост. · ${zone}` + (comment ? `\nКомментарий: ${comment}` : ''));
      await sendPushToOwners(state, `Новая бронь ${code} · ${date} ${time} · ${guests} гост.`);
      return send(res, 200, { ok: true, id: r.id, code });
    }

    if (path.startsWith('/api/admin/')) {
      if (req.headers['x-admin-pin'] !== ADMIN_PIN()) return send(res, 401, { error: 'admin pin required' });
      const state = await loadState();

      if (path === '/api/admin/session') return send(res, 200, { ok: true, telegram: telegramConfigured() });
      if (path === '/api/admin/orders' && method === 'GET')
        return send(res, 200, { orders: [...state.orders].sort((a, b) => b.id - a.id).map(o => orderView(o, true)) });
      if (path === '/api/admin/reservations' && method === 'GET') {
        state.reservations = state.reservations || [];
        return send(res, 200, { reservations: [...state.reservations].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time) || b.id - a.id).map(reserveView) });
      }
      if (path === '/api/admin/products' && method === 'GET')
        return send(res, 200, { products: state.products, categories: state.categories });
      if (path === '/api/admin/settings' && method === 'GET')
        return send(res, 200, { settings: state.settings, telegram: telegramConfigured() });
      if (path === '/api/admin/audit' && method === 'GET')
        return send(res, 200, { audit: [...state.audit].sort((a, b) => b.id - a.id).slice(0, 100) });
      if (path === '/api/admin/stats' && method === 'GET') return send(res, 200, statsOf(state));

      if (path === '/api/admin/settings' && ['PUT', 'POST'].includes(method)) {
        const b = await readBody(req);
        for (const k of ['name', 'phone', 'pickupAddress', 'hours', 'deliveryNote', 'paymentNote', 'publicUrl', 'zones', 'reserveNote'])
          if (k in b) state.settings[k] = String(b[k]).slice(0, 500);
        if ('freeFrom' in b) state.settings.freeFrom = parseFloat(b.freeFrom) || 0;
        if ('cookDefaultMin' in b) state.settings.cookDefaultMin = parseInt(b.cookDefaultMin) || 45;
        audit(state, 'settings_updated', 'Настройки заведения');
        await saveState(state);
        return send(res, 200, { settings: state.settings, telegram: telegramConfigured() });
      }

      if (path === '/api/admin/upload' && method === 'POST') {
        const b = await readBody(req);
        const m = String(b.name || 'photo.jpg').match(/\.([a-zA-Z0-9]+)$/);
        const e = m ? m[1].toLowerCase() : 'jpg';
        const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
        if (!mimeMap[e]) return send(res, 400, { error: 'Разрешены только картинки jpg/png/webp/gif' });
        const buf = Buffer.from(String(b.data || ''), 'base64');
        if (!buf.length || buf.length > 2_500_000) return send(res, 400, { error: 'Файл пустой или больше 2,5 МБ' });
        audit(state, 'photo_uploaded', b.name);
        await saveState(state);
        return send(res, 200, { url: `data:${mimeMap[e]};base64,${buf.toString('base64')}` });
      }

      const mr = path.match(/^\/api\/admin\/reservations\/(\d+)\/status$/);
      if (mr && ['POST', 'PUT'].includes(method)) {
        const rid = parseInt(mr[1], 10);
        const b = await readBody(req);
        const status = String(b.status || '');
        if (!RESERVE_LABELS[status]) return send(res, 400, { error: 'bad status' });
        state.reservations = state.reservations || [];
        const r = state.reservations.find(x => x.id === rid);
        if (!r) return send(res, 404, { error: 'reservation not found' });
        r.status = status;
        audit(state, 'reservation_status', `Бронь ${r.code} → ${status}`);
        await saveState(state);
        await telegramNotify(`Бронь ${r.code}: ${RESERVE_LABELS[status]}`);
        return send(res, 200, { reservation: reserveView(r) });
      }

      const mo = path.match(/^\/api\/admin\/orders\/(\d+)\/(status|cancel|fields)$/);
      if (mo) {
        const oid = parseInt(mo[1], 10), action = mo[2];
        const b = await readBody(req);
        const o = state.orders.find(x => x.id === oid);
        if (!o) return send(res, 404, { error: 'order not found' });
        if (action === 'fields') {
          if ('internal_comment' in b) o.internal_comment = String(b.internal_comment || '').slice(0, 500);
          if ('cook_actual_min' in b) {
            const n = parseInt(b.cook_actual_min, 10);
            o.cook_actual_min = (b.cook_actual_min !== null && b.cook_actual_min !== '' && Number.isFinite(n)) ? n : null;
          }
          o.updated_at = nowStr();
          audit(state, 'order_fields', `Заказ №${o.number}`);
        } else {
          let status, note;
          if (action === 'cancel') { status = 'cancelled'; note = String(b.reason || 'без указания причины'); o.cancel_reason = note.slice(0, 300); }
          else {
            status = b.status; note = String(b.note || '');
            if (!STATUS_LABEL[status]) return send(res, 400, { error: 'bad status' });
          }
          o.status = status; o.updated_at = nowStr();
          o.history.push({ status, note: note.slice(0, 300), created_at: nowStr() });
          audit(state, 'order_status', `Заказ №${o.number} → ${status}`);
          await saveState(state);
          await telegramNotify(`Заказ №${o.number}: ${STATUS_LABEL[status] || status}`);
          await sendPushToOrder(state, o.number, `Заказ №${o.number}: ${STATUS_LABEL[status] || status}`);
          await saveState(state);
          return send(res, 200, { order: orderView(o, true) });
        }
        await saveState(state);
        return send(res, 200, { order: orderView(o, true) });
      }

      const mp = path.match(/^\/api\/admin\/products(?:\/([\w-]+))?$/);
      if (mp) {
        const pid = mp[1] || null;
        if (method === 'DELETE' && pid) {
          state.products = state.products.filter(p => p.id !== pid);
          audit(state, 'product_deleted', pid);
          await saveState(state);
          return send(res, 200, { ok: true });
        }
        const b = await readBody(req);
        const catIds = state.categories.map(c => c.id);
        const cat = b.category || catIds[0];
        if (!catIds.includes(cat)) return send(res, 400, { error: 'bad category' });
        const pName = String(b.name || '').trim();
        if (pName.length < 2) return send(res, 400, { error: 'Укажите название' });
        const price = parseFloat(b.price);
        if (!Number.isFinite(price)) return send(res, 400, { error: 'Некорректная цена' });
        const unit = b.unit === '100g' ? '100g' : 'pc';
        const fields = {
          category: cat, name: pName, descr: String(b.descr || '').slice(0, 600),
          composition: String(b.composition || '').slice(0, 1200), weight: String(b.weight || '').slice(0, 60),
          price, unit,
          min: parseFloat(b.min) || (unit === '100g' ? 200 : 1),
          step: parseFloat(b.step) || (unit === '100g' ? 100 : 1),
          image: String(b.image || '').slice(0, 300),
          temp_photo: !!b.temp_photo, hit: !!b.hit, available: b.available === false ? false : true,
        };
        let saved;
        if (method === 'POST') {
          let newId = slugify(pName); const base = newId; let i = 2;
          while (state.products.some(p => p.id === newId)) newId = `${base}-${i++}`;
          saved = { id: newId, ...fields };
          state.products.push(saved);
        } else {
          if (!pid) return send(res, 400, { error: 'id required' });
          const idx = state.products.findIndex(p => p.id === pid);
          if (idx < 0) return send(res, 404, { error: 'product not found' });
          saved = { id: pid, ...fields };
          state.products[idx] = saved;
        }
        audit(state, 'product_saved', `${saved.id} ${pName} ${price}`);
        await saveState(state);
        return send(res, 200, { product: saved });
      }

      return send(res, 404, { error: 'not found' });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 500, { error: String(e && e.message || e).slice(0, 300) });
  }
}
