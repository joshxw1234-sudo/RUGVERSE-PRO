const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const session = require("express-session");
const passport = require("passport");
const { Strategy: GoogleStrategy } = require("passport-google-oauth20");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 10000;

const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_CALLBACK_URL =
  process.env.GOOGLE_CALLBACK_URL || `${BASE_URL}/auth/google/callback`;
const ADMIN_GOOGLE_EMAIL = process.env.ADMIN_GOOGLE_EMAIL || "";

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_START_BALANCE = Number(
  process.env.ADMIN_START_BALANCE || 1000000000
);

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");

app.set("trust proxy", 1);

app.use(
  session({
    name: "rugverse.sid",
    secret: process.env.SESSION_SECRET || "dev-only-change-me",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 1000 * 60 * 60 * 24
    }
  })
);

app.use(passport.initialize());
app.use(passport.session());

passport.serializeUser((user, done) => {
  done(null, user);
});

passport.deserializeUser((user, done) => {
  done(null, user);
});

if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
  passport.use(
    new GoogleStrategy(
      {
        clientID: GOOGLE_CLIENT_ID,
        clientSecret: GOOGLE_CLIENT_SECRET,
        callbackURL: GOOGLE_CALLBACK_URL,
        proxy: true
      },
      (accessToken, refreshToken, profile, done) => {
        const email = profile.emails?.[0]?.value || "";
        const isAdmin = email !== "" && email === ADMIN_GOOGLE_EMAIL;

        return done(null, {
          googleId: profile.id,
          email,
          username: profile.displayName || "google_player",
          avatar: profile.photos?.[0]?.value || "",
          isAdmin
        });
      }
    )
  );
} else {
  console.log("Google OAuth 尚未設定，/auth/google 會停用");
}

// -------------------- 資料 --------------------
const users = new Map(); // userKey -> user
const tokens = new Map(); // token -> userKey
const coins = new Map();
const trades = [];
const positions = new Map(); // userKey:coinId -> position

let saveTimer = null;

function safeUser(u) {
  return {
    username: u.username,
    balance: u.balance,
    isAdmin: !!u.isAdmin
  };
}

function userKeyOf(u) {
  return u.googleId ? `google:${u.googleId}` : `local:${u.username}`;
}

function defaultData() {
  return {
    users: [],
    coins: [],
    trades: [],
    positions: [],
    savedAt: null
  };
}

function loadData() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      console.log("沒有 data.json，使用新資料");
      return;
    }

    const raw = fs.readFileSync(DATA_FILE, "utf8");
    const data = JSON.parse(raw);

    if (Array.isArray(data.users)) {
      for (const u of data.users) {
        if (u && (u.googleId || u.username)) {
          const key = u.googleId
            ? `google:${u.googleId}`
            : `local:${u.username}`;
          users.set(key, u);
        }
      }
    }

    if (Array.isArray(data.coins)) {
      for (const c of data.coins) {
        if (c && c.id) coins.set(c.id, c);
      }
    }

    if (Array.isArray(data.trades)) {
      trades.push(...data.trades.slice(-500));
    }

    if (Array.isArray(data.positions)) {
      for (const p of data.positions) {
        if (p && p.userKey && p.coinId) {
          positions.set(`${p.userKey}:${p.coinId}`, p);
        }
      }
    }

    console.log(
      `載入完成：玩家 ${users.size}、幣 ${coins.size}、部位 ${positions.size}`
    );
  } catch (err) {
    console.error("載入 data.json 失敗：", err);
  }
}

function saveData() {
  try {
    const data = {
      users: [...users.values()],
      coins: [...coins.values()],
      trades: trades.slice(-500),
      positions: [...positions.values()],
      savedAt: new Date().toISOString()
    };

    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error("存檔失敗：", err);
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveData();
    saveTimer = null;
  }, 500);
}

function getOrCreateGoogleUser(g) {
  const key = `google:${g.googleId}`;
  let user = users.get(key);

  if (!user) {
    user = {
      username: g.username || "google_player",
      googleId: g.googleId,
      email: g.email,
      balance: g.isAdmin ? ADMIN_START_BALANCE : 10000,
      isAdmin: !!g.isAdmin,
      password: null
    };
    users.set(key, user);
    scheduleSave();
  } else {
    user.isAdmin = !!g.isAdmin;
    if (g.email) user.email = g.email;
    scheduleSave();
  }

  return user;
}

function getUser(req) {
  if (req.user && req.user.googleId) {
    return getOrCreateGoogleUser(req.user);
  }

  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const key = tokens.get(token);
  return key ? users.get(key) : null;
}

function auth(req, res, next) {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "請先登入" });
  req.user = user;
  next();
}

function snapshot() {
  return {
    coins: [...coins.values()].map(c => ({ ...c })),
    trades: trades.slice(-30),
    players: users.size
  };
}

function emitMarket() {
  io.emit("market", snapshot());
}

function calcPnl(pos, price) {
  if (pos.side === "long") {
    return (price - pos.entryPrice) * pos.amount;
  }
  return (pos.entryPrice - price) * pos.amount;
}

function settlePnl(pos, price) {
  const pnl = calcPnl(pos, price);
  return pnl <= -pos.margin ? -pos.margin : pnl;
}

function isLiquidated(pos, price) {
  return calcPnl(pos, price) <= -pos.margin;
}

// -------------------- 路由 --------------------
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/auth/google", (req, res, next) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return res.status(503).send("Google 登入尚未設定");
  }
  passport.authenticate("google", {
    scope: ["profile", "email"]
  })(req, res, next);
});

app.get(
  "/auth/google/callback",
  passport.authenticate("google", {
    failureRedirect: "/?error=google_login"
  }),
  (req, res) => {
    res.redirect("/");
  }
);

app.get("/api/me", (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "未登入" });
  return res.json({ user: safeUser(user) });
});

app.post("/api/logout", (req, res) => {
  req.logout(() => {
    req.session.destroy(() => {
      res.clearCookie("rugverse.sid");
      res.json({ success: true });
    });
  });
});

app.get("/api/health", (_req, res) =>
  res.json({ ok: true, name: "RUGVERSE-PRO" })
);

app.post("/api/register", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");

  if (!/^[a-zA-Z0-9_]{3,18}$/.test(username) || password.length < 4) {
    return res.status(400).json({
      error: "帳號需 3–18 位英數或底線，密碼至少 4 位"
    });
  }

  const key = `local:${username}`;
  if (users.has(key)) {
    return res.status(409).json({ error: "帳號已存在" });
  }

  const isAdmin =
    ADMIN_PASSWORD !== "" &&
    username === "creator" &&
    password === ADMIN_PASSWORD;

  const user = {
    username,
    password,
    balance: isAdmin ? ADMIN_START_BALANCE : 10000,
    isAdmin
  };

  users.set(key, user);

  const token = crypto.randomBytes(24).toString("hex");
  tokens.set(token, key);

  scheduleSave();
  res.json({ token, user: safeUser(user) });
});

app.post("/api/login", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const key = `local:${username}`;

  let user = users.get(key);

  if (
    !user &&
    ADMIN_PASSWORD !== "" &&
    username === "creator" &&
    password === ADMIN_PASSWORD
  ) {
    user = {
      username,
      password,
      balance: ADMIN_START_BALANCE,
      isAdmin: true
    };
    users.set(key, user);
  }

  if (!user || user.password !== password) {
    return res.status(401).json({ error: "帳號或密碼錯誤" });
  }

  const token = crypto.randomBytes(24).toString("hex");
  tokens.set(token, key);

  scheduleSave();
  res.json({ token, user: safeUser(user) });
});

app.get("/api/market", (_req, res) => res.json(snapshot()));

app.post("/api/coins", auth, (req, res) => {
  const name = String(req.body.name || "").trim();
  const symbol = String(req.body.symbol || "").trim().toUpperCase();

  if (name.length < 2 || name.length > 24) {
    return res.status(400).json({ error: "名稱需 2–24 字" });
  }

  if (!/^[A-Z0-9]{2,8}$/.test(symbol)) {
    return res.status(400).json({ error: "代號需 2–8 位英數" });
  }

  if ([...coins.values()].some(c => c.symbol === symbol)) {
    return res.status(409).json({ error: "代號已存在" });
  }

  const id = crypto.randomUUID();
  coins.set(id, {
    id,
    name,
    symbol,
    creator: req.user.username,
    price: 1,
    supply: 1000000,
    volume: 0,
    history: [1]
  });

  scheduleSave();
  emitMarket();
  res.json({ ok: true });
});

app.post("/api/trade", auth, (req, res) => {
  const coin = coins.get(String(req.body.coinId || ""));
  const side = req.body.side === "sell" ? "sell" : "buy";
  const amount = Math.floor(Number(req.body.amount));

  if (!coin || !Number.isFinite(amount) || amount < 1 || amount > 100000000) {
    return res.status(400).json({ error: "交易資料不正確" });
  }

  const cost = amount * coin.price;

  if (side === "buy" && req.user.balance < cost) {
    return res.status(400).json({ error: "金幣不足" });
  }

  if (side === "buy") {
    req.user.balance -= cost;
    coin.price *= 1 + Math.min(0.08, (amount / Math.max(coin.supply, 1)) * 0.2);
  } else {
    req.user.balance += cost;
    coin.price *= Math.max(
      0.5,
      1 - Math.min(0.08, (amount / Math.max(coin.supply, 1)) * 0.2)
    );
  }

  coin.volume += amount;
  coin.history.push(Number(coin.price.toFixed(6)));
  if (coin.history.length > 60) coin.history.shift();

  trades.push({
    username: req.user.username,
    symbol: coin.symbol,
    side,
    amount,
    price: coin.price,
    at: Date.now()
  });

  scheduleSave();
  emitMarket();
  res.json({ ok: true, user: safeUser(req.user), coin });
});

app.post("/api/leverage/open", auth, (req, res) => {
  const coin = coins.get(String(req.body.coinId || ""));
  const side = req.body.side === "short" ? "short" : "long";
  const amount = Math.floor(Number(req.body.amount));
  const leverage = Math.floor(Number(req.body.leverage));

  if (!coin) return res.status(400).json({ error: "幣不存在" });
  if (!Number.isFinite(amount) || amount < 1) {
    return res.status(400).json({ error: "數量不正確" });
  }
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > 33) {
    return res.status(400).json({ error: "槓桿需為 1～33" });
  }

  const notional = amount * coin.price;
  const margin = notional / leverage;

  if (req.user.balance < margin) {
    return res.status(400).json({ error: "保證金不足" });
  }

  const key = userKeyOf(req.user) + ":" + coin.id;
  const existing = positions.get(key);

  if (existing && existing.side !== side) {
    return res.status(400).json({ error: "請先平倉反向部位" });
  }

  req.user.balance -= margin;

  if (existing) {
    const totalAmount = existing.amount + amount;
    const totalNotional = existing.amount * existing.entryPrice + notional;
    existing.entryPrice = totalNotional / totalAmount;
    existing.amount = totalAmount;
    existing.margin += margin;
    existing.leverage = Math.max(existing.leverage, leverage);
  } else {
    positions.set(key, {
      username: req.user.username,
      userKey: userKeyOf(req.user),
      coinId: coin.id,
      symbol: coin.symbol,
      side,
      amount,
      entryPrice: coin.price,
      margin,
      leverage,
      openedAt: Date.now()
    });
  }

  if (side === "long") {
    coin.price *= 1 + Math.min(0.05, (amount / Math.max(coin.supply, 1)) * 0.15);
  } else {
    coin.price *= Math.max(
      0.6,
      1 - Math.min(0.05, (amount / Math.max(coin.supply, 1)) * 0.15)
    );
  }

  coin.history.push(Number(coin.price.toFixed(6)));
  if (coin.history.length > 60) coin.history.shift();

  scheduleSave();
  emitMarket();
  res.json({
    ok: true,
    user: safeUser(req.user),
    position: positions.get(key)
  });
});

app.post("/api/leverage/close", auth, (req, res) => {
  const coin = coins.get(String(req.body.coinId || ""));
  if (!coin) return res.status(400).json({ error: "幣不存在" });

  const key = userKeyOf(req.user) + ":" + coin.id;
  const pos = positions.get(key);
  if (!pos) return res.status(400).json({ error: "沒有部位" });

  const pnl = settlePnl(pos, coin.price);

  req.user.balance += pos.margin + pnl;
  if (req.user.balance < 0) req.user.balance = 0;

  trades.push({
    username: req.user.username,
    symbol: pos.symbol,
    side: "close_" + pos.side,
    amount: pos.amount,
    price: coin.price,
    pnl: Number(pnl.toFixed(6)),
    at: Date.now()
  });

  positions.delete(key);
  scheduleSave();
  emitMarket();

  res.json({
    ok: true,
    user: safeUser(req.user),
    pnl: Number(pnl.toFixed(6))
  });
});

app.get("/api/positions", auth, (req, res) => {
  const uk = userKeyOf(req.user);
  const list = [];

  for (const [, p] of positions) {
    if (p.userKey !== uk) continue;

    const coin = coins.get(p.coinId);
    const price = coin ? coin.price : p.entryPrice;

    list.push({
      ...p,
      currentPrice: price,
      pnl: Number(settlePnl(p, price).toFixed(6)),
      liquidated: coin ? isLiquidated(p, price) : false
    });
  }

  res.json({ positions: list });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

io.on("connection", socket => {
  socket.emit("market", snapshot());
});

loadData();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`RUGVERSE-PRO listening on ${PORT}`);
});
