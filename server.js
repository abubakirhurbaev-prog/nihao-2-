"use strict";
/**
 * Telegram online do'kon: server + bot + API (bog'liqliklarsiz, Node 22.5+)
 *   /shop/   - mijozlar uchun Telegram mini-app
 *   /admin/  - admin panel
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

/* ------------------------------------------------------------------ config */
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const CFG = {
  port: Number(process.env.PORT) || 3000,
  adminPort: Number(process.env.ADMIN_PORT) || 0, // 0 yoki PORT bilan bir xil bo'lsa - bitta serverda ikkalasi
  adminUrl: (process.env.ADMIN_URL || "").trim().replace(/\/+$/, ""),
  botToken: (process.env.BOT_TOKEN || "").trim(),
  webappUrl: (process.env.WEBAPP_URL || "").trim().replace(/\/+$/, ""),
  adminUser: process.env.ADMIN_USER || "admin",
  adminPass: process.env.ADMIN_PASS || "admin123",
  adminChatId: (process.env.ADMIN_CHAT_ID || "").trim(),
};
const SPLIT = CFG.adminPort > 0 && CFG.adminPort !== CFG.port; // admin alohida saytda
const DEV = !CFG.botToken; // BOT_TOKEN yo'q bo'lsa - test rejim (brauzerda ishlaydi)

const PUBLIC = path.join(__dirname, "public");
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const UPLOADS = path.join(DATA, "uploads");
fs.mkdirSync(UPLOADS, { recursive: true });

const STATUSES = ["new", "processing", "ready", "done", "cancelled"];
const STATUS_TEXT = {
  new: "Yangi",
  processing: "Jarayonda",
  ready: "Tayyor",
  done: "Yetkazildi",
  cancelled: "Bekor qilindi",
};

/* ---------------------------------------------------------------- database */
const db = new DatabaseSync(path.join(DATA, "shop.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
db.exec(`
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS categories(
  id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER, name TEXT NOT NULL,
  image TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY AUTOINCREMENT, category_id INTEGER, name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', price INTEGER NOT NULL, cost INTEGER NOT NULL DEFAULT 0,
  stock INTEGER, image TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customers(
  id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id TEXT UNIQUE NOT NULL, name TEXT, phone TEXT,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, name TEXT, phone TEXT,
  address TEXT, delivery_type TEXT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'new',
  subtotal INTEGER NOT NULL, delivery_fee INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
  cost_total INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_items(
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL, product_id INTEGER,
  name TEXT NOT NULL, price INTEGER NOT NULL, cost INTEGER NOT NULL DEFAULT 0, qty INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, sender TEXT NOT NULL,
  text TEXT NOT NULL, order_id INTEGER, read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ix_orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS ix_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS ix_msg_customer ON messages(customer_id);
CREATE INDEX IF NOT EXISTS ix_items_order ON order_items(order_id);
`);
// Buyurtma raqamlari 100001 dan boshlansin
if (!db.prepare("SELECT 1 FROM sqlite_sequence WHERE name='orders'").get()) {
  db.exec("INSERT INTO sqlite_sequence(name, seq) VALUES('orders', 100000)");
}

const all = (sql, ...p) => db.prepare(sql).all(...p);
const get = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);
const nowIso = () => new Date().toISOString();
function tx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

const DEFAULTS = {
  shop_name: "Mening do'konim",
  shop_address: "",
  shop_phone: "",
  delivery_fee: "0",
  free_delivery_from: "0",
  welcome_text: "Assalomu alaykum! Do'konimizga xush kelibsiz. Buyurtma berish uchun pastdagi tugmani bosing.",
};
for (const [k, v] of Object.entries(DEFAULTS)) run("INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)", k, v);
const getSetting = (k) => get("SELECT value FROM settings WHERE key=?", k)?.value ?? DEFAULTS[k] ?? "";
const setSetting = (k, v) =>
  run("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", k, String(v));
function publicSettings() {
  return {
    shop_name: getSetting("shop_name"),
    shop_address: getSetting("shop_address"),
    shop_phone: getSetting("shop_phone"),
    delivery_fee: Number(getSetting("delivery_fee")) || 0,
    free_delivery_from: Number(getSetting("free_delivery_from")) || 0,
    welcome_text: getSetting("welcome_text"),
  };
}

/* ----------------------------------------------------------------- helpers */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

function str(v, min, max, label) {
  const s = typeof v === "string" ? v.trim() : "";
  if (s.length < min) throw bad(`${label} kiritilmagan`);
  if (s.length > max) throw bad(`${label} juda uzun (${max} belgidan oshmasin)`);
  return s;
}
function int(v, min, max, label) {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > max) throw bad(`${label} noto'g'ri`);
  return n;
}
const tashkent = (iso) => {
  const d = new Date(new Date(iso).getTime() + 5 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}; ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};
const money = (n) => Number(n).toLocaleString("en-US").replace(/,/g, " ");
const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.username || "Mijoz";

function validImage(v) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !/^\/uploads\/[a-f0-9]{16,64}\.(jpg|png|webp|gif)$/.test(v)) throw bad("Rasm noto'g'ri");
  return v;
}

/* ------------------------------------------------------------ admin tokens */
function hashPass(pw, salt = crypto.randomBytes(16).toString("hex")) {
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString("hex")}`;
}
function checkPass(pw, stored) {
  const [salt, h] = String(stored).split(":");
  if (!salt || !h) return false;
  const a = Buffer.from(h, "hex");
  const b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
if (!get("SELECT 1 FROM settings WHERE key='admin_pass'")) setSetting("admin_pass", hashPass(CFG.adminPass));
if (!get("SELECT 1 FROM settings WHERE key='secret'")) setSetting("secret", crypto.randomBytes(32).toString("hex"));
const sign = (s) =>
  crypto.createHmac("sha256", getSetting("secret") + getSetting("admin_pass")).update(s).digest("base64url");
function makeToken() {
  const exp = String(Date.now() + 30 * 24 * 3600 * 1000);
  return `${exp}.${sign(exp)}`;
}
function verifyToken(t) {
  const [exp, sig] = String(t || "").split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(sign(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const failedLogins = new Map(); // ip -> {n, until}

/* ---------------------------------------------------------------- telegram */
async function tg(method, payload, timeoutMs = 15000) {
  if (!CFG.botToken) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${CFG.botToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return await r.json();
  } catch (e) {
    return null;
  }
}
const sendTg = (chatId, text, extra = {}) => {
  if (!chatId || String(chatId).startsWith("dev")) return Promise.resolve(null);
  return tg("sendMessage", { chat_id: chatId, text: String(text).slice(0, 4000), ...extra });
};
const adminLink = () => (CFG.adminUrl ? CFG.adminUrl + "/" : CFG.webappUrl && !SPLIT ? CFG.webappUrl + "/admin/" : "");
const isHttps = () => CFG.webappUrl.startsWith("https://");

function verifyInitData(raw) {
  const p = new URLSearchParams(raw);
  const hash = p.get("hash");
  if (!hash) return null;
  if (!CFG.botToken) {
    // faqat test rejimda: tekshirmasdan o'qiymiz
    try {
      return JSON.parse(p.get("user"));
    } catch {
      return null;
    }
  }
  p.delete("hash");
  const dataCheck = [...p.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(CFG.botToken).digest();
  const calc = crypto.createHmac("sha256", secret).update(dataCheck).digest("hex");
  const a = Buffer.from(calc);
  const b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (!(Date.now() / 1000 - Number(p.get("auth_date") || 0) < 7 * 86400)) return null;
  try {
    return JSON.parse(p.get("user"));
  } catch {
    return null;
  }
}

function upsertCustomer(tgId, name) {
  let c = get("SELECT * FROM customers WHERE tg_id=?", tgId);
  if (!c) {
    run("INSERT INTO customers(tg_id,name,created_at) VALUES(?,?,?)", tgId, name, nowIso());
    c = get("SELECT * FROM customers WHERE tg_id=?", tgId);
  } else if (name && c.name !== name && !String(tgId).startsWith("dev")) {
    run("UPDATE customers SET name=? WHERE id=?", name, c.id);
    c.name = name;
  }
  return c;
}
function shopAuth(req) {
  const init = req.headers["x-init-data"];
  if (init) {
    const u = verifyInitData(String(init));
    if (u && u.id) return upsertCustomer(String(u.id), fullName(u));
    return null;
  }
  const dev = String(req.headers["x-dev-user"] || "");
  if (DEV && /^\d{1,15}$/.test(dev)) return upsertCustomer("dev" + dev, "Test mijoz " + dev.slice(-3));
  return null;
}

async function sendWelcome(chatId) {
  const text = getSetting("welcome_text");
  if (isHttps()) {
    await sendTg(chatId, text, {
      reply_markup: { inline_keyboard: [[{ text: "🛍 Do'konni ochish", web_app: { url: CFG.webappUrl + "/shop/" } }]] },
    });
  } else {
    await sendTg(chatId, text + (CFG.webappUrl ? `\n\n${CFG.webappUrl}/shop/` : ""));
  }
}
async function handleUpdate(u) {
  const m = u.message;
  if (!m || !m.from || !m.chat || m.chat.type !== "private") return;
  const cust = upsertCustomer(String(m.from.id), fullName(m.from));
  const text = (m.text || "").trim();
  if (!text || text.startsWith("/start")) return sendWelcome(m.chat.id);
  run(
    "INSERT INTO messages(customer_id,sender,text,order_id,read,created_at) VALUES(?,?,?,?,0,?)",
    cust.id, "customer", text.slice(0, 2000), null, nowIso()
  );
}
async function pollLoop() {
  const me = await tg("getMe");
  if (!me || !me.ok) {
    console.log("⚠️  Bot tokeni noto'g'ri yoki Telegramga ulanib bo'lmadi. Bot xabarlari ishlamaydi.");
    return;
  }
  console.log(`🤖 Bot ishga tushdi: @${me.result.username}`);
  await tg("deleteWebhook", { drop_pending_updates: false });
  if (isHttps()) {
    await tg("setChatMenuButton", {
      menu_button: { type: "web_app", text: "Do'kon", web_app: { url: CFG.webappUrl + "/shop/" } },
    });
  }
  let offset = 0;
  for (;;) {
    const r = await tg("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] }, 40000);
    if (!r || !r.ok) {
      await new Promise((res) => setTimeout(res, 3000));
      continue;
    }
    for (const u of r.result) {
      offset = u.update_id + 1;
      try {
        await handleUpdate(u);
      } catch (e) {
        console.error("update xatosi:", e.message);
      }
    }
  }
}

/* ------------------------------------------------------------------ orders */
function orderWithItems(id) {
  const o = get("SELECT * FROM orders WHERE id=?", id);
  if (!o) return null;
  o.items = all("SELECT product_id,name,price,qty FROM order_items WHERE order_id=? ORDER BY id", id);
  return o;
}
function restoreStock(orderId) {
  for (const it of all("SELECT product_id,qty FROM order_items WHERE order_id=?", orderId)) {
    if (it.product_id) run("UPDATE products SET stock=stock+? WHERE id=? AND stock IS NOT NULL", it.qty, it.product_id);
  }
}

function createOrder(customer, b) {
  const name = str(b.name, 2, 80, "Ism");
  const phone = str(b.phone, 7, 20, "Telefon raqami");
  if (!/^\+?[0-9 ()\-]{7,20}$/.test(phone)) throw bad("Telefon raqami noto'g'ri");
  const delivery_type = b.delivery_type === "delivery" ? "delivery" : "pickup";
  const address = delivery_type === "delivery" ? str(b.address, 5, 300, "Manzil") : "";
  const note = typeof b.note === "string" ? b.note.trim().slice(0, 300) : "";
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 50) throw bad("Savat bo'sh");

  return tx(() => {
    const merged = new Map();
    for (const it of b.items) {
      const pid = int(it.product_id, 1, 1e9, "Mahsulot");
      const qty = int(it.qty, 1, 99, "Soni");
      merged.set(pid, (merged.get(pid) || 0) + qty);
    }
    let subtotal = 0, cost = 0;
    const lines = [];
    for (const [pid, qty] of merged) {
      const p = get("SELECT * FROM products WHERE id=? AND active=1", pid);
      if (!p) throw bad("Mahsulotlardan biri topilmadi yoki sotuvdan olingan. Savatni yangilang.");
      if (p.stock !== null) {
        if (p.stock < qty) throw bad(`"${p.name}" qoldig'i yetarli emas (qoldi: ${p.stock})`);
        run("UPDATE products SET stock=stock-? WHERE id=?", qty, pid);
      }
      subtotal += p.price * qty;
      cost += p.cost * qty;
      lines.push({ p, qty });
    }
    const fee = Number(getSetting("delivery_fee")) || 0;
    const freeFrom = Number(getSetting("free_delivery_from")) || 0;
    const delivery_fee = delivery_type === "delivery" && !(freeFrom > 0 && subtotal >= freeFrom) ? fee : 0;
    const total = subtotal + delivery_fee;
    const createdAt = nowIso();
    const r = run(
      `INSERT INTO orders(customer_id,name,phone,address,delivery_type,note,status,subtotal,delivery_fee,total,cost_total,created_at)
       VALUES(?,?,?,?,?,?, 'new', ?,?,?,?,?)`,
      customer.id, name, phone, address, delivery_type, note, subtotal, delivery_fee, total, cost, createdAt
    );
    const orderId = Number(r.lastInsertRowid);
    for (const { p, qty } of lines) {
      run("INSERT INTO order_items(order_id,product_id,name,price,cost,qty) VALUES(?,?,?,?,?,?)", orderId, p.id, p.name, p.price, p.cost, qty);
    }
    run("UPDATE customers SET phone=?, name=COALESCE(NULLIF(name,''),?) WHERE id=?", phone, name, customer.id);
    run(
      "INSERT INTO messages(customer_id,sender,text,order_id,read,created_at) VALUES(?,?,?,?,0,?)",
      customer.id, "customer",
      `Buyurtma raqami: ${orderId}\nSana va vaqt: ${tashkent(createdAt)}\nMahsulotlar: ${lines.length}`,
      orderId, createdAt
    );
    return orderId;
  });
}

function notifyNewOrder(orderId) {
  if (!CFG.adminChatId) return;
  const o = orderWithItems(orderId);
  const items = o.items.map((i) => `• ${i.name} × ${i.qty} = ${money(i.price * i.qty)}`).join("\n");
  const text =
    `🆕 Yangi buyurtma #${o.id}\n👤 ${o.name}\n📞 ${o.phone}\n` +
    (o.delivery_type === "delivery" ? `🚚 Yetkazib berish: ${o.address}\n` : "🏪 Olib ketish\n") +
    `\n${items}\n\n💰 Jami: ${money(o.total)} so'm` +
    (o.note ? `\n📝 ${o.note}` : "") +
    (adminLink() ? `\n\nAdmin panel: ${adminLink()}` : "");
  sendTg(CFG.adminChatId, text);
}
const STATUS_MSG = {
  processing: (id) => `⏳ Buyurtma #${id} qabul qilindi va tayyorlanmoqda.`,
  ready: (id) => `✅ Buyurtma #${id} tayyor!`,
  done: (id) => `🎉 Buyurtma #${id} yetkazib berildi. Xaridingiz uchun rahmat!`,
  cancelled: (id) => `❌ Buyurtma #${id} bekor qilindi.`,
};
function setOrderStatus(orderId, status) {
  const changed = tx(() => {
    const o = get("SELECT * FROM orders WHERE id=?", orderId);
    if (!o) throw new HttpError(404, "Buyurtma topilmadi");
    if (o.status === "cancelled") throw bad("Bekor qilingan buyurtmani o'zgartirib bo'lmaydi");
    if (o.status === status) return false;
    if (status === "cancelled") restoreStock(orderId);
    run("UPDATE orders SET status=? WHERE id=?", status, orderId);
    return true;
  });
  if (!changed) return;
  const o = get("SELECT o.id, c.tg_id FROM orders o JOIN customers c ON c.id=o.customer_id WHERE o.id=?", orderId);
  if (STATUS_MSG[status]) sendTg(o.tg_id, STATUS_MSG[status](orderId));
}

/* ------------------------------------------------------------------ router */
const routes = [];
function route(method, pattern, auth, handler, raw = false) {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/:([a-z]+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "$");
  routes.push({ method, re, keys, auth, handler, raw });
}

/* ---- shop API */
route("GET", "/api/shop/config", "shop", () => publicSettings());

route("GET", "/api/shop/catalog", "shop", () => ({
  categories: all("SELECT id,parent_id,name,image FROM categories ORDER BY id"),
  products: all("SELECT id,category_id,name,description,price,stock,image FROM products WHERE active=1 ORDER BY id DESC"),
}));

route("POST", "/api/shop/orders", "shop", ({ user, body }) => {
  const id = createOrder(user, body);
  notifyNewOrder(id);
  return { id };
});

route("GET", "/api/shop/orders", "shop", ({ user, url }) => {
  const activeOnly = url.searchParams.get("scope") === "active";
  const rows = all(
    `SELECT id FROM orders WHERE customer_id=? ${activeOnly ? "AND status IN ('new','processing','ready')" : ""} ORDER BY id DESC LIMIT 100`,
    user.id
  );
  return rows.map((r) => orderWithItems(r.id));
});

route("POST", "/api/shop/orders/:id/cancel", "shop", ({ user, params }) => {
  const o = get("SELECT * FROM orders WHERE id=? AND customer_id=?", Number(params.id), user.id);
  if (!o) throw new HttpError(404, "Buyurtma topilmadi");
  if (o.status !== "new") throw bad("Buyurtma qabul qilingan, endi bekor qilib bo'lmaydi. Qo'llab-quvvatlashga yozing.");
  setOrderStatus(o.id, "cancelled");
  if (CFG.adminChatId) sendTg(CFG.adminChatId, `❌ Mijoz buyurtma #${o.id} ni bekor qildi.`);
  return { ok: true };
});

route("GET", "/api/shop/messages", "shop", ({ user }) => {
  const msgs = all(
    "SELECT id,sender,text,order_id,created_at FROM messages WHERE customer_id=? ORDER BY id DESC LIMIT 200",
    user.id
  ).reverse();
  run("UPDATE messages SET read=1 WHERE customer_id=? AND sender='admin' AND read=0", user.id);
  return msgs;
});

route("POST", "/api/shop/messages", "shop", ({ user, body }) => {
  const text = str(body.text, 1, 2000, "Xabar");
  run("INSERT INTO messages(customer_id,sender,text,read,created_at) VALUES(?,?,?,0,?)", user.id, "customer", text, nowIso());
  if (CFG.adminChatId) sendTg(CFG.adminChatId, `💬 ${user.name || "Mijoz"}: ${text}`);
  return { ok: true };
});

route("GET", "/api/shop/summary", "shop", ({ user }) => ({
  unread: get("SELECT COUNT(*) n FROM messages WHERE customer_id=? AND sender='admin' AND read=0", user.id).n,
  active_orders: get("SELECT COUNT(*) n FROM orders WHERE customer_id=? AND status IN ('new','processing','ready')", user.id).n,
}));

/* ---- admin API */
route("POST", "/api/admin/login", null, ({ req, body }) => {
  const ip = req.socket.remoteAddress || "?";
  const f = failedLogins.get(ip);
  if (f && f.n >= 8 && f.until > Date.now()) throw new HttpError(429, "Juda ko'p urinish. 15 daqiqadan keyin qayta urinib ko'ring.");
  const okUser = typeof body.username === "string" && body.username === CFG.adminUser;
  const okPass = typeof body.password === "string" && checkPass(body.password, getSetting("admin_pass"));
  if (!okUser || !okPass) {
    failedLogins.set(ip, { n: (f && f.until > Date.now() ? f.n : 0) + 1, until: Date.now() + 15 * 60 * 1000 });
    throw new HttpError(401, "Login yoki parol noto'g'ri");
  }
  failedLogins.delete(ip);
  return { token: makeToken() };
});

route("GET", "/api/admin/summary", "admin", () => ({
  new_orders: get("SELECT COUNT(*) n FROM orders WHERE status='new'").n,
  unread_chats: get("SELECT COUNT(DISTINCT customer_id) n FROM messages WHERE sender='customer' AND read=0").n,
}));

route("GET", "/api/admin/dashboard", "admin", ({ url }) => {
  const from = new Date(url.searchParams.get("from") || "");
  const to = new Date(url.searchParams.get("to") || "");
  if (isNaN(from) || isNaN(to) || to <= from) throw bad("Sana oralig'i noto'g'ri");
  const f = from.toISOString(), t = to.toISOString();
  const s = get(
    `SELECT COUNT(*) n, COALESCE(SUM(total),0) revenue, COALESCE(SUM(cost_total),0) cost,
            COALESCE(SUM(delivery_fee),0) delivery, COUNT(DISTINCT customer_id) buyers
     FROM orders WHERE status!='cancelled' AND created_at>=? AND created_at<?`, f, t);
  const counts = Object.fromEntries(STATUSES.map((x) => [x, 0]));
  for (const r of all("SELECT status, COUNT(*) n FROM orders WHERE created_at>=? AND created_at<? GROUP BY status", f, t)) counts[r.status] = r.n;
  const byDay = new Map();
  for (const r of all("SELECT created_at,total FROM orders WHERE status!='cancelled' AND created_at>=? AND created_at<?", f, t)) {
    const day = new Date(new Date(r.created_at).getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + r.total);
  }
  const days = [...byDay.entries()].sort().map(([day, total]) => ({ day, total }));
  const top = all(
    `SELECT oi.name, SUM(oi.qty) qty, SUM(oi.qty*oi.price) sum FROM order_items oi JOIN orders o ON o.id=oi.order_id
     WHERE o.status!='cancelled' AND o.created_at>=? AND o.created_at<? GROUP BY oi.name ORDER BY qty DESC LIMIT 5`, f, t);
  return {
    revenue: s.revenue, cost: s.cost, delivery: s.delivery,
    profit: s.revenue - s.cost - s.delivery,
    orders_total: Object.values(counts).reduce((a, b) => a + b, 0), counts,
    customers_total: get("SELECT COUNT(*) n FROM customers").n,
    buyers: s.buyers,
    avg_order: s.n ? Math.round(s.revenue / s.n) : 0,
    days, top,
  };
});

route("GET", "/api/admin/orders", "admin", ({ url }) => {
  const status = url.searchParams.get("status") || "";
  const q = (url.searchParams.get("q") || "").trim();
  let sql = `SELECT o.id,o.name,o.phone,o.status,o.total,o.delivery_type,o.created_at,
             (SELECT COUNT(*) FROM order_items WHERE order_id=o.id) items_count FROM orders o WHERE 1=1`;
  const p = [];
  if (STATUSES.includes(status)) { sql += " AND o.status=?"; p.push(status); }
  if (q) { sql += " AND (CAST(o.id AS TEXT) LIKE ? OR o.name LIKE ? OR o.phone LIKE ?)"; p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  sql += " ORDER BY o.id DESC LIMIT 200";
  const counts = Object.fromEntries(STATUSES.map((x) => [x, 0]));
  for (const r of all("SELECT status, COUNT(*) n FROM orders GROUP BY status")) counts[r.status] = r.n;
  return { orders: all(sql, ...p), counts };
});

route("GET", "/api/admin/orders/:id", "admin", ({ params }) => {
  const o = orderWithItems(Number(params.id));
  if (!o) throw new HttpError(404, "Buyurtma topilmadi");
  return o;
});

route("POST", "/api/admin/orders/:id/status", "admin", ({ params, body }) => {
  if (!STATUSES.includes(body.status)) throw bad("Holat noto'g'ri");
  setOrderStatus(Number(params.id), body.status);
  return { ok: true };
});

route("GET", "/api/admin/chats", "admin", () =>
  all(`SELECT c.id,c.name,c.phone,m.text last_text,m.created_at last_at,m.order_id last_order_id,m.sender last_sender,
        (SELECT COUNT(*) FROM messages x WHERE x.customer_id=c.id AND x.sender='customer' AND x.read=0) unread
       FROM customers c JOIN messages m ON m.id=(SELECT MAX(id) FROM messages WHERE customer_id=c.id)
       ORDER BY m.id DESC LIMIT 200`));

route("GET", "/api/admin/chats/:id", "admin", ({ params }) => {
  const c = get("SELECT id,name,phone FROM customers WHERE id=?", Number(params.id));
  if (!c) throw new HttpError(404, "Mijoz topilmadi");
  run("UPDATE messages SET read=1 WHERE customer_id=? AND sender='customer' AND read=0", c.id);
  const messages = all("SELECT id,sender,text,order_id,created_at FROM messages WHERE customer_id=? ORDER BY id DESC LIMIT 300", c.id).reverse();
  return { customer: c, messages };
});

route("POST", "/api/admin/chats/:id", "admin", ({ params, body }) => {
  const c = get("SELECT * FROM customers WHERE id=?", Number(params.id));
  if (!c) throw new HttpError(404, "Mijoz topilmadi");
  const text = str(body.text, 1, 2000, "Xabar");
  run("INSERT INTO messages(customer_id,sender,text,read,created_at) VALUES(?,?,?,0,?)", c.id, "admin", text, nowIso());
  sendTg(c.tg_id, `💬 ${getSetting("shop_name")}: ${text}`);
  return { ok: true };
});

route("GET", "/api/admin/categories", "admin", () =>
  all(`SELECT c.*, (SELECT COUNT(*) FROM categories s WHERE s.parent_id=c.id) sub_count,
        (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id) product_count
       FROM categories c ORDER BY c.parent_id IS NOT NULL, c.id`));

function categoryInput(b, selfId) {
  const name = str(b.name, 1, 80, "Kategoriya nomi");
  let parent_id = null;
  if (b.parent_id !== null && b.parent_id !== undefined && b.parent_id !== "") {
    parent_id = int(b.parent_id, 1, 1e9, "Asosiy kategoriya");
    const parent = get("SELECT * FROM categories WHERE id=?", parent_id);
    if (!parent) throw bad("Asosiy kategoriya topilmadi");
    if (parent.parent_id) throw bad("Faqat bitta darajali sub-kategoriya mumkin");
    if (selfId && (parent_id === selfId || get("SELECT 1 FROM categories WHERE parent_id=?", selfId)))
      throw bad("Bu kategoriyani sub-kategoriya qilib bo'lmaydi");
  }
  return { name, parent_id, image: validImage(b.image) };
}
route("POST", "/api/admin/categories", "admin", ({ body }) => {
  const c = categoryInput(body);
  const r = run("INSERT INTO categories(parent_id,name,image,created_at) VALUES(?,?,?,?)", c.parent_id, c.name, c.image, nowIso());
  return { id: Number(r.lastInsertRowid) };
});
route("PUT", "/api/admin/categories/:id", "admin", ({ params, body }) => {
  const id = Number(params.id);
  if (!get("SELECT 1 FROM categories WHERE id=?", id)) throw new HttpError(404, "Topilmadi");
  const c = categoryInput(body, id);
  run("UPDATE categories SET parent_id=?, name=?, image=? WHERE id=?", c.parent_id, c.name, c.image, id);
  return { ok: true };
});
route("DELETE", "/api/admin/categories/:id", "admin", ({ params }) => {
  const id = Number(params.id);
  if (get("SELECT 1 FROM categories WHERE parent_id=?", id)) throw bad("Avval sub-kategoriyalarni o'chiring yoki ko'chiring");
  if (get("SELECT 1 FROM products WHERE category_id=?", id)) throw bad("Bu kategoriyada mahsulotlar bor. Avval ularni boshqa kategoriyaga ko'chiring");
  run("DELETE FROM categories WHERE id=?", id);
  return { ok: true };
});

route("GET", "/api/admin/products", "admin", ({ url }) => {
  const q = (url.searchParams.get("q") || "").trim();
  const cat = Number(url.searchParams.get("category_id")) || 0;
  let sql = `SELECT p.*, c.name category_name FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE 1=1`;
  const p = [];
  if (q) { sql += " AND p.name LIKE ?"; p.push(`%${q}%`); }
  if (cat) { sql += " AND p.category_id=?"; p.push(cat); }
  return all(sql + " ORDER BY p.id DESC LIMIT 500", ...p);
});
function productInput(b) {
  const name = str(b.name, 1, 120, "Mahsulot nomi");
  const price = int(b.price, 0, 1e10, "Narx");
  const cost = int(b.cost ?? 0, 0, 1e10, "Tannarx");
  const stock = b.stock === null || b.stock === undefined || b.stock === "" ? null : int(b.stock, 0, 1e7, "Qoldiq");
  let category_id = null;
  if (b.category_id !== null && b.category_id !== undefined && b.category_id !== "") {
    category_id = int(b.category_id, 1, 1e9, "Kategoriya");
    if (!get("SELECT 1 FROM categories WHERE id=?", category_id)) throw bad("Kategoriya topilmadi");
  }
  const description = typeof b.description === "string" ? b.description.trim().slice(0, 2000) : "";
  return { name, price, cost, stock, category_id, description, image: validImage(b.image), active: b.active === false || b.active === 0 ? 0 : 1 };
}
route("POST", "/api/admin/products", "admin", ({ body }) => {
  const p = productInput(body);
  const r = run(
    "INSERT INTO products(category_id,name,description,price,cost,stock,image,active,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    p.category_id, p.name, p.description, p.price, p.cost, p.stock, p.image, p.active, nowIso());
  return { id: Number(r.lastInsertRowid) };
});
route("PUT", "/api/admin/products/:id", "admin", ({ params, body }) => {
  const id = Number(params.id);
  if (!get("SELECT 1 FROM products WHERE id=?", id)) throw new HttpError(404, "Topilmadi");
  const p = productInput(body);
  run("UPDATE products SET category_id=?,name=?,description=?,price=?,cost=?,stock=?,image=?,active=? WHERE id=?",
    p.category_id, p.name, p.description, p.price, p.cost, p.stock, p.image, p.active, id);
  return { ok: true };
});
route("DELETE", "/api/admin/products/:id", "admin", ({ params }) => {
  const id = Number(params.id);
  if (get("SELECT 1 FROM order_items WHERE product_id=?", id)) {
    run("UPDATE products SET active=0 WHERE id=?", id);
    return { ok: true, hidden: true }; // buyurtmalar tarixi buzilmasligi uchun faqat yashiriladi
  }
  run("DELETE FROM products WHERE id=?", id);
  return { ok: true };
});

route("GET", "/api/admin/settings", "admin", () => ({
  ...publicSettings(),
  shop_url: CFG.webappUrl ? CFG.webappUrl + "/shop/" : SPLIT ? `http://localhost:${CFG.port}/shop/` : "/shop/",
}));
route("PUT", "/api/admin/settings", "admin", ({ body }) => {
  const v = {
    shop_name: str(body.shop_name, 1, 60, "Do'kon nomi"),
    shop_address: String(body.shop_address ?? "").trim().slice(0, 200),
    shop_phone: String(body.shop_phone ?? "").trim().slice(0, 30),
    delivery_fee: int(body.delivery_fee ?? 0, 0, 1e9, "Yetkazib berish narxi"),
    free_delivery_from: int(body.free_delivery_from ?? 0, 0, 1e10, "Bepul yetkazib berish summasi"),
    welcome_text: str(body.welcome_text ?? DEFAULTS.welcome_text, 1, 500, "Salomlashish matni"),
  };
  for (const [k, val] of Object.entries(v)) setSetting(k, val);
  return { ok: true };
});
route("POST", "/api/admin/password", "admin", ({ body }) => {
  if (typeof body.current !== "string" || !checkPass(body.current, getSetting("admin_pass"))) throw bad("Joriy parol noto'g'ri");
  const next = str(body.next, 6, 100, "Yangi parol");
  setSetting("admin_pass", hashPass(next));
  return { token: makeToken() };
});

const IMG_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
route("POST", "/api/admin/upload", "admin", ({ rawBody, req }) => {
  const ext = IMG_EXT[String(req.headers["content-type"] || "").split(";")[0].trim()];
  if (!ext) throw bad("Faqat JPG, PNG, WEBP yoki GIF rasm yuklash mumkin");
  if (!rawBody.length) throw bad("Fayl bo'sh");
  const name = crypto.randomBytes(12).toString("hex") + "." + ext;
  fs.writeFileSync(path.join(UPLOADS, name), rawBody);
  return { url: "/uploads/" + name };
}, true); // oxirgi argument (true) - xom (raw) tana

/* -------------------------------------------------------------- http server */
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, "Hajm juda katta"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function send(res, status, data, headers = {}) {
  const body = typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": typeof data === "string" || Buffer.isBuffer(data) ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}
/* Sahifalar (public/) shu faylning ichiga joylangan: bitta fayl yetarli */
const EMBED = {"admin/admin.css": "OnJvb3R7CiAgLS1iZzojZjVmNmY4OyAtLWNhcmQ6I2ZmZjsgLS1pbms6IzE4MjAzYTsgLS1tdXRlZDojN2E4Mjk2OyAtLWxpbmU6I2U2ZTllZjsKICAtLWJyYW5kOiMxZjVhNGY7IC0tYnJhbmQtc29mdDojZDRlNWUxOyAtLWdyZWVuOiM2Y2MxN2Y7IC0tZ3JlZW4tc29mdDojZWFmNmVkOwogIC0tYmx1ZTojNGQ4NmQ4OyAtLW9yYW5nZTojZTlhNjNiOyAtLXJlZDojZTUzODRmOyAtLXJlZC1zb2Z0OiNmZGVjZWY7IC0tcHVycGxlOiM4YTU4Yzk7CiAgLS1yYWRpdXM6MTRweDsKfQoqe2JveC1zaXppbmc6Ym9yZGVyLWJveDstd2Via2l0LXRhcC1oaWdobGlnaHQtY29sb3I6dHJhbnNwYXJlbnR9Cmh0bWwsYm9keXttYXJnaW46MDtiYWNrZ3JvdW5kOnZhcigtLWJnKTtjb2xvcjp2YXIoLS1pbmspO2ZvbnQ6MTVweC8xLjQgLWFwcGxlLXN5c3RlbSxCbGlua01hY1N5c3RlbUZvbnQsIlNlZ29lIFVJIixSb2JvdG8sSGVsdmV0aWNhLEFyaWFsLHNhbnMtc2VyaWZ9CmJ1dHRvbixpbnB1dCxzZWxlY3QsdGV4dGFyZWF7Zm9udDppbmhlcml0O2NvbG9yOmluaGVyaXR9CmJ1dHRvbntjdXJzb3I6cG9pbnRlcn0KYXtjb2xvcjp2YXIoLS1icmFuZCl9Ci5oaWRkZW57ZGlzcGxheTpub25lIWltcG9ydGFudH0KCi8qIGhlYWRlciAqLwoudG9wYmFye3Bvc2l0aW9uOnN0aWNreTt0b3A6MDt6LWluZGV4OjIwO2JhY2tncm91bmQ6I2ZmZjtib3JkZXItYm90dG9tOjFweCBzb2xpZCB2YXIoLS1saW5lKTtwYWRkaW5nOjEwcHggMTRweDtkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2dhcDoxMHB4fQoubG9nb3tkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2dhcDo4cHg7Zm9udC13ZWlnaHQ6ODAwO2ZvbnQtc2l6ZToyMHB4O2NvbG9yOnZhcigtLWJyYW5kKTtsZXR0ZXItc3BhY2luZzotLjVweDttaW4td2lkdGg6MH0KLmxvZ28gc3Zne2ZsZXg6bm9uZX0KLmxvZ28gc3BhbntvdmVyZmxvdzpoaWRkZW47dGV4dC1vdmVyZmxvdzplbGxpcHNpczt3aGl0ZS1zcGFjZTpub3dyYXA7bWF4LXdpZHRoOjQ0dnd9Ci50b3BiYXIgLnNwe2ZsZXg6MX0KLnBpbGx7ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6OHB4O2JhY2tncm91bmQ6I2Y0ZjVmNztib3JkZXItcmFkaXVzOjMwcHg7cGFkZGluZzo2cHggMTJweCA2cHggNnB4O2ZvbnQtc2l6ZToxMnB4O2NvbG9yOnZhcigtLW11dGVkKTtsaW5lLWhlaWdodDoxLjE1fQoucGlsbCBie2Rpc3BsYXk6YmxvY2s7Zm9udC1zaXplOjE0cHg7Y29sb3I6dmFyKC0taW5rKX0KLnBpbGwgLmlje3dpZHRoOjMwcHg7aGVpZ2h0OjMwcHg7Ym9yZGVyLXJhZGl1czo1MCU7YmFja2dyb3VuZDp2YXIoLS1icmFuZC1zb2Z0KTtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO2NvbG9yOnZhcigtLWJyYW5kKX0KLnJvdW5ke3Bvc2l0aW9uOnJlbGF0aXZlO3dpZHRoOjM4cHg7aGVpZ2h0OjM4cHg7Ym9yZGVyLXJhZGl1czo1MCU7YmFja2dyb3VuZDp2YXIoLS1icmFuZC1zb2Z0KTtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO2JvcmRlcjowO2NvbG9yOnZhcigtLWJyYW5kKX0KLnJvdW5kIC5kb3R7cG9zaXRpb246YWJzb2x1dGU7dG9wOjdweDtyaWdodDo4cHg7d2lkdGg6OXB4O2hlaWdodDo5cHg7Ym9yZGVyLXJhZGl1czo1MCU7YmFja2dyb3VuZDp2YXIoLS1yZWQpO2JvcmRlcjoycHggc29saWQgI2ZmZn0KCm1haW57bWF4LXdpZHRoOjc2MHB4O21hcmdpbjowIGF1dG87cGFkZGluZzoxMnB4IDEycHggMTIwcHh9Ci5jYXJke2JhY2tncm91bmQ6dmFyKC0tY2FyZCk7Ym9yZGVyLXJhZGl1czp2YXIoLS1yYWRpdXMpO3BhZGRpbmc6MTRweDttYXJnaW4tYm90dG9tOjEycHg7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKX0KaDF7Zm9udC1zaXplOjE5cHg7bWFyZ2luOjZweCAycHggMTJweH0KLnJvd3tkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2dhcDoxMHB4fQouYmV0d2VlbntqdXN0aWZ5LWNvbnRlbnQ6c3BhY2UtYmV0d2Vlbn0KLm11dGVke2NvbG9yOnZhcigtLW11dGVkKX0KLnNtYWxse2ZvbnQtc2l6ZToxM3B4fQoKLyogYm90dG9tIG5hdiAqLwoubmF2e3Bvc2l0aW9uOmZpeGVkO2xlZnQ6NTAlO3RyYW5zZm9ybTp0cmFuc2xhdGVYKC01MCUpO2JvdHRvbTptYXgoMTRweCxlbnYoc2FmZS1hcmVhLWluc2V0LWJvdHRvbSkpO3dpZHRoOm1pbig1NjBweCxjYWxjKDEwMCUgLSAyNHB4KSk7YmFja2dyb3VuZDojZmZmO2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czozMHB4O2JveC1zaGFkb3c6MCA2cHggMjRweCByZ2JhKDIwLDMwLDYwLC4xMik7ZGlzcGxheTpmbGV4O3BhZGRpbmc6NnB4O3otaW5kZXg6MzB9Ci5uYXYgYXtmbGV4OjE7dGV4dC1kZWNvcmF0aW9uOm5vbmU7Y29sb3I6dmFyKC0tbXV0ZWQpO2Rpc3BsYXk6ZmxleDtmbGV4LWRpcmVjdGlvbjpjb2x1bW47YWxpZ24taXRlbXM6Y2VudGVyO2dhcDoycHg7cGFkZGluZzo3cHggMnB4O2JvcmRlci1yYWRpdXM6MjRweDtmb250LXNpemU6MTFweDtwb3NpdGlvbjpyZWxhdGl2ZTttaW4td2lkdGg6MH0KLm5hdiBhIHNwYW4udHttYXgtd2lkdGg6MTAwJTtvdmVyZmxvdzpoaWRkZW47dGV4dC1vdmVyZmxvdzplbGxpcHNpczt3aGl0ZS1zcGFjZTpub3dyYXB9Ci5uYXYgYS5vbntiYWNrZ3JvdW5kOnZhcigtLWJyYW5kLXNvZnQpO2NvbG9yOnZhcigtLWJyYW5kKTtmb250LXdlaWdodDo3MDB9Ci5iYWRnZXtwb3NpdGlvbjphYnNvbHV0ZTt0b3A6MnB4O3JpZ2h0OmNhbGMoNTAlIC0gMjJweCk7bWluLXdpZHRoOjE4cHg7aGVpZ2h0OjE4cHg7Ym9yZGVyLXJhZGl1czo5cHg7YmFja2dyb3VuZDp2YXIoLS1ncmVlbik7Y29sb3I6I2ZmZjtmb250LXNpemU6MTFweDtmb250LXdlaWdodDo3MDA7ZGlzcGxheTpncmlkO3BsYWNlLWl0ZW1zOmNlbnRlcjtwYWRkaW5nOjAgNHB4fQouYmFkZ2UucmVke2JhY2tncm91bmQ6dmFyKC0tcmVkKX0KCi8qIHRhYnMgKi8KLnRhYnN7ZGlzcGxheTpmbGV4O2dhcDo0cHg7b3ZlcmZsb3cteDphdXRvO2JvcmRlci1ib3R0b206MXB4IHNvbGlkIHZhcigtLWxpbmUpO21hcmdpbjowIC0xNHB4IDEycHg7cGFkZGluZzowIDE0cHg7c2Nyb2xsYmFyLXdpZHRoOm5vbmV9Ci50YWJzOjotd2Via2l0LXNjcm9sbGJhcntkaXNwbGF5Om5vbmV9Ci50YWJ7Ym9yZGVyOjA7YmFja2dyb3VuZDpub25lO3BhZGRpbmc6MTBweCAxMnB4O2NvbG9yOnZhcigtLW11dGVkKTtmb250LXdlaWdodDo1MDA7d2hpdGUtc3BhY2U6bm93cmFwO2JvcmRlci1ib3R0b206M3B4IHNvbGlkIHRyYW5zcGFyZW50O2Rpc3BsYXk6ZmxleDtnYXA6NnB4O2FsaWduLWl0ZW1zOmNlbnRlcn0KLnRhYi5vbntjb2xvcjp2YXIoLS1icmFuZCk7Ym9yZGVyLWNvbG9yOnZhcigtLWJyYW5kKTtmb250LXdlaWdodDo3MDB9Ci50YWIgLm57YmFja2dyb3VuZDp2YXIoLS1ncmVlbik7Y29sb3I6I2ZmZjtib3JkZXItcmFkaXVzOjExcHg7bWluLXdpZHRoOjIycHg7aGVpZ2h0OjIycHg7Zm9udC1zaXplOjEycHg7ZGlzcGxheTpncmlkO3BsYWNlLWl0ZW1zOmNlbnRlcjtwYWRkaW5nOjAgNnB4fQoKLyogY29udHJvbHMgKi8KLnNlYXJjaHtkaXNwbGF5OmZsZXg7Z2FwOjhweDttYXJnaW4tYm90dG9tOjEwcHh9Ci5pbnB1dCwuc2VsZWN0LC50ZXh0YXJlYXt3aWR0aDoxMDAlO2JvcmRlcjoxcHggc29saWQgI2Q5ZGRlNjtib3JkZXItcmFkaXVzOjEwcHg7YmFja2dyb3VuZDojZmZmO3BhZGRpbmc6MTFweCAxMnB4O291dGxpbmU6bm9uZX0KLmlucHV0OmZvY3VzLC5zZWxlY3Q6Zm9jdXMsLnRleHRhcmVhOmZvY3Vze2JvcmRlci1jb2xvcjp2YXIoLS1icmFuZCk7Ym94LXNoYWRvdzowIDAgMCAzcHggcmdiYSgzMSw5MCw3OSwuMTIpfQoudGV4dGFyZWF7bWluLWhlaWdodDo4NHB4O3Jlc2l6ZTp2ZXJ0aWNhbH0KbGFiZWwuZntkaXNwbGF5OmJsb2NrO21hcmdpbi1ib3R0b206MTJweDtmb250LXNpemU6MTNweDtjb2xvcjp2YXIoLS1tdXRlZCl9CmxhYmVsLmY+LmlucHV0LGxhYmVsLmY+LnNlbGVjdCxsYWJlbC5mPi50ZXh0YXJlYXttYXJnaW4tdG9wOjVweDtjb2xvcjp2YXIoLS1pbmspfQouYnRue2JvcmRlcjowO2JvcmRlci1yYWRpdXM6MTBweDtwYWRkaW5nOjExcHggMTZweDtmb250LXdlaWdodDo2MDA7YmFja2dyb3VuZDp2YXIoLS1icmFuZCk7Y29sb3I6I2ZmZjtkaXNwbGF5OmlubGluZS1mbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyO2dhcDo2cHg7d2hpdGUtc3BhY2U6bm93cmFwfQouYnRuOmRpc2FibGVke29wYWNpdHk6LjU1O2N1cnNvcjpkZWZhdWx0fQouYnRuLmdyZWVue2JhY2tncm91bmQ6dmFyKC0tZ3JlZW4pfQouYnRuLnJlZHtiYWNrZ3JvdW5kOnZhcigtLXJlZCl9Ci5idG4uZ2hvc3R7YmFja2dyb3VuZDojZWVmMGY0O2NvbG9yOnZhcigtLWluayl9Ci5idG4uc217cGFkZGluZzo4cHggMTRweDtmb250LXNpemU6MTRweH0KLmJ0bi5ibG9ja3t3aWR0aDoxMDAlfQouY2hpcHtkaXNwbGF5OmlubGluZS1ibG9jaztmb250LXNpemU6MTNweDtib3JkZXItcmFkaXVzOjZweDtwYWRkaW5nOjNweCA5cHg7YmFja2dyb3VuZDp2YXIoLS1ncmVlbi1zb2Z0KTtjb2xvcjojNGFhODYyfQouY2hpcC5uZXd7YmFja2dyb3VuZDp2YXIoLS1ncmVlbi1zb2Z0KTtjb2xvcjojNGFhODYyfQouY2hpcC5wcm9jZXNzaW5ne2JhY2tncm91bmQ6I2ZmZjRlMTtjb2xvcjojYzk4YTFjfQouY2hpcC5yZWFkeXtiYWNrZ3JvdW5kOiNlNmYwZmY7Y29sb3I6IzNkNzNjNH0KLmNoaXAuZG9uZXtiYWNrZ3JvdW5kOiNlOGY2ZWU7Y29sb3I6IzJmOGY1NX0KLmNoaXAuY2FuY2VsbGVke2JhY2tncm91bmQ6dmFyKC0tcmVkLXNvZnQpO2NvbG9yOnZhcigtLXJlZCl9CgovKiBsaXN0cyAqLwoubGlzdHttYXJnaW46MCAtMTRweH0KLml0ZW17ZGlzcGxheTpmbGV4O2dhcDoxMnB4O3BhZGRpbmc6MTJweCAxNHB4O2JvcmRlci10b3A6MXB4IHNvbGlkIHZhcigtLWxpbmUpO2FsaWduLWl0ZW1zOmNlbnRlcjtjdXJzb3I6cG9pbnRlcn0KLml0ZW06Zmlyc3QtY2hpbGR7Ym9yZGVyLXRvcDowfQouaXRlbSAuZ3Jvd3tmbGV4OjE7bWluLXdpZHRoOjB9Ci5pdGVtIC5uYW1le2ZvbnQtd2VpZ2h0OjYwMDtvdmVyZmxvdzpoaWRkZW47dGV4dC1vdmVyZmxvdzplbGxpcHNpczt3aGl0ZS1zcGFjZTpub3dyYXB9Ci5pdGVtIC5wcmljZXtmb250LXdlaWdodDo3MDA7d2hpdGUtc3BhY2U6bm93cmFwfQouaXRlbSAucHJpY2Ugc21hbGx7Zm9udC13ZWlnaHQ6NDAwO2NvbG9yOnZhcigtLW11dGVkKTtmb250LXNpemU6MTFweH0KLmF2YXRhcnt3aWR0aDo0NnB4O2hlaWdodDo0NnB4O2JvcmRlci1yYWRpdXM6NTAlO2JhY2tncm91bmQ6dmFyKC0tYnJhbmQtc29mdCk7Y29sb3I6dmFyKC0tYnJhbmQpO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7Zm9udC13ZWlnaHQ6NzAwO2ZvbnQtc2l6ZToxOHB4O2ZsZXg6bm9uZX0KLnRodW1ie3dpZHRoOjU2cHg7aGVpZ2h0OjU2cHg7Ym9yZGVyLXJhZGl1czoxMHB4O29iamVjdC1maXQ6Y292ZXI7YmFja2dyb3VuZDojZWVmMGY0O2ZsZXg6bm9uZTtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO2NvbG9yOnZhcigtLW11dGVkKX0KLmVkaXR7d2lkdGg6NDRweDtoZWlnaHQ6NDRweDtib3JkZXItcmFkaXVzOjEwcHg7Ym9yZGVyOjA7YmFja2dyb3VuZDp2YXIoLS1ncmVlbi1zb2Z0KTtjb2xvcjojNGFhODYyO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7ZmxleDpub25lfQouaXRlbS5vZmZ7YmFja2dyb3VuZDp2YXIoLS1yZWQtc29mdCl9Ci5lbXB0eXtwYWRkaW5nOjM2cHggMTBweDt0ZXh0LWFsaWduOmNlbnRlcjtjb2xvcjp2YXIoLS1tdXRlZCl9CgovKiBkYXNoYm9hcmQgKi8KLnBlcmlvZHtkaXNwbGF5OmZsZXg7Z2FwOjZweDtvdmVyZmxvdy14OmF1dG87bWFyZ2luLXRvcDoxMHB4O3Njcm9sbGJhci13aWR0aDpub25lfQoucGVyaW9kIGJ1dHRvbntib3JkZXI6MDtiYWNrZ3JvdW5kOm5vbmU7cGFkZGluZzo5cHggMTRweDtib3JkZXItcmFkaXVzOjIwcHg7d2hpdGUtc3BhY2U6bm93cmFwfQoucGVyaW9kIGJ1dHRvbi5vbntiYWNrZ3JvdW5kOnZhcigtLWJyYW5kKTtjb2xvcjojZmZmO2ZvbnQtd2VpZ2h0OjYwMH0KLnN0YXR7Ym9yZGVyLXRvcDo0cHggc29saWQgdmFyKC0tZ3JlZW4pO3Bvc2l0aW9uOnJlbGF0aXZlO3BhZGRpbmctdG9wOjEycHh9Ci5zdGF0Lm97Ym9yZGVyLWNvbG9yOnZhcigtLW9yYW5nZSl9Ci5zdGF0IGgze21hcmdpbjowO2ZvbnQtc2l6ZToxM3B4O2xldHRlci1zcGFjaW5nOi44cHg7Y29sb3I6IzRhNTA2OH0KLnN0YXQgLmJpZ3tmb250LXNpemU6MjhweDtmb250LXdlaWdodDo4MDA7bWFyZ2luOjRweCAwIDhweH0KLnN0YXQgLmJpZyBzbWFsbHtmb250LXNpemU6MTVweDtmb250LXdlaWdodDo1MDA7Y29sb3I6dmFyKC0tbXV0ZWQpfQouc3RhdCAuaWNve3Bvc2l0aW9uOmFic29sdXRlO3JpZ2h0OjE0cHg7dG9wOjE2cHg7d2lkdGg6NTRweDtoZWlnaHQ6NTRweDtib3JkZXItcmFkaXVzOjUwJTtiYWNrZ3JvdW5kOnZhcigtLWdyZWVuLXNvZnQpO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7Zm9udC1zaXplOjI2cHh9Ci5zdGF0Lm8gLmljb3tiYWNrZ3JvdW5kOiNmYmYzZTN9Ci5rdntkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2dhcDo4cHg7cGFkZGluZzo1cHggMH0KLmt2IGl7d2lkdGg6MTBweDtoZWlnaHQ6MTBweDtib3JkZXItcmFkaXVzOjUwJTtmbGV4Om5vbmV9Ci5rdiBzcGFue2ZsZXg6MX0KLmt2IGJ7Zm9udC13ZWlnaHQ6NjAwfQouYmFyc3tkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6ZmxleC1lbmQ7Z2FwOjVweDtoZWlnaHQ6MTEwcHg7bWFyZ2luLXRvcDo4cHh9Ci5iYXJzIGRpdntmbGV4OjE7YmFja2dyb3VuZDp2YXIoLS1ncmVlbik7Ym9yZGVyLXJhZGl1czo0cHggNHB4IDAgMDttaW4taGVpZ2h0OjNweDtwb3NpdGlvbjpyZWxhdGl2ZX0KLmJhcnMtbHtkaXNwbGF5OmZsZXg7Z2FwOjVweDtmb250LXNpemU6MTBweDtjb2xvcjp2YXIoLS1tdXRlZCk7bWFyZ2luLXRvcDo0cHh9Ci5iYXJzLWwgc3BhbntmbGV4OjE7dGV4dC1hbGlnbjpjZW50ZXI7b3ZlcmZsb3c6aGlkZGVufQoKLyogY2hhdCAqLwouY2hhdHtkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2hlaWdodDpjYWxjKDEwMGR2aCAtIDY0cHgpfQouY2hhdC1oZWFke2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7Z2FwOjEwcHg7YmFja2dyb3VuZDojZmZmO3BhZGRpbmc6MTBweCAxMnB4O2JvcmRlci1ib3R0b206MXB4IHNvbGlkIHZhcigtLWxpbmUpfQouYmFja3tib3JkZXI6MDtiYWNrZ3JvdW5kOiNlZWYwZjQ7d2lkdGg6MzhweDtoZWlnaHQ6MzhweDtib3JkZXItcmFkaXVzOjUwJTtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyfQoubXNnc3tmbGV4OjE7b3ZlcmZsb3cteTphdXRvO3BhZGRpbmc6MTRweCAxMnB4O2Rpc3BsYXk6ZmxleDtmbGV4LWRpcmVjdGlvbjpjb2x1bW47Z2FwOjhweDtiYWNrZ3JvdW5kOiNlZWYxZjd9Ci5tc2d7bWF4LXdpZHRoOjgwJTtwYWRkaW5nOjlweCAxMnB4O2JvcmRlci1yYWRpdXM6MTZweDtiYWNrZ3JvdW5kOiNmZmY7YWxpZ24tc2VsZjpmbGV4LXN0YXJ0O3doaXRlLXNwYWNlOnByZS13cmFwO3dvcmQtYnJlYWs6YnJlYWstd29yZH0KLm1zZy5hZG1pbnthbGlnbi1zZWxmOmZsZXgtZW5kO2JhY2tncm91bmQ6IzZiNWNlMDtjb2xvcjojZmZmfQoubXNnIHRpbWV7ZGlzcGxheTpibG9jaztmb250LXNpemU6MTFweDtvcGFjaXR5Oi42O21hcmdpbi10b3A6M3B4fQoubXNnIC5idG57bWFyZ2luLXRvcDo4cHg7d2lkdGg6MTAwJX0KLmNvbXBvc2Vye2Rpc3BsYXk6ZmxleDtnYXA6OHB4O3BhZGRpbmc6MTBweCAxMnB4IGNhbGMoMTBweCArIGVudihzYWZlLWFyZWEtaW5zZXQtYm90dG9tKSk7YmFja2dyb3VuZDojZmZmO2JvcmRlci10b3A6MXB4IHNvbGlkIHZhcigtLWxpbmUpO21hcmdpbi1ib3R0b206ODRweH0KLmNvbXBvc2VyIC5pbnB1dHtib3JkZXItcmFkaXVzOjIycHh9Ci5zZW5ke3dpZHRoOjQ0cHg7aGVpZ2h0OjQ0cHg7Ym9yZGVyLXJhZGl1czo1MCU7Ym9yZGVyOjA7YmFja2dyb3VuZDp2YXIoLS1icmFuZCk7Y29sb3I6I2ZmZjtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO2ZsZXg6bm9uZX0KCi8qIHNoZWV0ICovCi5vdmVybGF5e3Bvc2l0aW9uOmZpeGVkO2luc2V0OjA7YmFja2dyb3VuZDpyZ2JhKDE1LDIwLDQwLC40NSk7ei1pbmRleDo1MDtkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6ZmxleC1lbmQ7anVzdGlmeS1jb250ZW50OmNlbnRlcn0KLnNoZWV0e2JhY2tncm91bmQ6I2ZmZjt3aWR0aDoxMDAlO21heC13aWR0aDo1NjBweDtib3JkZXItcmFkaXVzOjIwcHggMjBweCAwIDA7bWF4LWhlaWdodDo5MmR2aDtvdmVyZmxvdy15OmF1dG87cGFkZGluZzoxOHB4IDE2cHggY2FsYygxOHB4ICsgZW52KHNhZmUtYXJlYS1pbnNldC1ib3R0b20pKTthbmltYXRpb246dXAgLjE4cyBlYXNlLW91dH0KQGtleWZyYW1lcyB1cHtmcm9te3RyYW5zZm9ybTp0cmFuc2xhdGVZKDMwcHgpO29wYWNpdHk6MH10b3t0cmFuc2Zvcm06bm9uZTtvcGFjaXR5OjF9fQouc2hlZXQgaDJ7bWFyZ2luOjAgMCAxNHB4O2ZvbnQtc2l6ZToxOHB4fQouc2hlZXQgLnh7ZmxvYXQ6cmlnaHQ7Ym9yZGVyOjA7YmFja2dyb3VuZDojZWVmMGY0O2JvcmRlci1yYWRpdXM6NTAlO3dpZHRoOjM0cHg7aGVpZ2h0OjM0cHh9Ci5rdmx7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2dhcDoxMnB4O3BhZGRpbmc6N3B4IDA7Ym9yZGVyLWJvdHRvbToxcHggZGFzaGVkIHZhcigtLWxpbmUpfQoua3ZsOmxhc3QtY2hpbGR7Ym9yZGVyOjB9Ci5rdmwgc3BhbjpmaXJzdC1jaGlsZHtjb2xvcjp2YXIoLS1tdXRlZCl9Ci5rdmwgc3BhbjpsYXN0LWNoaWxke3RleHQtYWxpZ246cmlnaHQ7Zm9udC13ZWlnaHQ6NTAwfQouaW1ncGlja3tkaXNwbGF5OmZsZXg7Z2FwOjEycHg7YWxpZ24taXRlbXM6Y2VudGVyO21hcmdpbi1ib3R0b206MTJweH0KLmltZ3BpY2sgaW1nLC5pbWdwaWNrIC5waHt3aWR0aDo3NnB4O2hlaWdodDo3NnB4O2JvcmRlci1yYWRpdXM6MTJweDtvYmplY3QtZml0OmNvdmVyO2JhY2tncm91bmQ6I2VlZjBmNDtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO2NvbG9yOnZhcigtLW11dGVkKTtmb250LXNpemU6MTJweH0KLnN3e2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7Z2FwOjEwcHg7bWFyZ2luLWJvdHRvbToxMnB4fQouc3cgaW5wdXR7d2lkdGg6MjBweDtoZWlnaHQ6MjBweDthY2NlbnQtY29sb3I6dmFyKC0tYnJhbmQpfQoKLyogbG9naW4gKi8KLmxvZ2lue21pbi1oZWlnaHQ6MTAwZHZoO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7cGFkZGluZzoyMHB4fQoubG9naW4gLmNhcmR7d2lkdGg6MTAwJTttYXgtd2lkdGg6MzgwcHg7cGFkZGluZzoyNnB4IDIycHh9Ci5sb2dpbiAubG9nb3tqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyO2ZvbnQtc2l6ZToyOHB4O21hcmdpbi1ib3R0b206MThweH0KLmVycntjb2xvcjp2YXIoLS1yZWQpO2ZvbnQtc2l6ZToxM3B4O21pbi1oZWlnaHQ6MThweDttYXJnaW46NnB4IDB9CgoudG9hc3R7cG9zaXRpb246Zml4ZWQ7bGVmdDo1MCU7dHJhbnNmb3JtOnRyYW5zbGF0ZVgoLTUwJSk7dG9wOjE2cHg7YmFja2dyb3VuZDojMTgyMDNhO2NvbG9yOiNmZmY7cGFkZGluZzoxMXB4IDE2cHg7Ym9yZGVyLXJhZGl1czoxMnB4O3otaW5kZXg6MTAwO21heC13aWR0aDo5MHZ3O2JveC1zaGFkb3c6MCA4cHggMjRweCByZ2JhKDAsMCwwLC4yNSl9Ci50b2FzdC5lcnJ7YmFja2dyb3VuZDp2YXIoLS1yZWQpfQoudG9hc3Qub2t7YmFja2dyb3VuZDojMmY4ZjU1fQoKQG1lZGlhIChtaW4td2lkdGg6OTAwcHgpewogIG1haW57cGFkZGluZy10b3A6MjBweH0KfQo=", "admin/index.html": "PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9InV6Ij4KPGhlYWQ+CjxtZXRhIGNoYXJzZXQ9InV0Zi04Ij4KPG1ldGEgbmFtZT0idmlld3BvcnQiIGNvbnRlbnQ9IndpZHRoPWRldmljZS13aWR0aCwgaW5pdGlhbC1zY2FsZT0xLCB2aWV3cG9ydC1maXQ9Y292ZXIiPgo8bWV0YSBuYW1lPSJ0aGVtZS1jb2xvciIgY29udGVudD0iI2ZmZmZmZiI+Cjx0aXRsZT5BZG1pbiBwYW5lbDwvdGl0bGU+CjxsaW5rIHJlbD0ic3R5bGVzaGVldCIgaHJlZj0iYWRtaW4uY3NzIj4KPC9oZWFkPgo8Ym9keT4KPGRpdiBpZD0iYXBwIj48L2Rpdj4KPGRpdiBpZD0idG9hc3QiIGNsYXNzPSJ0b2FzdCIgaGlkZGVuPjwvZGl2Pgo8ZGl2IGlkPSJzaGVldC1yb290Ij48L2Rpdj4KPHNjcmlwdCBzcmM9ImFkbWluLmpzIj48L3NjcmlwdD4KPC9ib2R5Pgo8L2h0bWw+Cg==", "admin/admin.js": "InVzZSBzdHJpY3QiOwovKiA9PT09PT09PT09PT0geW9yZGFtY2hpIGZ1bmtzaXlhbGFyID09PT09PT09PT09PSAqLwpjb25zdCAkID0gKHMsIHIgPSBkb2N1bWVudCkgPT4gci5xdWVyeVNlbGVjdG9yKHMpOwpjb25zdCAkJCA9IChzLCByID0gZG9jdW1lbnQpID0+IFsuLi5yLnF1ZXJ5U2VsZWN0b3JBbGwocyldOwpjb25zdCBoID0gKHMpID0+IFN0cmluZyhzID8/ICIiKS5yZXBsYWNlKC9bJjw+IiddL2csIChjKSA9PiAoeyAiJiI6ICImYW1wOyIsICI8IjogIiZsdDsiLCAiPiI6ICImZ3Q7IiwgJyInOiAiJnF1b3Q7IiwgIiciOiAiJiMzOTsiIH1bY10pKTsKY29uc3QgbW9uZXkgPSAobikgPT4gTnVtYmVyKG4gfHwgMCkudG9Mb2NhbGVTdHJpbmcoImVuLVVTIikucmVwbGFjZSgvLC9nLCAiICIpOwpjb25zdCBwMiA9IChuKSA9PiBTdHJpbmcobikucGFkU3RhcnQoMiwgIjAiKTsKY29uc3QgdHogPSAoaXNvKSA9PiBuZXcgRGF0ZShuZXcgRGF0ZShpc28pLmdldFRpbWUoKSArIDUgKiAzNjAwZTMpOwpjb25zdCBoaG1tID0gKGlzbykgPT4geyBjb25zdCBkID0gdHooaXNvKTsgcmV0dXJuIGAke3AyKGQuZ2V0VVRDSG91cnMoKSl9OiR7cDIoZC5nZXRVVENNaW51dGVzKCkpfWA7IH07CmNvbnN0IGRteSA9IChpc28sIHNlcCA9ICIuIikgPT4geyBjb25zdCBkID0gdHooaXNvKTsgcmV0dXJuIGAke3AyKGQuZ2V0VVRDRGF0ZSgpKX0ke3NlcH0ke3AyKGQuZ2V0VVRDTW9udGgoKSArIDEpfSR7c2VwfSR7ZC5nZXRVVENGdWxsWWVhcigpfWA7IH07CmNvbnN0IGZ1bGxEdCA9IChpc28pID0+IGAke2RteShpc28pfTsgJHtoaG1tKGlzbyl9YDsKY29uc3QgaXNUb2RheSA9IChpc28pID0+IGRteShpc28pID09PSBkbXkobmV3IERhdGUoKS50b0lTT1N0cmluZygpKTsKY29uc3Qgc2hvcnREdCA9IChpc28pID0+IChpc1RvZGF5KGlzbykgPyBoaG1tKGlzbykgOiBgJHtkbXkoaXNvKS5zbGljZSgwLCA1KX0gJHtoaG1tKGlzbyl9YCk7Cgpjb25zdCBTVCA9IHsgbmV3OiAiWWFuZ2kiLCBwcm9jZXNzaW5nOiAiSmFyYXlvbmRhIiwgcmVhZHk6ICJUYXl5b3IiLCBkb25lOiAiWWV0a2F6aWxkaSIsIGNhbmNlbGxlZDogIkJla29yIHFpbGluZGkiIH07CmNvbnN0IE5FWFQgPSB7IG5ldzogWyJwcm9jZXNzaW5nIiwgIlFhYnVsIHFpbGlzaCJdLCBwcm9jZXNzaW5nOiBbInJlYWR5IiwgIlRheXlvciJdLCByZWFkeTogWyJkb25lIiwgIllldGthemlsZGkiXSB9Owpjb25zdCBERUxJViA9IHsgZGVsaXZlcnk6ICJZZXRrYXppYiBiZXJpc2giLCBwaWNrdXA6ICJPbGliIGtldGlzaCIgfTsKCmNvbnN0IElDID0gewogIGRhc2g6ICc8c3ZnIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIxLjgiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxyZWN0IHg9IjMuNSIgeT0iMy41IiB3aWR0aD0iNyIgaGVpZ2h0PSI3IiByeD0iMS41Ii8+PHJlY3QgeD0iMTMuNSIgeT0iMy41IiB3aWR0aD0iNyIgaGVpZ2h0PSI3IiByeD0iMS41Ii8+PHJlY3QgeD0iMy41IiB5PSIxMy41IiB3aWR0aD0iNyIgaGVpZ2h0PSI3IiByeD0iMS41Ii8+PHJlY3QgeD0iMTMuNSIgeT0iMTMuNSIgd2lkdGg9IjciIGhlaWdodD0iNyIgcng9IjEuNSIvPjwvc3ZnPicsCiAgb3JkZXJzOiAnPHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJjdXJyZW50Q29sb3IiIHN0cm9rZS13aWR0aD0iMS44IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxwYXRoIGQ9Ik02IDNoMTJhMSAxIDAgMCAxIDEgMXYxN2wtMy0yLTMgMi0zLTItMyAyVjRhMSAxIDAgMCAxIDEtMXoiLz48cGF0aCBkPSJNOSA4aDZNOSAxMmg2Ii8+PC9zdmc+JywKICBjaGF0OiAnPHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJjdXJyZW50Q29sb3IiIHN0cm9rZS13aWR0aD0iMS44IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxwYXRoIGQ9Ik0yMSAxMmE4IDggMCAwIDEtMTEuNiA3LjFMNCAyMC41bDEuNS00LjdBOCA4IDAgMSAxIDIxIDEyeiIvPjxwYXRoIGQ9Ik04LjUgMTJoLjAxTTEyIDEyaC4wMU0xNS41IDEyaC4wMSIgc3Ryb2tlLXdpZHRoPSIyLjQiLz48L3N2Zz4nLAogIGJveDogJzxzdmcgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiB2aWV3Qm94PSIwIDAgMjQgMjQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iY3VycmVudENvbG9yIiBzdHJva2Utd2lkdGg9IjEuOCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNMy41IDcuNSAxMiAzbDguNSA0LjV2OUwxMiAyMWwtOC41LTQuNXoiLz48cGF0aCBkPSJNMy41IDcuNSAxMiAxMmw4LjUtNC41TTEyIDEydjkiLz48L3N2Zz4nLAogIG1lbnU6ICc8c3ZnIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtbGluZWNhcD0icm91bmQiPjxwYXRoIGQ9Ik00IDdoMTZNNCAxMmgxNk00IDE3aDE2Ii8+PC9zdmc+JywKICBiZWxsOiAnPHN2ZyB3aWR0aD0iMjAiIGhlaWdodD0iMjAiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iY3VycmVudENvbG9yIj48cGF0aCBkPSJNMTIgMjJhMi40IDIuNCAwIDAgMCAyLjQtMi40SDkuNkEyLjQgMi40IDAgMCAwIDEyIDIyem03LTYuNFYxMWE3IDcgMCAwIDAtNS02LjdWMy41YTIgMiAwIDEgMC00IDB2LjhBNyA3IDAgMCAwIDUgMTF2NC42bC0yIDJWMTloMTh2LTEuNHoiLz48L3N2Zz4nLAogIGVkaXQ6ICc8c3ZnIHdpZHRoPSIyMiIgaGVpZ2h0PSIyMiIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIxLjgiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTE2LjUgMy41IDIwLjUgNy41IDggMjBINHYtNHoiLz48L3N2Zz4nLAogIHNlbmQ6ICc8c3ZnIHdpZHRoPSIyMiIgaGVpZ2h0PSIyMiIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJjdXJyZW50Q29sb3IiPjxwYXRoIGQ9Ik0zIDIwLjUgMjEgMTIgMyAzLjVsLjAxIDYuNUwxNSAxMiAzIDE0eiIvPjwvc3ZnPicsCiAgYmFjazogJzxzdmcgd2lkdGg9IjIwIiBoZWlnaHQ9IjIwIiB2aWV3Qm94PSIwIDAgMjQgMjQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iY3VycmVudENvbG9yIiBzdHJva2Utd2lkdGg9IjIuMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJtMTUgNS03IDcgNyA3Ii8+PC9zdmc+JywKICBzZWFyY2g6ICc8c3ZnIHdpZHRoPSIyMCIgaGVpZ2h0PSIyMCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtbGluZWNhcD0icm91bmQiPjxjaXJjbGUgY3g9IjExIiBjeT0iMTEiIHI9IjciLz48cGF0aCBkPSJtMjAgMjAtMy41LTMuNSIvPjwvc3ZnPicsCiAgd2FsbGV0OiAnPHN2ZyB3aWR0aD0iMTgiIGhlaWdodD0iMTgiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJjdXJyZW50Q29sb3IiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNMyA3aDE2YTIgMiAwIDAgMSAyIDJ2OWEyIDIgMCAwIDEtMiAySDVhMiAyIDAgMCAxLTItMnpNMyA3bDEyLTN2MyIvPjxjaXJjbGUgY3g9IjE2LjUiIGN5PSIxMy41IiByPSIxIiBmaWxsPSJjdXJyZW50Q29sb3IiLz48L3N2Zz4nLAogIGJhZzogJzxzdmcgd2lkdGg9IjI2IiBoZWlnaHQ9IjI2IiB2aWV3Qm94PSIwIDAgMjQgMjQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iY3VycmVudENvbG9yIiBzdHJva2Utd2lkdGg9IjIuMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNNSA4aDE0bC0xIDEySDZ6Ii8+PHBhdGggZD0iTTkgOFY2YTMgMyAwIDAgMSA2IDB2MiIvPjwvc3ZnPicsCn07CgovKiA9PT09PT09PT09PT0gc2FxbGFzaCwgc28ncm92bGFyID09PT09PT09PT09PSAqLwpsZXQgdG9rZW4gPSAiIjsKdHJ5IHsgdG9rZW4gPSBsb2NhbFN0b3JhZ2UuZ2V0SXRlbSgiYWRtX3Rva2VuIikgfHwgIiI7IH0gY2F0Y2gge30KZnVuY3Rpb24gc2F2ZVRva2VuKHQpIHsKICB0b2tlbiA9IHQgfHwgIiI7CiAgdHJ5IHsgdCA/IGxvY2FsU3RvcmFnZS5zZXRJdGVtKCJhZG1fdG9rZW4iLCB0KSA6IGxvY2FsU3RvcmFnZS5yZW1vdmVJdGVtKCJhZG1fdG9rZW4iKTsgfSBjYXRjaCB7fQp9Cgphc3luYyBmdW5jdGlvbiBhcGkocGF0aCwgeyBtZXRob2QgPSAiR0VUIiwgYm9keSwgcmF3LCB0eXBlIH0gPSB7fSkgewogIGNvbnN0IGhlYWRlcnMgPSB7fTsKICBpZiAodG9rZW4pIGhlYWRlcnMuQXV0aG9yaXphdGlvbiA9ICJCZWFyZXIgIiArIHRva2VuOwogIGNvbnN0IG9wdHMgPSB7IG1ldGhvZCwgaGVhZGVycyB9OwogIGlmIChyYXcpIHsgb3B0cy5ib2R5ID0gcmF3OyBoZWFkZXJzWyJDb250ZW50LVR5cGUiXSA9IHR5cGU7IH0KICBlbHNlIGlmIChib2R5ICE9PSB1bmRlZmluZWQpIHsgaGVhZGVyc1siQ29udGVudC1UeXBlIl0gPSAiYXBwbGljYXRpb24vanNvbiI7IG9wdHMuYm9keSA9IEpTT04uc3RyaW5naWZ5KGJvZHkpOyB9CiAgbGV0IHI7CiAgdHJ5IHsgciA9IGF3YWl0IGZldGNoKCIvYXBpL2FkbWluIiArIHBhdGgsIG9wdHMpOyB9CiAgY2F0Y2ggeyB0aHJvdyBuZXcgRXJyb3IoIlNlcnZlciBiaWxhbiBhbG9xYSB5bydxLiBJbnRlcm5ldG5pIHRla3NoaXJpbmcuIik7IH0KICBsZXQgZGF0YSA9IG51bGw7CiAgdHJ5IHsgZGF0YSA9IGF3YWl0IHIuanNvbigpOyB9IGNhdGNoIHt9CiAgaWYgKHIuc3RhdHVzID09PSA0MDEgJiYgcGF0aCAhPT0gIi9sb2dpbiIpIHsgbG9nb3V0KCk7IHRocm93IG5ldyBFcnJvcigoZGF0YSAmJiBkYXRhLmVycm9yKSB8fCAiS2lyaXNoIHRhbGFiIHFpbGluYWRpIik7IH0KICBpZiAoIXIub2spIHRocm93IG5ldyBFcnJvcigoZGF0YSAmJiBkYXRhLmVycm9yKSB8fCAiWGF0b2xpayB5dXogYmVyZGkiKTsKICByZXR1cm4gZGF0YTsKfQoKbGV0IHRvYXN0VGltZXI7CmZ1bmN0aW9uIHRvYXN0KG1zZywga2luZCA9ICIiKSB7CiAgY29uc3QgdCA9ICQoIiN0b2FzdCIpOwogIHQudGV4dENvbnRlbnQgPSBtc2c7CiAgdC5jbGFzc05hbWUgPSAidG9hc3QgIiArIGtpbmQ7CiAgdC5oaWRkZW4gPSBmYWxzZTsKICBjbGVhclRpbWVvdXQodG9hc3RUaW1lcik7CiAgdG9hc3RUaW1lciA9IHNldFRpbWVvdXQoKCkgPT4gKHQuaGlkZGVuID0gdHJ1ZSksIGtpbmQgPT09ICJlcnIiID8gNDUwMCA6IDI1MDApOwp9CmNvbnN0IGZhaWwgPSAoZSkgPT4gdG9hc3QoZS5tZXNzYWdlIHx8ICJYYXRvbGlrIiwgImVyciIpOwoKZnVuY3Rpb24gYmVlcCgpIHsKICB0cnkgewogICAgY29uc3QgYSA9IG5ldyAod2luZG93LkF1ZGlvQ29udGV4dCB8fCB3aW5kb3cud2Via2l0QXVkaW9Db250ZXh0KSgpOwogICAgY29uc3QgbyA9IGEuY3JlYXRlT3NjaWxsYXRvcigpLCBnID0gYS5jcmVhdGVHYWluKCk7CiAgICBvLmNvbm5lY3QoZyk7IGcuY29ubmVjdChhLmRlc3RpbmF0aW9uKTsKICAgIG8uZnJlcXVlbmN5LnZhbHVlID0gODgwOyBnLmdhaW4udmFsdWUgPSAwLjA4OwogICAgby5zdGFydCgpOyBzZXRUaW1lb3V0KCgpID0+IHsgby5zdG9wKCk7IGEuY2xvc2UoKTsgfSwgMjYwKTsKICB9IGNhdGNoIHt9Cn0KCi8qID09PT09PT09PT09PSBib3R0b20gc2hlZXQgPT09PT09PT09PT09ICovCmZ1bmN0aW9uIG9wZW5TaGVldChodG1sLCBtb3VudCkgewogIGNvbnN0IHJvb3QgPSAkKCIjc2hlZXQtcm9vdCIpOwogIHJvb3QuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9Im92ZXJsYXkiPjxkaXYgY2xhc3M9InNoZWV0Ij48YnV0dG9uIGNsYXNzPSJ4IiBkYXRhLWNsb3NlIGFyaWEtbGFiZWw9IllvcGlzaCI+4pyVPC9idXR0b24+JHtodG1sfTwvZGl2PjwvZGl2PmA7CiAgY29uc3Qgb3YgPSAkKCIub3ZlcmxheSIsIHJvb3QpOwogIGNvbnN0IGNsb3NlID0gKCkgPT4gKHJvb3QuaW5uZXJIVE1MID0gIiIpOwogIG92LmFkZEV2ZW50TGlzdGVuZXIoImNsaWNrIiwgKGUpID0+IHsgaWYgKGUudGFyZ2V0ID09PSBvdiB8fCBlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1jbG9zZV0iKSkgY2xvc2UoKTsgfSk7CiAgY29uc3Qgc2ggPSAkKCIuc2hlZXQiLCByb290KTsKICBpZiAobW91bnQpIG1vdW50KHNoLCBjbG9zZSk7CiAgcmV0dXJuIHsgc2gsIGNsb3NlIH07Cn0KY29uc3QgY2xvc2VTaGVldCA9ICgpID0+ICgkKCIjc2hlZXQtcm9vdCIpLmlubmVySFRNTCA9ICIiKTsKZG9jdW1lbnQuYWRkRXZlbnRMaXN0ZW5lcigia2V5ZG93biIsIChlKSA9PiB7IGlmIChlLmtleSA9PT0gIkVzY2FwZSIpIGNsb3NlU2hlZXQoKTsgfSk7CgovKiA9PT09PT09PT09PT0gbG9naW4gPT09PT09PT09PT09ICovCmxldCB0aW1lcnMgPSBbXTsKY29uc3QgY2xlYXJUaW1lcnMgPSAoKSA9PiB7IHRpbWVycy5mb3JFYWNoKGNsZWFySW50ZXJ2YWwpOyB0aW1lcnMgPSBbXTsgfTsKY29uc3QgZXZlcnkgPSAoZm4sIG1zKSA9PiB0aW1lcnMucHVzaChzZXRJbnRlcnZhbChmbiwgbXMpKTsKbGV0IHN1bW1hcnlUaW1lciA9IG51bGw7CgpmdW5jdGlvbiBsb2dvdXQoKSB7CiAgc2F2ZVRva2VuKCIiKTsKICBjbGVhckludGVydmFsKHN1bW1hcnlUaW1lcik7CiAgY2xlYXJUaW1lcnMoKTsKICBjbG9zZVNoZWV0KCk7CiAgc2hvd0xvZ2luKCk7Cn0KCmZ1bmN0aW9uIHNob3dMb2dpbihtc2cgPSAiIikgewogICQoIiNhcHAiKS5pbm5lckhUTUwgPSBgCiAgPGRpdiBjbGFzcz0ibG9naW4iPjxmb3JtIGNsYXNzPSJjYXJkIiBpZD0ibGYiIGF1dG9jb21wbGV0ZT0ib24iPgogICAgPGRpdiBjbGFzcz0ibG9nbyI+JHtJQy5iYWd9PHNwYW4+QWRtaW4gcGFuZWw8L3NwYW4+PC9kaXY+CiAgICA8bGFiZWwgY2xhc3M9ImYiPkxvZ2luPGlucHV0IGNsYXNzPSJpbnB1dCIgbmFtZT0idXNlcm5hbWUiIGF1dG9jb21wbGV0ZT0idXNlcm5hbWUiIHJlcXVpcmVkPjwvbGFiZWw+CiAgICA8bGFiZWwgY2xhc3M9ImYiPlBhcm9sPGlucHV0IGNsYXNzPSJpbnB1dCIgdHlwZT0icGFzc3dvcmQiIG5hbWU9InBhc3N3b3JkIiBhdXRvY29tcGxldGU9ImN1cnJlbnQtcGFzc3dvcmQiIHJlcXVpcmVkPjwvbGFiZWw+CiAgICA8ZGl2IGNsYXNzPSJlcnIiIGlkPSJsZSI+JHtoKG1zZyl9PC9kaXY+CiAgICA8YnV0dG9uIGNsYXNzPSJidG4gYmxvY2siIHR5cGU9InN1Ym1pdCI+S2lyaXNoPC9idXR0b24+CiAgPC9mb3JtPjwvZGl2PmA7CiAgJCgiI2xmIikuYWRkRXZlbnRMaXN0ZW5lcigic3VibWl0IiwgYXN5bmMgKGUpID0+IHsKICAgIGUucHJldmVudERlZmF1bHQoKTsKICAgIGNvbnN0IGYgPSBlLnRhcmdldCwgYnRuID0gJCgiYnV0dG9uIiwgZik7CiAgICBidG4uZGlzYWJsZWQgPSB0cnVlOwogICAgJCgiI2xlIikudGV4dENvbnRlbnQgPSAiIjsKICAgIHRyeSB7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBhcGkoIi9sb2dpbiIsIHsgbWV0aG9kOiAiUE9TVCIsIGJvZHk6IHsgdXNlcm5hbWU6IGYudXNlcm5hbWUudmFsdWUudHJpbSgpLCBwYXNzd29yZDogZi5wYXNzd29yZC52YWx1ZSB9IH0pOwogICAgICBzYXZlVG9rZW4oci50b2tlbik7CiAgICAgIHN0YXJ0KCk7CiAgICB9IGNhdGNoIChlcnIpIHsKICAgICAgJCgiI2xlIikudGV4dENvbnRlbnQgPSBlcnIubWVzc2FnZTsKICAgICAgYnRuLmRpc2FibGVkID0gZmFsc2U7CiAgICB9CiAgfSk7Cn0KCi8qID09PT09PT09PT09PSBxb2JpcSAoaGVhZGVyICsgbmF2KSA9PT09PT09PT09PT0gKi8KbGV0IHNob3BOYW1lID0gIkFkbWluIjsKbGV0IGxhc3ROZXcgPSBudWxsOwpjb25zdCBUQUJTID0gWwogIFsiZGFzaGJvYXJkIiwgIkRhc2hib2FyZCIsIElDLmRhc2hdLAogIFsib3JkZXJzIiwgIkJ1eXVydG1hbGFyIiwgSUMub3JkZXJzXSwKICBbImNoYXQiLCAiQ2hhdCIsIElDLmNoYXRdLAogIFsicHJvZHVjdHMiLCAiTWFoc3Vsb3RsYXIiLCBJQy5ib3hdLAogIFsibWVudSIsICJNZW55dSIsIElDLm1lbnVdLApdOwoKYXN5bmMgZnVuY3Rpb24gc3RhcnQoKSB7CiAgaWYgKCF0b2tlbikgcmV0dXJuIHNob3dMb2dpbigpOwogIHRyeSB7CiAgICBjb25zdCBzID0gYXdhaXQgYXBpKCIvc2V0dGluZ3MiKTsKICAgIHNob3BOYW1lID0gcy5zaG9wX25hbWUgfHwgIkFkbWluIjsKICAgIGRvY3VtZW50LnRpdGxlID0gc2hvcE5hbWUgKyAiIOKAlCBBZG1pbiI7CiAgfSBjYXRjaCAoZSkgeyBpZiAoIXRva2VuKSByZXR1cm47IH0KICAkKCIjYXBwIikuaW5uZXJIVE1MID0gYAogICAgPGhlYWRlciBjbGFzcz0idG9wYmFyIj4KICAgICAgPGRpdiBjbGFzcz0ibG9nbyI+JHtJQy5iYWd9PHNwYW4gaWQ9InNuIj4ke2goc2hvcE5hbWUpfTwvc3Bhbj48L2Rpdj4KICAgICAgPGRpdiBjbGFzcz0ic3AiPjwvZGl2PgogICAgICA8YnV0dG9uIGNsYXNzPSJyb3VuZCIgaWQ9ImJlbGwiIGFyaWEtbGFiZWw9IllhbmdpIGJ1eXVydG1hbGFyIj4ke0lDLmJlbGx9PGkgY2xhc3M9ImRvdCBoaWRkZW4iPjwvaT48L2J1dHRvbj4KICAgIDwvaGVhZGVyPgogICAgPG1haW4gaWQ9InZpZXciPjwvbWFpbj4KICAgIDxuYXYgY2xhc3M9Im5hdiI+JHtUQUJTLm1hcCgoW2ssIHQsIGljXSkgPT4gYDxhIGhyZWY9IiMvJHtrfSIgZGF0YS1rPSIke2t9Ij4ke2ljfTxzcGFuIGNsYXNzPSJ0Ij4ke3R9PC9zcGFuPjxiIGNsYXNzPSJiYWRnZSBoaWRkZW4iPjwvYj48L2E+YCkuam9pbigiIil9PC9uYXY+YDsKICAkKCIjYmVsbCIpLm9uY2xpY2sgPSAoKSA9PiB7IG9yZGVyc1RhYiA9ICJuZXciOyBpZiAobG9jYXRpb24uaGFzaCA9PT0gIiMvb3JkZXJzIikgcm91dGUoKTsgZWxzZSBsb2NhdGlvbi5oYXNoID0gIiMvb3JkZXJzIjsgfTsKICBsYXN0TmV3ID0gbnVsbDsKICBhd2FpdCByZWZyZXNoU3VtbWFyeSgpOwogIGNsZWFySW50ZXJ2YWwoc3VtbWFyeVRpbWVyKTsKICBzdW1tYXJ5VGltZXIgPSBzZXRJbnRlcnZhbChyZWZyZXNoU3VtbWFyeSwgNTAwMCk7CiAgaWYgKCFsb2NhdGlvbi5oYXNoIHx8IGxvY2F0aW9uLmhhc2ggPT09ICIjIikgbG9jYXRpb24uaGFzaCA9ICIjL2Rhc2hib2FyZCI7CiAgcm91dGUoKTsKfQoKYXN5bmMgZnVuY3Rpb24gcmVmcmVzaFN1bW1hcnkoKSB7CiAgaWYgKCF0b2tlbikgcmV0dXJuOwogIHRyeSB7CiAgICBjb25zdCBzID0gYXdhaXQgYXBpKCIvc3VtbWFyeSIpOwogICAgY29uc3Qgc2V0ID0gKGssIG4sIHJlZCkgPT4gewogICAgICBjb25zdCBiID0gJChgLm5hdiBhW2RhdGEtaz0iJHtrfSJdIC5iYWRnZWApOwogICAgICBpZiAoIWIpIHJldHVybjsKICAgICAgYi50ZXh0Q29udGVudCA9IG4gPiA5OSA/ICI5OSsiIDogbjsKICAgICAgYi5jbGFzc0xpc3QudG9nZ2xlKCJoaWRkZW4iLCAhbik7CiAgICAgIGIuY2xhc3NMaXN0LnRvZ2dsZSgicmVkIiwgISFyZWQpOwogICAgfTsKICAgIHNldCgib3JkZXJzIiwgcy5uZXdfb3JkZXJzKTsKICAgIHNldCgiY2hhdCIsIHMudW5yZWFkX2NoYXRzLCB0cnVlKTsKICAgICQoIiNiZWxsIC5kb3QiKT8uY2xhc3NMaXN0LnRvZ2dsZSgiaGlkZGVuIiwgIXMubmV3X29yZGVycyk7CiAgICBpZiAobGFzdE5ldyAhPT0gbnVsbCAmJiBzLm5ld19vcmRlcnMgPiBsYXN0TmV3KSB7CiAgICAgIGJlZXAoKTsKICAgICAgdG9hc3QoIvCfhpUgWWFuZ2kgYnV5dXJ0bWEga2VsZGkhIiwgIm9rIik7CiAgICAgIGlmIChjdXJSb3V0ZSA9PT0gIm9yZGVycyIpIGxvYWRPcmRlcnMoKTsKICAgIH0KICAgIGxhc3ROZXcgPSBzLm5ld19vcmRlcnM7CiAgfSBjYXRjaCB7fQp9CgovKiA9PT09PT09PT09PT0gcm91dGVyID09PT09PT09PT09PSAqLwpsZXQgY3VyUm91dGUgPSAiIiwgcmlkID0gMDsKZnVuY3Rpb24gcm91dGUoKSB7CiAgaWYgKCF0b2tlbikgcmV0dXJuOwogIGNsZWFyVGltZXJzKCk7CiAgY2xvc2VTaGVldCgpOwogIGNvbnN0IHBhcnRzID0gKGxvY2F0aW9uLmhhc2gucmVwbGFjZSgvXiNcLz8vLCAiIikgfHwgImRhc2hib2FyZCIpLnNwbGl0KCIvIik7CiAgbGV0IGsgPSBwYXJ0c1swXTsKICBpZiAoIVRBQlMuc29tZSgodCkgPT4gdFswXSA9PT0gaykpIGsgPSAiZGFzaGJvYXJkIjsKICBjdXJSb3V0ZSA9IGs7CiAgJCQoIi5uYXYgYSIpLmZvckVhY2goKGEpID0+IGEuY2xhc3NMaXN0LnRvZ2dsZSgib24iLCBhLmRhdGFzZXQuayA9PT0gaykpOwogIGNvbnN0IG15ID0gKytyaWQ7CiAgY29uc3QgdiA9ICQoIiN2aWV3Iik7CiAgaWYgKCF2KSByZXR1cm47CiAgY29uc3QgY3R4ID0geyBteSwgYWxpdmU6ICgpID0+IG15ID09PSByaWQgfTsKICB2LnN0eWxlLnBhZGRpbmcgPSAiIjsKICB3aW5kb3cuc2Nyb2xsVG8oMCwgMCk7CiAgaWYgKGsgPT09ICJkYXNoYm9hcmQiKSBwYWdlRGFzaGJvYXJkKHYsIGN0eCk7CiAgZWxzZSBpZiAoayA9PT0gIm9yZGVycyIpIHBhZ2VPcmRlcnModiwgY3R4KTsKICBlbHNlIGlmIChrID09PSAiY2hhdCIpIChwYXJ0c1sxXSA/IHBhZ2VDb252ZXJzYXRpb24odiwgY3R4LCBOdW1iZXIocGFydHNbMV0pKSA6IHBhZ2VDaGF0cyh2LCBjdHgpKTsKICBlbHNlIGlmIChrID09PSAicHJvZHVjdHMiKSBwYWdlUHJvZHVjdHModiwgY3R4KTsKICBlbHNlIGlmIChrID09PSAibWVudSIpIHBhZ2VNZW51KHYsIGN0eCk7Cn0Kd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoImhhc2hjaGFuZ2UiLCByb3V0ZSk7CgovKiA9PT09PT09PT09PT0gREFTSEJPQVJEID09PT09PT09PT09PSAqLwpsZXQgcGVyaW9kID0gIndlZWsiOwpjb25zdCBQRVJJT0RTID0gW1sidG9kYXkiLCAiQnVndW4iLCAwXSwgWyJ3ZWVrIiwgIkhhciBoYWZ0YSIsIDZdLCBbIm1vbnRoIiwgIkhhciBveSIsIDI5XSwgWyJxdWFydGVyIiwgIkNob3JhayIsIDg5XSwgWyJ5ZWFyIiwgIkhhciB5aWwiLCAzNjRdXTsKCmFzeW5jIGZ1bmN0aW9uIHBhZ2VEYXNoYm9hcmQodiwgY3R4KSB7CiAgY29uc3QgZGF5cyA9IFBFUklPRFMuZmluZCgocCkgPT4gcFswXSA9PT0gcGVyaW9kKVsyXTsKICBjb25zdCBub3cgPSBEYXRlLm5vdygpOwogIGNvbnN0IHN0YXJ0VG9kYXkgPSBNYXRoLmZsb29yKChub3cgKyA1ICogMzYwMGUzKSAvIDg2NDAwZTMpICogODY0MDBlMyAtIDUgKiAzNjAwZTM7CiAgY29uc3QgZnJvbSA9IHN0YXJ0VG9kYXkgLSBkYXlzICogODY0MDBlMywgdG8gPSBub3cgKyA2MGUzOwogIHYuaW5uZXJIVE1MID0gYAogICAgPGRpdiBjbGFzcz0iY2FyZCI+PGRpdiBjbGFzcz0icm93IGJldHdlZW4iPjxzcGFuIGNsYXNzPSJtdXRlZCI+TXVkZGF0Ojwvc3Bhbj4KICAgICAgPHNwYW4gY2xhc3M9ImlucHV0IiBzdHlsZT0id2lkdGg6YXV0bztwYWRkaW5nOjhweCAxMnB4Ij4ke2RteShuZXcgRGF0ZShmcm9tKS50b0lTT1N0cmluZygpLCAiLyIpfSDigJMgJHtkbXkobmV3IERhdGUobm93KS50b0lTT1N0cmluZygpLCAiLyIpfTwvc3Bhbj48L2Rpdj4KICAgICAgPGRpdiBjbGFzcz0icGVyaW9kIj4ke1BFUklPRFMubWFwKChbaywgdF0pID0+IGA8YnV0dG9uIGRhdGEtcD0iJHtrfSIgY2xhc3M9IiR7ayA9PT0gcGVyaW9kID8gIm9uIiA6ICIifSI+JHt0fTwvYnV0dG9uPmApLmpvaW4oIiIpfTwvZGl2PjwvZGl2PgogICAgPGRpdiBpZD0iZGFzaCI+PGRpdiBjbGFzcz0iZW1wdHkiPll1a2xhbm1vcWRh4oCmPC9kaXY+PC9kaXY+YDsKICAkJCgiLnBlcmlvZCBidXR0b24iLCB2KS5mb3JFYWNoKChiKSA9PiAoYi5vbmNsaWNrID0gKCkgPT4geyBwZXJpb2QgPSBiLmRhdGFzZXQucDsgcm91dGUoKTsgfSkpOwogIGxldCBkOwogIHRyeSB7IGQgPSBhd2FpdCBhcGkoYC9kYXNoYm9hcmQ/ZnJvbT0ke2VuY29kZVVSSUNvbXBvbmVudChuZXcgRGF0ZShmcm9tKS50b0lTT1N0cmluZygpKX0mdG89JHtlbmNvZGVVUklDb21wb25lbnQobmV3IERhdGUodG8pLnRvSVNPU3RyaW5nKCkpfWApOyB9CiAgY2F0Y2ggKGUpIHsgaWYgKGN0eC5hbGl2ZSgpKSAkKCIjZGFzaCIpLmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJlbXB0eSI+JHtoKGUubWVzc2FnZSl9PC9kaXY+YDsgcmV0dXJuOyB9CiAgaWYgKCFjdHguYWxpdmUoKSkgcmV0dXJuOwoKICAvLyBrdW5saWsgZ3JhZmlrCiAgbGV0IGJhcnMgPSBkLmRheXM7CiAgaWYgKGRheXMgPD0gMzApIHsKICAgIGNvbnN0IG1hcCA9IG5ldyBNYXAoZC5kYXlzLm1hcCgoeCkgPT4gW3guZGF5LCB4LnRvdGFsXSkpOwogICAgYmFycyA9IFtdOwogICAgZm9yIChsZXQgaSA9IGRheXM7IGkgPj0gMDsgaS0tKSB7CiAgICAgIGNvbnN0IGlzbyA9IG5ldyBEYXRlKHN0YXJ0VG9kYXkgLSBpICogODY0MDBlMyArIDM2MDBlMykudG9JU09TdHJpbmcoKTsKICAgICAgY29uc3Qga2V5ID0gdHooaXNvKS50b0lTT1N0cmluZygpLnNsaWNlKDAsIDEwKTsKICAgICAgYmFycy5wdXNoKHsgZGF5OiBrZXksIHRvdGFsOiBtYXAuZ2V0KGtleSkgfHwgMCB9KTsKICAgIH0KICB9IGVsc2UgYmFycyA9IGJhcnMuc2xpY2UoLTMwKTsKICBjb25zdCBtYXggPSBNYXRoLm1heCgxLCAuLi5iYXJzLm1hcCgoYikgPT4gYi50b3RhbCkpOwogIGNvbnN0IGt2ID0gKGMsIHQsIHZhbCkgPT4gYDxkaXYgY2xhc3M9Imt2Ij48aSBzdHlsZT0iYmFja2dyb3VuZDoke2N9Ij48L2k+PHNwYW4+JHt0fTwvc3Bhbj48Yj4ke3ZhbH08L2I+PC9kaXY+YDsKICBjb25zdCBDID0gZC5jb3VudHM7CiAgJCgiI2Rhc2giKS5pbm5lckhUTUwgPSBgCiAgICA8ZGl2IGNsYXNzPSJjYXJkIHN0YXQiPjxkaXYgY2xhc3M9ImljbyI+8J+SsDwvZGl2PjxoMz5EQVJPTUFETEFSPC9oMz4KICAgICAgPGRpdiBjbGFzcz0iYmlnIj4ke21vbmV5KGQucmV2ZW51ZSl9IDxzbWFsbD5VWlM8L3NtYWxsPjwvZGl2PgogICAgICAke2t2KCIjOGE1OGM5IiwgIlNvdHV2bGFyIHRhbm5hcnhpIiwgbW9uZXkoZC5jb3N0KSArICIgVVpTIil9CiAgICAgICR7a3YoIiM0ZDg2ZDgiLCAiWWV0a2F6aWIgYmVyaXNoIHN1bW1hc2kiLCBtb25leShkLmRlbGl2ZXJ5KSArICIgVVpTIil9CiAgICAgICR7a3YoIiM0ZDg2ZDgiLCAiRm95ZGEiLCBtb25leShkLnByb2ZpdCkgKyAiIFVaUyIpfTwvZGl2PgogICAgPGRpdiBjbGFzcz0iY2FyZCBzdGF0IG8iPjxkaXYgY2xhc3M9ImljbyI+8J+bje+4jzwvZGl2PjxoMz5CVVlVUlRNQUxBUjwvaDM+CiAgICAgIDxkaXYgY2xhc3M9ImJpZyI+JHtkLm9yZGVyc190b3RhbH0gPHNtYWxsPnRhPC9zbWFsbD48L2Rpdj4KICAgICAgJHtrdigiIzRkODZkOCIsICJZYW5naSIsIEMubmV3KX0ke2t2KCIjZTlhNjNiIiwgIkphcmF5b25kYSIsIEMucHJvY2Vzc2luZyl9JHtrdigiIzZjYzE3ZiIsICJUYXl5b3IiLCBDLnJlYWR5KX0KICAgICAgJHtrdigiIzJmOGY1NSIsICJZZXRrYXppbGRpIiwgQy5kb25lKX0ke2t2KCIjZTUzODRmIiwgIkJla29yIHFpbGluZGkiLCBDLmNhbmNlbGxlZCl9PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJjYXJkIHN0YXQiPjxkaXYgY2xhc3M9ImljbyI+8J+RpTwvZGl2PjxoMz5KQU1JIE1JSk9aTEFSPC9oMz4KICAgICAgPGRpdiBjbGFzcz0iYmlnIj4ke2QuY3VzdG9tZXJzX3RvdGFsfSA8c21hbGw+dGE8L3NtYWxsPjwvZGl2PgogICAgICAke2t2KCIjNGQ4NmQ4IiwgIlNodSBkYXZyZGEgeGFyaWQgcWlsZ2FubGFyIiwgZC5idXllcnMpfQogICAgICAke2t2KCIjOGE1OGM5IiwgIk8ncnRhY2hhIGJ1eXVydG1hIiwgbW9uZXkoZC5hdmdfb3JkZXIpICsgIiBVWlMiKX08L2Rpdj4KICAgIDxkaXYgY2xhc3M9ImNhcmQiPjxiPkt1bmxpayBzYXZkbzwvYj4KICAgICAgJHtiYXJzLmxlbmd0aCA/IGA8ZGl2IGNsYXNzPSJiYXJzIj4ke2JhcnMubWFwKChiKSA9PiBgPGRpdiBzdHlsZT0iaGVpZ2h0OiR7TWF0aC5tYXgoMywgKGIudG90YWwgLyBtYXgpICogMTAwKX0lIiB0aXRsZT0iJHtoKGIuZGF5KX06ICR7bW9uZXkoYi50b3RhbCl9IFVaUyI+PC9kaXY+YCkuam9pbigiIil9PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9ImJhcnMtbCI+JHtiYXJzLm1hcCgoYikgPT4gYDxzcGFuPiR7YmFycy5sZW5ndGggPD0gMTAgPyBiLmRheS5zbGljZSg4KSArICIuIiArIGIuZGF5LnNsaWNlKDUsIDcpIDogIiJ9PC9zcGFuPmApLmpvaW4oIiIpfTwvZGl2PmAgOiAnPGRpdiBjbGFzcz0iZW1wdHkiPkJ1IGRhdnJkYSBzYXZkbyB5b1wncTwvZGl2Pid9PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJjYXJkIj48Yj5Fbmcga28ncCBzb3RpbGdhbmxhcjwvYj4KICAgICAgJHtkLnRvcC5sZW5ndGggPyBkLnRvcC5tYXAoKHQsIGkpID0+IGA8ZGl2IGNsYXNzPSJrdiI+PHNwYW4+JHtpICsgMX0uICR7aCh0Lm5hbWUpfTwvc3Bhbj48Yj4ke3QucXR5fSB0YSDCtyAke21vbmV5KHQuc3VtKX08L2I+PC9kaXY+YCkuam9pbigiIikgOiAnPGRpdiBjbGFzcz0iZW1wdHkiPk1hXCdsdW1vdCB5b1wncTwvZGl2Pid9PC9kaXY+YDsKfQoKLyogPT09PT09PT09PT09IEJVWVVSVE1BTEFSID09PT09PT09PT09PSAqLwpsZXQgb3JkZXJzVGFiID0gIiIsIG9yZGVyc1EgPSAiIjsKY29uc3QgT1JERVJfVEFCUyA9IFtbIiIsICJCYXJjaGFzaSJdLCBbIm5ldyIsICJZYW5naSJdLCBbInByb2Nlc3NpbmciLCAiSmFyYXlvbmRhIl0sIFsicmVhZHkiLCAiVGF5eW9yIl0sIFsiZG9uZSIsICJZZXRrYXppbGRpIl0sIFsiY2FuY2VsbGVkIiwgIkJla29yIHFpbGluZGkiXV07CgpmdW5jdGlvbiBwYWdlT3JkZXJzKHYsIGN0eCkgewogIHYuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9ImNhcmQiPjxoMSBzdHlsZT0ibWFyZ2luLXRvcDowIj5CdXl1cnRtYWxhciBybyd5eGF0aTwvaDE+CiAgICA8ZGl2IGNsYXNzPSJ0YWJzIiBpZD0ib3RhYnMiPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ic2VhcmNoIj48aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0ib3EiIHBsYWNlaG9sZGVyPSJCdXl1cnRtYSBJRCdzaSwgbWlqb3osIHRlbGVmb27igKYiIHZhbHVlPSIke2gob3JkZXJzUSl9Ij48L2Rpdj4KICAgIDxkaXYgY2xhc3M9Imxpc3QiIGlkPSJvbGlzdCI+PGRpdiBjbGFzcz0iZW1wdHkiPll1a2xhbm1vcWRh4oCmPC9kaXY+PC9kaXY+PC9kaXY+YDsKICBsZXQgZGViOwogICQoIiNvcSIpLmFkZEV2ZW50TGlzdGVuZXIoImlucHV0IiwgKGUpID0+IHsgY2xlYXJUaW1lb3V0KGRlYik7IGRlYiA9IHNldFRpbWVvdXQoKCkgPT4geyBvcmRlcnNRID0gZS50YXJnZXQudmFsdWUudHJpbSgpOyBsb2FkT3JkZXJzKCk7IH0sIDMwMCk7IH0pOwogICQoIiNvdGFicyIpLmFkZEV2ZW50TGlzdGVuZXIoImNsaWNrIiwgKGUpID0+IHsKICAgIGNvbnN0IGIgPSBlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS10XSIpOwogICAgaWYgKCFiKSByZXR1cm47CiAgICBvcmRlcnNUYWIgPSBiLmRhdGFzZXQudDsKICAgIGxvYWRPcmRlcnMoKTsKICB9KTsKICAkKCIjb2xpc3QiKS5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIGFzeW5jIChlKSA9PiB7CiAgICBjb25zdCBhY3QgPSBlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1hY3RdIik7CiAgICBpZiAoYWN0KSB7CiAgICAgIGUuc3RvcFByb3BhZ2F0aW9uKCk7CiAgICAgIGFjdC5kaXNhYmxlZCA9IHRydWU7CiAgICAgIHRyeSB7IGF3YWl0IGFwaShgL29yZGVycy8ke2FjdC5kYXRhc2V0LmlkfS9zdGF0dXNgLCB7IG1ldGhvZDogIlBPU1QiLCBib2R5OiB7IHN0YXR1czogYWN0LmRhdGFzZXQuYWN0IH0gfSk7IHRvYXN0KCJIb2xhdCBvJ3pnYXJ0aXJpbGRpIiwgIm9rIik7IH0KICAgICAgY2F0Y2ggKGVycikgeyBmYWlsKGVycik7IH0KICAgICAgbG9hZE9yZGVycygpOyByZWZyZXNoU3VtbWFyeSgpOwogICAgICByZXR1cm47CiAgICB9CiAgICBjb25zdCBpdCA9IGUudGFyZ2V0LmNsb3Nlc3QoIltkYXRhLW9pZF0iKTsKICAgIGlmIChpdCkgb3Blbk9yZGVyKE51bWJlcihpdC5kYXRhc2V0Lm9pZCksIGxvYWRPcmRlcnMpOwogIH0pOwogIGxvYWRPcmRlcnMoKTsKICBldmVyeSgoKSA9PiB7IGlmICghJCgiI29xIikgfHwgZG9jdW1lbnQuYWN0aXZlRWxlbWVudCA9PT0gJCgiI29xIikpIHJldHVybjsgbG9hZE9yZGVycygpOyB9LCA4MDAwKTsKfQoKYXN5bmMgZnVuY3Rpb24gbG9hZE9yZGVycygpIHsKICBjb25zdCBsaXN0ID0gJCgiI29saXN0Iik7CiAgaWYgKCFsaXN0IHx8IGN1clJvdXRlICE9PSAib3JkZXJzIikgcmV0dXJuOwogIGNvbnN0IG15ID0gcmlkOwogIGxldCByOwogIHRyeSB7IHIgPSBhd2FpdCBhcGkoYC9vcmRlcnM/c3RhdHVzPSR7ZW5jb2RlVVJJQ29tcG9uZW50KG9yZGVyc1RhYil9JnE9JHtlbmNvZGVVUklDb21wb25lbnQob3JkZXJzUSl9YCk7IH0KICBjYXRjaCAoZSkgeyBpZiAobXkgPT09IHJpZCAmJiAkKCIjb2xpc3QiKSkgJCgiI29saXN0IikuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9ImVtcHR5Ij4ke2goZS5tZXNzYWdlKX08L2Rpdj5gOyByZXR1cm47IH0KICBpZiAobXkgIT09IHJpZCB8fCAhJCgiI29saXN0IikpIHJldHVybjsKICAkKCIjb3RhYnMiKS5pbm5lckhUTUwgPSBPUkRFUl9UQUJTLm1hcCgoW2ssIHRdKSA9PiBgPGJ1dHRvbiBjbGFzcz0idGFiICR7ayA9PT0gb3JkZXJzVGFiID8gIm9uIiA6ICIifSIgZGF0YS10PSIke2t9Ij4ke3R9JHtrID09PSAibmV3IiAmJiByLmNvdW50cy5uZXcgPyBgPHNwYW4gY2xhc3M9Im4iPiR7ci5jb3VudHMubmV3fTwvc3Bhbj5gIDogIiJ9PC9idXR0b24+YCkuam9pbigiIik7CiAgJCgiI29saXN0IikuaW5uZXJIVE1MID0gci5vcmRlcnMubGVuZ3RoCiAgICA/IHIub3JkZXJzLm1hcCgobykgPT4gewogICAgICAgIGNvbnN0IG54ID0gTkVYVFtvLnN0YXR1c107CiAgICAgICAgcmV0dXJuIGA8ZGl2IGNsYXNzPSJpdGVtIiBkYXRhLW9pZD0iJHtvLmlkfSI+CiAgICAgICAgICA8ZGl2IGNsYXNzPSJncm93Ij48ZGl2IGNsYXNzPSJuYW1lIj4ke2goby5uYW1lKX08L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0ic21hbGwgbXV0ZWQiPiMke28uaWR9IMK3ICR7c2hvcnREdChvLmNyZWF0ZWRfYXQpfSDCtyAke0RFTElWW28uZGVsaXZlcnlfdHlwZV0gfHwgIiJ9PC9kaXY+CiAgICAgICAgICAgIDxkaXYgc3R5bGU9Im1hcmdpbi10b3A6NnB4Ij48c3BhbiBjbGFzcz0iY2hpcCAke28uc3RhdHVzfSI+JHtTVFtvLnN0YXR1c119PC9zcGFuPjwvZGl2PjwvZGl2PgogICAgICAgICAgPGRpdiBzdHlsZT0idGV4dC1hbGlnbjpyaWdodCI+PGRpdiBjbGFzcz0icHJpY2UiPiR7bW9uZXkoby50b3RhbCl9IDxzbWFsbD5VWlM8L3NtYWxsPjwvZGl2PgogICAgICAgICAgICAke254ID8gYDxidXR0b24gY2xhc3M9ImJ0biBncmVlbiBzbSIgc3R5bGU9Im1hcmdpbi10b3A6NnB4IiBkYXRhLWFjdD0iJHtueFswXX0iIGRhdGEtaWQ9IiR7by5pZH0iPiR7bnhbMV19PC9idXR0b24+YCA6ICIifTwvZGl2PjwvZGl2PmA7CiAgICAgIH0pLmpvaW4oIiIpCiAgICA6ICc8ZGl2IGNsYXNzPSJlbXB0eSI+QnV5dXJ0bWFsYXIgeW9cJ3E8L2Rpdj4nOwp9Cgphc3luYyBmdW5jdGlvbiBvcGVuT3JkZXIoaWQsIGFmdGVyKSB7CiAgbGV0IG87CiAgdHJ5IHsgbyA9IGF3YWl0IGFwaSgiL29yZGVycy8iICsgaWQpOyB9IGNhdGNoIChlKSB7IHJldHVybiBmYWlsKGUpOyB9CiAgY29uc3QgbnggPSBORVhUW28uc3RhdHVzXTsKICBjb25zdCB7IHNoLCBjbG9zZSB9ID0gb3BlblNoZWV0KGAKICAgIDxoMj5CdXl1cnRtYSAjJHtvLmlkfSA8c3BhbiBjbGFzcz0iY2hpcCAke28uc3RhdHVzfSIgc3R5bGU9ImZvbnQtc2l6ZToxMnB4O3ZlcnRpY2FsLWFsaWduOm1pZGRsZSI+JHtTVFtvLnN0YXR1c119PC9zcGFuPjwvaDI+CiAgICA8ZGl2IGNsYXNzPSJrdmwiPjxzcGFuPlNhbmEgdmEgdmFxdDwvc3Bhbj48c3Bhbj4ke2Z1bGxEdChvLmNyZWF0ZWRfYXQpfTwvc3Bhbj48L2Rpdj4KICAgIDxkaXYgY2xhc3M9Imt2bCI+PHNwYW4+TWlqb3o8L3NwYW4+PHNwYW4+JHtoKG8ubmFtZSl9PC9zcGFuPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ia3ZsIj48c3Bhbj5UZWxlZm9uPC9zcGFuPjxzcGFuPjxhIGhyZWY9InRlbDoke2goby5waG9uZSl9Ij4ke2goby5waG9uZSl9PC9hPjwvc3Bhbj48L2Rpdj4KICAgIDxkaXYgY2xhc3M9Imt2bCI+PHNwYW4+VHVyaTwvc3Bhbj48c3Bhbj4ke0RFTElWW28uZGVsaXZlcnlfdHlwZV0gfHwgIiJ9PC9zcGFuPjwvZGl2PgogICAgJHtvLmFkZHJlc3MgPyBgPGRpdiBjbGFzcz0ia3ZsIj48c3Bhbj5NYW56aWw8L3NwYW4+PHNwYW4+JHtoKG8uYWRkcmVzcyl9PC9zcGFuPjwvZGl2PmAgOiAiIn0KICAgICR7by5ub3RlID8gYDxkaXYgY2xhc3M9Imt2bCI+PHNwYW4+SXpvaDwvc3Bhbj48c3Bhbj4ke2goby5ub3RlKX08L3NwYW4+PC9kaXY+YCA6ICIifQogICAgPGRpdiBzdHlsZT0ibWFyZ2luOjEycHggMCA0cHgiPjxiPk1haHN1bG90bGFyPC9iPjwvZGl2PgogICAgJHtvLml0ZW1zLm1hcCgoaSkgPT4gYDxkaXYgY2xhc3M9Imt2bCI+PHNwYW4gc3R5bGU9ImNvbG9yOnZhcigtLWluaykiPiR7aChpLm5hbWUpfSDDlyAke2kucXR5fTwvc3Bhbj48c3Bhbj4ke21vbmV5KGkucHJpY2UgKiBpLnF0eSl9PC9zcGFuPjwvZGl2PmApLmpvaW4oIiIpfQogICAgPGRpdiBjbGFzcz0ia3ZsIj48c3Bhbj5NYWhzdWxvdGxhciBzdW1tYXNpPC9zcGFuPjxzcGFuPiR7bW9uZXkoby5zdWJ0b3RhbCl9PC9zcGFuPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ia3ZsIj48c3Bhbj5ZZXRrYXppYiBiZXJpc2g8L3NwYW4+PHNwYW4+JHttb25leShvLmRlbGl2ZXJ5X2ZlZSl9PC9zcGFuPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ia3ZsIj48c3Bhbj48YiBzdHlsZT0iY29sb3I6dmFyKC0taW5rKSI+VW11bWl5IG5hcng8L2I+PC9zcGFuPjxzcGFuPjxiPiR7bW9uZXkoby50b3RhbCl9IFVaUzwvYj48L3NwYW4+PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJyb3ciIHN0eWxlPSJtYXJnaW4tdG9wOjE2cHg7ZmxleC13cmFwOndyYXAiPgogICAgICAke254ID8gYDxidXR0b24gY2xhc3M9ImJ0biBncmVlbiIgZGF0YS1nbz0iJHtueFswXX0iPiR7bnhbMV19PC9idXR0b24+YCA6ICIifQogICAgICA8YnV0dG9uIGNsYXNzPSJidG4gZ2hvc3QiIGRhdGEtY2hhdD7wn5KsIENoYXQ8L2J1dHRvbj4KICAgICAgJHtvLnN0YXR1cyAhPT0gImNhbmNlbGxlZCIgJiYgby5zdGF0dXMgIT09ICJkb25lIiA/ICc8YnV0dG9uIGNsYXNzPSJidG4gcmVkIiBkYXRhLWdvPSJjYW5jZWxsZWQiPkJla29yIHFpbGlzaDwvYnV0dG9uPicgOiAiIn0KICAgIDwvZGl2PmApOwogIHNoLmFkZEV2ZW50TGlzdGVuZXIoImNsaWNrIiwgYXN5bmMgKGUpID0+IHsKICAgIGNvbnN0IGcgPSBlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1nb10iKTsKICAgIGlmIChnKSB7CiAgICAgIGlmIChnLmRhdGFzZXQuZ28gPT09ICJjYW5jZWxsZWQiICYmICFjb25maXJtKGAjJHtvLmlkfSBidXl1cnRtYW5pIGJla29yIHFpbGFzaXptaT9gKSkgcmV0dXJuOwogICAgICBnLmRpc2FibGVkID0gdHJ1ZTsKICAgICAgdHJ5IHsgYXdhaXQgYXBpKGAvb3JkZXJzLyR7by5pZH0vc3RhdHVzYCwgeyBtZXRob2Q6ICJQT1NUIiwgYm9keTogeyBzdGF0dXM6IGcuZGF0YXNldC5nbyB9IH0pOyB0b2FzdCgiSG9sYXQgbyd6Z2FydGlyaWxkaSIsICJvayIpOyBjbG9zZSgpOyBhZnRlciAmJiBhZnRlcigpOyByZWZyZXNoU3VtbWFyeSgpOyB9CiAgICAgIGNhdGNoIChlcnIpIHsgZmFpbChlcnIpOyBnLmRpc2FibGVkID0gZmFsc2U7IH0KICAgIH0KICAgIGlmIChlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1jaGF0XSIpKSB7IGNsb3NlKCk7IGxvY2F0aW9uLmhhc2ggPSAiIy9jaGF0LyIgKyBvLmN1c3RvbWVyX2lkOyB9CiAgfSk7Cn0KCi8qID09PT09PT09PT09PSBDSEFUID09PT09PT09PT09PSAqLwphc3luYyBmdW5jdGlvbiBwYWdlQ2hhdHModiwgY3R4KSB7CiAgdi5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0iY2FyZCI+PGgxIHN0eWxlPSJtYXJnaW4tdG9wOjAiPkJhcmNoYSBjaGF0bGFyPC9oMT48ZGl2IGNsYXNzPSJsaXN0IiBpZD0iY2xpc3QiPjxkaXYgY2xhc3M9ImVtcHR5Ij5ZdWtsYW5tb3FkYeKApjwvZGl2PjwvZGl2PjwvZGl2PmA7CiAgY29uc3QgbG9hZCA9IGFzeW5jICgpID0+IHsKICAgIGxldCByOwogICAgdHJ5IHsgciA9IGF3YWl0IGFwaSgiL2NoYXRzIik7IH0gY2F0Y2ggKGUpIHsgaWYgKGN0eC5hbGl2ZSgpICYmICQoIiNjbGlzdCIpKSAkKCIjY2xpc3QiKS5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0iZW1wdHkiPiR7aChlLm1lc3NhZ2UpfTwvZGl2PmA7IHJldHVybjsgfQogICAgaWYgKCFjdHguYWxpdmUoKSB8fCAhJCgiI2NsaXN0IikpIHJldHVybjsKICAgICQoIiNjbGlzdCIpLmlubmVySFRNTCA9IHIubGVuZ3RoCiAgICAgID8gci5tYXAoKGMpID0+IGA8ZGl2IGNsYXNzPSJpdGVtIiBkYXRhLWNpZD0iJHtjLmlkfSI+PGRpdiBjbGFzcz0iYXZhdGFyIj4ke2goKGMubmFtZSB8fCAiPyIpLnRyaW0oKS5jaGFyQXQoMCkudG9VcHBlckNhc2UoKSl9PC9kaXY+CiAgICAgICAgICA8ZGl2IGNsYXNzPSJncm93Ij48ZGl2IGNsYXNzPSJuYW1lIj4ke2goYy5uYW1lIHx8ICJNaWpveiIpfTwvZGl2PgogICAgICAgICAgPGRpdiBjbGFzcz0ic21hbGwgbXV0ZWQiIHN0eWxlPSJvdmVyZmxvdzpoaWRkZW47dGV4dC1vdmVyZmxvdzplbGxpcHNpczt3aGl0ZS1zcGFjZTpub3dyYXAiPiR7Yy5sYXN0X29yZGVyX2lkID8gIkJ1eXVydG1hICMiICsgYy5sYXN0X29yZGVyX2lkIDogKGMubGFzdF9zZW5kZXIgPT09ICJhZG1pbiIgPyAiU2l6OiAiIDogIiIpICsgaChjLmxhc3RfdGV4dCl9PC9kaXY+PC9kaXY+CiAgICAgICAgICA8ZGl2IHN0eWxlPSJ0ZXh0LWFsaWduOnJpZ2h0Ij48ZGl2IGNsYXNzPSJzbWFsbCBtdXRlZCI+JHtzaG9ydER0KGMubGFzdF9hdCl9PC9kaXY+JHtjLnVucmVhZCA/IGA8c3BhbiBjbGFzcz0iYmFkZ2UgcmVkIiBzdHlsZT0icG9zaXRpb246c3RhdGljO2Rpc3BsYXk6aW5saW5lLWdyaWQ7bWFyZ2luLXRvcDo0cHgiPiR7Yy51bnJlYWR9PC9zcGFuPmAgOiAiIn08L2Rpdj48L2Rpdj5gKS5qb2luKCIiKQogICAgICA6ICc8ZGl2IGNsYXNzPSJlbXB0eSI+SGFsaSB4YWJhcmxhciB5b1wncTwvZGl2Pic7CiAgfTsKICAkKCIjY2xpc3QiKS5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIChlKSA9PiB7IGNvbnN0IGl0ID0gZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtY2lkXSIpOyBpZiAoaXQpIGxvY2F0aW9uLmhhc2ggPSAiIy9jaGF0LyIgKyBpdC5kYXRhc2V0LmNpZDsgfSk7CiAgbG9hZCgpOwogIGV2ZXJ5KGxvYWQsIDYwMDApOwp9Cgphc3luYyBmdW5jdGlvbiBwYWdlQ29udmVyc2F0aW9uKHYsIGN0eCwgY2lkKSB7CiAgdi5zdHlsZS5wYWRkaW5nID0gIjAiOwogIHYuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9ImNoYXQiPjxkaXYgY2xhc3M9ImNoYXQtaGVhZCI+PGJ1dHRvbiBjbGFzcz0iYmFjayIgaWQ9ImJrIiBhcmlhLWxhYmVsPSJPcnFhZ2EiPiR7SUMuYmFja308L2J1dHRvbj4KICAgIDxkaXYgY2xhc3M9ImF2YXRhciIgaWQ9ImF2IiBzdHlsZT0id2lkdGg6NDBweDtoZWlnaHQ6NDBweDtmb250LXNpemU6MTZweCI+PzwvZGl2PgogICAgPGRpdiBjbGFzcz0iZ3JvdyIgc3R5bGU9Im1pbi13aWR0aDowIj48YiBpZD0iY24iPuKApjwvYj48ZGl2IGNsYXNzPSJzbWFsbCBtdXRlZCIgaWQ9ImNwIj48L2Rpdj48L2Rpdj48L2Rpdj4KICAgIDxkaXYgY2xhc3M9Im1zZ3MiIGlkPSJtc2dzIj48L2Rpdj4KICAgIDxmb3JtIGNsYXNzPSJjb21wb3NlciIgaWQ9ImNmIj48aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0iY3QiIHBsYWNlaG9sZGVyPSJYYWJhciB5b3ppbmfigKYiIG1heGxlbmd0aD0iMjAwMCIgYXV0b2NvbXBsZXRlPSJvZmYiPjxidXR0b24gY2xhc3M9InNlbmQiIGFyaWEtbGFiZWw9Ill1Ym9yaXNoIj4ke0lDLnNlbmR9PC9idXR0b24+PC9mb3JtPjwvZGl2PmA7CiAgJCgiI2JrIikub25jbGljayA9ICgpID0+IHsgbG9jYXRpb24uaGFzaCA9ICIjL2NoYXQiOyB9OwogIGxldCBsYXN0SWQgPSAtMSwgZmlyc3QgPSB0cnVlOwogIGNvbnN0IGxvYWQgPSBhc3luYyAoKSA9PiB7CiAgICBsZXQgcjsKICAgIHRyeSB7IHIgPSBhd2FpdCBhcGkoIi9jaGF0cy8iICsgY2lkKTsgfSBjYXRjaCAoZSkgeyBpZiAoZmlyc3QpIHsgdG9hc3QoZS5tZXNzYWdlLCAiZXJyIik7IGxvY2F0aW9uLmhhc2ggPSAiIy9jaGF0IjsgfSByZXR1cm47IH0KICAgIGlmICghY3R4LmFsaXZlKCkgfHwgISQoIiNtc2dzIikpIHJldHVybjsKICAgICQoIiNjbiIpLnRleHRDb250ZW50ID0gci5jdXN0b21lci5uYW1lIHx8ICJNaWpveiI7CiAgICAkKCIjY3AiKS50ZXh0Q29udGVudCA9IHIuY3VzdG9tZXIucGhvbmUgfHwgIiI7CiAgICAkKCIjYXYiKS50ZXh0Q29udGVudCA9IChyLmN1c3RvbWVyLm5hbWUgfHwgIj8iKS50cmltKCkuY2hhckF0KDApLnRvVXBwZXJDYXNlKCk7CiAgICBjb25zdCBsYXN0ID0gci5tZXNzYWdlcy5sZW5ndGggPyByLm1lc3NhZ2VzW3IubWVzc2FnZXMubGVuZ3RoIC0gMV0uaWQgOiAwOwogICAgaWYgKGxhc3QgPT09IGxhc3RJZCkgcmV0dXJuOwogICAgY29uc3QgYm94ID0gJCgiI21zZ3MiKTsKICAgIGNvbnN0IG5lYXJCb3R0b20gPSBib3guc2Nyb2xsSGVpZ2h0IC0gYm94LnNjcm9sbFRvcCAtIGJveC5jbGllbnRIZWlnaHQgPCAxMjA7CiAgICBib3guaW5uZXJIVE1MID0gci5tZXNzYWdlcy5tYXAoKG0pID0+IGA8ZGl2IGNsYXNzPSJtc2cgJHttLnNlbmRlciA9PT0gImFkbWluIiA/ICJhZG1pbiIgOiAiIn0iPiR7aChtLnRleHQpfQogICAgICAke20ub3JkZXJfaWQgPyBgPGJ1dHRvbiBjbGFzcz0iYnRuIGdyZWVuIHNtIiBkYXRhLW9pZD0iJHttLm9yZGVyX2lkfSI+QnV5dXJ0bWFnYSBvJ3Rpc2g8L2J1dHRvbj5gIDogIiJ9PHRpbWU+JHtoaG1tKG0uY3JlYXRlZF9hdCl9PC90aW1lPjwvZGl2PmApLmpvaW4oIiIpIHx8ICc8ZGl2IGNsYXNzPSJlbXB0eSI+WGFiYXJsYXIgeW9cJ3E8L2Rpdj4nOwogICAgaWYgKGZpcnN0IHx8IG5lYXJCb3R0b20pIGJveC5zY3JvbGxUb3AgPSBib3guc2Nyb2xsSGVpZ2h0OwogICAgbGFzdElkID0gbGFzdDsgZmlyc3QgPSBmYWxzZTsKICAgIHJlZnJlc2hTdW1tYXJ5KCk7CiAgfTsKICAkKCIjbXNncyIpLmFkZEV2ZW50TGlzdGVuZXIoImNsaWNrIiwgKGUpID0+IHsgY29uc3QgYiA9IGUudGFyZ2V0LmNsb3Nlc3QoIltkYXRhLW9pZF0iKTsgaWYgKGIpIG9wZW5PcmRlcihOdW1iZXIoYi5kYXRhc2V0Lm9pZCkpOyB9KTsKICAkKCIjY2YiKS5hZGRFdmVudExpc3RlbmVyKCJzdWJtaXQiLCBhc3luYyAoZSkgPT4gewogICAgZS5wcmV2ZW50RGVmYXVsdCgpOwogICAgY29uc3QgaW5wID0gJCgiI2N0IiksIHRleHQgPSBpbnAudmFsdWUudHJpbSgpOwogICAgaWYgKCF0ZXh0KSByZXR1cm47CiAgICBpbnAudmFsdWUgPSAiIjsKICAgIHRyeSB7IGF3YWl0IGFwaSgiL2NoYXRzLyIgKyBjaWQsIHsgbWV0aG9kOiAiUE9TVCIsIGJvZHk6IHsgdGV4dCB9IH0pOyBsYXN0SWQgPSAtMTsgZmlyc3QgPSB0cnVlOyBhd2FpdCBsb2FkKCk7IH0KICAgIGNhdGNoIChlcnIpIHsgZmFpbChlcnIpOyBpbnAudmFsdWUgPSB0ZXh0OyB9CiAgfSk7CiAgYXdhaXQgbG9hZCgpOwogIGV2ZXJ5KGxvYWQsIDMwMDApOwp9CgovKiA9PT09PT09PT09PT0gTUFIU1VMT1RMQVIgPT09PT09PT09PT09ICovCmxldCBwdGFiID0gImNhdHMiLCBwcSA9ICIiOwoKZnVuY3Rpb24gcGFnZVByb2R1Y3RzKHYsIGN0eCkgewogIHYuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9ImNhcmQiPjxkaXYgY2xhc3M9InJvdyBiZXR3ZWVuIiBzdHlsZT0ibWFyZ2luLWJvdHRvbTo2cHgiPjxoMSBzdHlsZT0ibWFyZ2luOjAiPk1haHN1bG90bGFyPC9oMT4KICAgIDxidXR0b24gY2xhc3M9ImJ0biBzbSIgaWQ9InBhZGQiPu+8iyA8c3BhbiBpZD0icGFkZC10Ij48L3NwYW4+PC9idXR0b24+PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJ0YWJzIj48YnV0dG9uIGNsYXNzPSJ0YWIiIGRhdGEtcHQ9ImNhdHMiPkthdGVnb3JpeWFsYXI8L2J1dHRvbj48YnV0dG9uIGNsYXNzPSJ0YWIiIGRhdGEtcHQ9InByb2RzIj5NYWhzdWxvdGxhcjwvYnV0dG9uPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ic2VhcmNoIj48aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0icHEiIHBsYWNlaG9sZGVyPSJOb21pIGJvJ3lpY2hhIHFpZGlyaXNoIiB2YWx1ZT0iJHtoKHBxKX0iPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ibGlzdCIgaWQ9InBsaXN0Ij48ZGl2IGNsYXNzPSJlbXB0eSI+WXVrbGFubW9xZGHigKY8L2Rpdj48L2Rpdj48L2Rpdj5gOwogIGNvbnN0IGRyYXcgPSAoKSA9PiB7CiAgICAkJCgiW2RhdGEtcHRdIiwgdikuZm9yRWFjaCgoYikgPT4gYi5jbGFzc0xpc3QudG9nZ2xlKCJvbiIsIGIuZGF0YXNldC5wdCA9PT0gcHRhYikpOwogICAgJCgiI3BhZGQtdCIpLnRleHRDb250ZW50ID0gcHRhYiA9PT0gImNhdHMiID8gIkthdGVnb3JpeWEgcW8nc2hpc2giIDogIk1haHN1bG90IHFvJ3NoaXNoIjsKICAgIGxvYWRQcm9kdWN0cyhjdHgpOwogIH07CiAgJCQoIltkYXRhLXB0XSIsIHYpLmZvckVhY2goKGIpID0+IChiLm9uY2xpY2sgPSAoKSA9PiB7IHB0YWIgPSBiLmRhdGFzZXQucHQ7IGRyYXcoKTsgfSkpOwogIGxldCBkZWI7CiAgJCgiI3BxIikuYWRkRXZlbnRMaXN0ZW5lcigiaW5wdXQiLCAoZSkgPT4geyBjbGVhclRpbWVvdXQoZGViKTsgZGViID0gc2V0VGltZW91dCgoKSA9PiB7IHBxID0gZS50YXJnZXQudmFsdWUudHJpbSgpOyBsb2FkUHJvZHVjdHMoY3R4KTsgfSwgMjUwKTsgfSk7CiAgJCgiI3BhZGQiKS5vbmNsaWNrID0gKCkgPT4gKHB0YWIgPT09ICJjYXRzIiA/IGNhdGVnb3J5Rm9ybShudWxsLCAoKSA9PiBsb2FkUHJvZHVjdHMoY3R4KSkgOiBwcm9kdWN0Rm9ybShudWxsLCAoKSA9PiBsb2FkUHJvZHVjdHMoY3R4KSkpOwogICQoIiNwbGlzdCIpLmFkZEV2ZW50TGlzdGVuZXIoImNsaWNrIiwgKGUpID0+IHsKICAgIGNvbnN0IGl0ID0gZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtZWlkXSIpOwogICAgaWYgKCFpdCkgcmV0dXJuOwogICAgY29uc3QgaWQgPSBOdW1iZXIoaXQuZGF0YXNldC5laWQpOwogICAgcHRhYiA9PT0gImNhdHMiID8gY2F0ZWdvcnlGb3JtKGlkLCAoKSA9PiBsb2FkUHJvZHVjdHMoY3R4KSkgOiBwcm9kdWN0Rm9ybShpZCwgKCkgPT4gbG9hZFByb2R1Y3RzKGN0eCkpOwogIH0pOwogIGRyYXcoKTsKfQoKY29uc3QgdGh1bWIgPSAoc3JjLCBsYWJlbCkgPT4gc3JjID8gYDxpbWcgY2xhc3M9InRodW1iIiBzcmM9IiR7aChzcmMpfSIgYWx0PSIiIGxvYWRpbmc9ImxhenkiPmAgOiBgPGRpdiBjbGFzcz0idGh1bWIiPiR7aCgobGFiZWwgfHwgIj8iKS5jaGFyQXQoMCkudG9VcHBlckNhc2UoKSl9PC9kaXY+YDsKCmFzeW5jIGZ1bmN0aW9uIGxvYWRQcm9kdWN0cyhjdHgpIHsKICBjb25zdCBsaXN0ID0gJCgiI3BsaXN0Iik7CiAgaWYgKCFsaXN0KSByZXR1cm47CiAgY29uc3QgdGFiID0gcHRhYjsKICB0cnkgewogICAgaWYgKHRhYiA9PT0gImNhdHMiKSB7CiAgICAgIGNvbnN0IGNhdHMgPSBhd2FpdCBhcGkoIi9jYXRlZ29yaWVzIik7CiAgICAgIGlmICghY3R4LmFsaXZlKCkgfHwgcHRhYiAhPT0gdGFiIHx8ICEkKCIjcGxpc3QiKSkgcmV0dXJuOwogICAgICBjb25zdCBxID0gcHEudG9Mb3dlckNhc2UoKTsKICAgICAgY29uc3QgdG9wcyA9IGNhdHMuZmlsdGVyKChjKSA9PiAhYy5wYXJlbnRfaWQpOwogICAgICBjb25zdCByb3dzID0gW107CiAgICAgIGZvciAoY29uc3QgdCBvZiB0b3BzKSB7CiAgICAgICAgcm93cy5wdXNoKHsgYzogdCwgc3ViOiBmYWxzZSB9KTsKICAgICAgICBmb3IgKGNvbnN0IHMgb2YgY2F0cy5maWx0ZXIoKHgpID0+IHgucGFyZW50X2lkID09PSB0LmlkKSkgcm93cy5wdXNoKHsgYzogcywgc3ViOiB0cnVlIH0pOwogICAgICB9CiAgICAgIGNvbnN0IHNob3duID0gcm93cy5maWx0ZXIoKHIpID0+ICFxIHx8IHIuYy5uYW1lLnRvTG93ZXJDYXNlKCkuaW5jbHVkZXMocSkpOwogICAgICAkKCIjcGxpc3QiKS5pbm5lckhUTUwgPSBzaG93bi5sZW5ndGggPyBzaG93bi5tYXAoKHsgYywgc3ViIH0pID0+IGA8ZGl2IGNsYXNzPSJpdGVtIiBkYXRhLWVpZD0iJHtjLmlkfSIgJHtzdWIgPyAnc3R5bGU9InBhZGRpbmctbGVmdDozNHB4IicgOiAiIn0+CiAgICAgICAgICAke3RodW1iKGMuaW1hZ2UsIGMubmFtZSl9PGRpdiBjbGFzcz0iZ3JvdyI+PGRpdiBjbGFzcz0ibmFtZSI+JHtzdWIgPyAi4oazICIgOiAiIn0ke2goYy5uYW1lKX08L2Rpdj4KICAgICAgICAgIDxkaXYgY2xhc3M9InNtYWxsIG11dGVkIj4ke2Muc3ViX2NvdW50fSBzdWIga2F0ZWdvcml5YSDCtyAke2MucHJvZHVjdF9jb3VudH0gbWFoc3Vsb3Q8L2Rpdj48L2Rpdj4KICAgICAgICAgIDxidXR0b24gY2xhc3M9ImVkaXQiIGFyaWEtbGFiZWw9IlRhaHJpcmxhc2giPiR7SUMuZWRpdH08L2J1dHRvbj48L2Rpdj5gKS5qb2luKCIiKQogICAgICAgIDogJzxkaXYgY2xhc3M9ImVtcHR5Ij5LYXRlZ29yaXlhbGFyIHlvXCdxLiAiS2F0ZWdvcml5YSBxb1wnc2hpc2giIHR1Z21hc2luaSBib3NpbmcuPC9kaXY+JzsKICAgIH0gZWxzZSB7CiAgICAgIGNvbnN0IGl0ZW1zID0gYXdhaXQgYXBpKCIvcHJvZHVjdHM/cT0iICsgZW5jb2RlVVJJQ29tcG9uZW50KHBxKSk7CiAgICAgIGlmICghY3R4LmFsaXZlKCkgfHwgcHRhYiAhPT0gdGFiIHx8ICEkKCIjcGxpc3QiKSkgcmV0dXJuOwogICAgICAkKCIjcGxpc3QiKS5pbm5lckhUTUwgPSBpdGVtcy5sZW5ndGggPyBpdGVtcy5tYXAoKHApID0+IGA8ZGl2IGNsYXNzPSJpdGVtICR7cC5hY3RpdmUgPyAiIiA6ICJvZmYifSIgZGF0YS1laWQ9IiR7cC5pZH0iPgogICAgICAgICAgJHt0aHVtYihwLmltYWdlLCBwLm5hbWUpfTxkaXYgY2xhc3M9Imdyb3ciPjxkaXYgY2xhc3M9Im5hbWUiPiR7aChwLm5hbWUpfTwvZGl2PgogICAgICAgICAgPGRpdiBjbGFzcz0ic21hbGwgbXV0ZWQiPiR7aChwLmNhdGVnb3J5X25hbWUgfHwgIkthdGVnb3JpeWFzaXoiKX0gwrcgJHtwLnN0b2NrID09PSBudWxsID8gImNoZWtzaXoiIDogInFvbGRpcTogIiArIHAuc3RvY2t9JHtwLmFjdGl2ZSA/ICIiIDogIiDCtyB5YXNoaXJpbiJ9PC9kaXY+CiAgICAgICAgICA8ZGl2IGNsYXNzPSJzbWFsbCI+PGI+JHttb25leShwLnByaWNlKX08L2I+IFVaUzwvZGl2PjwvZGl2PgogICAgICAgICAgPGJ1dHRvbiBjbGFzcz0iZWRpdCIgYXJpYS1sYWJlbD0iVGFocmlybGFzaCI+JHtJQy5lZGl0fTwvYnV0dG9uPjwvZGl2PmApLmpvaW4oIiIpCiAgICAgICAgOiAnPGRpdiBjbGFzcz0iZW1wdHkiPk1haHN1bG90bGFyIHlvXCdxLiAiTWFoc3Vsb3QgcW9cJ3NoaXNoIiB0dWdtYXNpbmkgYm9zaW5nLjwvZGl2Pic7CiAgICB9CiAgfSBjYXRjaCAoZSkgeyBpZiAoJCgiI3BsaXN0IikpICQoIiNwbGlzdCIpLmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJlbXB0eSI+JHtoKGUubWVzc2FnZSl9PC9kaXY+YDsgfQp9CgovKiByYXNtIHl1a2xhc2ggKGtpY2hyYXl0aXJpYikgKi8KYXN5bmMgZnVuY3Rpb24gc2hyaW5rKGZpbGUsIG1heCA9IDEyMDApIHsKICBpZiAoIS9eaW1hZ2VcLyhqcGVnfHBuZ3x3ZWJwKSQvLnRlc3QoZmlsZS50eXBlKSkgcmV0dXJuIGZpbGU7CiAgdHJ5IHsKICAgIGNvbnN0IGJtcCA9IGF3YWl0IGNyZWF0ZUltYWdlQml0bWFwKGZpbGUpOwogICAgY29uc3QgayA9IE1hdGgubWluKDEsIG1heCAvIE1hdGgubWF4KGJtcC53aWR0aCwgYm1wLmhlaWdodCkpOwogICAgY29uc3QgY3YgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCJjYW52YXMiKTsKICAgIGN2LndpZHRoID0gTWF0aC5yb3VuZChibXAud2lkdGggKiBrKTsgY3YuaGVpZ2h0ID0gTWF0aC5yb3VuZChibXAuaGVpZ2h0ICogayk7CiAgICBjb25zdCBnID0gY3YuZ2V0Q29udGV4dCgiMmQiKTsKICAgIGcuZmlsbFN0eWxlID0gIiNmZmYiOyBnLmZpbGxSZWN0KDAsIDAsIGN2LndpZHRoLCBjdi5oZWlnaHQpOwogICAgZy5kcmF3SW1hZ2UoYm1wLCAwLCAwLCBjdi53aWR0aCwgY3YuaGVpZ2h0KTsKICAgIGNvbnN0IGJsb2IgPSBhd2FpdCBuZXcgUHJvbWlzZSgocmVzKSA9PiBjdi50b0Jsb2IocmVzLCAiaW1hZ2UvanBlZyIsIDAuODYpKTsKICAgIHJldHVybiBibG9iIHx8IGZpbGU7CiAgfSBjYXRjaCB7IHJldHVybiBmaWxlOyB9Cn0KZnVuY3Rpb24gaW1hZ2VQaWNrZXIoYm94LCB1cmwpIHsKICBjb25zdCBzdCA9IHsgdXJsOiB1cmwgfHwgbnVsbCwgYnVzeTogZmFsc2UgfTsKICBjb25zdCBkcmF3ID0gKCkgPT4gewogICAgYm94LmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJpbWdwaWNrIj4ke3N0LnVybCA/IGA8aW1nIHNyYz0iJHtoKHN0LnVybCl9IiBhbHQ9IiI+YCA6ICc8ZGl2IGNsYXNzPSJwaCI+UmFzbSB5b1wncTwvZGl2Pid9CiAgICAgIDxkaXY+PGxhYmVsIGNsYXNzPSJidG4gZ2hvc3Qgc20iIHN0eWxlPSJjdXJzb3I6cG9pbnRlciI+JHtzdC5idXN5ID8gIll1a2xhbm1vcWRh4oCmIiA6ICLwn5O3IFJhc20gdGFubGFzaCJ9PGlucHV0IHR5cGU9ImZpbGUiIGFjY2VwdD0iaW1hZ2UvKiIgaGlkZGVuPjwvbGFiZWw+CiAgICAgICR7c3QudXJsID8gJzxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuIGdob3N0IHNtIiBkYXRhLXJtIHN0eWxlPSJtYXJnaW4tbGVmdDo2cHgiPk9cJ2NoaXJpc2g8L2J1dHRvbj4nIDogIiJ9PC9kaXY+PC9kaXY+YDsKICAgICQoImlucHV0IiwgYm94KS5vbmNoYW5nZSA9IGFzeW5jIChlKSA9PiB7CiAgICAgIGNvbnN0IGYgPSBlLnRhcmdldC5maWxlc1swXTsKICAgICAgaWYgKCFmKSByZXR1cm47CiAgICAgIHN0LmJ1c3kgPSB0cnVlOyBkcmF3KCk7CiAgICAgIHRyeSB7CiAgICAgICAgY29uc3QgYmxvYiA9IGF3YWl0IHNocmluayhmKTsKICAgICAgICBpZiAoYmxvYi5zaXplID4gNy41ICogMTAyNCAqIDEwMjQpIHRocm93IG5ldyBFcnJvcigiUmFzbSBoYWptaSBqdWRhIGthdHRhICg3IE1CIGdhY2hhKSIpOwogICAgICAgIGNvbnN0IHIgPSBhd2FpdCBhcGkoIi91cGxvYWQiLCB7IG1ldGhvZDogIlBPU1QiLCByYXc6IGJsb2IsIHR5cGU6IGJsb2IudHlwZSB8fCAiaW1hZ2UvanBlZyIgfSk7CiAgICAgICAgc3QudXJsID0gci51cmw7CiAgICAgIH0gY2F0Y2ggKGVycikgeyBmYWlsKGVycik7IH0KICAgICAgc3QuYnVzeSA9IGZhbHNlOyBkcmF3KCk7CiAgICB9OwogICAgY29uc3Qgcm0gPSAkKCJbZGF0YS1ybV0iLCBib3gpOwogICAgaWYgKHJtKSBybS5vbmNsaWNrID0gKCkgPT4geyBzdC51cmwgPSBudWxsOyBkcmF3KCk7IH07CiAgfTsKICBkcmF3KCk7CiAgcmV0dXJuIHN0Owp9Cgphc3luYyBmdW5jdGlvbiBjYXRlZ29yeUZvcm0oaWQsIGRvbmUpIHsKICBsZXQgY2F0cyA9IFtdOwogIHRyeSB7IGNhdHMgPSBhd2FpdCBhcGkoIi9jYXRlZ29yaWVzIik7IH0gY2F0Y2ggKGUpIHsgcmV0dXJuIGZhaWwoZSk7IH0KICBjb25zdCBjID0gaWQgPyBjYXRzLmZpbmQoKHgpID0+IHguaWQgPT09IGlkKSA6IG51bGw7CiAgaWYgKGlkICYmICFjKSByZXR1cm47CiAgY29uc3QgaGFzU3ViID0gYyAmJiBjLnN1Yl9jb3VudCA+IDA7CiAgY29uc3QgcGFyZW50cyA9IGNhdHMuZmlsdGVyKCh4KSA9PiAheC5wYXJlbnRfaWQgJiYgeC5pZCAhPT0gaWQpOwogIGNvbnN0IHsgc2gsIGNsb3NlIH0gPSBvcGVuU2hlZXQoYDxoMj4ke2MgPyAiS2F0ZWdvcml5YW5pIHRhaHJpcmxhc2giIDogIllhbmdpIGthdGVnb3JpeWEifTwvaDI+CiAgICA8ZGl2IGlkPSJpcCI+PC9kaXY+CiAgICA8bGFiZWwgY2xhc3M9ImYiPk5vbWk8aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0iZi1uYW1lIiBtYXhsZW5ndGg9IjgwIiB2YWx1ZT0iJHtoKGMgPyBjLm5hbWUgOiAiIil9Ij48L2xhYmVsPgogICAgPGxhYmVsIGNsYXNzPSJmIj5Bc29zaXkga2F0ZWdvcml5YSAoc3ViLWthdGVnb3JpeWEgYm8nbHNhKQogICAgICA8c2VsZWN0IGNsYXNzPSJzZWxlY3QiIGlkPSJmLXBhcmVudCIgJHtoYXNTdWIgPyAiZGlzYWJsZWQiIDogIiJ9PjxvcHRpb24gdmFsdWU9IiI+4oCUIFlvJ3EgKGFzb3NpeSBrYXRlZ29yaXlhKSDigJQ8L29wdGlvbj4KICAgICAgJHtwYXJlbnRzLm1hcCgocCkgPT4gYDxvcHRpb24gdmFsdWU9IiR7cC5pZH0iICR7YyAmJiBjLnBhcmVudF9pZCA9PT0gcC5pZCA/ICJzZWxlY3RlZCIgOiAiIn0+JHtoKHAubmFtZSl9PC9vcHRpb24+YCkuam9pbigiIil9PC9zZWxlY3Q+PC9sYWJlbD4KICAgIDxkaXYgY2xhc3M9InJvdyIgc3R5bGU9Im1hcmdpbi10b3A6NnB4Ij48YnV0dG9uIGNsYXNzPSJidG4gZ3JvdyIgaWQ9ImYtc2F2ZSIgc3R5bGU9ImZsZXg6MSI+U2FxbGFzaDwvYnV0dG9uPiR7YyA/ICc8YnV0dG9uIGNsYXNzPSJidG4gcmVkIiBpZD0iZi1kZWwiPk9cJ2NoaXJpc2g8L2J1dHRvbj4nIDogIiJ9PC9kaXY+YCk7CiAgY29uc3QgcGljayA9IGltYWdlUGlja2VyKCQoIiNpcCIsIHNoKSwgYyAmJiBjLmltYWdlKTsKICAkKCIjZi1zYXZlIiwgc2gpLm9uY2xpY2sgPSBhc3luYyAoZSkgPT4gewogICAgaWYgKHBpY2suYnVzeSkgcmV0dXJuIHRvYXN0KCJSYXNtIHl1a2xhbm1vcWRhLCBiaXJveiBrdXRpbmciKTsKICAgIGNvbnN0IGJvZHkgPSB7IG5hbWU6ICQoIiNmLW5hbWUiLCBzaCkudmFsdWUudHJpbSgpLCBwYXJlbnRfaWQ6ICQoIiNmLXBhcmVudCIsIHNoKS52YWx1ZSB8fCBudWxsLCBpbWFnZTogcGljay51cmwgfTsKICAgIGUudGFyZ2V0LmRpc2FibGVkID0gdHJ1ZTsKICAgIHRyeSB7IGF3YWl0IGFwaShjID8gIi9jYXRlZ29yaWVzLyIgKyBpZCA6ICIvY2F0ZWdvcmllcyIsIHsgbWV0aG9kOiBjID8gIlBVVCIgOiAiUE9TVCIsIGJvZHkgfSk7IHRvYXN0KCJTYXFsYW5kaSIsICJvayIpOyBjbG9zZSgpOyBkb25lKCk7IH0KICAgIGNhdGNoIChlcnIpIHsgZmFpbChlcnIpOyBlLnRhcmdldC5kaXNhYmxlZCA9IGZhbHNlOyB9CiAgfTsKICBjb25zdCBkZWwgPSAkKCIjZi1kZWwiLCBzaCk7CiAgaWYgKGRlbCkgZGVsLm9uY2xpY2sgPSBhc3luYyAoKSA9PiB7CiAgICBpZiAoIWNvbmZpcm0oYCIke2MubmFtZX0iIGthdGVnb3JpeWFzaW5pIG8nY2hpcmFzaXptaT9gKSkgcmV0dXJuOwogICAgdHJ5IHsgYXdhaXQgYXBpKCIvY2F0ZWdvcmllcy8iICsgaWQsIHsgbWV0aG9kOiAiREVMRVRFIiB9KTsgdG9hc3QoIk8nY2hpcmlsZGkiLCAib2siKTsgY2xvc2UoKTsgZG9uZSgpOyB9IGNhdGNoIChlcnIpIHsgZmFpbChlcnIpOyB9CiAgfTsKfQoKYXN5bmMgZnVuY3Rpb24gcHJvZHVjdEZvcm0oaWQsIGRvbmUpIHsKICBsZXQgY2F0cyA9IFtdLCBwID0gbnVsbDsKICB0cnkgewogICAgY2F0cyA9IGF3YWl0IGFwaSgiL2NhdGVnb3JpZXMiKTsKICAgIGlmIChpZCkgcCA9IChhd2FpdCBhcGkoIi9wcm9kdWN0cyIpKS5maW5kKCh4KSA9PiB4LmlkID09PSBpZCk7CiAgfSBjYXRjaCAoZSkgeyByZXR1cm4gZmFpbChlKTsgfQogIGlmIChpZCAmJiAhcCkgcmV0dXJuIHRvYXN0KCJNYWhzdWxvdCB0b3BpbG1hZGkiLCAiZXJyIik7CiAgY29uc3QgdG9wcyA9IGNhdHMuZmlsdGVyKCh4KSA9PiAheC5wYXJlbnRfaWQpOwogIGNvbnN0IG9wdHMgPSB0b3BzLm1hcCgodCkgPT4gYDxvcHRpb24gdmFsdWU9IiR7dC5pZH0iICR7cCAmJiBwLmNhdGVnb3J5X2lkID09PSB0LmlkID8gInNlbGVjdGVkIiA6ICIifT4ke2godC5uYW1lKX08L29wdGlvbj5gICsKICAgIGNhdHMuZmlsdGVyKChzKSA9PiBzLnBhcmVudF9pZCA9PT0gdC5pZCkubWFwKChzKSA9PiBgPG9wdGlvbiB2YWx1ZT0iJHtzLmlkfSIgJHtwICYmIHAuY2F0ZWdvcnlfaWQgPT09IHMuaWQgPyAic2VsZWN0ZWQiIDogIiJ9PiZuYnNwOyZuYnNwO+KGsyAke2gocy5uYW1lKX08L29wdGlvbj5gKS5qb2luKCIiKSkuam9pbigiIik7CiAgY29uc3QgeyBzaCwgY2xvc2UgfSA9IG9wZW5TaGVldChgPGgyPiR7cCA/ICJNYWhzdWxvdG5pIHRhaHJpcmxhc2giIDogIllhbmdpIG1haHN1bG90In08L2gyPgogICAgPGRpdiBpZD0iaXAiPjwvZGl2PgogICAgPGxhYmVsIGNsYXNzPSJmIj5Ob21pPGlucHV0IGNsYXNzPSJpbnB1dCIgaWQ9ImYtbmFtZSIgbWF4bGVuZ3RoPSIxMjAiIHZhbHVlPSIke2gocCA/IHAubmFtZSA6ICIiKX0iPjwvbGFiZWw+CiAgICA8bGFiZWwgY2xhc3M9ImYiPkthdGVnb3JpeWE8c2VsZWN0IGNsYXNzPSJzZWxlY3QiIGlkPSJmLWNhdCI+PG9wdGlvbiB2YWx1ZT0iIj7igJQgS2F0ZWdvcml5YXNpeiDigJQ8L29wdGlvbj4ke29wdHN9PC9zZWxlY3Q+PC9sYWJlbD4KICAgIDxkaXYgY2xhc3M9InJvdyI+PGxhYmVsIGNsYXNzPSJmIiBzdHlsZT0iZmxleDoxIj5OYXJ4aSAoVVpTKTxpbnB1dCBjbGFzcz0iaW5wdXQiIGlkPSJmLXByaWNlIiBpbnB1dG1vZGU9Im51bWVyaWMiIHZhbHVlPSIke3AgPyBwLnByaWNlIDogIiJ9Ij48L2xhYmVsPgogICAgPGxhYmVsIGNsYXNzPSJmIiBzdHlsZT0iZmxleDoxIj5UYW5uYXJ4aSAoVVpTKTxpbnB1dCBjbGFzcz0iaW5wdXQiIGlkPSJmLWNvc3QiIGlucHV0bW9kZT0ibnVtZXJpYyIgdmFsdWU9IiR7cCA/IHAuY29zdCA6ICIifSIgcGxhY2Vob2xkZXI9IjAiPjwvbGFiZWw+PC9kaXY+CiAgICA8bGFiZWwgY2xhc3M9ImYiPlFvbGRpcSAoYm8nc2ggPSBjaGVrc2l6KTxpbnB1dCBjbGFzcz0iaW5wdXQiIGlkPSJmLXN0b2NrIiBpbnB1dG1vZGU9Im51bWVyaWMiIHZhbHVlPSIke3AgJiYgcC5zdG9jayAhPT0gbnVsbCA/IHAuc3RvY2sgOiAiIn0iPjwvbGFiZWw+CiAgICA8bGFiZWwgY2xhc3M9ImYiPlRhdnNpZjx0ZXh0YXJlYSBjbGFzcz0idGV4dGFyZWEiIGlkPSJmLWRlc2MiIG1heGxlbmd0aD0iMjAwMCI+JHtoKHAgPyBwLmRlc2NyaXB0aW9uIDogIiIpfTwvdGV4dGFyZWE+PC9sYWJlbD4KICAgIDxsYWJlbCBjbGFzcz0ic3ciPjxpbnB1dCB0eXBlPSJjaGVja2JveCIgaWQ9ImYtYWN0IiAkeyFwIHx8IHAuYWN0aXZlID8gImNoZWNrZWQiIDogIiJ9PiBTb3R1dmRhIChkbydrb25kYSBrbydyaW5hZGkpPC9sYWJlbD4KICAgIDxkaXYgY2xhc3M9InJvdyI+PGJ1dHRvbiBjbGFzcz0iYnRuIiBpZD0iZi1zYXZlIiBzdHlsZT0iZmxleDoxIj5TYXFsYXNoPC9idXR0b24+JHtwID8gJzxidXR0b24gY2xhc3M9ImJ0biByZWQiIGlkPSJmLWRlbCI+T1wnY2hpcmlzaDwvYnV0dG9uPicgOiAiIn08L2Rpdj5gKTsKICBjb25zdCBwaWNrID0gaW1hZ2VQaWNrZXIoJCgiI2lwIiwgc2gpLCBwICYmIHAuaW1hZ2UpOwogIGNvbnN0IG51bSA9IChzZWwpID0+ICQoc2VsLCBzaCkudmFsdWUucmVwbGFjZSgvW1xzLF0vZywgIiIpOwogICQoIiNmLXNhdmUiLCBzaCkub25jbGljayA9IGFzeW5jIChlKSA9PiB7CiAgICBpZiAocGljay5idXN5KSByZXR1cm4gdG9hc3QoIlJhc20geXVrbGFubW9xZGEsIGJpcm96IGt1dGluZyIpOwogICAgY29uc3QgYm9keSA9IHsKICAgICAgbmFtZTogJCgiI2YtbmFtZSIsIHNoKS52YWx1ZS50cmltKCksIGNhdGVnb3J5X2lkOiAkKCIjZi1jYXQiLCBzaCkudmFsdWUgfHwgbnVsbCwKICAgICAgcHJpY2U6IG51bSgiI2YtcHJpY2UiKSwgY29zdDogbnVtKCIjZi1jb3N0IikgfHwgIjAiLCBzdG9jazogbnVtKCIjZi1zdG9jayIpLAogICAgICBkZXNjcmlwdGlvbjogJCgiI2YtZGVzYyIsIHNoKS52YWx1ZSwgaW1hZ2U6IHBpY2sudXJsLCBhY3RpdmU6ICQoIiNmLWFjdCIsIHNoKS5jaGVja2VkLAogICAgfTsKICAgIGlmIChib2R5LnByaWNlID09PSAiIikgcmV0dXJuIHRvYXN0KCJOYXJ4bmkga2lyaXRpbmciLCAiZXJyIik7CiAgICBlLnRhcmdldC5kaXNhYmxlZCA9IHRydWU7CiAgICB0cnkgeyBhd2FpdCBhcGkocCA/ICIvcHJvZHVjdHMvIiArIGlkIDogIi9wcm9kdWN0cyIsIHsgbWV0aG9kOiBwID8gIlBVVCIgOiAiUE9TVCIsIGJvZHkgfSk7IHRvYXN0KCJTYXFsYW5kaSIsICJvayIpOyBjbG9zZSgpOyBkb25lKCk7IH0KICAgIGNhdGNoIChlcnIpIHsgZmFpbChlcnIpOyBlLnRhcmdldC5kaXNhYmxlZCA9IGZhbHNlOyB9CiAgfTsKICBjb25zdCBkZWwgPSAkKCIjZi1kZWwiLCBzaCk7CiAgaWYgKGRlbCkgZGVsLm9uY2xpY2sgPSBhc3luYyAoKSA9PiB7CiAgICBpZiAoIWNvbmZpcm0oYCIke3AubmFtZX0iIG1haHN1bG90aW5pIG8nY2hpcmFzaXptaT9gKSkgcmV0dXJuOwogICAgdHJ5IHsKICAgICAgY29uc3QgciA9IGF3YWl0IGFwaSgiL3Byb2R1Y3RzLyIgKyBpZCwgeyBtZXRob2Q6ICJERUxFVEUiIH0pOwogICAgICB0b2FzdChyLmhpZGRlbiA/ICJCdXl1cnRtYWxhcmRhIGlzaGxhdGlsZ2FuaSB1Y2h1biB5YXNoaXJpbGRpIiA6ICJPJ2NoaXJpbGRpIiwgIm9rIik7CiAgICAgIGNsb3NlKCk7IGRvbmUoKTsKICAgIH0gY2F0Y2ggKGVycikgeyBmYWlsKGVycik7IH0KICB9Owp9CgovKiA9PT09PT09PT09PT0gTUVOWVUgKHNvemxhbWFsYXIpID09PT09PT09PT09PSAqLwphc3luYyBmdW5jdGlvbiBwYWdlTWVudSh2LCBjdHgpIHsKICBsZXQgczsKICB0cnkgeyBzID0gYXdhaXQgYXBpKCIvc2V0dGluZ3MiKTsgfSBjYXRjaCAoZSkgeyB2LmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJlbXB0eSI+JHtoKGUubWVzc2FnZSl9PC9kaXY+YDsgcmV0dXJuOyB9CiAgaWYgKCFjdHguYWxpdmUoKSkgcmV0dXJuOwogIHYuaW5uZXJIVE1MID0gYAogIDxkaXYgY2xhc3M9ImNhcmQiPjxoMSBzdHlsZT0ibWFyZ2luLXRvcDowIj5Ebydrb24gc296bGFtYWxhcmk8L2gxPgogICAgPGxhYmVsIGNsYXNzPSJmIj5Ebydrb24gbm9taTxpbnB1dCBjbGFzcz0iaW5wdXQiIGlkPSJzLW5hbWUiIG1heGxlbmd0aD0iNjAiIHZhbHVlPSIke2gocy5zaG9wX25hbWUpfSI+PC9sYWJlbD4KICAgIDxsYWJlbCBjbGFzcz0iZiI+RG8na29uIG1hbnppbGk8aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0icy1hZGRyIiBtYXhsZW5ndGg9IjIwMCIgdmFsdWU9IiR7aChzLnNob3BfYWRkcmVzcyl9Ij48L2xhYmVsPgogICAgPGxhYmVsIGNsYXNzPSJmIj5UZWxlZm9uPGlucHV0IGNsYXNzPSJpbnB1dCIgaWQ9InMtcGhvbmUiIG1heGxlbmd0aD0iMzAiIHZhbHVlPSIke2gocy5zaG9wX3Bob25lKX0iPjwvbGFiZWw+CiAgICA8ZGl2IGNsYXNzPSJyb3ciPjxsYWJlbCBjbGFzcz0iZiIgc3R5bGU9ImZsZXg6MSI+WWV0a2F6aWIgYmVyaXNoIG5hcnhpPGlucHV0IGNsYXNzPSJpbnB1dCIgaWQ9InMtZmVlIiBpbnB1dG1vZGU9Im51bWVyaWMiIHZhbHVlPSIke3MuZGVsaXZlcnlfZmVlfSI+PC9sYWJlbD4KICAgIDxsYWJlbCBjbGFzcz0iZiIgc3R5bGU9ImZsZXg6MSI+QmVwdWwgeWV0a2F6aXNoIChkYW4pPGlucHV0IGNsYXNzPSJpbnB1dCIgaWQ9InMtZnJlZSIgaW5wdXRtb2RlPSJudW1lcmljIiB2YWx1ZT0iJHtzLmZyZWVfZGVsaXZlcnlfZnJvbX0iPjwvbGFiZWw+PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJzbWFsbCBtdXRlZCIgc3R5bGU9Im1hcmdpbjotNnB4IDAgMTJweCI+QmVwdWwgeWV0a2F6aXNoOiBzaHUgc3VtbWFkYW4geXVxb3JpIGJ1eXVydG1hbGFyZGEgeWV0a2F6aWIgYmVyaXNoIGJlcHVsLiAwID0gbydjaGlyaWxnYW4uPC9kaXY+CiAgICA8bGFiZWwgY2xhc3M9ImYiPkJvdGRhZ2kgc2Fsb21sYXNoaXNoIG1hdG5pPHRleHRhcmVhIGNsYXNzPSJ0ZXh0YXJlYSIgaWQ9InMtd2VsIiBtYXhsZW5ndGg9IjUwMCI+JHtoKHMud2VsY29tZV90ZXh0KX08L3RleHRhcmVhPjwvbGFiZWw+CiAgICA8YnV0dG9uIGNsYXNzPSJidG4gYmxvY2siIGlkPSJzLXNhdmUiPlNhcWxhc2g8L2J1dHRvbj48L2Rpdj4KICA8ZGl2IGNsYXNzPSJjYXJkIj48Yj5QYXJvbG5pIG8nemdhcnRpcmlzaDwvYj4KICAgIDxsYWJlbCBjbGFzcz0iZiIgc3R5bGU9Im1hcmdpbi10b3A6MTBweCI+Sm9yaXkgcGFyb2w8aW5wdXQgY2xhc3M9ImlucHV0IiB0eXBlPSJwYXNzd29yZCIgaWQ9InAtY3VyIiBhdXRvY29tcGxldGU9ImN1cnJlbnQtcGFzc3dvcmQiPjwvbGFiZWw+CiAgICA8bGFiZWwgY2xhc3M9ImYiPllhbmdpIHBhcm9sIChrYW1pZGEgNiBiZWxnaSk8aW5wdXQgY2xhc3M9ImlucHV0IiB0eXBlPSJwYXNzd29yZCIgaWQ9InAtbmV3IiBhdXRvY29tcGxldGU9Im5ldy1wYXNzd29yZCI+PC9sYWJlbD4KICAgIDxidXR0b24gY2xhc3M9ImJ0biBibG9jayBnaG9zdCIgaWQ9InAtc2F2ZSI+UGFyb2xuaSBhbG1hc2h0aXJpc2g8L2J1dHRvbj48L2Rpdj4KICA8ZGl2IGNsYXNzPSJjYXJkIj48YSBjbGFzcz0iYnRuIGdob3N0IGJsb2NrIiBocmVmPSIke2gocy5zaG9wX3VybCB8fCAnL3Nob3AvJyl9IiB0YXJnZXQ9Il9ibGFuayIgcmVsPSJub29wZW5lciIgc3R5bGU9InRleHQtZGVjb3JhdGlvbjpub25lO21hcmdpbi1ib3R0b206MTBweCI+8J+bjSBEbydrb25uaSBvY2hpc2g8L2E+CiAgICA8YnV0dG9uIGNsYXNzPSJidG4gcmVkIGJsb2NrIiBpZD0ibG9nb3V0Ij5DaGlxaXNoPC9idXR0b24+PC9kaXY+YDsKICBjb25zdCBudW0gPSAoaWQpID0+ICQoaWQpLnZhbHVlLnJlcGxhY2UoL1tccyxdL2csICIiKSB8fCAiMCI7CiAgJCgiI3Mtc2F2ZSIpLm9uY2xpY2sgPSBhc3luYyAoZSkgPT4gewogICAgZS50YXJnZXQuZGlzYWJsZWQgPSB0cnVlOwogICAgdHJ5IHsKICAgICAgYXdhaXQgYXBpKCIvc2V0dGluZ3MiLCB7IG1ldGhvZDogIlBVVCIsIGJvZHk6IHsgc2hvcF9uYW1lOiAkKCIjcy1uYW1lIikudmFsdWUsIHNob3BfYWRkcmVzczogJCgiI3MtYWRkciIpLnZhbHVlLCBzaG9wX3Bob25lOiAkKCIjcy1waG9uZSIpLnZhbHVlLAogICAgICAgIGRlbGl2ZXJ5X2ZlZTogbnVtKCIjcy1mZWUiKSwgZnJlZV9kZWxpdmVyeV9mcm9tOiBudW0oIiNzLWZyZWUiKSwgd2VsY29tZV90ZXh0OiAkKCIjcy13ZWwiKS52YWx1ZSB9IH0pOwogICAgICBzaG9wTmFtZSA9ICQoIiNzLW5hbWUiKS52YWx1ZS50cmltKCk7ICQoIiNzbiIpLnRleHRDb250ZW50ID0gc2hvcE5hbWU7IGRvY3VtZW50LnRpdGxlID0gc2hvcE5hbWUgKyAiIOKAlCBBZG1pbiI7CiAgICAgIHRvYXN0KCJTYXFsYW5kaSIsICJvayIpOwogICAgfSBjYXRjaCAoZXJyKSB7IGZhaWwoZXJyKTsgfQogICAgZS50YXJnZXQuZGlzYWJsZWQgPSBmYWxzZTsKICB9OwogICQoIiNwLXNhdmUiKS5vbmNsaWNrID0gYXN5bmMgKGUpID0+IHsKICAgIGUudGFyZ2V0LmRpc2FibGVkID0gdHJ1ZTsKICAgIHRyeSB7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBhcGkoIi9wYXNzd29yZCIsIHsgbWV0aG9kOiAiUE9TVCIsIGJvZHk6IHsgY3VycmVudDogJCgiI3AtY3VyIikudmFsdWUsIG5leHQ6ICQoIiNwLW5ldyIpLnZhbHVlIH0gfSk7CiAgICAgIHNhdmVUb2tlbihyLnRva2VuKTsgJCgiI3AtY3VyIikudmFsdWUgPSAiIjsgJCgiI3AtbmV3IikudmFsdWUgPSAiIjsgdG9hc3QoIlBhcm9sIGFsbWFzaHRpcmlsZGkiLCAib2siKTsKICAgIH0gY2F0Y2ggKGVycikgeyBmYWlsKGVycik7IH0KICAgIGUudGFyZ2V0LmRpc2FibGVkID0gZmFsc2U7CiAgfTsKICAkKCIjbG9nb3V0Iikub25jbGljayA9ICgpID0+IHsgaWYgKGNvbmZpcm0oIkNoaXFhc2l6bWk/IikpIGxvZ291dCgpOyB9Owp9CgovKiA9PT09PT09PT09PT0gYm9zaGxhc2ggPT09PT09PT09PT09ICovCnN0YXJ0KCk7Cg==", "shop/index.html": "PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9InV6Ij4KPGhlYWQ+CjxtZXRhIGNoYXJzZXQ9InV0Zi04Ij4KPG1ldGEgbmFtZT0idmlld3BvcnQiIGNvbnRlbnQ9IndpZHRoPWRldmljZS13aWR0aCwgaW5pdGlhbC1zY2FsZT0xLCBtYXhpbXVtLXNjYWxlPTEsIHVzZXItc2NhbGFibGU9bm8sIHZpZXdwb3J0LWZpdD1jb3ZlciI+CjxtZXRhIG5hbWU9InRoZW1lLWNvbG9yIiBjb250ZW50PSIjZmZmZmZmIj4KPHRpdGxlPkRvJ2tvbjwvdGl0bGU+CjxsaW5rIHJlbD0ic3R5bGVzaGVldCIgaHJlZj0ic2hvcC5jc3MiPgo8c2NyaXB0IHNyYz0iaHR0cHM6Ly90ZWxlZ3JhbS5vcmcvanMvdGVsZWdyYW0td2ViLWFwcC5qcyI+PC9zY3JpcHQ+CjwvaGVhZD4KPGJvZHk+CjxkaXYgaWQ9ImFwcCI+CiAgPGhlYWRlciBjbGFzcz0idG9wIiBpZD0idG9wIj48L2hlYWRlcj4KICA8bWFpbiBpZD0idmlldyI+PC9tYWluPgogIDxuYXYgY2xhc3M9Im5hdiIgaWQ9Im5hdiI+PC9uYXY+CjwvZGl2Pgo8ZGl2IGlkPSJzaGVldC1yb290Ij48L2Rpdj4KPGRpdiBpZD0idG9hc3QiIGNsYXNzPSJ0b2FzdCIgaGlkZGVuPjwvZGl2Pgo8c2NyaXB0IHNyYz0ic2hvcC5qcyI+PC9zY3JpcHQ+CjwvYm9keT4KPC9odG1sPgo=", "shop/shop.css": "OnJvb3R7CiAgLS1iZzojZjNmNGY4OyAtLWNhcmQ6I2ZmZjsgLS1pbms6IzFjMjAzMzsgLS1tdXRlZDojOGE5MGEyOyAtLWxpbmU6I2U4ZWFmMDsKICAtLWdyZWVuOiM0MWI1NzU7IC0tZ3JlZW4tc29mdDojZWFmNmVmOyAtLXJlZDojZTgzMDRmOyAtLWJsdWU6IzNkNzNjNDsgLS12aW9sZXQ6IzZiNWNlMDsKfQoqe2JveC1zaXppbmc6Ym9yZGVyLWJveDstd2Via2l0LXRhcC1oaWdobGlnaHQtY29sb3I6dHJhbnNwYXJlbnR9Cmh0bWwsYm9keXttYXJnaW46MDtiYWNrZ3JvdW5kOnZhcigtLWJnKTtjb2xvcjp2YXIoLS1pbmspO2ZvbnQ6MTZweC8xLjQgLWFwcGxlLXN5c3RlbSxCbGlua01hY1N5c3RlbUZvbnQsIlNlZ29lIFVJIixSb2JvdG8sSGVsdmV0aWNhLEFyaWFsLHNhbnMtc2VyaWY7b3ZlcnNjcm9sbC1iZWhhdmlvci15Om5vbmV9CmJ1dHRvbixpbnB1dCxzZWxlY3QsdGV4dGFyZWF7Zm9udDppbmhlcml0O2NvbG9yOmluaGVyaXR9CmJ1dHRvbntjdXJzb3I6cG9pbnRlcn0KLmhpZGRlbntkaXNwbGF5Om5vbmUhaW1wb3J0YW50fQoubXV0ZWR7Y29sb3I6dmFyKC0tbXV0ZWQpfQoKLnRvcHtwb3NpdGlvbjpzdGlja3k7dG9wOjA7ei1pbmRleDoxMDtiYWNrZ3JvdW5kOnZhcigtLWNhcmQpO2JvcmRlci1yYWRpdXM6MCAwIDIycHggMjJweDtwYWRkaW5nOjE0cHggMTZweCAxMnB4O3RleHQtYWxpZ246Y2VudGVyO2ZvbnQtd2VpZ2h0OjcwMDtmb250LXNpemU6MjBweH0KLnRvcC5wbGFpbntwYWRkaW5nOjEycHggMTZweH0KLnRvcCAuc3Vie2Rpc3BsYXk6YmxvY2s7Zm9udC13ZWlnaHQ6NTAwO2ZvbnQtc2l6ZToxM3B4O2NvbG9yOnZhcigtLWdyZWVuKTttYXJnaW4tdG9wOjFweH0KI3ZpZXd7cGFkZGluZzoxMnB4IDEycHggMTEwcHg7bWF4LXdpZHRoOjY0MHB4O21hcmdpbjowIGF1dG99CgovKiBuYXYgKi8KLm5hdntwb3NpdGlvbjpmaXhlZDtsZWZ0OjA7cmlnaHQ6MDtib3R0b206MDt6LWluZGV4OjIwO2JhY2tncm91bmQ6dmFyKC0tY2FyZCk7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1hcm91bmQ7cGFkZGluZzo2cHggNnB4IGNhbGMoOHB4ICsgZW52KHNhZmUtYXJlYS1pbnNldC1ib3R0b20pKTtib3JkZXItdG9wOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjIwcHggMjBweCAwIDB9Ci5uYXYgYXtmbGV4OjE7bWF4LXdpZHRoOjE0MHB4O3RleHQtYWxpZ246Y2VudGVyO3RleHQtZGVjb3JhdGlvbjpub25lO2NvbG9yOnZhcigtLW11dGVkKTtmb250LXNpemU6MTJweDtkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6MnB4O3BhZGRpbmc6NnB4IDJweDtib3JkZXItcmFkaXVzOjE0cHg7cG9zaXRpb246cmVsYXRpdmV9Ci5uYXYgYS5vbntjb2xvcjp2YXIoLS1ncmVlbik7Zm9udC13ZWlnaHQ6NzAwO2JhY2tncm91bmQ6dmFyKC0tZ3JlZW4tc29mdCl9Ci5uYXYgLmJ7cG9zaXRpb246YWJzb2x1dGU7dG9wOjFweDtsZWZ0OmNhbGMoNTAlICsgNnB4KTttaW4td2lkdGg6MThweDtoZWlnaHQ6MThweDtib3JkZXItcmFkaXVzOjlweDtiYWNrZ3JvdW5kOnZhcigtLXJlZCk7Y29sb3I6I2ZmZjtmb250LXNpemU6MTFweDtmb250LXdlaWdodDo3MDA7ZGlzcGxheTpncmlkO3BsYWNlLWl0ZW1zOmNlbnRlcjtwYWRkaW5nOjAgNHB4fQoKLyogY29udHJvbHMgKi8KLmNhcmR7YmFja2dyb3VuZDp2YXIoLS1jYXJkKTtib3JkZXItcmFkaXVzOjIwcHg7cGFkZGluZzoxNnB4O21hcmdpbi1ib3R0b206MTJweH0KLmlucHV0LC5zZWxlY3QsLnRleHRhcmVhe3dpZHRoOjEwMCU7Ym9yZGVyOjFweCBzb2xpZCAjZGZlMmVhO2JvcmRlci1yYWRpdXM6MTJweDtiYWNrZ3JvdW5kOiNmZmY7cGFkZGluZzoxMnB4IDE0cHg7b3V0bGluZTpub25lO2ZvbnQtc2l6ZToxNnB4fQouaW5wdXQ6Zm9jdXMsLnRleHRhcmVhOmZvY3Vze2JvcmRlci1jb2xvcjp2YXIoLS1ncmVlbik7Ym94LXNoYWRvdzowIDAgMCAzcHggcmdiYSg2NSwxODEsMTE3LC4xNSl9Ci50ZXh0YXJlYXttaW4taGVpZ2h0Ojc2cHg7cmVzaXplOnZlcnRpY2FsfQpsYWJlbC5me2Rpc3BsYXk6YmxvY2s7bWFyZ2luLWJvdHRvbToxMnB4O2ZvbnQtc2l6ZToxNHB4O2NvbG9yOnZhcigtLW11dGVkKX0KbGFiZWwuZj4uaW5wdXQsbGFiZWwuZj4udGV4dGFyZWF7bWFyZ2luLXRvcDo2cHg7Y29sb3I6dmFyKC0taW5rKX0KLmJ0bntib3JkZXI6MDtib3JkZXItcmFkaXVzOjE0cHg7cGFkZGluZzoxNHB4IDE4cHg7Zm9udC13ZWlnaHQ6NjAwO2ZvbnQtc2l6ZToxNnB4O2JhY2tncm91bmQ6dmFyKC0tZ3JlZW4pO2NvbG9yOiNmZmY7ZGlzcGxheTppbmxpbmUtZmxleDtqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyO2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6NnB4fQouYnRuOmRpc2FibGVke29wYWNpdHk6LjU1fQouYnRuLmJsb2Nre3dpZHRoOjEwMCV9Ci5idG4ucmVke2JhY2tncm91bmQ6dmFyKC0tcmVkKX0KLmJ0bi5naG9zdHtiYWNrZ3JvdW5kOiNlZWYwZjU7Y29sb3I6dmFyKC0taW5rKX0KLmJ0bi5zbXtwYWRkaW5nOjlweCAxNHB4O2ZvbnQtc2l6ZToxNHB4O2JvcmRlci1yYWRpdXM6MTJweH0KLmNoaXB7ZGlzcGxheTppbmxpbmUtYmxvY2s7Ym9yZGVyLXJhZGl1czoyMHB4O3BhZGRpbmc6N3B4IDE2cHg7Zm9udC1zaXplOjE3cHg7YmFja2dyb3VuZDp2YXIoLS1ncmVlbi1zb2Z0KTtjb2xvcjp2YXIoLS1ncmVlbil9Ci5jaGlwLnByb2Nlc3Npbmd7YmFja2dyb3VuZDojZmZmNGUxO2NvbG9yOiNjOThhMWN9Ci5jaGlwLnJlYWR5e2JhY2tncm91bmQ6I2U2ZjBmZjtjb2xvcjp2YXIoLS1ibHVlKX0KLmNoaXAuZG9uZXtiYWNrZ3JvdW5kOiNlM2Y1ZWE7Y29sb3I6IzJmOGY1NX0KLmNoaXAuY2FuY2VsbGVke2JhY2tncm91bmQ6I2ZkZWNlZjtjb2xvcjp2YXIoLS1yZWQpfQoKLyogc2VnbWVudGVkICovCi5zZWd7ZGlzcGxheTpmbGV4O2JhY2tncm91bmQ6I2U5ZWJmMDtib3JkZXItcmFkaXVzOjE0cHg7cGFkZGluZzo0cHg7Z2FwOjRweH0KLnNlZyBidXR0b257ZmxleDoxO2JvcmRlcjowO2JhY2tncm91bmQ6bm9uZTtib3JkZXItcmFkaXVzOjExcHg7cGFkZGluZzoxMXB4IDhweDtmb250LXNpemU6MTdweH0KLnNlZyBidXR0b24ub257YmFja2dyb3VuZDojZmZmO2JveC1zaGFkb3c6MCAxcHggM3B4IHJnYmEoMCwwLDAsLjEyKTtmb250LXdlaWdodDo2MDB9CgovKiBrYXRhbG9nICovCi5zZWFyY2h7cG9zaXRpb246cmVsYXRpdmU7bWFyZ2luLWJvdHRvbToxMHB4fQouc2VhcmNoIC5pbnB1dHtwYWRkaW5nLWxlZnQ6NDJweDtib3JkZXItcmFkaXVzOjE0cHg7Ym9yZGVyOjA7YmFja2dyb3VuZDojZmZmfQouc2VhcmNoIHN2Z3twb3NpdGlvbjphYnNvbHV0ZTtsZWZ0OjE0cHg7dG9wOjUwJTt0cmFuc2Zvcm06dHJhbnNsYXRlWSgtNTAlKTtjb2xvcjp2YXIoLS1tdXRlZCl9Ci5jaGlwc3tkaXNwbGF5OmZsZXg7Z2FwOjhweDtvdmVyZmxvdy14OmF1dG87cGFkZGluZzoycHggMCAxMHB4O3Njcm9sbGJhci13aWR0aDpub25lfQouY2hpcHM6Oi13ZWJraXQtc2Nyb2xsYmFye2Rpc3BsYXk6bm9uZX0KLmNje2ZsZXg6bm9uZTtib3JkZXI6MDtib3JkZXItcmFkaXVzOjIwcHg7YmFja2dyb3VuZDojZmZmO3BhZGRpbmc6OXB4IDE2cHg7Zm9udC1zaXplOjE1cHg7d2hpdGUtc3BhY2U6bm93cmFwfQouY2Mub257YmFja2dyb3VuZDp2YXIoLS1ncmVlbik7Y29sb3I6I2ZmZjtmb250LXdlaWdodDo2MDB9Ci5jYy5zdWJ7YmFja2dyb3VuZDojZTllYmYwO2ZvbnQtc2l6ZToxNHB4O3BhZGRpbmc6N3B4IDEzcHh9Ci5jYy5zdWIub257YmFja2dyb3VuZDp2YXIoLS1ncmVlbil9Ci5ncmlke2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6cmVwZWF0KDIsMWZyKTtnYXA6MTBweH0KQG1lZGlhKG1pbi13aWR0aDo1NjBweCl7LmdyaWR7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOnJlcGVhdCgzLDFmcil9fQoucGN7YmFja2dyb3VuZDojZmZmO2JvcmRlci1yYWRpdXM6MThweDtvdmVyZmxvdzpoaWRkZW47ZGlzcGxheTpmbGV4O2ZsZXgtZGlyZWN0aW9uOmNvbHVtbjtjdXJzb3I6cG9pbnRlcn0KLnBjIC5pbXthc3BlY3QtcmF0aW86MS8xO2JhY2tncm91bmQ6bGluZWFyLWdyYWRpZW50KDEzNWRlZywjZTNmM2VhLCNkOWUyZjUpO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7Zm9udC1zaXplOjQwcHg7Zm9udC13ZWlnaHQ6ODAwO2NvbG9yOiNmZmY7cG9zaXRpb246cmVsYXRpdmV9Ci5wYyAuaW0gaW1ne3dpZHRoOjEwMCU7aGVpZ2h0OjEwMCU7b2JqZWN0LWZpdDpjb3ZlcjtkaXNwbGF5OmJsb2NrfQoucGMgLmlue3BhZGRpbmc6MTBweCAxMnB4IDEycHg7ZGlzcGxheTpmbGV4O2ZsZXgtZGlyZWN0aW9uOmNvbHVtbjtnYXA6NnB4O2ZsZXg6MX0KLnBjIC5ubXtmb250LXNpemU6MTQuNXB4O2xpbmUtaGVpZ2h0OjEuMjU7ZGlzcGxheTotd2Via2l0LWJveDstd2Via2l0LWxpbmUtY2xhbXA6Mjstd2Via2l0LWJveC1vcmllbnQ6dmVydGljYWw7b3ZlcmZsb3c6aGlkZGVuO21pbi1oZWlnaHQ6MzZweH0KLnBjIC5wcntmb250LXdlaWdodDo4MDA7Zm9udC1zaXplOjE2cHh9Ci5wYyAucHIgc21hbGx7Zm9udC13ZWlnaHQ6NTAwO2NvbG9yOnZhcigtLW11dGVkKTtmb250LXNpemU6MTFweH0KLnBjIC5vbGR7cG9zaXRpb246YWJzb2x1dGU7bGVmdDo4cHg7dG9wOjhweDtiYWNrZ3JvdW5kOnZhcigtLXJlZCk7Y29sb3I6I2ZmZjtmb250LXNpemU6MTJweDtwYWRkaW5nOjNweCA4cHg7Ym9yZGVyLXJhZGl1czoxMHB4fQoucGMgLmN0bHttYXJnaW4tdG9wOmF1dG99Ci5hZGR7d2lkdGg6MTAwJTtib3JkZXI6MDtib3JkZXItcmFkaXVzOjEycHg7YmFja2dyb3VuZDp2YXIoLS1ncmVlbi1zb2Z0KTtjb2xvcjp2YXIoLS1ncmVlbik7Zm9udC13ZWlnaHQ6NzAwO3BhZGRpbmc6OXB4O2ZvbnQtc2l6ZToxNXB4fQouYWRkOmRpc2FibGVke2JhY2tncm91bmQ6I2VlZTtjb2xvcjojYWFhfQouc3RlcHtkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2JhY2tncm91bmQ6dmFyKC0tZ3JlZW4tc29mdCk7Ym9yZGVyLXJhZGl1czoxMnB4O3BhZGRpbmc6M3B4fQouc3RlcCBidXR0b257d2lkdGg6MzZweDtoZWlnaHQ6MzRweDtib3JkZXI6MDtib3JkZXItcmFkaXVzOjEwcHg7YmFja2dyb3VuZDojZmZmO2NvbG9yOnZhcigtLWdyZWVuKTtmb250LXNpemU6MjBweDtmb250LXdlaWdodDo3MDA7bGluZS1oZWlnaHQ6MX0KLnN0ZXAgYnttaW4td2lkdGg6MzBweDt0ZXh0LWFsaWduOmNlbnRlcn0KCi8qIHNoZWV0ICovCi5vdmVybGF5e3Bvc2l0aW9uOmZpeGVkO2luc2V0OjA7YmFja2dyb3VuZDpyZ2JhKDE1LDIwLDQwLC41KTt6LWluZGV4OjUwO2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpmbGV4LWVuZDtqdXN0aWZ5LWNvbnRlbnQ6Y2VudGVyfQouc2hlZXR7YmFja2dyb3VuZDojZmZmO3dpZHRoOjEwMCU7bWF4LXdpZHRoOjY0MHB4O2JvcmRlci1yYWRpdXM6MjRweCAyNHB4IDAgMDttYXgtaGVpZ2h0OjkyZHZoO292ZXJmbG93LXk6YXV0bztwYWRkaW5nOjAgMCBjYWxjKDE2cHggKyBlbnYoc2FmZS1hcmVhLWluc2V0LWJvdHRvbSkpO2FuaW1hdGlvbjp1cCAuMThzIGVhc2Utb3V0O3Bvc2l0aW9uOnJlbGF0aXZlfQpAa2V5ZnJhbWVzIHVwe2Zyb217dHJhbnNmb3JtOnRyYW5zbGF0ZVkoMzBweCk7b3BhY2l0eTowfXRve3RyYW5zZm9ybTpub25lO29wYWNpdHk6MX19Ci5zaGVldCAueHtwb3NpdGlvbjphYnNvbHV0ZTtyaWdodDoxMnB4O3RvcDoxMnB4O3dpZHRoOjM2cHg7aGVpZ2h0OjM2cHg7Ym9yZGVyLXJhZGl1czo1MCU7Ym9yZGVyOjA7YmFja2dyb3VuZDpyZ2JhKDI1NSwyNTUsMjU1LC45KTtib3gtc2hhZG93OjAgMXB4IDRweCByZ2JhKDAsMCwwLC4yKTt6LWluZGV4OjJ9Ci5zaGVldCAuYmlne2FzcGVjdC1yYXRpbzo0LzM7d2lkdGg6MTAwJTtiYWNrZ3JvdW5kOmxpbmVhci1ncmFkaWVudCgxMzVkZWcsI2UzZjNlYSwjZDllMmY1KTtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO2ZvbnQtc2l6ZTo2NHB4O2ZvbnQtd2VpZ2h0OjgwMDtjb2xvcjojZmZmfQouc2hlZXQgLmJpZyBpbWd7d2lkdGg6MTAwJTtoZWlnaHQ6MTAwJTtvYmplY3QtZml0OmNvdmVyfQouc2hlZXQgLmJvZHl7cGFkZGluZzoxNnB4fQouc2hlZXQgaDJ7bWFyZ2luOjAgMCA2cHg7Zm9udC1zaXplOjIxcHh9Ci5zaGVldCAucHJpY2V7Zm9udC1zaXplOjI0cHg7Zm9udC13ZWlnaHQ6ODAwO21hcmdpbi1ib3R0b206MTBweH0KLnNoZWV0IC5kZXNje3doaXRlLXNwYWNlOnByZS13cmFwO2NvbG9yOiM0NjRiNjA7bWFyZ2luLWJvdHRvbToxNnB4O2ZvbnQtc2l6ZToxNXB4fQoKLyogc2F2YXQgKi8KLmNpe2Rpc3BsYXk6ZmxleDtnYXA6MTJweDtwYWRkaW5nOjEycHggMDtib3JkZXItdG9wOjFweCBzb2xpZCB2YXIoLS1saW5lKTthbGlnbi1pdGVtczpjZW50ZXJ9Ci5jaTpmaXJzdC1jaGlsZHtib3JkZXItdG9wOjA7cGFkZGluZy10b3A6MH0KLmNpIC50aHt3aWR0aDo2NHB4O2hlaWdodDo2NHB4O2JvcmRlci1yYWRpdXM6MTJweDtiYWNrZ3JvdW5kOmxpbmVhci1ncmFkaWVudCgxMzVkZWcsI2UzZjNlYSwjZDllMmY1KTtmbGV4Om5vbmU7b3ZlcmZsb3c6aGlkZGVuO2Rpc3BsYXk6Z3JpZDtwbGFjZS1pdGVtczpjZW50ZXI7Y29sb3I6I2ZmZjtmb250LXdlaWdodDo4MDA7Zm9udC1zaXplOjI0cHh9Ci5jaSAudGggaW1ne3dpZHRoOjEwMCU7aGVpZ2h0OjEwMCU7b2JqZWN0LWZpdDpjb3Zlcn0KLmNpIC5ncm93e2ZsZXg6MTttaW4td2lkdGg6MH0KLmNpIC5ubXtmb250LXNpemU6MTVweDttYXJnaW4tYm90dG9tOjRweH0KLmNpIC5zdW17Zm9udC13ZWlnaHQ6NzAwO2ZvbnQtc2l6ZToxNXB4O21hcmdpbi10b3A6NnB4fQouY2kgLnN0ZXB7d2lkdGg6MTEycHh9Ci50b3R7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO3BhZGRpbmc6NnB4IDA7Zm9udC1zaXplOjE2cHh9Ci50b3QuYmlne2ZvbnQtc2l6ZToxOXB4O2ZvbnQtd2VpZ2h0OjgwMDtwYWRkaW5nLXRvcDoxMnB4O21hcmdpbi10b3A6NnB4O2JvcmRlci10b3A6MXB4IGRhc2hlZCAjY2ZkM2RlfQouaGludHtmb250LXNpemU6MTNweDtjb2xvcjp2YXIoLS1tdXRlZCk7bWFyZ2luLXRvcDo0cHh9CgovKiBidXl1cnRtYWxhciAqLwoub2N7YmFja2dyb3VuZDojZmZmO2JvcmRlci1yYWRpdXM6MjJweDtwYWRkaW5nOjE4cHggMTZweDttYXJnaW4tYm90dG9tOjEycHh9Ci5vYyAuaGR7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjttYXJnaW4tYm90dG9tOjE0cHh9Ci5vYyAub2lke2ZvbnQtc2l6ZToyN3B4O2ZvbnQtd2VpZ2h0OjgwMDtsZXR0ZXItc3BhY2luZzotLjVweH0KLm9jIC5sYntmb250LXNpemU6MThweDttYXJnaW4tdG9wOjE0cHh9Ci5vYyAudmx7Y29sb3I6dmFyKC0tbXV0ZWQpO2ZvbnQtc2l6ZToxN3B4O21hcmdpbi10b3A6MnB4O3dvcmQtYnJlYWs6YnJlYWstd29yZDttaW4taGVpZ2h0OjFweH0KLm9jIC5leHB7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjttYXJnaW4tdG9wOjIycHg7Ym9yZGVyOjA7YmFja2dyb3VuZDpub25lO3BhZGRpbmc6MDt3aWR0aDoxMDAlO3RleHQtYWxpZ246bGVmdH0KLm9jIC5leHAgLmx7Y29sb3I6dmFyKC0tZ3JlZW4pO2ZvbnQtc2l6ZToyMHB4O2ZvbnQtd2VpZ2h0OjYwMDtkaXNwbGF5OmZsZXg7Z2FwOjhweDthbGlnbi1pdGVtczpjZW50ZXJ9Ci5vYyAuZXhwIC5ye2ZvbnQtc2l6ZToyMHB4O2ZvbnQtd2VpZ2h0OjcwMH0KLm9jIC5saW5lc3ttYXJnaW4tdG9wOjEycHg7Ym9yZGVyLXJhZGl1czoxNHB4O2JhY2tncm91bmQ6I2Y2ZjdmYTtwYWRkaW5nOjZweCAxMnB4fQoub2MgLmxpbmVzIGRpdntkaXNwbGF5OmZsZXg7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47Z2FwOjEwcHg7cGFkZGluZzo2cHggMDtmb250LXNpemU6MTVweH0KLm9jIC5kYXNoe2JvcmRlci10b3A6MnB4IGRhc2hlZCAjZDNkNmRmO21hcmdpbjoyMnB4IDAgMThweH0KLm9jIC50b3RhbHtkaXNwbGF5OmZsZXg7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47YWxpZ24taXRlbXM6Y2VudGVyO2ZvbnQtc2l6ZToyMXB4fQoub2MgLnRvdGFsIGJ7Zm9udC1zaXplOjI0cHh9Ci5vYyAuY2FuY2Vse2Rpc3BsYXk6YmxvY2s7bWFyZ2luOjE0cHggMCAwIGF1dG87Ym9yZGVyOjA7YmFja2dyb3VuZDp2YXIoLS1yZWQpO2NvbG9yOiNmZmY7Ym9yZGVyLXJhZGl1czoxNnB4O3BhZGRpbmc6MTZweCAyOHB4O2ZvbnQtd2VpZ2h0OjYwMDtmb250LXNpemU6MTdweH0KLm9jIC5jYW5jZWw6ZGlzYWJsZWR7b3BhY2l0eTouNn0KLmVtcHR5e3RleHQtYWxpZ246Y2VudGVyO2NvbG9yOnZhcigtLW11dGVkKTtwYWRkaW5nOjUwcHggMTBweH0KLmVtcHR5IC5le2ZvbnQtc2l6ZTo0NHB4fQoKLyogY2hhdCAqLwouY2hhdHdyYXB7ZGlzcGxheTpmbGV4O2ZsZXgtZGlyZWN0aW9uOmNvbHVtbjtoZWlnaHQ6Y2FsYygxMDBkdmggLSAxNjBweCk7bWluLWhlaWdodDozMDBweH0KLm1zZ3N7ZmxleDoxO292ZXJmbG93LXk6YXV0bztkaXNwbGF5OmZsZXg7ZmxleC1kaXJlY3Rpb246Y29sdW1uO2dhcDo4cHg7cGFkZGluZzo2cHggMnB4fQoubXNne21heC13aWR0aDo4MiU7cGFkZGluZzoxMnB4IDE2cHg7Ym9yZGVyLXJhZGl1czoyMHB4O2JhY2tncm91bmQ6I2ZmZjthbGlnbi1zZWxmOmZsZXgtc3RhcnQ7d2hpdGUtc3BhY2U6cHJlLXdyYXA7d29yZC1icmVhazpicmVhay13b3JkO2ZvbnQtc2l6ZToxN3B4fQoubXNnLm1le2FsaWduLXNlbGY6ZmxleC1lbmQ7YmFja2dyb3VuZDp2YXIoLS12aW9sZXQpO2NvbG9yOiNmZmZ9Ci5tc2cgdGltZXtkaXNwbGF5OmJsb2NrO2ZvbnQtc2l6ZToxM3B4O29wYWNpdHk6LjU1O21hcmdpbi10b3A6NHB4fQoubXNnLm1lIHRpbWV7dGV4dC1hbGlnbjpyaWdodH0KLm1zZyAuYnRue21hcmdpbi10b3A6MTJweDt3aWR0aDoxMDAlO2JvcmRlci1yYWRpdXM6MTRweH0KLmRheXthbGlnbi1zZWxmOmNlbnRlcjtiYWNrZ3JvdW5kOiNmZmY7Ym9yZGVyLXJhZGl1czoyMHB4O3BhZGRpbmc6NnB4IDE0cHg7Y29sb3I6IzY2Njtmb250LXNpemU6MTRweDttYXJnaW46NnB4IDB9Ci5jb21wb3NlcntkaXNwbGF5OmZsZXg7Z2FwOjhweDthbGlnbi1pdGVtczpjZW50ZXI7cGFkZGluZy10b3A6OHB4fQouY29tcG9zZXIgLmlucHV0e2JvcmRlci1yYWRpdXM6MjRweDtiYWNrZ3JvdW5kOiNmOGY5ZmJ9Ci5zZW5ke3dpZHRoOjQ2cHg7aGVpZ2h0OjQ2cHg7Ym9yZGVyLXJhZGl1czo1MCU7Ym9yZGVyOjA7YmFja2dyb3VuZDpub25lO2NvbG9yOiM5YWEwYWU7ZGlzcGxheTpncmlkO3BsYWNlLWl0ZW1zOmNlbnRlcjtmbGV4Om5vbmV9Ci5zZW5kLm9ue2NvbG9yOnZhcigtLWdyZWVuKX0KCi50b2FzdHtwb3NpdGlvbjpmaXhlZDtsZWZ0OjUwJTt0cmFuc2Zvcm06dHJhbnNsYXRlWCgtNTAlKTt0b3A6MTRweDtiYWNrZ3JvdW5kOiMxYzIwMzM7Y29sb3I6I2ZmZjtwYWRkaW5nOjEycHggMThweDtib3JkZXItcmFkaXVzOjE0cHg7ei1pbmRleDoxMDA7bWF4LXdpZHRoOjkwdnc7dGV4dC1hbGlnbjpjZW50ZXI7Ym94LXNoYWRvdzowIDhweCAyNHB4IHJnYmEoMCwwLDAsLjI1KX0KLnRvYXN0LmVycntiYWNrZ3JvdW5kOnZhcigtLXJlZCl9Ci50b2FzdC5va3tiYWNrZ3JvdW5kOiMyZjhmNTV9Ci5ibG9jay1tc2d7bWluLWhlaWdodDo3MGR2aDtkaXNwbGF5OmdyaWQ7cGxhY2UtaXRlbXM6Y2VudGVyO3RleHQtYWxpZ246Y2VudGVyO3BhZGRpbmc6MzBweDtjb2xvcjp2YXIoLS1tdXRlZCl9Cg==", "shop/shop.js": "InVzZSBzdHJpY3QiOwovKiA9PT09PT09PT09PT0geW9yZGFtY2hpbGFyID09PT09PT09PT09PSAqLwpjb25zdCAkID0gKHMsIHIgPSBkb2N1bWVudCkgPT4gci5xdWVyeVNlbGVjdG9yKHMpOwpjb25zdCAkJCA9IChzLCByID0gZG9jdW1lbnQpID0+IFsuLi5yLnF1ZXJ5U2VsZWN0b3JBbGwocyldOwpjb25zdCBoID0gKHMpID0+IFN0cmluZyhzID8/ICIiKS5yZXBsYWNlKC9bJjw+IiddL2csIChjKSA9PiAoeyAiJiI6ICImYW1wOyIsICI8IjogIiZsdDsiLCAiPiI6ICImZ3Q7IiwgJyInOiAiJnF1b3Q7IiwgIiciOiAiJiMzOTsiIH1bY10pKTsKY29uc3QgbW9uZXkgPSAobikgPT4gTnVtYmVyKG4gfHwgMCkudG9Mb2NhbGVTdHJpbmcoImVuLVVTIik7CmNvbnN0IHAyID0gKG4pID0+IFN0cmluZyhuKS5wYWRTdGFydCgyLCAiMCIpOwpjb25zdCB0emQgPSAoaXNvKSA9PiBuZXcgRGF0ZShuZXcgRGF0ZShpc28pLmdldFRpbWUoKSArIDUgKiAzNjAwZTMpOwpjb25zdCBoaG1tID0gKGlzbykgPT4geyBjb25zdCBkID0gdHpkKGlzbyk7IHJldHVybiBgJHtwMihkLmdldFVUQ0hvdXJzKCkpfToke3AyKGQuZ2V0VVRDTWludXRlcygpKX1gOyB9Owpjb25zdCBkbXkgPSAoaXNvKSA9PiB7IGNvbnN0IGQgPSB0emQoaXNvKTsgcmV0dXJuIGAke3AyKGQuZ2V0VVRDRGF0ZSgpKX0uJHtwMihkLmdldFVUQ01vbnRoKCkgKyAxKX0uJHtkLmdldFVUQ0Z1bGxZZWFyKCl9YDsgfTsKY29uc3QgU1QgPSB7IG5ldzogIllhbmdpIiwgcHJvY2Vzc2luZzogIkphcmF5b25kYSIsIHJlYWR5OiAiVGF5eW9yIiwgZG9uZTogIllldGthemlsZGkiLCBjYW5jZWxsZWQ6ICJCZWtvciBxaWxpbmRpIiB9OwoKY29uc3QgSUMgPSB7CiAgc2hvcDogJzxzdmcgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiB2aWV3Qm94PSIwIDAgMjQgMjQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iY3VycmVudENvbG9yIiBzdHJva2Utd2lkdGg9IjEuOCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJNNCA5LjUgNS41IDRoMTNMMjAgOS41TTQgOS41YTIuNyAyLjcgMCAwIDAgNS4zIDAgMi43IDIuNyAwIDAgMCA1LjQgMCAyLjcgMi43IDAgMCAwIDUuMyAwTTUgMTIuNVYyMGgxNHYtNy41Ii8+PC9zdmc+JywKICBjYXJ0OiAnPHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSJjdXJyZW50Q29sb3IiIHN0cm9rZS13aWR0aD0iMS44IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiPjxwYXRoIGQ9Ik0zIDRoMi41bDIgMTFoMTAuNWwyLThINi41Ii8+PGNpcmNsZSBjeD0iOSIgY3k9IjE5LjUiIHI9IjEuNCIvPjxjaXJjbGUgY3g9IjE3IiBjeT0iMTkuNSIgcj0iMS40Ii8+PC9zdmc+JywKICBvcmRlcnM6ICc8c3ZnIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIxLjgiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTYgM2gxMmExIDEgMCAwIDEgMSAxdjE3bC0zLTItMyAyLTMtMi0zIDJWNGExIDEgMCAwIDEgMS0xeiIvPjxwYXRoIGQ9Ik05IDhoNk05IDEyaDYiLz48L3N2Zz4nLAogIGNoYXQ6ICc8c3ZnIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIxLjgiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI+PHBhdGggZD0iTTIxIDEyYTggOCAwIDAgMS0xMS42IDcuMUw0IDIwLjVsMS41LTQuN0E4IDggMCAxIDEgMjEgMTJ6Ii8+PC9zdmc+JywKICBzZWFyY2g6ICc8c3ZnIHdpZHRoPSIyMCIgaGVpZ2h0PSIyMCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIiBzdHJva2U9ImN1cnJlbnRDb2xvciIgc3Ryb2tlLXdpZHRoPSIyIiBzdHJva2UtbGluZWNhcD0icm91bmQiPjxjaXJjbGUgY3g9IjExIiBjeT0iMTEiIHI9IjciLz48cGF0aCBkPSJtMjAgMjAtMy41LTMuNSIvPjwvc3ZnPicsCiAgZG93bjogJzxzdmcgd2lkdGg9IjIwIiBoZWlnaHQ9IjIwIiB2aWV3Qm94PSIwIDAgMjQgMjQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iY3VycmVudENvbG9yIiBzdHJva2Utd2lkdGg9IjIuNCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIj48cGF0aCBkPSJtNiA5IDYgNiA2LTYiLz48L3N2Zz4nLAogIHNlbmQ6ICc8c3ZnIHdpZHRoPSIyNiIgaGVpZ2h0PSIyNiIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJjdXJyZW50Q29sb3IiPjxwYXRoIGQ9Ik0zIDIwLjUgMjEgMTIgMyAzLjVsLjAxIDYuNUwxNSAxMiAzIDE0eiIvPjwvc3ZnPicsCn07Cgpjb25zdCBURyA9IHdpbmRvdy5UZWxlZ3JhbSAmJiB3aW5kb3cuVGVsZWdyYW0uV2ViQXBwOwpjb25zdCBpbml0RGF0YSA9IChURyAmJiBURy5pbml0RGF0YSkgfHwgIiI7CnRyeSB7IGlmIChURykgeyBURy5yZWFkeSgpOyBURy5leHBhbmQoKTsgVEcuc2V0SGVhZGVyQ29sb3IgJiYgVEcuc2V0SGVhZGVyQ29sb3IoIiNmZmZmZmYiKTsgfSB9IGNhdGNoIHt9CgpsZXQgdG9hc3RUaW1lcjsKZnVuY3Rpb24gdG9hc3QobXNnLCBraW5kID0gIiIpIHsKICBjb25zdCB0ID0gJCgiI3RvYXN0Iik7CiAgdC50ZXh0Q29udGVudCA9IG1zZzsgdC5jbGFzc05hbWUgPSAidG9hc3QgIiArIGtpbmQ7IHQuaGlkZGVuID0gZmFsc2U7CiAgY2xlYXJUaW1lb3V0KHRvYXN0VGltZXIpOwogIHRvYXN0VGltZXIgPSBzZXRUaW1lb3V0KCgpID0+ICh0LmhpZGRlbiA9IHRydWUpLCBraW5kID09PSAiZXJyIiA/IDQ1MDAgOiAyMjAwKTsKfQpmdW5jdGlvbiBhc2sobXNnKSB7CiAgcmV0dXJuIG5ldyBQcm9taXNlKChyZXMpID0+IHsKICAgIHRyeSB7CiAgICAgIGlmIChURyAmJiBURy5zaG93Q29uZmlybSAmJiBURy5pc1ZlcnNpb25BdExlYXN0ICYmIFRHLmlzVmVyc2lvbkF0TGVhc3QoIjYuMiIpKSByZXR1cm4gVEcuc2hvd0NvbmZpcm0obXNnLCAob2spID0+IHJlcyghIW9rKSk7CiAgICB9IGNhdGNoIHt9CiAgICByZXMod2luZG93LmNvbmZpcm0obXNnKSk7CiAgfSk7Cn0KY29uc3Qgc3RvcmUgPSB7CiAgZ2V0KGssIGQpIHsgdHJ5IHsgY29uc3QgdiA9IGxvY2FsU3RvcmFnZS5nZXRJdGVtKGspOyByZXR1cm4gdiA9PT0gbnVsbCA/IGQgOiBKU09OLnBhcnNlKHYpOyB9IGNhdGNoIHsgcmV0dXJuIGQ7IH0gfSwKICBzZXQoaywgdikgeyB0cnkgeyBsb2NhbFN0b3JhZ2Uuc2V0SXRlbShrLCBKU09OLnN0cmluZ2lmeSh2KSk7IH0gY2F0Y2gge30gfSwKfTsKbGV0IGRldklkID0gc3RvcmUuZ2V0KCJkZXZfaWQiLCBudWxsKTsKaWYgKCFkZXZJZCkgeyBkZXZJZCA9IFN0cmluZyhNYXRoLmZsb29yKDFlOCArIE1hdGgucmFuZG9tKCkgKiA5ZTgpKTsgc3RvcmUuc2V0KCJkZXZfaWQiLCBkZXZJZCk7IH0KCmxldCBibG9ja2VkID0gZmFsc2U7CmFzeW5jIGZ1bmN0aW9uIGFwaShwYXRoLCB7IG1ldGhvZCA9ICJHRVQiLCBib2R5IH0gPSB7fSkgewogIGNvbnN0IGhlYWRlcnMgPSBpbml0RGF0YSA/IHsgIlgtSW5pdC1EYXRhIjogaW5pdERhdGEgfSA6IHsgIlgtRGV2LVVzZXIiOiBkZXZJZCB9OwogIGNvbnN0IG9wdHMgPSB7IG1ldGhvZCwgaGVhZGVycyB9OwogIGlmIChib2R5ICE9PSB1bmRlZmluZWQpIHsgaGVhZGVyc1siQ29udGVudC1UeXBlIl0gPSAiYXBwbGljYXRpb24vanNvbiI7IG9wdHMuYm9keSA9IEpTT04uc3RyaW5naWZ5KGJvZHkpOyB9CiAgbGV0IHI7CiAgdHJ5IHsgciA9IGF3YWl0IGZldGNoKCIvYXBpL3Nob3AiICsgcGF0aCwgb3B0cyk7IH0KICBjYXRjaCB7IHRocm93IG5ldyBFcnJvcigiSW50ZXJuZXQgYmlsYW4gYWxvcWEgeW8ncSIpOyB9CiAgbGV0IGRhdGEgPSBudWxsOwogIHRyeSB7IGRhdGEgPSBhd2FpdCByLmpzb24oKTsgfSBjYXRjaCB7fQogIGlmIChyLnN0YXR1cyA9PT0gNDAxKSB7CiAgICBibG9ja2VkID0gdHJ1ZTsKICAgICQoIiN2aWV3IikuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9ImJsb2NrLW1zZyI+PGRpdj48ZGl2IHN0eWxlPSJmb250LXNpemU6NDhweCI+8J+UkjwvZGl2PjxwPiR7aCgoZGF0YSAmJiBkYXRhLmVycm9yKSB8fCAiS2lyaXNoIHRhbGFiIHFpbGluYWRpIil9PC9wPjwvZGl2PjwvZGl2PmA7CiAgICAkKCIjbmF2IikuY2xhc3NMaXN0LmFkZCgiaGlkZGVuIik7CiAgICB0aHJvdyBuZXcgRXJyb3IoImF1dGgiKTsKICB9CiAgaWYgKCFyLm9rKSB0aHJvdyBuZXcgRXJyb3IoKGRhdGEgJiYgZGF0YS5lcnJvcikgfHwgIlhhdG9saWsgeXV6IGJlcmRpIik7CiAgcmV0dXJuIGRhdGE7Cn0KCi8qID09PT09PT09PT09PSBob2xhdCA9PT09PT09PT09PT0gKi8KbGV0IGNmZyA9IHsgc2hvcF9uYW1lOiAiRG8na29uIiwgc2hvcF9hZGRyZXNzOiAiIiwgc2hvcF9waG9uZTogIiIsIGRlbGl2ZXJ5X2ZlZTogMCwgZnJlZV9kZWxpdmVyeV9mcm9tOiAwIH07CmxldCBjYXRzID0gW10sIHByb2RzID0gW107CmxldCBjYXJ0ID0gc3RvcmUuZ2V0KCJjYXJ0X3YxIiwge30pOwpjb25zdCB2aWV3ID0geyBjYXQ6IDAsIHN1YjogMCwgcTogIiIgfTsKbGV0IHBhZ2UgPSAiaG9tZSIsIHBvbGxlcnMgPSBbXTsKY29uc3QgY2xlYXJQb2xsZXJzID0gKCkgPT4geyBwb2xsZXJzLmZvckVhY2goY2xlYXJJbnRlcnZhbCk7IHBvbGxlcnMgPSBbXTsgfTsKY29uc3QgZXZlcnkgPSAoZm4sIG1zKSA9PiBwb2xsZXJzLnB1c2goc2V0SW50ZXJ2YWwoZm4sIG1zKSk7CmNvbnN0IHByb2RCeUlkID0gKGlkKSA9PiBwcm9kcy5maW5kKChwKSA9PiBwLmlkID09PSBOdW1iZXIoaWQpKTsKCmZ1bmN0aW9uIHNhdmVDYXJ0KCkgeyBzdG9yZS5zZXQoImNhcnRfdjEiLCBjYXJ0KTsgfQpjb25zdCBjYXJ0Q291bnQgPSAoKSA9PiBPYmplY3QudmFsdWVzKGNhcnQpLnJlZHVjZSgoYSwgYikgPT4gYSArIGIsIDApOwpmdW5jdGlvbiBjYXJ0TGluZXMoKSB7CiAgcmV0dXJuIE9iamVjdC5lbnRyaWVzKGNhcnQpLm1hcCgoW2lkLCBxdHldKSA9PiAoeyBwOiBwcm9kQnlJZChpZCksIHF0eSB9KSkuZmlsdGVyKChsKSA9PiBsLnApOwp9CmNvbnN0IGNhcnRTdWJ0b3RhbCA9ICgpID0+IGNhcnRMaW5lcygpLnJlZHVjZSgocywgbCkgPT4gcyArIGwucC5wcmljZSAqIGwucXR5LCAwKTsKZnVuY3Rpb24gZGVsaXZlcnlGZWUoc3ViLCB0eXBlKSB7CiAgaWYgKHR5cGUgIT09ICJkZWxpdmVyeSIpIHJldHVybiAwOwogIGlmIChjZmcuZnJlZV9kZWxpdmVyeV9mcm9tID4gMCAmJiBzdWIgPj0gY2ZnLmZyZWVfZGVsaXZlcnlfZnJvbSkgcmV0dXJuIDA7CiAgcmV0dXJuIGNmZy5kZWxpdmVyeV9mZWUgfHwgMDsKfQpmdW5jdGlvbiBzZXRRdHkoaWQsIHEpIHsKICBjb25zdCBwID0gcHJvZEJ5SWQoaWQpOwogIGlmICghcCkgcmV0dXJuOwogIGNvbnN0IG1heCA9IHAuc3RvY2sgPT09IG51bGwgPyA5OSA6IE1hdGgubWluKDk5LCBwLnN0b2NrKTsKICBxID0gTWF0aC5tYXgoMCwgTWF0aC5taW4ocSwgbWF4KSk7CiAgaWYgKHEgPT09IDApIGRlbGV0ZSBjYXJ0W2lkXTsgZWxzZSBjYXJ0W2lkXSA9IHE7CiAgaWYgKHAuc3RvY2sgIT09IG51bGwgJiYgcSA9PT0gbWF4ICYmIG1heCA+IDAgJiYgcSA+IDApIHsgLyogY2hlZ2FyYSAqLyB9CiAgc2F2ZUNhcnQoKTsKICBvbkNhcnRDaGFuZ2UoKTsKfQoKLyogPT09PT09PT09PT09IHFvYmlxID09PT09PT09PT09PSAqLwpsZXQgYmFkZ2VzID0geyBvcmRlcnM6IDAsIGNoYXQ6IDAgfTsKY29uc3QgTkFWID0gW1siaG9tZSIsICJEbydrb24iLCBJQy5zaG9wXSwgWyJjYXJ0IiwgIlNhdmF0IiwgSUMuY2FydF0sIFsib3JkZXJzIiwgIkJ1eXVydG1hbGFyIiwgSUMub3JkZXJzXSwgWyJjaGF0IiwgIkNoYXQiLCBJQy5jaGF0XV07CmZ1bmN0aW9uIGRyYXdOYXYoKSB7CiAgY29uc3QgY2MgPSBjYXJ0Q291bnQoKTsKICBjb25zdCBiZCA9IHsgY2FydDogY2MsIG9yZGVyczogYmFkZ2VzLm9yZGVycywgY2hhdDogYmFkZ2VzLmNoYXQgfTsKICAkKCIjbmF2IikuaW5uZXJIVE1MID0gTkFWLm1hcCgoW2ssIHQsIGljXSkgPT4gYDxhIGhyZWY9IiMvJHtrfSIgY2xhc3M9IiR7KHBhZ2UgPT09IGsgfHwgKGsgPT09ICJob21lIiAmJiBwYWdlID09PSAiY2hlY2tvdXQiKSkgPyAib24iIDogIiJ9Ij4ke2ljfTxzcGFuPiR7dH08L3NwYW4+JHtiZFtrXSA/IGA8YiBjbGFzcz0iYiI+JHtiZFtrXSA+IDk5ID8gIjk5KyIgOiBiZFtrXX08L2I+YCA6ICIifTwvYT5gKS5qb2luKCIiKTsKfQpmdW5jdGlvbiBzZXRUb3AoaHRtbCwgcGxhaW4pIHsKICBjb25zdCB0ID0gJCgiI3RvcCIpOwogIHQuY2xhc3NOYW1lID0gInRvcCIgKyAocGxhaW4gPyAiIHBsYWluIiA6ICIiKTsKICB0LmlubmVySFRNTCA9IGh0bWw7Cn0KYXN5bmMgZnVuY3Rpb24gcmVmcmVzaEJhZGdlcygpIHsKICBpZiAoYmxvY2tlZCkgcmV0dXJuOwogIHRyeSB7CiAgICBjb25zdCBzID0gYXdhaXQgYXBpKCIvc3VtbWFyeSIpOwogICAgYmFkZ2VzID0geyBvcmRlcnM6IHMuYWN0aXZlX29yZGVycywgY2hhdDogcy51bnJlYWQgfTsKICAgIGRyYXdOYXYoKTsKICB9IGNhdGNoIHt9Cn0KZnVuY3Rpb24gb25DYXJ0Q2hhbmdlKCkgewogIGRyYXdOYXYoKTsKICBpZiAocGFnZSA9PT0gImhvbWUiKSBkcmF3R3JpZCgpOwogIGVsc2UgaWYgKHBhZ2UgPT09ICJjYXJ0IikgZHJhd0NhcnQoKTsKICBpZiAoJCgiLnNoZWV0IFtkYXRhLXBzaGVldF0iKSkgc3luY1NoZWV0KCk7Cn0KCi8qID09PT09PT09PT09PSByb3V0ZXIgPT09PT09PT09PT09ICovCmZ1bmN0aW9uIHJvdXRlKCkgewogIGlmIChibG9ja2VkKSByZXR1cm47CiAgY2xlYXJQb2xsZXJzKCk7CiAgY2xvc2VTaGVldCgpOwogIGNvbnN0IHBhcnRzID0gKGxvY2F0aW9uLmhhc2gucmVwbGFjZSgvXiNcLz8vLCAiIikgfHwgImhvbWUiKS5zcGxpdCgiLyIpOwogIGxldCBrID0gcGFydHNbMF07CiAgaWYgKCFbImhvbWUiLCAiY2FydCIsICJjaGVja291dCIsICJvcmRlcnMiLCAiY2hhdCJdLmluY2x1ZGVzKGspKSBrID0gImhvbWUiOwogIHBhZ2UgPSBrOwogIGNvbnN0IHYgPSAkKCIjdmlldyIpOwogIHYuc3R5bGUucGFkZGluZyA9ICIiOwogIHdpbmRvdy5zY3JvbGxUbygwLCAwKTsKICBkcmF3TmF2KCk7CiAgaWYgKFRHICYmIFRHLkJhY2tCdXR0b24pIHsKICAgIHRyeSB7CiAgICAgIGlmIChrID09PSAiY2hlY2tvdXQiKSB7IFRHLkJhY2tCdXR0b24uc2hvdygpOyBURy5CYWNrQnV0dG9uLm9mZkNsaWNrKGdvQmFjayk7IFRHLkJhY2tCdXR0b24ub25DbGljayhnb0JhY2spOyB9CiAgICAgIGVsc2UgVEcuQmFja0J1dHRvbi5oaWRlKCk7CiAgICB9IGNhdGNoIHt9CiAgfQogIGlmIChrID09PSAiaG9tZSIpIHBhZ2VIb21lKHYpOwogIGVsc2UgaWYgKGsgPT09ICJjYXJ0IikgcGFnZUNhcnQodik7CiAgZWxzZSBpZiAoayA9PT0gImNoZWNrb3V0IikgcGFnZUNoZWNrb3V0KHYpOwogIGVsc2UgaWYgKGsgPT09ICJvcmRlcnMiKSBwYWdlT3JkZXJzKHYpOwogIGVsc2UgaWYgKGsgPT09ICJjaGF0IikgcGFnZUNoYXQodik7Cn0KZnVuY3Rpb24gZ29CYWNrKCkgeyBsb2NhdGlvbi5oYXNoID0gIiMvY2FydCI7IH0Kd2luZG93LmFkZEV2ZW50TGlzdGVuZXIoImhhc2hjaGFuZ2UiLCByb3V0ZSk7CgovKiA9PT09PT09PT09PT0gYm90dG9tIHNoZWV0ID09PT09PT09PT09PSAqLwpmdW5jdGlvbiBjbG9zZVNoZWV0KCkgeyAkKCIjc2hlZXQtcm9vdCIpLmlubmVySFRNTCA9ICIiOyB9CmZ1bmN0aW9uIG9wZW5TaGVldChodG1sKSB7CiAgJCgiI3NoZWV0LXJvb3QiKS5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0ib3ZlcmxheSI+PGRpdiBjbGFzcz0ic2hlZXQiPjxidXR0b24gY2xhc3M9IngiIGRhdGEtY2xvc2UgYXJpYS1sYWJlbD0iWW9waXNoIj7inJU8L2J1dHRvbj4ke2h0bWx9PC9kaXY+PC9kaXY+YDsKICBjb25zdCBvdiA9ICQoIiNzaGVldC1yb290IC5vdmVybGF5Iik7CiAgb3YuYWRkRXZlbnRMaXN0ZW5lcigiY2xpY2siLCAoZSkgPT4geyBpZiAoZS50YXJnZXQgPT09IG92IHx8IGUudGFyZ2V0LmNsb3Nlc3QoIltkYXRhLWNsb3NlXSIpKSBjbG9zZVNoZWV0KCk7IH0pOwogIHJldHVybiAkKCIjc2hlZXQtcm9vdCAuc2hlZXQiKTsKfQoKLyogPT09PT09PT09PT09IERPJ0tPTiAoa2F0YWxvZykgPT09PT09PT09PT09ICovCmNvbnN0IGltZ09yTGV0dGVyID0gKHNyYywgbmFtZSkgPT4gKHNyYyA/IGA8aW1nIHNyYz0iJHtoKHNyYyl9IiBhbHQ9IiIgbG9hZGluZz0ibGF6eSI+YCA6IGgoKG5hbWUgfHwgIj8iKS50cmltKCkuY2hhckF0KDApLnRvVXBwZXJDYXNlKCkpKTsKCmZ1bmN0aW9uIHBhZ2VIb21lKHYpIHsKICBzZXRUb3AoaChjZmcuc2hvcF9uYW1lKSwgdHJ1ZSk7CiAgdi5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0ic2VhcmNoIj4ke0lDLnNlYXJjaH08aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0icSIgdHlwZT0ic2VhcmNoIiBwbGFjZWhvbGRlcj0iTWFoc3Vsb3QgcWlkaXJpc2giIHZhbHVlPSIke2godmlldy5xKX0iPjwvZGl2PgogICAgPGRpdiBpZD0iY2hpcHMiPjwvZGl2PjxkaXYgaWQ9ImdyaWQiPjwvZGl2PmA7CiAgJCgiI3EiKS5hZGRFdmVudExpc3RlbmVyKCJpbnB1dCIsIChlKSA9PiB7IHZpZXcucSA9IGUudGFyZ2V0LnZhbHVlLnRyaW0oKS50b0xvd2VyQ2FzZSgpOyBkcmF3R3JpZCgpOyB9KTsKICAkKCIjY2hpcHMiKS5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIChlKSA9PiB7CiAgICBjb25zdCBiID0gZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtY10iKTsKICAgIGlmICghYikgcmV0dXJuOwogICAgY29uc3QgaWQgPSBOdW1iZXIoYi5kYXRhc2V0LmMpLCBjID0gY2F0cy5maW5kKCh4KSA9PiB4LmlkID09PSBpZCk7CiAgICBpZiAoYi5kYXRhc2V0LmsgPT09ICJzdWIiKSB2aWV3LnN1YiA9IHZpZXcuc3ViID09PSBpZCA/IDAgOiBpZDsKICAgIGVsc2UgeyB2aWV3LmNhdCA9IGlkOyB2aWV3LnN1YiA9IDA7IH0KICAgIGRyYXdDaGlwcygpOyBkcmF3R3JpZCgpOwogIH0pOwogICQoIiNncmlkIikuYWRkRXZlbnRMaXN0ZW5lcigiY2xpY2siLCBncmlkQ2xpY2spOwogIGRyYXdDaGlwcygpOyBkcmF3R3JpZCgpOwogIC8vIGthdGFsb2duaSBvcnFhIGZvbmRhIHlhbmdpbGFiIHR1cmFtaXogKGFkbWluIHlhbmdpIG1haHN1bG90IHFvJ3NoZ2FuIGJvJ2xpc2hpIG11bWtpbikKICBsb2FkQ2F0YWxvZygpLnRoZW4oKCkgPT4geyBpZiAocGFnZSA9PT0gImhvbWUiKSB7IGRyYXdDaGlwcygpOyBkcmF3R3JpZCgpOyB9IH0pLmNhdGNoKCgpID0+IHt9KTsKICBldmVyeSgoKSA9PiBsb2FkQ2F0YWxvZygpLnRoZW4oKCkgPT4geyBpZiAocGFnZSA9PT0gImhvbWUiKSB7IGRyYXdDaGlwcygpOyBkcmF3R3JpZCgpOyB9IH0pLmNhdGNoKCgpID0+IHt9KSwgODAwMCk7Cn0KCmZ1bmN0aW9uIGdyaWRDbGljayhlKSB7CiAgY29uc3QgdCA9IGUudGFyZ2V0OwogIGNvbnN0IGNhcmQgPSB0LmNsb3Nlc3QoIltkYXRhLXBpZF0iKTsKICBpZiAoIWNhcmQpIHJldHVybjsKICBjb25zdCBpZCA9IE51bWJlcihjYXJkLmRhdGFzZXQucGlkKTsKICBjb25zdCBhZGQgPSB0LmNsb3Nlc3QoIltkYXRhLWFkZF0iKSwgaW5jID0gdC5jbG9zZXN0KCJbZGF0YS1pbmNdIiksIGRlYyA9IHQuY2xvc2VzdCgiW2RhdGEtZGVjXSIpOwogIGlmIChhZGQgfHwgaW5jKSB7IHNldFF0eShpZCwgKGNhcnRbaWRdIHx8IDApICsgMSk7IHJldHVybjsgfQogIGlmIChkZWMpIHsgc2V0UXR5KGlkLCAoY2FydFtpZF0gfHwgMCkgLSAxKTsgcmV0dXJuOyB9CiAgb3BlblByb2R1Y3QoaWQpOwp9CgpmdW5jdGlvbiBkcmF3Q2hpcHMoKSB7CiAgY29uc3QgZWwgPSAkKCIjY2hpcHMiKTsKICBpZiAoIWVsKSByZXR1cm47CiAgY29uc3Qgd2l0aFByb2R1Y3RzID0gKGNpZCkgPT4gcHJvZHMuc29tZSgocCkgPT4gcC5jYXRlZ29yeV9pZCA9PT0gY2lkKTsKICBjb25zdCB0b3BzID0gY2F0cy5maWx0ZXIoKGMpID0+ICFjLnBhcmVudF9pZCAmJiAod2l0aFByb2R1Y3RzKGMuaWQpIHx8IGNhdHMuc29tZSgocykgPT4gcy5wYXJlbnRfaWQgPT09IGMuaWQgJiYgd2l0aFByb2R1Y3RzKHMuaWQpKSkpOwogIGlmICghdG9wcy5sZW5ndGgpIHsgZWwuaW5uZXJIVE1MID0gIiI7IHJldHVybjsgfQogIGNvbnN0IHN1YnMgPSB2aWV3LmNhdCA/IGNhdHMuZmlsdGVyKChzKSA9PiBzLnBhcmVudF9pZCA9PT0gdmlldy5jYXQgJiYgd2l0aFByb2R1Y3RzKHMuaWQpKSA6IFtdOwogIGVsLmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJjaGlwcyI+PGJ1dHRvbiBjbGFzcz0iY2MgJHshdmlldy5jYXQgPyAib24iIDogIiJ9IiBkYXRhLWM9IjAiIGRhdGEtaz0idG9wIj5IYW1tYXNpPC9idXR0b24+CiAgICAke3RvcHMubWFwKChjKSA9PiBgPGJ1dHRvbiBjbGFzcz0iY2MgJHt2aWV3LmNhdCA9PT0gYy5pZCA/ICJvbiIgOiAiIn0iIGRhdGEtYz0iJHtjLmlkfSIgZGF0YS1rPSJ0b3AiPiR7aChjLm5hbWUpfTwvYnV0dG9uPmApLmpvaW4oIiIpfTwvZGl2PgogICAgJHtzdWJzLmxlbmd0aCA/IGA8ZGl2IGNsYXNzPSJjaGlwcyI+JHtzdWJzLm1hcCgoYykgPT4gYDxidXR0b24gY2xhc3M9ImNjIHN1YiAke3ZpZXcuc3ViID09PSBjLmlkID8gIm9uIiA6ICIifSIgZGF0YS1jPSIke2MuaWR9IiBkYXRhLWs9InN1YiI+JHtoKGMubmFtZSl9PC9idXR0b24+YCkuam9pbigiIil9PC9kaXY+YCA6ICIifWA7Cn0KCmZ1bmN0aW9uIGZpbHRlcmVkKCkgewogIHJldHVybiBwcm9kcy5maWx0ZXIoKHApID0+IHsKICAgIGlmICh2aWV3LnEgJiYgIXAubmFtZS50b0xvd2VyQ2FzZSgpLmluY2x1ZGVzKHZpZXcucSkpIHJldHVybiBmYWxzZTsKICAgIGlmICh2aWV3LnN1YikgcmV0dXJuIHAuY2F0ZWdvcnlfaWQgPT09IHZpZXcuc3ViOwogICAgaWYgKHZpZXcuY2F0KSByZXR1cm4gcC5jYXRlZ29yeV9pZCA9PT0gdmlldy5jYXQgfHwgY2F0cy5zb21lKChzKSA9PiBzLmlkID09PSBwLmNhdGVnb3J5X2lkICYmIHMucGFyZW50X2lkID09PSB2aWV3LmNhdCk7CiAgICByZXR1cm4gdHJ1ZTsKICB9KTsKfQoKZnVuY3Rpb24gY3RsSHRtbChwKSB7CiAgY29uc3QgcSA9IGNhcnRbcC5pZF0gfHwgMDsKICBpZiAocC5zdG9jayA9PT0gMCkgcmV0dXJuICc8YnV0dG9uIGNsYXNzPSJhZGQiIGRpc2FibGVkPlFvbG1hZ2FuPC9idXR0b24+JzsKICBpZiAoIXEpIHJldHVybiAnPGJ1dHRvbiBjbGFzcz0iYWRkIiBkYXRhLWFkZD7vvIsgUW9cJ3NoaXNoPC9idXR0b24+JzsKICByZXR1cm4gYDxkaXYgY2xhc3M9InN0ZXAiPjxidXR0b24gZGF0YS1kZWMgYXJpYS1sYWJlbD0iS2FtYXl0aXJpc2giPuKIkjwvYnV0dG9uPjxiPiR7cX08L2I+PGJ1dHRvbiBkYXRhLWluYyBhcmlhLWxhYmVsPSJLbydwYXl0aXJpc2giPu+8izwvYnV0dG9uPjwvZGl2PmA7Cn0KZnVuY3Rpb24gZHJhd0dyaWQoKSB7CiAgY29uc3QgZWwgPSAkKCIjZ3JpZCIpOwogIGlmICghZWwpIHJldHVybjsKICBjb25zdCBsaXN0ID0gZmlsdGVyZWQoKTsKICBpZiAoIXByb2RzLmxlbmd0aCkgeyBlbC5pbm5lckhUTUwgPSAnPGRpdiBjbGFzcz0iZW1wdHkiPjxkaXYgY2xhc3M9ImUiPvCfm408L2Rpdj5Ib3ppcmNoYSBtYWhzdWxvdGxhciB5b1wncTwvZGl2Pic7IHJldHVybjsgfQogIGlmICghbGlzdC5sZW5ndGgpIHsgZWwuaW5uZXJIVE1MID0gJzxkaXYgY2xhc3M9ImVtcHR5Ij48ZGl2IGNsYXNzPSJlIj7wn5SNPC9kaXY+SGVjaCBuYXJzYSB0b3BpbG1hZGk8L2Rpdj4nOyByZXR1cm47IH0KICBlbC5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0iZ3JpZCI+JHtsaXN0Lm1hcCgocCkgPT4gYDxkaXYgY2xhc3M9InBjIiBkYXRhLXBpZD0iJHtwLmlkfSI+CiAgICAgIDxkaXYgY2xhc3M9ImltIj4ke2ltZ09yTGV0dGVyKHAuaW1hZ2UsIHAubmFtZSl9PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9ImluIj48ZGl2IGNsYXNzPSJubSI+JHtoKHAubmFtZSl9PC9kaXY+PGRpdiBjbGFzcz0icHIiPiR7bW9uZXkocC5wcmljZSl9IDxzbWFsbD5VWlM8L3NtYWxsPjwvZGl2PjxkaXYgY2xhc3M9ImN0bCI+JHtjdGxIdG1sKHApfTwvZGl2PjwvZGl2PjwvZGl2PmApLmpvaW4oIiIpfTwvZGl2PmA7Cn0KCmZ1bmN0aW9uIG9wZW5Qcm9kdWN0KGlkKSB7CiAgY29uc3QgcCA9IHByb2RCeUlkKGlkKTsKICBpZiAoIXApIHJldHVybjsKICBjb25zdCBzaCA9IG9wZW5TaGVldChgPGRpdiBkYXRhLXBzaGVldD0iJHtwLmlkfSI+PGRpdiBjbGFzcz0iYmlnIj4ke2ltZ09yTGV0dGVyKHAuaW1hZ2UsIHAubmFtZSl9PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJib2R5Ij48aDI+JHtoKHAubmFtZSl9PC9oMj48ZGl2IGNsYXNzPSJwcmljZSI+JHttb25leShwLnByaWNlKX0gVVpTPC9kaXY+CiAgICAke3AuZGVzY3JpcHRpb24gPyBgPGRpdiBjbGFzcz0iZGVzYyI+JHtoKHAuZGVzY3JpcHRpb24pfTwvZGl2PmAgOiAiIn0KICAgICR7cC5zdG9jayAhPT0gbnVsbCAmJiBwLnN0b2NrID4gMCAmJiBwLnN0b2NrIDw9IDUgPyBgPGRpdiBjbGFzcz0iaGludCIgc3R5bGU9Im1hcmdpbjotNnB4IDAgMTJweCI+RmFxYXQgJHtwLnN0b2NrfSB0YSBxb2xkaTwvZGl2PmAgOiAiIn0KICAgIDxkaXYgaWQ9InBzY3RsIj48L2Rpdj48L2Rpdj48L2Rpdj5gKTsKICBzaC5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIChlKSA9PiB7CiAgICBjb25zdCB0ID0gZS50YXJnZXQ7CiAgICBpZiAodC5jbG9zZXN0KCJbZGF0YS1hZGRdIikgfHwgdC5jbG9zZXN0KCJbZGF0YS1pbmNdIikpIHNldFF0eShwLmlkLCAoY2FydFtwLmlkXSB8fCAwKSArIDEpOwogICAgZWxzZSBpZiAodC5jbG9zZXN0KCJbZGF0YS1kZWNdIikpIHNldFF0eShwLmlkLCAoY2FydFtwLmlkXSB8fCAwKSAtIDEpOwogICAgZWxzZSBpZiAodC5jbG9zZXN0KCJbZGF0YS10b2NhcnRdIikpIHsgY2xvc2VTaGVldCgpOyBsb2NhdGlvbi5oYXNoID0gIiMvY2FydCI7IH0KICB9KTsKICBzeW5jU2hlZXQoKTsKfQpmdW5jdGlvbiBzeW5jU2hlZXQoKSB7CiAgY29uc3QgYm94ID0gJCgiW2RhdGEtcHNoZWV0XSIpOwogIGNvbnN0IGN0bCA9ICQoIiNwc2N0bCIpOwogIGlmICghYm94IHx8ICFjdGwpIHJldHVybjsKICBjb25zdCBwID0gcHJvZEJ5SWQoYm94LmRhdGFzZXQucHNoZWV0KTsKICBpZiAoIXApIHJldHVybjsKICBjb25zdCBxID0gY2FydFtwLmlkXSB8fCAwOwogIGlmIChwLnN0b2NrID09PSAwKSBjdGwuaW5uZXJIVE1MID0gJzxidXR0b24gY2xhc3M9ImJ0biBibG9jayIgZGlzYWJsZWQ+UW9sbWFnYW48L2J1dHRvbj4nOwogIGVsc2UgaWYgKCFxKSBjdGwuaW5uZXJIVE1MID0gYDxidXR0b24gY2xhc3M9ImJ0biBibG9jayIgZGF0YS1hZGQ+U2F2YXRnYSBxbydzaGlzaDwvYnV0dG9uPmA7CiAgZWxzZSBjdGwuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9InN0ZXAiIHN0eWxlPSJtYXJnaW4tYm90dG9tOjEwcHgiPjxidXR0b24gZGF0YS1kZWM+4oiSPC9idXR0b24+PGI+JHtxfTwvYj48YnV0dG9uIGRhdGEtaW5jPu+8izwvYnV0dG9uPjwvZGl2PgogICAgPGJ1dHRvbiBjbGFzcz0iYnRuIGJsb2NrIiBkYXRhLXRvY2FydD5TYXZhdGdhIG8ndGlzaCDCtyAke21vbmV5KHAucHJpY2UgKiBxKX0gVVpTPC9idXR0b24+YDsKfQoKLyogPT09PT09PT09PT09IFNBVkFUID09PT09PT09PT09PSAqLwpmdW5jdGlvbiBwYWdlQ2FydCh2KSB7CiAgc2V0VG9wKCJTYXZhdCIsIHRydWUpOwogIHYuaW5uZXJIVE1MID0gJzxkaXYgaWQ9ImNhcnRib3giPjwvZGl2Pic7CiAgJCgiI2NhcnRib3giKS5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIChlKSA9PiB7CiAgICBjb25zdCByb3cgPSBlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1waWRdIik7CiAgICBpZiAoZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtZ29dIikpIHsgbG9jYXRpb24uaGFzaCA9ICIjL2NoZWNrb3V0IjsgcmV0dXJuOyB9CiAgICBpZiAoZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtc2hvcF0iKSkgeyBsb2NhdGlvbi5oYXNoID0gIiMvaG9tZSI7IHJldHVybjsgfQogICAgaWYgKCFyb3cpIHJldHVybjsKICAgIGNvbnN0IGlkID0gTnVtYmVyKHJvdy5kYXRhc2V0LnBpZCk7CiAgICBpZiAoZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtaW5jXSIpKSBzZXRRdHkoaWQsIChjYXJ0W2lkXSB8fCAwKSArIDEpOwogICAgZWxzZSBpZiAoZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtZGVjXSIpKSBzZXRRdHkoaWQsIChjYXJ0W2lkXSB8fCAwKSAtIDEpOwogICAgZWxzZSBpZiAoZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtcm1dIikpIHNldFF0eShpZCwgMCk7CiAgfSk7CiAgZHJhd0NhcnQoKTsKfQpmdW5jdGlvbiBkcmF3Q2FydCgpIHsKICBjb25zdCBlbCA9ICQoIiNjYXJ0Ym94Iik7CiAgaWYgKCFlbCkgcmV0dXJuOwogIGNvbnN0IGxpbmVzID0gY2FydExpbmVzKCk7CiAgaWYgKCFsaW5lcy5sZW5ndGgpIHsKICAgIGVsLmlubmVySFRNTCA9ICc8ZGl2IGNsYXNzPSJlbXB0eSI+PGRpdiBjbGFzcz0iZSI+8J+bkjwvZGl2PjxwPlNhdmF0IGJvXCdzaDwvcD48YnV0dG9uIGNsYXNzPSJidG4iIGRhdGEtc2hvcD5YYXJpZCBxaWxpc2g8L2J1dHRvbj48L2Rpdj4nOwogICAgcmV0dXJuOwogIH0KICBjb25zdCBzdWIgPSBjYXJ0U3VidG90YWwoKTsKICBlbC5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0iY2FyZCI+JHtsaW5lcy5tYXAoKHsgcCwgcXR5IH0pID0+IGA8ZGl2IGNsYXNzPSJjaSIgZGF0YS1waWQ9IiR7cC5pZH0iPgogICAgICA8ZGl2IGNsYXNzPSJ0aCI+JHtpbWdPckxldHRlcihwLmltYWdlLCBwLm5hbWUpfTwvZGl2PgogICAgICA8ZGl2IGNsYXNzPSJncm93Ij48ZGl2IGNsYXNzPSJubSI+JHtoKHAubmFtZSl9PC9kaXY+PGRpdiBjbGFzcz0ibXV0ZWQiIHN0eWxlPSJmb250LXNpemU6MTRweCI+JHttb25leShwLnByaWNlKX0gVVpTPC9kaXY+CiAgICAgICAgPGRpdiBjbGFzcz0ic3VtIj4ke21vbmV5KHAucHJpY2UgKiBxdHkpfSBVWlM8L2Rpdj48L2Rpdj4KICAgICAgPGRpdj48ZGl2IGNsYXNzPSJzdGVwIj48YnV0dG9uIGRhdGEtZGVjPuKIkjwvYnV0dG9uPjxiPiR7cXR5fTwvYj48YnV0dG9uIGRhdGEtaW5jPu+8izwvYnV0dG9uPjwvZGl2PgogICAgICAgIDxidXR0b24gZGF0YS1ybSBjbGFzcz0iYnRuIGdob3N0IHNtIiBzdHlsZT0id2lkdGg6MTAwJTttYXJnaW4tdG9wOjZweDtwYWRkaW5nOjZweCI+TydjaGlyaXNoPC9idXR0b24+PC9kaXY+PC9kaXY+YCkuam9pbigiIil9PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJjYXJkIj48ZGl2IGNsYXNzPSJ0b3QiPjxzcGFuPk1haHN1bG90bGFyPC9zcGFuPjxzcGFuPiR7bW9uZXkoc3ViKX0gVVpTPC9zcGFuPjwvZGl2PgogICAgICAke2NmZy5kZWxpdmVyeV9mZWUgPiAwID8gYDxkaXYgY2xhc3M9ImhpbnQiPllldGthemliIGJlcmlzaDogJHttb25leShjZmcuZGVsaXZlcnlfZmVlKX0gVVpTJHtjZmcuZnJlZV9kZWxpdmVyeV9mcm9tID4gMCA/IGAgKCR7bW9uZXkoY2ZnLmZyZWVfZGVsaXZlcnlfZnJvbSl9IFVaUyBkYW4geXVxb3JpIGJ1eXVydG1hZGEgYmVwdWwpYCA6ICIifTwvZGl2PmAgOiAiIn0KICAgICAgPGRpdiBjbGFzcz0idG90IGJpZyI+PHNwYW4+SmFtaTwvc3Bhbj48c3Bhbj4ke21vbmV5KHN1Yil9IFVaUzwvc3Bhbj48L2Rpdj48L2Rpdj4KICAgIDxidXR0b24gY2xhc3M9ImJ0biBibG9jayIgZGF0YS1nbz5CdXl1cnRtYSBiZXJpc2g8L2J1dHRvbj5gOwp9CgovKiA9PT09PT09PT09PT0gQlVZVVJUTUEgQkVSSVNIID09PT09PT09PT09PSAqLwpmdW5jdGlvbiBwYWdlQ2hlY2tvdXQodikgewogIHNldFRvcCgiQnV5dXJ0bWEgYmVyaXNoIiwgdHJ1ZSk7CiAgaWYgKCFjYXJ0TGluZXMoKS5sZW5ndGgpIHsgbG9jYXRpb24uaGFzaCA9ICIjL2NhcnQiOyByZXR1cm47IH0KICBjb25zdCBzYXZlZCA9IHN0b3JlLmdldCgicHJvZmlsZSIsIHt9KTsKICBjb25zdCB0Z05hbWUgPSBURyAmJiBURy5pbml0RGF0YVVuc2FmZSAmJiBURy5pbml0RGF0YVVuc2FmZS51c2VyID8gW1RHLmluaXREYXRhVW5zYWZlLnVzZXIuZmlyc3RfbmFtZSwgVEcuaW5pdERhdGFVbnNhZmUudXNlci5sYXN0X25hbWVdLmZpbHRlcihCb29sZWFuKS5qb2luKCIgIikgOiAiIjsKICBsZXQgdHlwZSA9IHNhdmVkLnR5cGUgPT09ICJwaWNrdXAiID8gInBpY2t1cCIgOiAiZGVsaXZlcnkiOwogIGlmICghKGNmZy5zaG9wX2FkZHJlc3MgfHwgY2ZnLnNob3BfcGhvbmUpICYmIHR5cGUgPT09ICJwaWNrdXAiKSB0eXBlID0gImRlbGl2ZXJ5IjsKICBjb25zdCBzdWIgPSBjYXJ0U3VidG90YWwoKTsKICB2LmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJjYXJkIj4KICAgICAgPGxhYmVsIGNsYXNzPSJmIj5Jc20gdmEgZmFtaWxpeWE8aW5wdXQgY2xhc3M9ImlucHV0IiBpZD0iYy1uYW1lIiBtYXhsZW5ndGg9IjgwIiBhdXRvY29tcGxldGU9Im5hbWUiIHZhbHVlPSIke2goc2F2ZWQubmFtZSB8fCB0Z05hbWUpfSI+PC9sYWJlbD4KICAgICAgPGxhYmVsIGNsYXNzPSJmIj5UZWxlZm9uIHJhcWFtaTxpbnB1dCBjbGFzcz0iaW5wdXQiIGlkPSJjLXBob25lIiB0eXBlPSJ0ZWwiIGlucHV0bW9kZT0idGVsIiBtYXhsZW5ndGg9IjIwIiBhdXRvY29tcGxldGU9InRlbCIgcGxhY2Vob2xkZXI9Iis5OTggOTAgMTIzIDQ1IDY3IiB2YWx1ZT0iJHtoKHNhdmVkLnBob25lIHx8ICIiKX0iPjwvbGFiZWw+CiAgICAgIDxkaXYgY2xhc3M9InNlZyIgc3R5bGU9Im1hcmdpbi1ib3R0b206MTRweCI+PGJ1dHRvbiBkYXRhLXQ9ImRlbGl2ZXJ5Ij5ZZXRrYXppYiBiZXJpc2g8L2J1dHRvbj48YnV0dG9uIGRhdGEtdD0icGlja3VwIj5PbGliIGtldGlzaDwvYnV0dG9uPjwvZGl2PgogICAgICA8ZGl2IGlkPSJhZGRyYm94Ij48L2Rpdj4KICAgICAgPGxhYmVsIGNsYXNzPSJmIj5Jem9oIChpeHRpeW9yaXkpPHRleHRhcmVhIGNsYXNzPSJ0ZXh0YXJlYSIgaWQ9ImMtbm90ZSIgbWF4bGVuZ3RoPSIzMDAiIHBsYWNlaG9sZGVyPSJRbydzaGltY2hhIGlzdGFrbGFy4oCmIj48L3RleHRhcmVhPjwvbGFiZWw+PC9kaXY+CiAgICA8ZGl2IGNsYXNzPSJjYXJkIiBpZD0ic3VtYm94Ij48L2Rpdj4KICAgIDxidXR0b24gY2xhc3M9ImJ0biBibG9jayIgaWQ9ImMtZ28iPkJ1eXVydG1hbmkgdGFzZGlxbGFzaDwvYnV0dG9uPmA7CiAgY29uc3QgZHJhdyA9ICgpID0+IHsKICAgICQkKCIuc2VnIGJ1dHRvbiIsIHYpLmZvckVhY2goKGIpID0+IGIuY2xhc3NMaXN0LnRvZ2dsZSgib24iLCBiLmRhdGFzZXQudCA9PT0gdHlwZSkpOwogICAgJCgiI2FkZHJib3giKS5pbm5lckhUTUwgPSB0eXBlID09PSAiZGVsaXZlcnkiCiAgICAgID8gYDxsYWJlbCBjbGFzcz0iZiI+WWV0a2F6aWIgYmVyaXNoIG1hbnppbGk8dGV4dGFyZWEgY2xhc3M9InRleHRhcmVhIiBpZD0iYy1hZGRyIiBtYXhsZW5ndGg9IjMwMCIgcGxhY2Vob2xkZXI9IlNoYWhhciwgdHVtYW4sIGtvJ2NoYSwgdXksIG1vJ2xqYWwiPiR7aChzYXZlZC5hZGRyZXNzIHx8ICIiKX08L3RleHRhcmVhPjwvbGFiZWw+CiAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuIGdob3N0IHNtIiBpZD0iYy1nZW8iIHN0eWxlPSJtYXJnaW46LTRweCAwIDE0cHgiPvCfk40gSm95bGFzaHV2aW1uaSBxbydzaGlzaDwvYnV0dG9uPmAKICAgICAgOiBgPGRpdiBjbGFzcz0iaGludCIgc3R5bGU9Im1hcmdpbjotNHB4IDAgMTRweDtmb250LXNpemU6MTVweCI+8J+PqiAke2goY2ZnLnNob3BfYWRkcmVzcyB8fCAiRG8na29uIG1hbnppbGkga28ncnNhdGlsbWFnYW4iKX0ke2NmZy5zaG9wX3Bob25lID8gYDxicj7wn5OeICR7aChjZmcuc2hvcF9waG9uZSl9YCA6ICIifTwvZGl2PmA7CiAgICBjb25zdCBmZWUgPSBkZWxpdmVyeUZlZShzdWIsIHR5cGUpOwogICAgJCgiI3N1bWJveCIpLmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJ0b3QiPjxzcGFuPk1haHN1bG90bGFyPC9zcGFuPjxzcGFuPiR7bW9uZXkoc3ViKX0gVVpTPC9zcGFuPjwvZGl2PgogICAgICA8ZGl2IGNsYXNzPSJ0b3QiPjxzcGFuPllldGthemliIGJlcmlzaDwvc3Bhbj48c3Bhbj4ke3R5cGUgPT09ICJwaWNrdXAiID8gIuKAlCIgOiBmZWUgPyBtb25leShmZWUpICsgIiBVWlMiIDogIkJlcHVsIn08L3NwYW4+PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9InRvdCBiaWciPjxzcGFuPkphbWk8L3NwYW4+PHNwYW4+JHttb25leShzdWIgKyBmZWUpfSBVWlM8L3NwYW4+PC9kaXY+YDsKICAgIGNvbnN0IGdlbyA9ICQoIiNjLWdlbyIpOwogICAgaWYgKGdlbykgZ2VvLm9uY2xpY2sgPSAoKSA9PiB7CiAgICAgIGlmICghbmF2aWdhdG9yLmdlb2xvY2F0aW9uKSByZXR1cm4gdG9hc3QoIkpveWxhc2h1dm5pIGFuaXFsYWIgYm8nbG1hZGkiLCAiZXJyIik7CiAgICAgIGdlby5kaXNhYmxlZCA9IHRydWU7CiAgICAgIG5hdmlnYXRvci5nZW9sb2NhdGlvbi5nZXRDdXJyZW50UG9zaXRpb24oCiAgICAgICAgKHBvcykgPT4gewogICAgICAgICAgY29uc3QgbGluayA9IGBodHRwczovL21hcHMuZ29vZ2xlLmNvbS8/cT0ke3Bvcy5jb29yZHMubGF0aXR1ZGUudG9GaXhlZCg2KX0sJHtwb3MuY29vcmRzLmxvbmdpdHVkZS50b0ZpeGVkKDYpfWA7CiAgICAgICAgICBjb25zdCBhID0gJCgiI2MtYWRkciIpOwogICAgICAgICAgYS52YWx1ZSA9IChhLnZhbHVlLnRyaW0oKSA/IGEudmFsdWUudHJpbSgpICsgIlxuIiA6ICIiKSArIGxpbms7CiAgICAgICAgICBnZW8uZGlzYWJsZWQgPSBmYWxzZTsgdG9hc3QoIkpveWxhc2h1diBxbydzaGlsZGkiLCAib2siKTsKICAgICAgICB9LAogICAgICAgICgpID0+IHsgZ2VvLmRpc2FibGVkID0gZmFsc2U7IHRvYXN0KCJKb3lsYXNodXZnYSBydXhzYXQgYmVyaWxtYWRpIiwgImVyciIpOyB9LAogICAgICAgIHsgdGltZW91dDogMTAwMDAgfQogICAgICApOwogICAgfTsKICB9OwogICQkKCIuc2VnIGJ1dHRvbiIsIHYpLmZvckVhY2goKGIpID0+IChiLm9uY2xpY2sgPSAoKSA9PiB7IHR5cGUgPSBiLmRhdGFzZXQudDsgZHJhdygpOyB9KSk7CiAgZHJhdygpOwogICQoIiNjLWdvIikub25jbGljayA9IGFzeW5jIChlKSA9PiB7CiAgICBjb25zdCBuYW1lID0gJCgiI2MtbmFtZSIpLnZhbHVlLnRyaW0oKSwgcGhvbmUgPSAkKCIjYy1waG9uZSIpLnZhbHVlLnRyaW0oKTsKICAgIGNvbnN0IGFkZHJlc3MgPSB0eXBlID09PSAiZGVsaXZlcnkiID8gJCgiI2MtYWRkciIpLnZhbHVlLnRyaW0oKSA6ICIiOwogICAgaWYgKG5hbWUubGVuZ3RoIDwgMikgcmV0dXJuIHRvYXN0KCJJc21pbmdpem5pIGtpcml0aW5nIiwgImVyciIpOwogICAgaWYgKCEvXlwrP1swLTkgKClcLV17NywyMH0kLy50ZXN0KHBob25lKSkgcmV0dXJuIHRvYXN0KCJUZWxlZm9uIHJhcWFtaW5pIHRvJ2cncmkga2lyaXRpbmciLCAiZXJyIik7CiAgICBpZiAodHlwZSA9PT0gImRlbGl2ZXJ5IiAmJiBhZGRyZXNzLmxlbmd0aCA8IDUpIHJldHVybiB0b2FzdCgiWWV0a2F6aWIgYmVyaXNoIG1hbnppbGluaSBraXJpdGluZyIsICJlcnIiKTsKICAgIGNvbnN0IGJ0biA9IGUudGFyZ2V0OwogICAgYnRuLmRpc2FibGVkID0gdHJ1ZTsKICAgIHRyeSB7CiAgICAgIGNvbnN0IGl0ZW1zID0gY2FydExpbmVzKCkubWFwKChsKSA9PiAoeyBwcm9kdWN0X2lkOiBsLnAuaWQsIHF0eTogbC5xdHkgfSkpOwogICAgICBhd2FpdCBhcGkoIi9vcmRlcnMiLCB7IG1ldGhvZDogIlBPU1QiLCBib2R5OiB7IG5hbWUsIHBob25lLCBkZWxpdmVyeV90eXBlOiB0eXBlLCBhZGRyZXNzLCBub3RlOiAkKCIjYy1ub3RlIikudmFsdWUudHJpbSgpLCBpdGVtcyB9IH0pOwogICAgICBzdG9yZS5zZXQoInByb2ZpbGUiLCB7IG5hbWUsIHBob25lLCB0eXBlLCBhZGRyZXNzIH0pOwogICAgICBjYXJ0ID0ge307IHNhdmVDYXJ0KCk7CiAgICAgIHRvYXN0KCJCdXl1cnRtYW5naXogcWFidWwgcWlsaW5kaSEg4pyFIiwgIm9rIik7CiAgICAgIHRyeSB7IFRHICYmIFRHLkhhcHRpY0ZlZWRiYWNrICYmIFRHLkhhcHRpY0ZlZWRiYWNrLm5vdGlmaWNhdGlvbk9jY3VycmVkKCJzdWNjZXNzIik7IH0gY2F0Y2gge30KICAgICAgbG9hZENhdGFsb2coKS5jYXRjaCgoKSA9PiB7fSk7CiAgICAgIG9yZGVyc1Njb3BlID0gImFjdGl2ZSI7CiAgICAgIGxvY2F0aW9uLmhhc2ggPSAiIy9vcmRlcnMiOwogICAgfSBjYXRjaCAoZXJyKSB7CiAgICAgIGlmIChlcnIubWVzc2FnZSAhPT0gImF1dGgiKSB0b2FzdChlcnIubWVzc2FnZSwgImVyciIpOwogICAgICBidG4uZGlzYWJsZWQgPSBmYWxzZTsKICAgICAgaWYgKC9xb2xkaWd8dG9waWxtYWRpfHNvdHV2ZGFuLy50ZXN0KGVyci5tZXNzYWdlKSkgbG9hZENhdGFsb2coKS50aGVuKCgpID0+IHsgaWYgKHBhZ2UgPT09ICJjaGVja291dCIpIHBhZ2VDaGVja291dCgkKCIjdmlldyIpKTsgfSkuY2F0Y2goKCkgPT4ge30pOwogICAgfQogIH07Cn0KCi8qID09PT09PT09PT09PSBCVVlVUlRNQUxBUklNID09PT09PT09PT09PSAqLwpsZXQgb3JkZXJzU2NvcGUgPSAiYWN0aXZlIjsKY29uc3Qgb3Blbk9yZGVycyA9IG5ldyBTZXQoKTsKZnVuY3Rpb24gcGFnZU9yZGVycyh2KSB7CiAgc2V0VG9wKCJCdXl1cnRtYWxhcmltIiwgdHJ1ZSk7CiAgdi5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0iY2FyZCIgc3R5bGU9InBhZGRpbmc6NnB4Ij48ZGl2IGNsYXNzPSJzZWciPjxidXR0b24gZGF0YS1zPSJhY3RpdmUiPkZhb2w8L2J1dHRvbj48YnV0dG9uIGRhdGEtcz0iYWxsIj5IYW1tYXNpPC9idXR0b24+PC9kaXY+PC9kaXY+PGRpdiBpZD0ib2xpc3QiPjxkaXYgY2xhc3M9ImVtcHR5Ij5ZdWtsYW5tb3FkYeKApjwvZGl2PjwvZGl2PmA7CiAgJCQoIi5zZWcgYnV0dG9uIiwgdikuZm9yRWFjaCgoYikgPT4gKGIub25jbGljayA9ICgpID0+IHsgb3JkZXJzU2NvcGUgPSBiLmRhdGFzZXQuczsgc3luY1NlZygpOyBsb2FkT3JkZXJzKCk7IH0pKTsKICBjb25zdCBzeW5jU2VnID0gKCkgPT4gJCQoIi5zZWcgYnV0dG9uIiwgdikuZm9yRWFjaCgoYikgPT4gYi5jbGFzc0xpc3QudG9nZ2xlKCJvbiIsIGIuZGF0YXNldC5zID09PSBvcmRlcnNTY29wZSkpOwogIHN5bmNTZWcoKTsKICAkKCIjb2xpc3QiKS5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIGFzeW5jIChlKSA9PiB7CiAgICBjb25zdCBjYXJkID0gZS50YXJnZXQuY2xvc2VzdCgiW2RhdGEtb2lkXSIpOwogICAgaWYgKCFjYXJkKSByZXR1cm47CiAgICBjb25zdCBpZCA9IE51bWJlcihjYXJkLmRhdGFzZXQub2lkKTsKICAgIGlmIChlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1leHBdIikpIHsKICAgICAgb3Blbk9yZGVycy5oYXMoaWQpID8gb3Blbk9yZGVycy5kZWxldGUoaWQpIDogb3Blbk9yZGVycy5hZGQoaWQpOwogICAgICAkKCIubGluZXMiLCBjYXJkKS5jbGFzc0xpc3QudG9nZ2xlKCJoaWRkZW4iKTsKICAgICAgcmV0dXJuOwogICAgfQogICAgY29uc3QgY2IgPSBlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1jYW5jZWxdIik7CiAgICBpZiAoY2IpIHsKICAgICAgaWYgKCEoYXdhaXQgYXNrKGBJRC0ke2lkfSBidXl1cnRtYW5pIGJla29yIHFpbGFzaXptaT9gKSkpIHJldHVybjsKICAgICAgY2IuZGlzYWJsZWQgPSB0cnVlOwogICAgICB0cnkgeyBhd2FpdCBhcGkoYC9vcmRlcnMvJHtpZH0vY2FuY2VsYCwgeyBtZXRob2Q6ICJQT1NUIiB9KTsgdG9hc3QoIkJ1eXVydG1hIGJla29yIHFpbGluZGkiLCAib2siKTsgfQogICAgICBjYXRjaCAoZXJyKSB7IGlmIChlcnIubWVzc2FnZSAhPT0gImF1dGgiKSB0b2FzdChlcnIubWVzc2FnZSwgImVyciIpOyB9CiAgICAgIGxvYWRPcmRlcnMoKTsgcmVmcmVzaEJhZGdlcygpOwogICAgfQogIH0pOwogIGxvYWRPcmRlcnMoKTsKICBldmVyeShsb2FkT3JkZXJzLCA2MDAwKTsKICByZWZyZXNoQmFkZ2VzKCk7Cn0KYXN5bmMgZnVuY3Rpb24gbG9hZE9yZGVycygpIHsKICBpZiAocGFnZSAhPT0gIm9yZGVycyIgfHwgISQoIiNvbGlzdCIpKSByZXR1cm47CiAgbGV0IGxpc3Q7CiAgdHJ5IHsgbGlzdCA9IGF3YWl0IGFwaSgiL29yZGVycz9zY29wZT0iICsgb3JkZXJzU2NvcGUpOyB9IGNhdGNoIChlKSB7IHJldHVybjsgfQogIGlmIChwYWdlICE9PSAib3JkZXJzIiB8fCAhJCgiI29saXN0IikpIHJldHVybjsKICBpZiAoIWxpc3QubGVuZ3RoKSB7CiAgICAkKCIjb2xpc3QiKS5pbm5lckhUTUwgPSBgPGRpdiBjbGFzcz0iZW1wdHkiPjxkaXYgY2xhc3M9ImUiPvCfk6Y8L2Rpdj4ke29yZGVyc1Njb3BlID09PSAiYWN0aXZlIiA/ICJGYW9sIGJ1eXVydG1hbGFyIHlvJ3EiIDogIkJ1eXVydG1hbGFyIHlvJ3EifTwvZGl2PmA7CiAgICByZXR1cm47CiAgfQogICQoIiNvbGlzdCIpLmlubmVySFRNTCA9IGxpc3QubWFwKChvKSA9PiB7CiAgICBjb25zdCBpdGVtc1N1bSA9IG8uaXRlbXMucmVkdWNlKChzLCBpKSA9PiBzICsgaS5wcmljZSAqIGkucXR5LCAwKTsKICAgIGNvbnN0IGlzRGVsID0gby5kZWxpdmVyeV90eXBlID09PSAiZGVsaXZlcnkiOwogICAgcmV0dXJuIGA8ZGl2IGNsYXNzPSJvYyIgZGF0YS1vaWQ9IiR7by5pZH0iPgogICAgICA8ZGl2IGNsYXNzPSJoZCI+PGRpdiBjbGFzcz0ib2lkIj5JRC0ke28uaWR9PC9kaXY+PHNwYW4gY2xhc3M9ImNoaXAgJHtvLnN0YXR1c30iPiR7U1Rbby5zdGF0dXNdIHx8IG8uc3RhdHVzfTwvc3Bhbj48L2Rpdj4KICAgICAgPGRpdiBjbGFzcz0ibGIiPiR7aXNEZWwgPyAiWWV0a2F6aWIgYmVyaXNoIG1hbnppbGkiIDogIkRvJ2tvbiBtYW56aWxpIn08L2Rpdj48ZGl2IGNsYXNzPSJ2bCI+JHtoKGlzRGVsID8gby5hZGRyZXNzIDogY2ZnLnNob3BfYWRkcmVzcyl9PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9ImxiIj5ZYXJhdGlsZ2FuIHNhbmEgdmEgdmFxdDwvZGl2PjxkaXYgY2xhc3M9InZsIj4ke2RteShvLmNyZWF0ZWRfYXQpfTsgJHtoaG1tKG8uY3JlYXRlZF9hdCl9PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9ImxiIj5Jc20gdmEgZmFtaWxpeWE8L2Rpdj48ZGl2IGNsYXNzPSJ2bCI+JHtoKG8ubmFtZSl9PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9ImxiIj5UZWxlZm9uIHJhcWFtaTwvZGl2PjxkaXYgY2xhc3M9InZsIj4ke2goby5waG9uZSl9PC9kaXY+CiAgICAgICR7by5ub3RlID8gYDxkaXYgY2xhc3M9ImxiIj5Jem9oPC9kaXY+PGRpdiBjbGFzcz0idmwiPiR7aChvLm5vdGUpfTwvZGl2PmAgOiAiIn0KICAgICAgPGJ1dHRvbiBjbGFzcz0iZXhwIiBkYXRhLWV4cD48c3BhbiBjbGFzcz0ibCI+JHtvLml0ZW1zLmxlbmd0aH0gdGEgbWFoc3Vsb3QgJHtJQy5kb3dufTwvc3Bhbj48c3BhbiBjbGFzcz0iciI+JHttb25leShpdGVtc1N1bSl9PC9zcGFuPjwvYnV0dG9uPgogICAgICA8ZGl2IGNsYXNzPSJsaW5lcyAke29wZW5PcmRlcnMuaGFzKG8uaWQpID8gIiIgOiAiaGlkZGVuIn0iPiR7by5pdGVtcy5tYXAoKGkpID0+IGA8ZGl2PjxzcGFuPiR7aChpLm5hbWUpfSDDlyAke2kucXR5fTwvc3Bhbj48c3Bhbj4ke21vbmV5KGkucHJpY2UgKiBpLnF0eSl9PC9zcGFuPjwvZGl2PmApLmpvaW4oIiIpfQogICAgICAgICR7by5kZWxpdmVyeV9mZWUgPyBgPGRpdj48c3Bhbj5ZZXRrYXppYiBiZXJpc2g8L3NwYW4+PHNwYW4+JHttb25leShvLmRlbGl2ZXJ5X2ZlZSl9PC9zcGFuPjwvZGl2PmAgOiAiIn08L2Rpdj4KICAgICAgPGRpdiBjbGFzcz0iZGFzaCI+PC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9InRvdGFsIj48c3Bhbj5VbXVtaXkgbmFyeDwvc3Bhbj48Yj4ke21vbmV5KG8udG90YWwpfSBVWlM8L2I+PC9kaXY+CiAgICAgICR7by5zdGF0dXMgPT09ICJuZXciID8gJzxidXR0b24gY2xhc3M9ImNhbmNlbCIgZGF0YS1jYW5jZWw+QnV5dXJ0bWFuaSBiZWtvciBxaWxpc2g8L2J1dHRvbj4nIDogIiJ9PC9kaXY+YDsKICB9KS5qb2luKCIiKTsKfQoKLyogPT09PT09PT09PT09IENIQVQgPT09PT09PT09PT09ICovCmZ1bmN0aW9uIHBhZ2VDaGF0KHYpIHsKICBzZXRUb3AoYFFvJ2xsYWItcXV2dmF0bGFzaCB4aXptYXRpPHNwYW4gY2xhc3M9InN1YiI+T25sYXluPC9zcGFuPmAsIHRydWUpOwogIHYuaW5uZXJIVE1MID0gYDxkaXYgY2xhc3M9ImNoYXR3cmFwIj48ZGl2IGNsYXNzPSJtc2dzIiBpZD0ibXNncyI+PC9kaXY+CiAgICA8Zm9ybSBjbGFzcz0iY29tcG9zZXIiIGlkPSJjZiI+PGlucHV0IGNsYXNzPSJpbnB1dCIgaWQ9ImN0IiBwbGFjZWhvbGRlcj0iWGFiYXIiIG1heGxlbmd0aD0iMjAwMCIgYXV0b2NvbXBsZXRlPSJvZmYiPjxidXR0b24gY2xhc3M9InNlbmQiIGlkPSJjcyIgYXJpYS1sYWJlbD0iWXVib3Jpc2giPiR7SUMuc2VuZH08L2J1dHRvbj48L2Zvcm0+PC9kaXY+YDsKICBsZXQgbGFzdEtleSA9ICIiLCBmaXJzdCA9IHRydWU7CiAgY29uc3QgbG9hZCA9IGFzeW5jICgpID0+IHsKICAgIGlmIChwYWdlICE9PSAiY2hhdCIgfHwgISQoIiNtc2dzIikpIHJldHVybjsKICAgIGxldCByOwogICAgdHJ5IHsgciA9IGF3YWl0IGFwaSgiL21lc3NhZ2VzIik7IH0gY2F0Y2ggeyByZXR1cm47IH0KICAgIGlmIChwYWdlICE9PSAiY2hhdCIgfHwgISQoIiNtc2dzIikpIHJldHVybjsKICAgIGNvbnN0IGtleSA9IHIubGVuZ3RoID8gcltyLmxlbmd0aCAtIDFdLmlkICsgIjoiICsgci5sZW5ndGggOiAiMCI7CiAgICBpZiAoa2V5ID09PSBsYXN0S2V5KSByZXR1cm47CiAgICBsYXN0S2V5ID0ga2V5OwogICAgY29uc3QgYm94ID0gJCgiI21zZ3MiKTsKICAgIGNvbnN0IG5lYXIgPSBib3guc2Nyb2xsSGVpZ2h0IC0gYm94LnNjcm9sbFRvcCAtIGJveC5jbGllbnRIZWlnaHQgPCAxNTA7CiAgICBsZXQgaHRtbCA9ICIiLCBkYXkgPSAiIjsKICAgIGlmICghci5sZW5ndGgpIGh0bWwgPSBgPGRpdiBjbGFzcz0iZW1wdHkiPlNhdm9saW5naXogYm9ybWk/IEJpemdhIHlvemluZyDwn5GHPC9kaXY+YDsKICAgIGZvciAoY29uc3QgbSBvZiByKSB7CiAgICAgIGNvbnN0IGQgPSBkbXkobS5jcmVhdGVkX2F0KTsKICAgICAgaWYgKGQgIT09IGRheSkgeyBkYXkgPSBkOyBodG1sICs9IGA8ZGl2IGNsYXNzPSJkYXkiPiR7ZCA9PT0gZG15KG5ldyBEYXRlKCkudG9JU09TdHJpbmcoKSkgPyAiQnVndW4iIDogZH08L2Rpdj5gOyB9CiAgICAgIGlmIChtLm9yZGVyX2lkKSB7CiAgICAgICAgaHRtbCArPSBgPGRpdiBjbGFzcz0ibXNnIj4ke2gobS50ZXh0KX08YnV0dG9uIGNsYXNzPSJidG4iIGRhdGEtb3JkPkJ1eXVydG1hZ2Egbyd0aXNoPC9idXR0b24+PHRpbWU+JHtoaG1tKG0uY3JlYXRlZF9hdCl9PC90aW1lPjwvZGl2PmA7CiAgICAgIH0gZWxzZSBodG1sICs9IGA8ZGl2IGNsYXNzPSJtc2cgJHttLnNlbmRlciA9PT0gImN1c3RvbWVyIiA/ICJtZSIgOiAiIn0iPiR7aChtLnRleHQpfTx0aW1lPiR7aGhtbShtLmNyZWF0ZWRfYXQpfTwvdGltZT48L2Rpdj5gOwogICAgfQogICAgYm94LmlubmVySFRNTCA9IGh0bWw7CiAgICBpZiAoZmlyc3QgfHwgbmVhcikgYm94LnNjcm9sbFRvcCA9IGJveC5zY3JvbGxIZWlnaHQ7CiAgICBmaXJzdCA9IGZhbHNlOwogICAgcmVmcmVzaEJhZGdlcygpOwogIH07CiAgJCgiI21zZ3MiKS5hZGRFdmVudExpc3RlbmVyKCJjbGljayIsIChlKSA9PiB7IGlmIChlLnRhcmdldC5jbG9zZXN0KCJbZGF0YS1vcmRdIikpIHsgb3JkZXJzU2NvcGUgPSAiYWxsIjsgbG9jYXRpb24uaGFzaCA9ICIjL29yZGVycyI7IH0gfSk7CiAgY29uc3QgY3QgPSAkKCIjY3QiKTsKICBjdC5hZGRFdmVudExpc3RlbmVyKCJpbnB1dCIsICgpID0+ICQoIiNjcyIpLmNsYXNzTGlzdC50b2dnbGUoIm9uIiwgISFjdC52YWx1ZS50cmltKCkpKTsKICAkKCIjY2YiKS5hZGRFdmVudExpc3RlbmVyKCJzdWJtaXQiLCBhc3luYyAoZSkgPT4gewogICAgZS5wcmV2ZW50RGVmYXVsdCgpOwogICAgY29uc3QgdGV4dCA9IGN0LnZhbHVlLnRyaW0oKTsKICAgIGlmICghdGV4dCkgcmV0dXJuOwogICAgY3QudmFsdWUgPSAiIjsgJCgiI2NzIikuY2xhc3NMaXN0LnJlbW92ZSgib24iKTsKICAgIHRyeSB7IGF3YWl0IGFwaSgiL21lc3NhZ2VzIiwgeyBtZXRob2Q6ICJQT1NUIiwgYm9keTogeyB0ZXh0IH0gfSk7IGxhc3RLZXkgPSAiIjsgZmlyc3QgPSB0cnVlOyBhd2FpdCBsb2FkKCk7IH0KICAgIGNhdGNoIChlcnIpIHsgaWYgKGVyci5tZXNzYWdlICE9PSAiYXV0aCIpIHRvYXN0KGVyci5tZXNzYWdlLCAiZXJyIik7IGN0LnZhbHVlID0gdGV4dDsgfQogIH0pOwogIGxvYWQoKTsKICBldmVyeShsb2FkLCAzMDAwKTsKfQoKLyogPT09PT09PT09PT09IGJvc2hsYXNoID09PT09PT09PT09PSAqLwphc3luYyBmdW5jdGlvbiBsb2FkQ2F0YWxvZygpIHsKICBjb25zdCBjID0gYXdhaXQgYXBpKCIvY2F0YWxvZyIpOwogIGNhdHMgPSBjLmNhdGVnb3JpZXM7IHByb2RzID0gYy5wcm9kdWN0czsKICAvLyBzYXZhdG5pIGhhcWlxaXkgbWFoc3Vsb3RsYXJnYSBtb3NsYXNoCiAgbGV0IGNoYW5nZWQgPSBmYWxzZTsKICBmb3IgKGNvbnN0IGlkIG9mIE9iamVjdC5rZXlzKGNhcnQpKSB7CiAgICBjb25zdCBwID0gcHJvZEJ5SWQoaWQpOwogICAgaWYgKCFwIHx8IHAuc3RvY2sgPT09IDApIHsgZGVsZXRlIGNhcnRbaWRdOyBjaGFuZ2VkID0gdHJ1ZTsgfQogICAgZWxzZSBpZiAocC5zdG9jayAhPT0gbnVsbCAmJiBjYXJ0W2lkXSA+IHAuc3RvY2spIHsgY2FydFtpZF0gPSBwLnN0b2NrOyBjaGFuZ2VkID0gdHJ1ZTsgfQogICAgZWxzZSBpZiAoIU51bWJlci5pc0ludGVnZXIoY2FydFtpZF0pIHx8IGNhcnRbaWRdIDwgMSkgeyBkZWxldGUgY2FydFtpZF07IGNoYW5nZWQgPSB0cnVlOyB9CiAgfQogIGlmIChjaGFuZ2VkKSBzYXZlQ2FydCgpOwp9CgooYXN5bmMgZnVuY3Rpb24gaW5pdCgpIHsKICBpZiAoIWxvY2F0aW9uLmhhc2gpIGxvY2F0aW9uLmhhc2ggPSAiIy9ob21lIjsKICAkKCIjdmlldyIpLmlubmVySFRNTCA9ICc8ZGl2IGNsYXNzPSJlbXB0eSI+WXVrbGFubW9xZGHigKY8L2Rpdj4nOwogIHRyeSB7CiAgICBjZmcgPSBhd2FpdCBhcGkoIi9jb25maWciKTsKICAgIGRvY3VtZW50LnRpdGxlID0gY2ZnLnNob3BfbmFtZTsKICAgIGF3YWl0IGxvYWRDYXRhbG9nKCk7CiAgfSBjYXRjaCAoZSkgewogICAgaWYgKGUubWVzc2FnZSAhPT0gImF1dGgiKSAkKCIjdmlldyIpLmlubmVySFRNTCA9IGA8ZGl2IGNsYXNzPSJibG9jay1tc2ciPjxkaXY+PGRpdiBzdHlsZT0iZm9udC1zaXplOjQ4cHgiPuKaoO+4jzwvZGl2PjxwPiR7aChlLm1lc3NhZ2UpfTwvcD48YnV0dG9uIGNsYXNzPSJidG4iIG9uY2xpY2s9ImxvY2F0aW9uLnJlbG9hZCgpIj5RYXl0YSB1cmluaXNoPC9idXR0b24+PC9kaXY+PC9kaXY+YDsKICAgIHJldHVybjsKICB9CiAgcm91dGUoKTsKICByZWZyZXNoQmFkZ2VzKCk7CiAgc2V0SW50ZXJ2YWwocmVmcmVzaEJhZGdlcywgMTAwMDApOwogIGRvY3VtZW50LmFkZEV2ZW50TGlzdGVuZXIoInZpc2liaWxpdHljaGFuZ2UiLCAoKSA9PiB7IGlmICghZG9jdW1lbnQuaGlkZGVuICYmICFibG9ja2VkKSB7IHJlZnJlc2hCYWRnZXMoKTsgbG9hZENhdGFsb2coKS50aGVuKCgpID0+IHsgaWYgKHBhZ2UgPT09ICJob21lIikgeyBkcmF3Q2hpcHMoKTsgZHJhd0dyaWQoKTsgfSB9KS5jYXRjaCgoKSA9PiB7fSk7IH0gfSk7Cn0pKCk7Cg=="};
function serveStatic(req, res, pathname) {
  if (!pathname.startsWith("/uploads/")) {
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, "Bad request"); }
    if (rel.endsWith("/")) rel += "index.html";
    const b64 = EMBED[rel.slice(1)];
    if (!b64) return send(res, 404, "Topilmadi");
    const buf = Buffer.from(b64, "base64");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(rel).toLowerCase()] || "application/octet-stream",
      "Content-Length": buf.length, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache",
    });
    return req.method === "HEAD" ? res.end() : res.end(buf);
  }
  let base = PUBLIC;
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, "Bad request"); }
  let immutable = false;
  if (rel.startsWith("/uploads/")) { base = UPLOADS; rel = rel.slice(8); immutable = true; }
  if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(base, rel));
  if (!file.startsWith(base + path.sep)) return send(res, 403, "Forbidden");
  let st;
  try { st = fs.statSync(file); } catch { return send(res, 404, "Topilmadi"); }
  if (st.isDirectory()) return send(res, 301, "", { Location: pathname + "/" });
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
    "Content-Length": st.size,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

function makeServer(mode) {
  return http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;
    const allowShop = mode !== "admin", allowAdmin = mode !== "shop";
    if (!pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
      if (pathname === "/") return send(res, 302, "", { Location: allowShop ? "/shop/" : "/admin/" });
      if ((pathname === "/shop" && allowShop) || (pathname === "/admin" && allowAdmin)) return send(res, 301, "", { Location: pathname + "/" });
      const ok = pathname.startsWith("/uploads/") || (allowShop && pathname.startsWith("/shop/")) || (allowAdmin && pathname.startsWith("/admin/"));
      if (!ok) return send(res, 404, "Topilmadi");
      return serveStatic(req, res, pathname);
    }
    if ((pathname.startsWith("/api/shop/") && !allowShop) || (pathname.startsWith("/api/admin/") && !allowAdmin))
      return send(res, 404, { error: "Topilmadi" });
    let matched = null;
    let methodMismatch = false;
    for (const r of routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      if (r.method !== req.method) { methodMismatch = true; continue; }
      matched = { r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
      break;
    }
    if (!matched) return send(res, methodMismatch ? 405 : 404, { error: "Topilmadi" });
    const { r, params } = matched;
    let user = null;
    if (r.auth === "admin") {
      const h = String(req.headers.authorization || "");
      if (!h.startsWith("Bearer ") || !verifyToken(h.slice(7))) throw new HttpError(401, "Kirish talab qilinadi");
    } else if (r.auth === "shop") {
      user = shopAuth(req);
      if (!user) throw new HttpError(401, "Iltimos, do'konni Telegram orqali oching");
    }
    let body = {}, rawBody = null;
    if (req.method === "POST" || req.method === "PUT") {
      if (r.raw) rawBody = await readBody(req, 8 * 1024 * 1024);
      else {
        const buf = await readBody(req, 1024 * 1024);
        if (buf.length) {
          try { body = JSON.parse(buf.toString("utf8")); } catch { throw bad("JSON noto'g'ri"); }
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) throw bad("So'rov noto'g'ri");
      }
    }
    const out = await r.handler({ req, res, url, params, body, rawBody, user });
    send(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error("Xato:", e);
    send(res, 500, { error: "Serverda xatolik" });
  }
  });
}
const startedAt = () => {
  console.log("\n✅ Server ishga tushdi");
  if (SPLIT) {
    console.log(`   Do'kon (mijoz):  http://localhost:${CFG.port}/shop/`);
    console.log(`   Admin panel (alohida sayt): http://localhost:${CFG.adminPort}/admin/   (login: ${CFG.adminUser})`);
  } else {
    console.log(`   Do'kon (mijoz):  http://localhost:${CFG.port}/shop/`);
    console.log(`   Admin panel:     http://localhost:${CFG.port}/admin/   (login: ${CFG.adminUser})`);
  }
  if (DEV) console.log("   ⚠️  BOT_TOKEN kiritilmagan: TEST REJIM (Telegramsiz brauzerda ishlaydi, bot o'chiq).");
  if (!process.env.ADMIN_PASS) console.log("   ⚠️  ADMIN_PASS o'zgartirilmagan! .env faylida yangi parol qo'ying.");
  if (CFG.botToken) pollLoop().catch((e) => console.error("Bot xatosi:", e.message));
};
if (SPLIT) {
  makeServer("shop").listen(CFG.port, () => makeServer("admin").listen(CFG.adminPort, startedAt));
} else {
  makeServer("both").listen(CFG.port, startedAt);
}
