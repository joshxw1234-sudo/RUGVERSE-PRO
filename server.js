const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");


const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json());
app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});


const PORT = process.env.PORT || 10000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "CHANGE_ME";
const ADMIN_START_BALANCE = Number(process.env.ADMIN_START_BALANCE || 1000000000);

const users = new Map();
const tokens = new Map();
const coins = new Map();
const trades = [];
const sessions = new Map();

function safeUser(u) {
  return { username: u.username, balance: u.balance, isAdmin: u.isAdmin };
}
function getUser(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const username = tokens.get(token);
  return username ? users.get(username) : null;
}
function auth(req, res, next) {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: "請先登入" });
  req.user = user;
  next();
}
function snapshot() {
  return {
    coins: [...coins.values()].map(c => ({...c})),
    trades: trades.slice(-30),
    players: users.size
  };
}
function emitMarket() { io.emit("market", snapshot()); }

app.get("/api/health", (_req, res) => res.json({ ok: true, name: "RUGVERSE-PRO" }));
app.post("/api/register", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (!/^[a-zA-Z0-9_]{3,18}$/.test(username) || password.length < 4)
    return res.status(400).json({ error: "帳號需 3–18 位英數或底線，密碼至少 4 位" });
  if (users.has(username)) return res.status(409).json({ error: "帳號已存在" });
  const isAdmin = username === "creator" && password === ADMIN_PASSWORD;
  const user = { username, password, balance: isAdmin ? ADMIN_START_BALANCE : 10000, isAdmin };
  users.set(username, user);
  const token = crypto.randomBytes(24).toString("hex");
  tokens.set(token, username);
  res.json({ token, user: safeUser(user) });
});
app.post("/api/login", (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  let user = users.get(username);
  if (!user && username === "creator" && password === ADMIN_PASSWORD) {
    user = { username, password, balance: ADMIN_START_BALANCE, isAdmin: true };
    users.set(username, user);
  }
  if (!user || user.password !== password) return res.status(401).json({ error: "帳號或密碼錯誤" });
  const token = crypto.randomBytes(24).toString("hex");
  tokens.set(token, username);
  res.json({ token, user: safeUser(user) });
});
app.get("/api/me", auth, (req, res) => res.json({ user: safeUser(req.user) }));
app.get("/api/market", (_req, res) => res.json(snapshot()));
app.post("/api/coins", auth, (req, res) => {
  const name = String(req.body.name || "").trim();
  const symbol = String(req.body.symbol || "").trim().toUpperCase();
  if (name.length < 2 || name.length > 24 || !/^[A-Z0-9]{2,8}$/.test(symbol))
    return res.status(400).json({ error: "名稱 2–24 字，代號需 2–8 位英數" });
  if ([...coins.values()].some(c => c.symbol === symbol)) return res.status(409).json({ error: "代號已存在" });
  const id = crypto.randomUUID();
  coins.set(id, { id, name, symbol, creator: req.user.username, price: 1, supply: 1000000, volume: 0, history: [1] });
  emitMarket();
  res.json({ ok: true });
});
app.post("/api/trade", auth, (req, res) => {
  const coin = coins.get(String(req.body.coinId || ""));
  const side = req.body.side === "sell" ? "sell" : "buy";
  const amount = Math.floor(Number(req.body.amount));
  if (!coin || !Number.isFinite(amount) || amount < 1 || amount > 100000000)
    return res.status(400).json({ error: "交易資料不正確" });
  const cost = amount * coin.price;
  if (side === "buy" && req.user.balance < cost) return res.status(400).json({ error: "金幣不足" });
  if (side === "buy") {
    req.user.balance -= cost;
    coin.price *= 1 + Math.min(0.08, amount / Math.max(coin.supply, 1) * 0.2);
  } else {
    req.user.balance += cost;
    coin.price *= Math.max(0.5, 1 - Math.min(0.08, amount / Math.max(coin.supply, 1) * 0.2));
  }
  coin.volume += amount;
  coin.history.push(Number(coin.price.toFixed(6)));
  if (coin.history.length > 60) coin.history.shift();
  trades.push({ username: req.user.username, symbol: coin.symbol, side, amount, price: coin.price, at: Date.now() });
  emitMarket();
  res.json({ ok: true, user: safeUser(req.user), coin });
});
app.get("*", (_req, res) => res.sendFile(__dirname + "/public/index.html"));

io.on("connection", socket => {
  socket.emit("market", snapshot());
});
server.listen(PORT, "0.0.0.0", () => console.log(`RUGVERSE-PRO listening on ${PORT}`));
