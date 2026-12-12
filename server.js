import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { ADMIN_USER = 'admin', ADMIN_PASSWORD, BOT_API_KEY, HOST = '127.0.0.1', PORT = '3000',
  CRM_DB = 'data/orders.sqlite' } = process.env;
if (!ADMIN_PASSWORD || !BOT_API_KEY || ADMIN_PASSWORD === BOT_API_KEY) {
  throw new Error('В .env нужны разные ADMIN_PASSWORD и BOT_API_KEY');
}
mkdirSync(dirname(CRM_DB), { recursive: true });
const db = new DatabaseSync(CRM_DB);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS customers (
    telegram_id INTEGER PRIMARY KEY, username TEXT, full_name TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    order_id INTEGER PRIMARY KEY, telegram_id INTEGER NOT NULL REFERENCES customers(telegram_id),
    created_at TEXT NOT NULL, status TEXT NOT NULL, items TEXT NOT NULL,
    approved_at TEXT, sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS orders_by_customer ON orders(telegram_id, created_at);
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(order_id),
    at TEXT NOT NULL, status TEXT NOT NULL
  );
`);
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']]
].map(([path, [file, type]]) => [path, [readFileSync(new URL('./public/' + file, import.meta.url)), type]]));
const transitions = {
  new: ['review', 'cancelled'],
  review: ['approved', 'cancelled'],
  approved: ['paid'],
  paid: ['completed'],
  completed: [],
  cancelled: []
};
const digest = value => createHash('sha256').update(value).digest();
const adminAuth = digest('Basic ' + Buffer.from(ADMIN_USER + ':' + ADMIN_PASSWORD).toString('base64'));
const botAuth = digest('Bearer ' + BOT_API_KEY);
const now = () => new Date().toISOString();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const validText = (value, max, optional = false) => (optional && value == null)
  || (typeof value === 'string' && value.trim().length > 0 && value.length <= max);
const validUrl = value => {
  try { return value.length <= 2048 && ['https:', 'http:'].includes(new URL(value).protocol); }
  catch { return false; }
};
const recordEvent = (id, status, at) =>
  db.prepare('INSERT INTO events(order_id, at, status) VALUES (?, ?, ?)').run(id, at, status);
const readOrder = id => db.prepare('SELECT * FROM orders WHERE order_id = ?').get(id);
function transaction(action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
async function jsonBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    fail(415, 'Ожидается Content-Type application/json');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 256 * 1024) {
      req.resume();
      fail(413, 'JSON превышает 256 КБ');
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { fail(400, 'Некорректный JSON'); }
}
function ingest(payload) {
  const { order_id, created_at, status, customer, items } = payload ?? {};
  if (!positiveInt(order_id) || status !== 'new' ||
      typeof created_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(created_at)
      || !Number.isFinite(Date.parse(created_at))) {
    fail(422, 'Проверьте order_id, created_at с часовым поясом и status = new');
  }
  if (!positiveInt(customer?.telegram_id) || !validText(customer.full_name, 256)
      || !validText(customer.username, 128, true)) {
    fail(422, 'Проверьте telegram_id, full_name и username клиента');
  }
  if (!Array.isArray(items) || !items.length || items.length > 100) {
    fail(422, 'В заявке должно быть от 1 до 100 товаров');
  }
  const normalizedItems = items.map((item, index) => {
    const { title, quantity, image_file_id, size, color, variant, product_url, notes } = item ?? {};
    if (!validText(title, 256) || !positiveInt(quantity) || !validUrl(product_url)
        || ![size, color, variant, image_file_id].every(value => validText(value, 512, true))
        || !validText(notes, 3000, true)) {
      fail(422, 'Проверьте поля товара №' + (index + 1));
    }
    return { title, quantity, image_file_id: image_file_id ?? null, size: size ?? null,
      color: color ?? null, variant: variant ?? null, product_url, notes: notes ?? null };
  });
  const timestamp = new Date(created_at).toISOString();
  const itemsJson = JSON.stringify(normalizedItems);
  return transaction(() => {
    const existing = readOrder(order_id);
    if (existing) {
      if (existing.telegram_id !== customer.telegram_id || existing.created_at !== timestamp
          || existing.items !== itemsJson) fail(409, 'Этот номер уже занят другой заявкой');
      return { created: false, status: existing.status };
    }
    db.prepare(`INSERT INTO customers VALUES (?, ?, ?, ?)
      ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,
      full_name=excluded.full_name, updated_at=excluded.updated_at
      WHERE excluded.updated_at >= customers.updated_at`)
      .run(customer.telegram_id, customer.username ?? null, customer.full_name, timestamp);
    db.prepare(`INSERT INTO orders (order_id, telegram_id, created_at, status, items)
      VALUES (?, ?, ?, 'new', ?)`).run(order_id, customer.telegram_id, timestamp, itemsJson);
    recordEvent(order_id, 'new', now());
    return { created: true, status: 'new' };
  });
}
function updateOrder(id, status) {
  return transaction(() => {
    const order = readOrder(id);
    if (!order) fail(404, 'Заявка не найдена');
    if (order.status === status) return { status };
    if (!transitions[order.status].includes(status) || (status === 'paid' && !order.sent_at)) {
      fail(409, 'Этот переход недоступен для текущего статуса');
    }
    const at = now();
    db.prepare('UPDATE orders SET status = ?, approved_at = ? WHERE order_id = ?')
      .run(status, status === 'approved' ? at : order.approved_at, id);
    recordEvent(id, status, at);
    return { status };
  });
}
function acknowledge(id) {
  return transaction(() => {
    const order = readOrder(id);
    if (!order) fail(404, 'Заявка не найдена');
    if (!order.approved_at) fail(409, 'Оплата ещё не разрешена');
    if (order.sent_at) return { sent_at: order.sent_at };
    const at = now();
    db.prepare('UPDATE orders SET sent_at = ? WHERE order_id = ?').run(at, id);
    recordEvent(id, 'sent', at);
    return { sent_at: at };
  });
}
function send(res, status, data, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(type === 'application/json' ? JSON.stringify(data) : data);
}
const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    const bot = pathname.startsWith('/api/bot/');
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), bot ? botAuth : adminAuth)) {
      if (!bot) res.setHeader('WWW-Authenticate', 'Basic realm="CRM", charset="UTF-8"');
      return send(res, 401, { error: 'Требуется авторизация' });
    }
    const method = req.method;
    const asset = assets.get(pathname);
    if (method === 'GET' && asset) return send(res, 200, ...asset);
    if (method === 'GET' && pathname === '/api/dashboard') {
      const orders = db.prepare(`SELECT orders.*, username, full_name FROM orders
        JOIN customers USING (telegram_id) ORDER BY created_at DESC, order_id DESC`).all();
      for (const order of orders) order.items = JSON.parse(order.items);
      return send(res, 200, { orders });
    }
    const orderRoute = pathname.match(/^\/api\/orders\/(\d+)$/);
    if (orderRoute && method === 'GET') {
      const id = Number(orderRoute[1]);
      if (!readOrder(id)) fail(404, 'Заявка не найдена');
      const events = db.prepare('SELECT at, status FROM events WHERE order_id = ? ORDER BY id DESC').all(id);
      return send(res, 200, { events });
    }
    if (orderRoute && method === 'PATCH') {
      const payload = await jsonBody(req);
      return send(res, 200, updateOrder(Number(orderRoute[1]), payload?.status));
    }
    if (method === 'POST' && pathname === '/api/bot/orders') {
      const { created, status } = ingest(await jsonBody(req));
      return send(res, created ? 201 : 200, { created, status });
    }
    if (method === 'GET' && pathname === '/api/bot/payment-permissions') {
      const permissions = db.prepare(`SELECT order_id, telegram_id, approved_at FROM orders
        WHERE status = 'approved' AND sent_at IS NULL ORDER BY approved_at, order_id LIMIT 100`).all();
      return send(res, 200, { permissions });
    }
    const ackRoute = pathname.match(/^\/api\/bot\/payment-permissions\/(\d+)\/sent$/);
    if (ackRoute && method === 'POST') return send(res, 200, acknowledge(Number(ackRoute[1])));
    fail(404, 'Маршрут не найден');
  } catch (error) {
    if (!error.status) console.error(error);
    send(res, error.status ?? 500, { error: error.status ? error.message : 'Ошибка сервера' });
  }
});
server.listen(Number(PORT), HOST, () => console.log('CRM: http://' + HOST + ':' + server.address().port));
