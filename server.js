// server.js — ระบบจำลองการลงทุนเพื่อการศึกษา (backend จริง)
// รันด้วย: node server.js
// ครูคนแรกถูกสร้างอัตโนมัติตอนรันครั้งแรก (ดูรหัสผ่านชั่วคราวในคอนโซล)

const express = require("express");
const path = require("path");
const fs = require("fs");
const db = require("./db");
const { hashPassword, verifyPassword, generateTempPassword, generateToken } = require("./auth");
const stats = require("./stats");
const market = require("./market");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const COMMISSION_RATE = 0.0015; // ค่าคอมมิชชั่นจำลอง 0.15% ของมูลค่าซื้อขาย ไม่มีขั้นต่ำ (ตามโบรกเกอร์ส่วนใหญ่ปัจจุบัน)
const STARTING_CASH = 1000000;
const SPREAD_RATE = 0.002; // ส่วนต่างราคาซื้อ-ขายจำลอง 0.2% (ราคาซื้อสูงกว่ากลาง 0.1%, ราคาขายต่ำกว่ากลาง 0.1%)

// ---------- session เก็บใน memory (ง่ายพอสำหรับโปรเจกต์ห้องเรียน) ----------
const sessions = new Map(); // token -> student_id

async function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  const studentId = token && sessions.get(token);
  if (!studentId) return res.status(401).json({ error: "กรุณาเข้าสู่ระบบ" });
  const user = await db.get("SELECT * FROM users WHERE student_id = ?", [studentId]);
  if (!user) return res.status(401).json({ error: "ไม่พบบัญชีผู้ใช้" });
  req.user = user;
  next();
}

function requireTeacher(req, res, next) {
  if (req.user.role !== "teacher") return res.status(403).json({ error: "เฉพาะครูเท่านั้น" });
  next();
}

function wrap(fn) {
  return (req, res) => fn(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ error: "เกิดข้อผิดพลาดที่เซิร์ฟเวอร์" });
  });
}

// ---------- seed: สร้างครูคนแรกอัตโนมัติถ้ายังไม่มีใครในระบบเลย ----------
async function seedFirstTeacher() {
  const row = await db.get("SELECT COUNT(*) AS c FROM users WHERE role='teacher'", []);
  if (row.c > 0) return;
  const tempPw = generateTempPassword();
  await db.run(`
    INSERT INTO users (student_id, name, role, password_hash, must_change_password, cash)
    VALUES (?, ?, 'teacher', ?, 1, 0)
  `, ["teacher1", "ครูผู้ดูแลระบบ", hashPassword(tempPw)]);
  console.log("=".repeat(50));
  console.log("สร้างบัญชีครูเริ่มต้นแล้ว (ใช้ล็อกอินครั้งแรกเท่านั้น)");
  console.log("รหัสผู้ใช้: teacher1");
  console.log("รหัสผ่านชั่วคราว:", tempPw);
  console.log("=".repeat(50));
}

// ==================== AUTH ====================

app.post("/api/login", wrap(async (req, res) => {
  const { student_id, password } = req.body || {};
  if (!student_id || !password) return res.status(400).json({ error: "กรุณากรอกรหัสผู้ใช้และรหัสผ่าน" });

  const user = await db.get("SELECT * FROM users WHERE student_id = ?", [student_id.trim()]);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: "รหัสผู้ใช้หรือรหัสผ่านไม่ถูกต้อง" });
  }

  const token = generateToken();
  sessions.set(token, user.student_id);

  res.json({
    token,
    name: user.name,
    role: user.role,
    mustChangePassword: !!user.must_change_password
  });
}));

app.post("/api/change-password", auth, wrap(async (req, res) => {
  const { newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 6) {
    return res.status(400).json({ error: "รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร" });
  }
  await db.run("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE student_id = ?",
    [hashPassword(newPassword), req.user.student_id]);
  res.json({ ok: true });
}));

app.get("/api/me", auth, (req, res) => {
  res.json({ name: req.user.name, role: req.user.role, mustChangePassword: !!req.user.must_change_password });
});

app.post("/api/logout", auth, wrap(async (req, res) => {
  const header = req.headers.authorization || "";
  sessions.delete(header.slice(7));
  res.json({ ok: true });
}));

// ==================== ข้อมูลบริษัทภาษาไทย ====================
// company_profiles_th.json = คำอธิบายธุรกิจภาษาไทย (เขียนเรียบเรียงเอง ไม่ได้แปลคำต่อคำจากแหล่งอื่น)
// แก้ไข/เพิ่มบริษัทได้ที่ไฟล์นี้ แล้วอัปโหลดขึ้น GitHub — Render จะ deploy ใหม่และโหลดไฟล์ให้เอง
let PROFILES_TH = {};
try {
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, "company_profiles_th.json"), "utf-8"));
  delete raw._meta;
  PROFILES_TH = raw;
  console.log(`โหลดข้อมูลบริษัทภาษาไทย ${Object.keys(PROFILES_TH).length} บริษัท`);
} catch (e) {
  console.log("ไม่พบ company_profiles_th.json (จะแสดงคำอธิบายภาษาอังกฤษแทน)");
}

function safeJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}

// ==================== STOCKS (ทุกคนดูได้ ไม่ต้อง login) ====================

app.get("/api/stocks", wrap(async (req, res) => {
  const rows = await db.all("SELECT ticker, name, price, sector, pe_ratio, pb_ratio, dividend_yield, market_cap, history_json FROM stocks WHERE status = 'active' ORDER BY ticker", []);
  const m = await market.loadMarket();
  res.json(rows.map(r => {
    const st = (m.byTicker[r.ticker] || {}).stats || {};
    return {
      ticker: r.ticker,
      name: r.name,
      price: r.price,
      sector: r.sector,
      peRatio: r.pe_ratio,
      pbRatio: r.pb_ratio,
      dividendYield: r.dividend_yield != null ? Math.round(r.dividend_yield * m.dyFactor * 100) / 100 : null, // หน่วยเป็น %
      marketCap: r.market_cap,
      changePct: st.changePct != null ? st.changePct : null,   // เปลี่ยนแปลงวันนี้ เทียบราคาปิดวันก่อน
      turnover: st.turnover != null ? st.turnover : null,
      nameTh: PROFILES_TH[r.ticker] ? PROFILES_TH[r.ticker].name_th : null,
      history: JSON.parse(r.history_json || "{}")
    };
  }));
}));

// ---------- ข้อมูลเพื่อการเรียนรู้ ----------
app.get("/api/market-overview", wrap(async (req, res) => {
  res.json(await market.buildMarketOverview());
}));

app.get("/api/stocks/:ticker/health", wrap(async (req, res) => {
  const h = await market.buildHealth(req.params.ticker.toUpperCase());
  if (!h) return res.status(404).json({ error: "ไม่พบหุ้นนี้" });
  res.json(h);
}));

app.get("/api/portfolio/analysis", auth, wrap(async (req, res) => {
  const a = await market.buildPortfolioAnalysis(req.user.student_id);
  if (!a) return res.status(404).json({ error: "ไม่พบข้อมูลพอร์ต" });
  res.json(a);
}));

app.get("/api/stocks/:ticker", wrap(async (req, res) => {
  const ticker = req.params.ticker.toUpperCase();
  const r = await db.get("SELECT * FROM stocks WHERE ticker = ?", [ticker]);
  if (!r) return res.status(404).json({ error: "ไม่พบหุ้นนี้" });
  const dividends = await db.all(
    "SELECT pay_date, amount_per_share FROM dividends WHERE ticker = ? ORDER BY pay_date DESC LIMIT 12",
    [ticker]
  );
  res.json({
    ticker: r.ticker,
    name: r.name,
    price: r.price,
    sector: r.sector,
    peRatio: r.pe_ratio,
    pbRatio: r.pb_ratio,
    dividendYield: r.dividend_yield != null ? Math.round(r.dividend_yield * (await market.loadMarket()).dyFactor * 100) / 100 : null,
    marketCap: r.market_cap,
    status: r.status,
    buyPrice: Math.round(r.price * (1 + SPREAD_RATE / 2) * 100) / 100,
    sellPrice: Math.round(r.price * (1 - SPREAD_RATE / 2) * 100) / 100,
    history: JSON.parse(r.history_json || "{}"),
    prevClose: r.prev_close,
    chart: safeJson(r.chart_json),
    profile: Object.assign({}, safeJson(r.profile_json) || {}, { th: PROFILES_TH[r.ticker] || null }),
    financials: safeJson(r.financials_json),
    dividendHistory: dividends.map(d => ({ date: d.pay_date, amountPerShare: d.amount_per_share }))
  });
}));

// ==================== TRADING (นักเรียน) ====================

app.post("/api/trade", auth, wrap(async (req, res) => {
  const { ticker, type, qty, reason } = req.body || {};
  if (!ticker || !["buy", "sell"].includes(type) || !Number.isInteger(qty) || qty <= 0) {
    return res.status(400).json({ error: "ข้อมูลคำสั่งซื้อขายไม่ถูกต้อง" });
  }
  if (!reason || !reason.trim()) {
    return res.status(400).json({ error: "กรุณากรอกเหตุผลการตัดสินใจ" });
  }

  const stock = await db.get("SELECT * FROM stocks WHERE ticker = ?", [ticker.toUpperCase()]);
  if (!stock) return res.status(404).json({ error: "ไม่พบหุ้นนี้" });
  if (stock.status !== "active" && type === "buy") {
    return res.status(400).json({ error: "หุ้นนี้ถูกเพิกถอนออกจากตลาดแล้ว ไม่สามารถซื้อได้" });
  }

  // จำลองส่วนต่างราคาเสนอซื้อ-ขาย (bid-ask spread) เหมือนตลาดจริง:
  // ราคาซื้อจะสูงกว่าราคากลางเล็กน้อย ราคาขายจะต่ำกว่าราคากลางเล็กน้อย
  const execPrice = type === "buy"
    ? Math.round(stock.price * (1 + SPREAD_RATE / 2) * 100) / 100
    : Math.round(stock.price * (1 - SPREAD_RATE / 2) * 100) / 100;

  const value = execPrice * qty;
  const fee = value * COMMISSION_RATE;
  const studentId = req.user.student_id;
  const holding = await db.get("SELECT * FROM holdings WHERE student_id = ? AND ticker = ?", [studentId, stock.ticker]);
  let realizedPL = null; // กำไร/ขาดทุนที่เกิดขึ้นจริง (เฉพาะคำสั่งขาย) ใช้ทำ badge และรายงาน

  if (type === "buy") {
    if (value + fee > req.user.cash) return res.status(400).json({ error: "เงินสดไม่พอสำหรับคำสั่งซื้อนี้" });

    const newQty = (holding ? holding.qty : 0) + qty;
    const newAvg = ((holding ? holding.avg_cost * holding.qty : 0) + execPrice * qty) / newQty;

    if (holding) {
      await db.run("UPDATE holdings SET qty = ?, avg_cost = ? WHERE student_id = ? AND ticker = ?",
        [newQty, newAvg, studentId, stock.ticker]);
    } else {
      await db.run("INSERT INTO holdings (student_id, ticker, qty, avg_cost) VALUES (?, ?, ?, ?)",
        [studentId, stock.ticker, newQty, newAvg]);
    }
    await db.run("UPDATE users SET cash = cash - ? WHERE student_id = ?", [value + fee, studentId]);
  } else {
    if (!holding || holding.qty < qty) return res.status(400).json({ error: "จำนวนหุ้นที่ถืออยู่ไม่พอสำหรับคำสั่งขายนี้" });

    realizedPL = Math.round(((execPrice - holding.avg_cost) * qty - fee) * 100) / 100;
    const remaining = holding.qty - qty;
    if (remaining === 0) {
      await db.run("DELETE FROM holdings WHERE student_id = ? AND ticker = ?", [studentId, stock.ticker]);
    } else {
      await db.run("UPDATE holdings SET qty = ? WHERE student_id = ? AND ticker = ?", [remaining, studentId, stock.ticker]);
    }
    await db.run("UPDATE users SET cash = cash + ? WHERE student_id = ?", [value - fee, studentId]);
  }

  await db.run(`
    INSERT INTO transactions (student_id, ticker, type, qty, price, fee, reason, realized_pl)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, [studentId, stock.ticker, type, qty, execPrice, Math.round(fee * 100) / 100, reason.trim(), realizedPL]);

  const updatedUser = await db.get("SELECT cash FROM users WHERE student_id = ?", [studentId]);
  res.json({ ok: true, cash: updatedUser.cash });
}));

app.get("/api/portfolio", auth, wrap(async (req, res) => {
  const holdings = await db.all("SELECT * FROM holdings WHERE student_id = ?", [req.user.student_id]);
  const stocks = await db.all("SELECT ticker, price FROM stocks", []);
  const priceMap = Object.fromEntries(stocks.map(s => [s.ticker, s.price]));

  const holdingsOut = holdings.map(h => {
    const price = priceMap[h.ticker] || h.avg_cost;
    const value = price * h.qty;
    const cost = h.avg_cost * h.qty;
    return {
      ticker: h.ticker,
      qty: h.qty,
      avgCost: h.avg_cost,
      currentPrice: price,
      value,
      plPercent: cost > 0 ? ((value - cost) / cost) * 100 : 0
    };
  });

  const holdingsValue = holdingsOut.reduce((sum, h) => sum + h.value, 0);
  const total = holdingsValue + req.user.cash;

  const divRow = await db.get(
    "SELECT COALESCE(SUM(total_amount), 0) AS total FROM dividend_distributions WHERE student_id = ?",
    [req.user.student_id]
  );

  res.json({
    cash: req.user.cash,
    holdings: holdingsOut,
    totalValue: total,
    totalReturnPercent: ((total - STARTING_CASH) / STARTING_CASH) * 100,
    totalDividendsReceived: divRow.total
  });
}));

app.get("/api/transactions", auth, wrap(async (req, res) => {
  const trades = await db.all("SELECT * FROM transactions WHERE student_id = ? ORDER BY id DESC LIMIT 200",
    [req.user.student_id]);
  const dividends = await db.all(
    "SELECT * FROM dividend_distributions WHERE student_id = ? ORDER BY id DESC LIMIT 200",
    [req.user.student_id]
  );
  const delistings = await db.all(
    "SELECT * FROM delisting_losses WHERE student_id = ? ORDER BY id DESC LIMIT 200",
    [req.user.student_id]
  );

  const tradeRows = trades.map(t => ({
    kind: "trade",
    ticker: t.ticker,
    type: t.type,
    qty: t.qty,
    price: t.price,
    fee: t.fee,
    reason: t.reason,
    created_at: t.created_at
  }));

  const dividendRows = dividends.map(d => ({
    kind: "dividend",
    ticker: d.ticker,
    type: "dividend",
    qty: d.qty,
    amountPerShare: d.amount_per_share,
    totalAmount: d.total_amount,
    created_at: d.created_at
  }));

  const delistingRows = delistings.map(d => ({
    kind: "delisting",
    ticker: d.ticker,
    type: "delisting",
    qty: d.qty,
    lostValue: d.lost_value,
    created_at: d.created_at
  }));

  const merged = tradeRows.concat(dividendRows, delistingRows).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  res.json(merged);
}));

// ==================== ENGAGEMENT (อันดับ / badge / สรุปสัปดาห์ / watchlist / รายงาน) ====================

app.get("/api/leaderboard", auth, wrap(async (req, res) => {
  res.json(await stats.buildLeaderboard(req.user.student_id));
}));

app.get("/api/badges", auth, wrap(async (req, res) => {
  res.json(await stats.computeBadges(req.user.student_id));
}));

app.get("/api/weekly-summary", auth, wrap(async (req, res) => {
  if (req.user.role !== "student") return res.json({ hasData: false });
  res.json(await stats.buildWeeklySummary(req.user.student_id));
}));

app.get("/api/report", auth, wrap(async (req, res) => {
  const report = await stats.buildReport(req.user.student_id);
  if (!report) return res.status(404).json({ error: "ไม่พบข้อมูลรายงาน" });
  res.json(report);
}));

app.get("/api/watchlist", auth, wrap(async (req, res) => {
  const rows = await db.all("SELECT ticker FROM watchlist WHERE student_id = ? ORDER BY added_at DESC", [req.user.student_id]);
  res.json(rows.map(r => r.ticker));
}));

app.post("/api/watchlist", auth, wrap(async (req, res) => {
  const ticker = String((req.body || {}).ticker || "").toUpperCase();
  const stock = await db.get("SELECT ticker FROM stocks WHERE ticker = ? AND status = 'active'", [ticker]);
  if (!stock) return res.status(404).json({ error: "ไม่พบหุ้นนี้" });
  await db.run(
    "INSERT INTO watchlist (student_id, ticker) VALUES (?, ?) ON CONFLICT(student_id, ticker) DO NOTHING",
    [req.user.student_id, ticker]
  );
  res.json({ ok: true });
}));

app.delete("/api/watchlist/:ticker", auth, wrap(async (req, res) => {
  await db.run("DELETE FROM watchlist WHERE student_id = ? AND ticker = ?",
    [req.user.student_id, req.params.ticker.toUpperCase()]);
  res.json({ ok: true });
}));

// ==================== TEACHER ====================

app.get("/api/teacher/settings", auth, requireTeacher, wrap(async (req, res) => {
  res.json({ leaderboardEnabled: await stats.isLeaderboardEnabled() });
}));

app.post("/api/teacher/settings", auth, requireTeacher, wrap(async (req, res) => {
  const { leaderboardEnabled } = req.body || {};
  if (typeof leaderboardEnabled === "boolean") {
    await stats.setSetting("leaderboard_enabled", leaderboardEnabled ? "1" : "0");
  }
  res.json({ ok: true, leaderboardEnabled: await stats.isLeaderboardEnabled() });
}));

app.get("/api/teacher/students/:id/report", auth, requireTeacher, wrap(async (req, res) => {
  const report = await stats.buildReport(req.params.id);
  if (!report) return res.status(404).json({ error: "ไม่พบนักเรียนนี้" });
  res.json(report);
}));

app.get("/api/teacher/students", auth, requireTeacher, wrap(async (req, res) => {
  const students = await db.all("SELECT student_id, name, cash, must_change_password, created_at FROM users WHERE role = 'student' ORDER BY name", []);
  const stocks = await db.all("SELECT ticker, price FROM stocks", []);
  const priceMap = Object.fromEntries(stocks.map(s => [s.ticker, s.price]));

  const out = [];
  for (const s of students) {
    const holdings = await db.all("SELECT * FROM holdings WHERE student_id = ?", [s.student_id]);
    const holdingsValue = holdings.reduce((sum, h) => sum + (priceMap[h.ticker] || h.avg_cost) * h.qty, 0);
    const total = holdingsValue + s.cash;
    const txCountRow = await db.get(`
      SELECT COUNT(*) AS c FROM transactions
      WHERE student_id = ? AND date(created_at) = date('now')
    `, [s.student_id]);

    out.push({
      studentId: s.student_id,
      name: s.name,
      totalValue: total,
      returnPercent: ((total - STARTING_CASH) / STARTING_CASH) * 100,
      holdingCount: holdings.length,
      mustChangePassword: !!s.must_change_password,
      tradesToday: txCountRow.c
    });
  }

  res.json(out.sort((a, b) => b.returnPercent - a.returnPercent));
}));

app.post("/api/teacher/students", auth, requireTeacher, wrap(async (req, res) => {
  const { student_id, name } = req.body || {};
  if (!student_id || !name) return res.status(400).json({ error: "กรุณากรอกรหัสนักเรียนและชื่อ" });

  const existing = await db.get("SELECT student_id FROM users WHERE student_id = ?", [student_id.trim()]);
  if (existing) return res.status(409).json({ error: "มีรหัสนักเรียนนี้อยู่แล้ว" });

  const tempPw = generateTempPassword();
  await db.run(`
    INSERT INTO users (student_id, name, role, password_hash, must_change_password, cash)
    VALUES (?, ?, 'student', ?, 1, ?)
  `, [student_id.trim(), name.trim(), hashPassword(tempPw), STARTING_CASH]);

  res.json({ ok: true, studentId: student_id.trim(), tempPassword: tempPw });
}));

app.post("/api/teacher/students/:id/reset-password", auth, requireTeacher, wrap(async (req, res) => {
  const studentId = req.params.id;
  const student = await db.get("SELECT * FROM users WHERE student_id = ? AND role='student'", [studentId]);
  if (!student) return res.status(404).json({ error: "ไม่พบนักเรียนนี้" });

  const tempPw = generateTempPassword();
  await db.run("UPDATE users SET password_hash = ?, must_change_password = 1 WHERE student_id = ?",
    [hashPassword(tempPw), studentId]);
  await db.run("INSERT INTO password_reset_log (student_id, reset_by) VALUES (?, ?)",
    [studentId, req.user.student_id]);

  res.json({ ok: true, tempPassword: tempPw });
}));

app.get("/api/teacher/students/:id/transactions", auth, requireTeacher, wrap(async (req, res) => {
  const rows = await db.all("SELECT * FROM transactions WHERE student_id = ? ORDER BY id DESC LIMIT 200",
    [req.params.id]);
  res.json(rows);
}));

// ==================== START ====================

async function start() {
  await db.init();
  await seedFirstTeacher();
  // คำนวณสถิติหุ้นที่ยังไม่มี (ครั้งแรกหลังอัปเดตระบบ) ทำเบื้องหลัง ไม่บล็อกการเปิดเว็บ
  market.backfillStats().catch((e) => console.error("backfillStats:", e.message));
  app.listen(PORT, () => {
    console.log(`InvestLearn server กำลังทำงานที่ http://localhost:${PORT}`);
    console.log(`ฐานข้อมูล: ${process.env.TURSO_DATABASE_URL ? "Turso (ออนไลน์)" : "ไฟล์ในเครื่อง (investlearn.db)"}`);
  });
}

start();
