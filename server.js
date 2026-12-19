'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UP_DIR = path.join(DATA_DIR, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEFAULT_PASSWORD = 'admin123';
const ENV_PASSWORD = process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD;
const DEFAULT_FEE = 2390;
// GladePay - documentação: https://hubgladepay.com
const GLADEPAY_BASE = 'https://' + 'app.hubgladepay.com' + '/v1';



const GLADEPAY_WEBHOOK_SECRET = (process.env.GLADEPAY_WEBHOOK_SECRET || '').trim();

const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = (process.env.SUPABASE_KEY || '').trim();

fs.mkdirSync(UP_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

async function sbGet(id) {
  if (!SB_URL || !SB_KEY) return null;
  try {
    const r = await fetch(SB_URL + '/rest/v1/dados_loja?id=eq.' + encodeURIComponent(id) + '&select=conteudo', {
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY }
    });
    if (!r.ok) return null;
    const rows = await r.json();
    return rows && rows[0] ? rows[0].conteudo : null;
  } catch (e) {
    console.error('[Supabase GET]', e.message);
    return null;
  }
}

async function sbSet(id, conteudo) {
  if (!SB_URL || !SB_KEY) return;
  try {
    await fetch(SB_URL + '/rest/v1/dados_loja', {
      method: 'POST',
      headers: {
        apikey: SB_KEY,
        Authorization: 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates'
      },
      body: JSON.stringify({ id, conteudo })
    });
  } catch (e) {
    console.error('[Supabase SET]', e.message);
  }
}

const DB_FILE = path.join(DATA_DIR, 'loja.db');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
let db;
let ENC_KEY;
let SIGN_KEY;
let syncTimer = null;

function syncDbToCloud() {
  if (!SB_URL || !SB_KEY || !db) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const b64 = fs.readFileSync(DB_FILE).toString('base64');
      await sbSet('sqlite_db', { b64, updatedAt: Date.now() });
    } catch (e) {
      console.error('[Sync DB]', e.message);
    }
  }, 400);
}

const getSetting = (k, d = '') => {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
  return r ? r.value : d;
};
const setSetting = (k, v) => {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  syncDbToCloud();
};

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map((b) => b.toString('base64')).join('.');
}

function decrypt(blob) {
  const [iv, tag, ct] = blob.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const STATUSES = ['aguardando_pagamento', 'pago', 'em_preparo', 'saiu_entrega', 'entregue', 'cancelado'];
class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, { 'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', ...headers });
  res.end(isObj ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(bad('JSON inválido')); }
    });
    req.on('error', reject);
  });
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new HttpError(413, 'Corpo grande demais')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function verifyGladeSignature(rawBody, header) {
  if (!GLADEPAY_WEBHOOK_SECRET || !header) return false;
  const parts = {};
  String(header).split(',').forEach((s) => {
    const i = s.indexOf('=');
    if (i > 0) parts[s.slice(0, i).trim()] = s.slice(i + 1).trim();
  });
  if (!parts.t || !parts.v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const expected = crypto.createHmac('sha256', GLADEPAY_WEBHOOK_SECRET).update(parts.t + '.' + rawBody).digest('hex');
  const a = Buffer.from(parts.v1);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const str = (v, max, name, { required = false } = {}) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) throw bad(name + ' é obrigatório');
  return s.slice(0, max);
};
const digits = (s) => String(s || '').replace(/\D/g, '');

function checkPassword(pw) {
  const a = crypto.createHash('sha256').update(String(pw)).digest();
  const b = crypto.createHash('sha256').update(ENV_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

function makeSession() {
  const payload = String(Date.now() + 12 * 3600e3);
  return payload + '.' + crypto.createHmac('sha256', SIGN_KEY).update(payload).digest('hex');
}

function validSession(req) {
  const m = /(?:^|;\s*)adm=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return false;
  const [payload, sig] = decodeURIComponent(m[1]).split('.');
  const expect = crypto.createHmac('sha256', SIGN_KEY).update(payload || '').digest('hex');
  return sig === expect && Number(payload) > Date.now();
}

const parseJSON = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
const serProduct = (p) => ({
  id: p.id, category_id: p.category_id, name: p.name, description: p.description,
  price: p.price, image: p.image, active: !!p.active,
  flavors: parseJSON(p.flavors, []), addons: parseJSON(p.addons, [])
});
const serOrder = (o) => ({
  id: o.id, customer_name: o.customer_name, cpf: o.cpf, whatsapp: o.whatsapp,
  address: parseJSON(o.address, {}), items: parseJSON(o.items, []),
  subtotal: o.subtotal, delivery_fee: o.delivery_fee, total: o.total,
  status: o.status, tx_id: o.tx_id, pix_code: o.pix_code
});
function publicSettings() {
  return {
    store_name: getSetting('store_name', 'Minha Loja'),
    logo: getSetting('logo'),
    banner: getSetting('banner'),
    open: getSetting('open', '1') === '1',
    delivery_fee: Number(getSetting('delivery_fee', DEFAULT_FEE))
  };
}

async function createOrder(b, req) {
  const s = publicSettings();
  if (!s.open) throw new HttpError(409, 'A loja está fechada.');
  const customer_name = str(b.customer_name, 80, 'Nome completo', { required: true });
  const cpf = digits(b.cpf);
  if (cpf.length !== 11) throw bad('CPF inválido (informe os 11 dígitos)');
  const wpp = digits(b.whatsapp);
  if (wpp.length < 10) throw bad('WhatsApp inválido');
  const a = b.address || {};
  const address = {
    street: str(a.street, 120, 'Rua', { required: true }),
    number: str(a.number, 20, 'Número', { required: true }),
    neighborhood: str(a.neighborhood, 80, 'Bairro', { required: true }),
    city: str(a.city, 80, 'Cidade', { required: true }),
    complement: str(a.complement, 80, 'Complemento')
  };
  if (!Array.isArray(b.items) || !b.items.length) throw bad('Carrinho vazio');

  const getProd = db.prepare('SELECT * FROM products WHERE id=? AND active=1');
  let subtotal = 0;
  const items = b.items.map((it) => {
    const p = getProd.get(Number(it.productId));
    if (!p) throw bad('Produto indisponível');
    const qty = Number(it.qty) || 1;
    const addonDefs = parseJSON(p.addons, []);
    const chosen = (Array.isArray(it.addons) ? it.addons : []).map((n) => addonDefs.find((x) => x.name === n)).filter(Boolean);
    const unit = p.price + chosen.reduce((t, x) => t + x.price, 0);
    subtotal += unit * qty;
    return { productId: p.id, name: p.name, flavor: str(it.flavor, 80, 'Sabor'), addons: chosen, note: str(it.note, 200, 'Obs'), qty, unit };
  });

  const total = subtotal + s.delivery_fee;
  const r = db.prepare('INSERT INTO orders(customer_name,cpf,whatsapp,address,items,subtotal,delivery_fee,total) VALUES(?,?,?,?,?,?,?,?)')
    .run(customer_name, cpf, wpp, JSON.stringify(address), JSON.stringify(items), subtotal, s.delivery_fee, total);
  syncDbToCloud();
  const orderId = Number(r.lastInsertRowid);
  let tx_id = '', pix_code = '', qr_code_url = '', qr_code_base64 = '';

  const encKey = getSetting('gateway_key_enc');
  if (!encKey) throw new HttpError(400, 'Chave API da GladePay não configurada no painel /admin.');

  let apiKey = '';
  try { apiKey = decrypt(encKey).replace(/\s+/g, ''); } catch { throw new HttpError(500, 'Erro ao ler chave API. Salve novamente no painel /admin.'); }

  if (apiKey) {
    const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const host = req.headers.host || 'localhost';
    const postbackUrl = proto + '://' + host + '/api/webhook/gladepay';
    const uniqueReference = 'pedido-' + orderId + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');

    const resp = await fetch(GLADEPAY_BASE + '/deposito', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        amountCents: total,
        reference: uniqueReference,
        description: 'Pedido #' + orderId,
        customerName: customer_name,
        callbackUrl: postbackUrl
      })
    });

    const rawText = await resp.text();
    let data = {};
    try { data = JSON.parse(rawText); } catch {}

    const pixCode = data.qrCodeText || '';
    if (!resp.ok || !pixCode) {
      throw new HttpError(502, 'GladePay (' + resp.status + '): ' + (data.error || rawText.slice(0, 140)));
    }

    tx_id = String(data.publicId || data.txId || '');
    pix_code = String(pixCode);
    qr_code_url = String(data.qrCodeUrl || '');
    qr_code_base64 = String(data.qrCodeBase64 || '');
    db.prepare('UPDATE orders SET tx_id=?, pix_code=? WHERE id=?').run(tx_id, pix_code, orderId);
    syncDbToCloud();
  }

  return { id: orderId, subtotal, delivery_fee: s.delivery_fee, total, status: 'aguardando_pagamento', tx_id, pix_code, qr_code_url, qr_code_base64 };
}

async function saveImage(dataUrl) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw bad('Imagem inválida');
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(UP_DIR, name), Buffer.from(m[2], 'base64'));
  await sbSet('img_' + name, { b64: m[2], ext });
  return '/uploads/' + name;
}

function serveFile(res, file) {
  if (!fs.existsSync(file)) return send(res, 404, 'Não encontrado');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/html; charset=utf-8' });
  fs.createReadStream(file).pipe(res);
}

async function serveUpload(res, filename) {
  const safeName = path.basename(filename);
  const localFile = path.join(UP_DIR, safeName);
  if (fs.existsSync(localFile)) return serveFile(res, localFile);

  const cloudImg = await sbGet('img_' + safeName);
  if (cloudImg && cloudImg.b64) {
    const buf = Buffer.from(cloudImg.b64, 'base64');
    fs.writeFileSync(localFile, buf);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(safeName)] || 'image/png' });
    return res.end(buf);
  }
  return send(res, 404, 'Não encontrado');
}
async function init() {
  let secret = '';
  const cloudSecret = await sbGet('secret_key');
  if (cloudSecret && cloudSecret.key) {
    secret = cloudSecret.key;
    fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
  } else if (fs.existsSync(SECRET_FILE)) {
    secret = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    await sbSet('secret_key', { key: secret });
  } else {
    secret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
    await sbSet('secret_key', { key: secret });
  }
  ENC_KEY = crypto.createHash('sha256').update('enc:' + secret).digest();
  SIGN_KEY = crypto.createHash('sha256').update('sign:' + secret).digest();

  const cloudDb = await sbGet('sqlite_db');
  if (cloudDb && cloudDb.b64) {
    fs.writeFileSync(DB_FILE, Buffer.from(cloudDb.b64, 'base64'));
  }

  db = new DatabaseSync(DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', price INTEGER NOT NULL DEFAULT 0,
      image TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0,
      flavors TEXT NOT NULL DEFAULT '[]', addons TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, customer_name TEXT NOT NULL, cpf TEXT NOT NULL DEFAULT '',
      whatsapp TEXT NOT NULL, address TEXT NOT NULL, items TEXT NOT NULL, subtotal INTEGER NOT NULL,
      delivery_fee INTEGER NOT NULL, total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'aguardando_pagamento',
      tx_id TEXT NOT NULL DEFAULT '', pix_code TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);

  if (db.prepare('SELECT COUNT(*) n FROM categories').get().n === 0) {
    setSetting('store_name', 'Minha Loja Delivery');
    setSetting('open', '1');
    setSetting('delivery_fee', DEFAULT_FEE);
    setSetting('gateway_provider', 'GladePay');
    const cat = db.prepare('INSERT INTO categories(name,position) VALUES(?,?)');
    const prod = db.prepare('INSERT INTO products(category_id,name,description,price,position,flavors,addons) VALUES(?,?,?,?,?,?,?)');
    const c1 = Number(cat.run('Pizzas', 1).lastInsertRowid);
    const c2 = Number(cat.run('Hambúrgueres', 2).lastInsertRowid);
    const c3 = Number(cat.run('Bebidas', 3).lastInsertRowid);
    const A = (n, p) => ({ name: n, price: p });
    prod.run(c1, 'Pizza Grande (8 fatias)', 'Massa artesanal, molho de tomate caseiro e muito queijo.', 5990, 1,
      JSON.stringify(['Calabresa', 'Mussarela', 'Frango com Catupiry', 'Portuguesa']),
      JSON.stringify([A('Borda recheada', 800), A('Bacon extra', 600)]));
    prod.run(c2, 'X-Burger Artesanal', 'Pão brioche, blend 160g, queijo cheddar e molho da casa.', 3290, 1,
      JSON.stringify(['Carne ao ponto', 'Carne bem passada']),
      JSON.stringify([A('Bacon', 500), A('Ovo', 300)]));
    prod.run(c3, 'Refrigerante Lata 350ml', 'Gelado.', 600, 1,
      JSON.stringify(['Coca-Cola', 'Guaraná', 'Fanta Laranja']), '[]');
    syncDbToCloud();
  }
  if (getSetting('gateway_provider') !== 'GladePay') setSetting('gateway_provider', 'GladePay');

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = decodeURIComponent(url.pathname);
      const method = req.method;
      let m;

      if (p === '/' && method === 'GET') return serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
      if ((p === '/admin' || p === '/admin/') && method === 'GET') return serveFile(res, path.join(PUBLIC_DIR, 'admin.html'));
      if (p.startsWith('/uploads/') && method === 'GET') return await serveUpload(res, p);

      if (method === 'POST' && p === '/api/webhook/gladepay') {
        const raw = await readRaw(req);
        if (!verifyGladeSignature(raw, req.headers['x-gladepay-signature'])) {
          return send(res, 401, { error: 'Assinatura inválida' });
        }
        let b = {};
        try { b = JSON.parse(raw); } catch { return send(res, 400, { error: 'JSON inválido' }); }
        console.log('[GladePay Webhook]', JSON.stringify(b));
        const txId = String(b.id || '');
        const status = String(b.status || '').toUpperCase();

        if (txId && b.type === 'DEPOSIT') {
          if (status === 'SETTLED') {
            db.prepare("UPDATE orders SET status='pago', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE tx_id=? AND status='aguardando_pagamento'").run(txId);
          } else if (status === 'EXPIRED') {
            db.prepare("UPDATE orders SET status='cancelado', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE tx_id=? AND status='aguardando_pagamento'").run(txId);
          }
          syncDbToCloud();
        }
        return send(res, 200, { received: true });
      }

      if (method === 'GET' && p === '/api/store') {
        const cats = db.prepare('SELECT * FROM categories ORDER BY position, id').all();
        const prods = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY position, id').all().map(serProduct);
        return send(res, 200, {
          settings: publicSettings(),
          categories: cats.map((c) => ({ id: c.id, name: c.name, products: prods.filter((x) => x.category_id === c.id) })).filter((c) => c.products.length)
        });
      }

      if (method === 'POST' && p === '/api/orders') return send(res, 201, await createOrder(await readBody(req), req));

      if ((m = /^\/api\/orders\/(\d+)\/status$/.exec(p)) && method === 'GET') {
        return send(res, 200, db.prepare('SELECT id, status FROM orders WHERE id=?').get(Number(m[1])) || { status: 'aguardando_pagamento' });
      }

      if (method === 'POST' && p === '/api/admin/login') {
        const b = await readBody(req);
        if (!checkPassword(b.password || '')) throw new HttpError(401, 'Senha incorreta');
        return send(res, 200, { ok: true }, { 'Set-Cookie': 'adm=' + encodeURIComponent(makeSession()) + '; HttpOnly; Path=/' });
      }

      if (!p.startsWith('/api/admin/')) return send(res, 404, 'Não encontrado');
      if (!validSession(req)) throw new HttpError(401, 'Não autorizado');

      if (method === 'GET' && p === '/api/admin/me') return send(res, 200, { ok: true });
      if (method === 'POST' && p === '/api/admin/upload') return send(res, 201, { path: await saveImage((await readBody(req)).data) });
      if (method === 'GET' && p === '/api/admin/settings') return send(res, 200, publicSettings());
      if (method === 'PUT' && p === '/api/admin/settings') {
        const b = await readBody(req);
        setSetting('store_name', str(b.store_name, 80, 'Nome', { required: true }));
        if (b.logo) setSetting('logo', b.logo);
        if (b.banner) setSetting('banner', b.banner);
        setSetting('open', b.open ? '1' : '0');
        setSetting('delivery_fee', Number(b.delivery_fee) || 0);
        return send(res, 200, publicSettings());
      }

      if (method === 'GET' && p === '/api/admin/catalog') {
        return send(res, 200, {
          categories: db.prepare('SELECT * FROM categories ORDER BY position, id').all(),
          products: db.prepare('SELECT * FROM products ORDER BY position, id').all().map(serProduct)
        });
      }

      if (method === 'GET' && p === '/api/admin/categories') {
        return send(res, 200, db.prepare('SELECT * FROM categories ORDER BY position, id').all());
      }
      if (method === 'POST' && p === '/api/admin/categories') {
        const b = await readBody(req);
        const r = db.prepare('INSERT INTO categories(name,position) VALUES(?,?)').run(str(b.name, 60, 'Nome', { required: true }), Number(b.position) || 0);
        syncDbToCloud();
        return send(res, 201, { id: Number(r.lastInsertRowid) });
      }
      if ((m = /^\/api\/admin\/categories\/(\d+)$/.exec(p)) && method === 'PUT') {
        const b = await readBody(req);
        db.prepare('UPDATE categories SET name=? WHERE id=?').run(str(b.name, 60, 'Nome', { required: true }), Number(m[1]));
        syncDbToCloud();
        return send(res, 200, { ok: true });
      }
      if ((m = /^\/api\/admin\/categories\/(\d+)$/.exec(p)) && method === 'DELETE') {
        db.prepare('DELETE FROM categories WHERE id=?').run(Number(m[1]));
        syncDbToCloud();
        return send(res, 200, { ok: true });
      }

      if (method === 'GET' && p === '/api/admin/products') {
        return send(res, 200, db.prepare('SELECT * FROM products ORDER BY position, id').all().map(serProduct));
      }
      if (method === 'POST' && p === '/api/admin/products') {
        const b = await readBody(req);
        const r = db.prepare('INSERT INTO products(category_id,name,description,price,image,active,position,flavors,addons) VALUES(?,?,?,?,?,?,?,?,?)')
          .run(Number(b.category_id), str(b.name, 120, 'Nome', { required: true }), str(b.description, 600, 'Desc'),
            Number(b.price) || 0, b.image || '', b.active === false || b.active === 0 ? 0 : 1, Number(b.position) || 0,
            JSON.stringify(b.flavors || []), JSON.stringify(b.addons || []));
        syncDbToCloud();
        return send(res, 201, { id: Number(r.lastInsertRowid) });
      }
      if ((m = /^\/api\/admin\/products\/(\d+)$/.exec(p)) && method === 'PUT') {
        const b = await readBody(req);
        db.prepare('UPDATE products SET category_id=?, name=?, description=?, price=?, image=?, active=?, flavors=?, addons=? WHERE id=?')
          .run(Number(b.category_id), str(b.name, 120, 'Nome', { required: true }), str(b.description, 600, 'Desc'),
            Number(b.price) || 0, b.image || '', b.active === false || b.active === 0 ? 0 : 1,
            JSON.stringify(b.flavors || []), JSON.stringify(b.addons || []), Number(m[1]));
        syncDbToCloud();
        return send(res, 200, { ok: true });
      }
      if ((m = /^\/api\/admin\/products\/(\d+)$/.exec(p)) && method === 'DELETE') {
        db.prepare('DELETE FROM products WHERE id=?').run(Number(m[1]));
        syncDbToCloud();
        return send(res, 200, { ok: true });
      }

      if (method === 'GET' && p === '/api/admin/orders') {
        const rows = db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 200').all();
        return send(res, 200, rows.map((o) => ({ ...serOrder(o), created_at: o.created_at, updated_at: o.updated_at })));
      }

      if ((m = /^\/api\/admin\/orders\/(\d+)(?:\/status)?$/.exec(p)) && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
        const b = await readBody(req);
        if (!STATUSES.includes(b.status)) throw bad('Status inválido');
        db.prepare("UPDATE orders SET status=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(b.status, Number(m[1]));
        syncDbToCloud();
        return send(res, 200, { ok: true });
      }

      if (/^\/api\/admin\/(gateway|gateway-key|gateway_key|payment|pagamento)$/.test(p)) {
        if (method === 'GET') {
          return send(res, 200, {
            provider: 'GladePay',
            gateway_provider: 'GladePay',
            configured: !!getSetting('gateway_key_enc'),
            webhook_secret_configured: !!GLADEPAY_WEBHOOK_SECRET
          });
        }
        if (method === 'PUT' || method === 'POST') {
          const b = await readBody(req);
          const key = String(b.api_key || b.apiKey || b.key || b.gateway_key || b.token || '').replace(/\s+/g, '');
          if (!key) throw bad('Informe a chave de API');
          setSetting('gateway_key_enc', encrypt(key));
          setSetting('gateway_provider', 'GladePay');
          return send(res, 200, { ok: true, provider: 'GladePay', configured: true });
        }
      }

      return send(res, 404, 'Não encontrado');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      return send(res, status, { error: status === 500 ? 'Erro interno' : e.message });
    }
  });

  server.listen(PORT, () => console.log('Servidor rodando na porta ' + PORT));
}

init().catch((e) => {
  console.error('Falha ao iniciar:', e);
  process.exit(1);
});
