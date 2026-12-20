"use strict";

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const session = require("express-session");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true }
});

const PORT = process.env.PORT || 10000;
const ADMIN_ID = "930904";
const ADMIN_START_BALANCE = Number(process.env.ADMIN_START_BALANCE || 1000000000);
const START_BALANCE = Number(process.env.GUEST_START_BALANCE || 10000);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];

function userKey(name) {
  return "local:" + String(name || "").trim().toLowerCase();
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    balance: u.balance,
    isAdmin: !!u.isAdmin,
    isGuest: !!u.isGuest
  };
}

function publicCoin(c) {
  const creator = users.get(c.creatorId);
  return {
    id: c.id,
    name: c.name,
    symbol: c.symbol,
    price: c.price,
    supply: c.supply,
    creatorName: creator ? creator.username : "unknown",
    createdAt: c.createdAt
  };
}

function calcPnl(pos, price) {
  const diff = pos.side === "long"
    ? price - pos.entryPrice
    : pos.entryPrice - price;
  return (diff / pos.entryPrice) * pos.amount;
}

function publicProfile(u) {
  if (!u) return null;
  const list = [];
  for (const p of positions.values()) {
    if (p.userId !== u.id) continue;
    const c = coins.get(p.coinId);
    list.push({
      coinId: p.coinId,
      coinName: c ? c.name : "?",
      symbol: c ? c.symbol : "?",
      side: p.side,
      amount: p.amount,
      entryPrice: p.entryPrice,
      margin: p.margin,
      price: c ? c.price : p.entryPrice,
      pnl: calcPnl(p, c ? c.price : p.entryPrice)
    });
  }
  return {
    username: u.username,
    balance: u.balance,
    isAdmin: !!u.isAdmin,
    positions: list
  };
}

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      console.log("沒有 data.json，使用新資料");
      return;
    }
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const d = JSON.parse(raw);

    if (Array.isArray(d.users)) {
      for (const u of d.users) users.set(u.id, u);
    }
    if (Array.isArray(d.coins)) {
      for (const c of d.coins) coins.set(c.id, c);
    }
    if (Array.isArray(d.positions)) {
      for (const p of d.positions) positions.set(p.key, p);
    }
    if (Array.isArray(d.trades)) {
      trades.push(...d.trades.slice(-500));
    }
    console.log("資料載入完成");
  } catch (e) {
    console.error("載入資料失敗：", e);
  }
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveData, 500);
}

function saveData() {
  try {
    const d = {
      users: [...users.values()],
      coins: [...coins.values()],
      positions: [...positions.values()],
      trades: trades.slice(-500)
    };
    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(d));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error("儲存失敗：", e);
  }
}

app.set("trust proxy", 1);
app.use(express.json());
app.use(session({
  name: "rug.sid",
  secret: process.env.SESSION_SECRET || "dev-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    secure: "auto"
  }
}));

app.use(express.static(__dirname));

function createUser(name, isGuest = false) {
  const key = userKey(name);
  if (users.has(key)) return users.get(key);

  const isAdmin = !isGuest && String(name).trim() === ADMIN_ID;
  const u = {
    id: key,
    username: String(name).trim(),
    balance: isAdmin ? ADMIN_START_BALANCE : START_BALANCE,
    isAdmin,
    isGuest,
    createdAt: Date.now()
  };
  users.set(key, u);
  scheduleSave();
  return u;
}

app.post("/api/enter", (req, res) => {
  const rawName = String(req.body?.name || "").trim();
  if (rawName.length < 2 || rawName.length > 20) {
    return res.status(400).json({ ok: false, error: "ID 需 2～20 字" });
  }

  const u = createUser(rawName, false);
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ ok: false, error: "session 錯誤" });
    req.session.userId = u.id;
    req.session.save(() => {
      res.json({ ok: true, user: publicUser(u) });
    });
  });
});

app.post("/api/guest", (req, res) => {
  const name = "guest" + crypto.randomUUID().slice(0, 8);
  const u = createUser(name, true);
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ ok: false });
    req.session.userId = u.id;
    req.session.save(() => res.json({ ok: true, user: publicUser(u) }));
  });
});

app.get("/api/me", (req, res) => {
  const u = users.get(req.session.userId);
  res.json({ ok: !!u, user: publicUser(u) });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("rug.sid");
    res.json({ ok: true });
  });
});

app.get("/api/profile", (req, res) => {
  const name = String(req.query.name || "").trim().toLowerCase();
  let found = null;
  for (const u of users.values()) {
    if (u.username.toLowerCase() === name) {
      found = u;
      break;
    }
  }
  if (!found) return res.status(404).json({ ok: false, error: "找不到" });
  res.json({ ok: true, profile: publicProfile(found) });
});

app.get("/api/coins", (req, res) => {
  res.json({ ok: true, coins: [...coins.values()].map(publicCoin) });
});

app.post("/api/coin/create", (req, res) => {
  const me = users.get(req.session.userId);
  if (!me) return res.status(401).json({ ok: false });

  const name = String(req.body?.name || "").trim();
  const symbol = String(req.body?.symbol || "").trim().toUpperCase();
  const price = Number(req.body?.price);
  const supply = Number(req.body?.supply);

  if (name.length < 2 || !/^[A-Z0-9]{2,10}$/.test(symbol)) {
    return res.status(400).json({ ok: false, error: "名稱或代號錯誤" });
  }
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(supply) || supply <= 0) {
    return res.status(400).json({ ok: false, error: "價格或供應量錯誤" });
  }

  const id = "coin:" + crypto.randomUUID();
  const c = {
    id,
    name,
    symbol,
    price,
    supply,
    creatorId: me.id,
    createdAt: Date.now()
  };
  coins.set(id, c);
  scheduleSave();
  io.emit("coins", [...coins.values()].map(publicCoin));
  res.json({ ok: true, coin: publicCoin(c) });
});

app.post("/api/trade", (req, res) => {
  const me = users.get(req.session.userId);
  if (!me) return res.status(401).json({ ok: false });

  const c = coins.get(req.body?.coinId);
  if (!c) return res.status(404).json({ ok: false });

  const side = req.body?.side === "sell" ? "sell" : "buy";
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: "數量錯誤" });
  }

  const cost = amount * c.price;
  if (side === "buy") {
    if (me.balance < cost) return res.status(400).json({ ok: false, error: "餘額不足" });
    me.balance -= cost;
  } else {
    me.balance += cost;
  }

  trades.push({
    userId: me.id,
    coinId: c.id,
    side,
    amount,
    price: c.price,
    time: Date.now()
  });
  if (trades.length > 500) trades.shift();
  scheduleSave();
  res.json({ ok: true, balance: me.balance });
});

app.post("/api/leverage/open", (req, res) => {
  const me = users.get(req.session.userId);
  if (!me) return res.status(401).json({ ok: false });

  const c = coins.get(req.body?.coinId);
  if (!c) return res.status(404).json({ ok: false });

  const side = req.body?.side === "short" ? "short" : "long";
  const amount = Number(req.body?.amount);
  const leverage = Math.floor(Number(req.body?.leverage));

  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: "數量錯誤" });
  }
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > 33) {
    return res.status(400).json({ ok: false, error: "槓桿需 1～33" });
  }

  const notional = amount * c.price;
  const margin = notional / leverage;
  if (me.balance < margin) return res.status(400).json({ ok: false, error: "保證金不足" });

  const key = me.id + ":" + c.id;
  const existing = positions.get(key);

  if (existing) {
    const totalAmount = existing.amount + amount;
    existing.entryPrice =
      (existing.entryPrice * existing.amount + c.price * amount) / totalAmount;
    existing.amount = totalAmount;
    existing.margin += margin;
  } else {
    positions.set(key, {
      key,
      userId: me.id,
      coinId: c.id,
      side,
      amount,
      entryPrice: c.price,
      margin
    });
  }

  me.balance -= margin;
  scheduleSave();
  res.json({ ok: true, balance: me.balance });
});

.balance });
});

app.post("/api/leverage/close", (req, res) => {
  const me = users.get(req.session.userId);
  if (!me) return res.status(401).json({ ok: false });

  const key = me.id + ":" + req.body?.coinId;
  const pos = positions.get(key);
  if (!pos) return res.status(404).json({ ok: false, error: "沒有持倉" });

  const c = coins.get(pos.coinId);
  const price = c ? c.price : pos.entryPrice;
  const pnl = calcPnl(pos, price);
  let finalPnl = pnl;

  if (pnl <= -pos.margin) {
    finalPnl = -pos.margin;
  }

  me.balance += pos.margin + finalPnl;
  if (me.balance < 0) me.balance = 0;

  positions.delete(key);
  scheduleSave();
  res.json({ ok: true, balance: me.balance, pnl: finalPnl });
});

app.get("/api/positions", (req, res) => {
  const me = users.get(req.session.userId);
  if (!me) return res.status(401).json({ ok: false });

  const list = [];
  for (const p of positions.values()) {
    if (p.userId !== me.id) continue;
    const c = coins.get(p.coinId);
    list.push({
      ...p,
      price: c ? c.price : p.entryPrice,
      pnl: calcPnl(p, c ? c.price : p.entryPrice)
    });
  }
  res.json({ ok: true, positions: list });
});

io.on("connection", (socket) => {
  socket.emit("coins", [...coins.values()].map(publicCoin));
});

loadData();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`RUGVERSE-PRO listening on ${PORT}`);
});
