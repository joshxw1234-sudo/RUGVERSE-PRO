const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const session = require("express-session");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

const PORT = process.env.PORT || 10000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const START_BALANCE = Number(process.env.GUEST_START_BALANCE || 10000);
const ADMIN_START_BALANCE = Number(process.env.ADMIN_START_BALANCE || 1000000000);
const ADMIN_ID = "930904";

app.set("trust proxy", 1);
app.use(express.json());

app.use(session({
  secret: process.env.SESSION_SECRET || "dev-temp-change-me",
  resave: false,
  saveUninitialized: false,
  name: "rug.sid",
  cookie: {
    secure: "auto",
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 24 * 30
  }
}));

// ---------- 資料 ----------
const users = new Map();
const coins = new Map();
const trades = [];
const positions = new Map();

function userKey(name) {
  return "local:" + String(name).trim().toLowerCase();
}

// 自己用：可看到真實內部 ID
function safeUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    isAdmin: !!u.isAdmin,
    isGuest: !!u.isGuest,
    balance: u.balance
  };
}

// 給別人看：完全不含真實 ID
function publicProfile(u) {
  if (!u) return null;

  const list = [];
  for (const p of positions.values()) {
    if (p.userId !== u.id) continue;
    const coin = coins.get(p.coinId);
    if (!coin) continue;

    list.push({
      coinId: coin.id,
      coinName: coin.name,
      symbol: coin.symbol,
      side: p.side,
      amount: p.amount,
      entryPrice: p.entryPrice,
      margin: p.margin,
      price: coin.price,
      pnl: calcPnl(p, coin.price)
    });
  }

  return {
    displayName: u.username,
    balance: u.balance,
    positions: list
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
    creatorName: creator ? creator.username : "未知"
  };
}

function allCoins() {
  return [...coins.values()].map(publicCoin);
}

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      console.log("沒有 data.json，使用新資料");
      return;
    }
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    if (Array.isArray(raw.users)) raw.users.forEach(u => users.set(u.id, u));
    if (Array.isArray(raw.coins)) raw.coins.forEach(c => coins.set(c.id, c));
    if (Array.isArray(raw.positions)) raw.positions.forEach(p => positions.set(p.key, p));
    if (Array.isArray(raw.trades)) trades.push(...raw.trades.slice(-500));
    console.log(`載入：${users.size} 使用者，${coins.size} 幣`);
  } catch (e) {
    console.error("load error", e);
  }
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveData, 500);
}

function saveData() {
  try {
    const data = {
      users: [...users.values()],
      coins: [...coins.values()],
      trades: trades.slice(-500),
      positions: [...positions.values()]
    };
    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    console.error("save error", e);
  }
}

// ---------- 市場計算 ----------
function calcPnl(pos, price) {
  const diff = pos.side === "long" ? price - pos.entryPrice : pos.entryPrice - price;
  return diff * pos.amount;
}

function settlePosition(user, coinId, price) {
  const key = `${user.id}:${coinId}`;
  const pos = positions.get(key);
  if (!pos) return null;

  let pnl = calcPnl(pos, price);
  if (pnl <= -pos.margin) {
    pnl = -pos.margin;
    user.balance += pnl;
    positions.delete(key);
    return { liquidated: true, pnl };
  }
  return { liquidated: false, pnl };
}

// ---------- ID 直接進入 ----------
app.post("/api/enter", (req, res) => {
  try {
    const rawName = String(req.body?.name || "").trim();
    if (rawName.length < 2 || rawName.length > 20) {
      return res.status(400).json({ ok: false, error: "ID 要 2～20 個字" });
    }

    const id = userKey(rawName);
    let user = users.get(id);

    if (!user) {
      const isAdmin = rawName === ADMIN_ID;
      user = {
        id,
        username: rawName,
        isAdmin,
        isGuest: false,
        balance: isAdmin ? ADMIN_START_BALANCE : START_BALANCE,
        createdAt: Date.now()
      };
      users.set(id, user);
      scheduleSave();
    }

    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ ok: false, error: "session 失敗" });
      req.session.userId = id;
      req.session.save((e) => {
        if (e) return res.status(500).json({ ok: false, error: "session 儲存失敗" });
        return res.json({ ok: true, user: safeUser(user) });
      });
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ ok: false, error: "進入失敗" });
  }
});

app.post("/api/guest", (req, res) => {
  try {
    const id = "guest:" + crypto.randomUUID();
    const user = {
      id,
      username: "訪客" + Math.floor(Math.random() * 9000 + 1000),
      isGuest: true,
      isAdmin: false,
      balance: START_BALANCE,
      createdAt: Date.now()
    };
    users.set(id, user);

    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ ok: false, error: "session 失敗" });
      req.session.userId = id;
      req.session.save(() => {
        return res.json({ ok: true, user: safeUser(user) });
      });
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "訪客失敗" });
  }
});

app.get("/api/me", (req, res) => {
  const id = req.session.userId;
  const user = id ? users.get(id) : null;
  return res.json({ ok: !!user, user: safeUser(user) });
});

// 查別人：只給名字、餘額、持倉，不給真實 ID
app.get("/api/profile", (req, res) => {
  const name = String(req.query.name || "").trim();
  if (!name) return res.status(400).json({ ok: false, error: "缺少名字" });

  let target = null;
  for (const u of users.values()) {
    if (u.username === name) {
      target = u;
      break;
    }
  }

  if (!target) return res.status(404).json({ ok: false, error: "找不到" });
  return res.json({ ok: true, profile: publicProfile(target) });
});

app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("rug.sid");
    res.json({ ok: true });
  });
});

// ---------- 幣 ----------
app.get("/api/coins", (req, res) => {
  res.json({ ok: true, coins: allCoins() });
});

app.post("/api/coins", (req, res) => {
  const id = req.session.userId;
  const user = id ? users.get(id) : null;
  if (!user) return res.status(401).json({ ok: false, error: "未登入" });

  const name = String(req.body?.name || "").trim();
  const symbol = String(req.body?.symbol || "").trim().toUpperCase();
  const supply = Number(req.body?.supply);
  const price = Number(req.body?.price);

  if (name.length < 2 || !/^[A-Z0-9]{2,10}$/.test(symbol)) {
    return res.status(400).json({ ok: false, error: "名稱或代號錯誤" });
  }
  if (!Number.isFinite(supply) || supply <= 0 || !Number.isFinite(price) || price <= 0) {
    return res.status(400).json({ ok: false, error: "供應量或價格錯誤" });
  }

  const coinId = crypto.randomUUID();
  const coin = {
    id: coinId,
    name,
    symbol,
    price,
    supply,
    creatorId: user.id
  };
  coins.set(coinId, coin);
  scheduleSave();
  io.emit("coin:new", publicCoin(coin));
  return res.json({ ok: true, coin: publicCoin(coin) });
});

// ---------- 現貨 ----------
app.post("/api/trade", (req, res) => {
  const id = req.session.userId;
  const user = id ? users.get(id) : null;
  if (!user) return res.status(401).json({ ok: false, error: "未登入" });

  const coin = coins.get(req.body?.coinId);
  if (!coin) return res.status(404).json({ ok: false, error: "無此幣" });

  const side = req.body?.side === "buy" ? "buy" : "sell";
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ ok: false, error: "數量錯誤" });
  }

  const cost = amount * coin.price;
  if (side === "buy") {
    if (user.balance < cost) return res.status(400).json({ ok: false, error: "餘額不足" });
    user.balance -= cost;
  } else {
    if (amount > coin.supply) return res.status(400).json({ ok: false, error: "數量錯誤" });
    user.balance += cost;
  }

  const trade = {
    id: crypto.randomUUID(),
    coinId: coin.id,
    side,
    amount,
    price: coin.price,
    userId: user.id,
    time: Date.now()
  };
  trades.push(trade);
  if (trades.length > 500) trades.shift();

  scheduleSave();
  io.emit("trade", trade);
  return res.json({ ok: true, user: safeUser(user), coin: publicCoin(coin) });
});

// ---------- 槓桿開倉 ----------
app.post("/api/leverage/open", (req, res) => {
  const id = req.session.userId;
  const user = id ? users.get(id) : null;
  if (!user) return res.status(401).json({ ok: false, error: "未登入" });

  const coin = coins.get(req.body?.coinId);
  if (!coin) return res.status(404).json({ ok: false, error: "無此幣" });

  const side = req.body?.side === "short" ? "short" : "long";
  const amount = Number(req.body?.amount);
  const leverage = Number(req.body?.leverage);

  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ ok: false, error: "數量錯誤" });
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > 33) {
    return res.status(400).json({ ok: false, error: "槓桿 1～33" });
  }

  const notional = amount * coin.price;
  const margin = notional / leverage;
  if (user.balance < margin) return res.status(400).json({ ok: false, error: "保證金不足" });

  const key = `${user.id}:${coin.id}`;
  const existing = positions.get(key);

  if (existing) {
    const totalAmount = existing.amount + amount;
    existing.entryPrice = (existing.entryPrice * existing.amount + coin.price * amount) / totalAmount;
    existing.amount = totalAmount;
    existing.margin += margin;
  } else {
    positions.set(key, {
      key,
      userId: user.id,
      coinId: coin.id,
      side,
      amount,
      entryPrice: coin.price,
      margin
    });
  }

  user.balance -= margin;
  scheduleSave();
  return res.json({ ok: true, user: safeUser(user) });
});

// ---------- 平倉 ----------
app.post("/api/leverage/close", (req, res) => {
  const id = req.session.userId;
  const user = id ? users.get(id) : null;
  if (!user) return res.status(401).json({ ok: false, error: "未登入" });

  const coin = coins.get(req.body?.coinId);
  if (!coin) return res.status(404).json({ ok: false, error: "無此幣" });

  const key = `${user.id}:${coin.id}`;
  const pos = positions.get(key);
  if (!pos) return res.status(400).json({ ok: false, error: "無部位" });

  const pnl = calcPnl(pos, coin.price);
  let finalPnl = pnl;

  if (pnl <= -pos.margin) {
    finalPnl = -pos.margin;
    user.balance += finalPnl;
    positions.delete(key);
  } else {
    user.balance += pos.margin + pnl;
    positions.delete(key);
  }

  scheduleSave();
  return res.json({
    ok: true,
    user: safeUser(user),
    result: { liquidated: pnl <= -pos.margin, pnl: finalPnl }
  });
});

app.get("/api/positions", (req, res) => {
  const id = req.session.userId;
  const user = id ? users.get(id) : null;
  if (!user) return res.status(401).json({ ok: false, error: "未登入" });

  const list = [];
  for (const p of positions.values()) {
    if (p.userId !== user.id) continue;
    const coin = coins.get(p.coinId);
    if (!coin) continue;
    const pnl = calcPnl(p, coin.price);
    list.push({ ...p, pnl, price: coin.price });
  }
  return res.json({ ok: true, positions: list });
});

// ---------- 靜態 ----------
app.use(express.static(__dirname));
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

io.on("connection", (socket) => {
  socket.emit("coins", allCoins());
});

loadData();
server.listen(PORT, () => {
  console.log(`RUGVERSE-PRO listening on ${PORT}`);
});
