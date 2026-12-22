// market.js — ข้อมูลเพื่อการเรียนรู้: ภาพรวมตลาด, ตรวจสุขภาพหุ้น, วิเคราะห์พอร์ต
//
// หมายเหตุ: คะแนนทั้งหมดเป็นเกณฑ์อย่างง่ายเพื่อการศึกษา ช่วยให้นักเรียนอ่านตัวเลขเป็น ไม่ใช่คำแนะนำซื้อขาย

const db = require("./db");
const { computeStats } = require("./stock_stats");
const { getSetting, STARTING_CASH } = require("./stats");

const CACHE_MS = 5 * 60 * 1000;
let cache = null;
let cacheAt = 0;

function median(arr) {
  const a = arr.filter((x) => x != null && isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function r1(x) { return x == null || !isFinite(x) ? null : Math.round(x * 10) / 10; }
function r2(x) { return x == null || !isFinite(x) ? null : Math.round(x * 100) / 100; }

// ---------- ข้อมูลหุ้นทุกตัวแบบย่อ (เก็บในหน่วยความจำ 5 นาที) ----------
async function loadMarket(force) {
  if (!force && cache && Date.now() - cacheAt < CACHE_MS) return cache;
  const rows = await db.all(
    `SELECT ticker, name, sector, price, prev_close, pe_ratio, pb_ratio, dividend_yield, market_cap, stats_json, profile_json
     FROM stocks WHERE status = 'active'`, []);

  // Yahoo ส่งอัตราปันผลเป็น "เปอร์เซ็นต์" (เช่น 7.45) แต่ข้อมูลรุ่นเก่าเป็นเศษส่วน (0.0745)
  // ดูค่ากลางของทั้งตลาดเพื่อตัดสินว่าเป็นแบบไหน แล้วแปลงให้เป็นเปอร์เซ็นต์ทั้งหมด
  const dyMed = median(rows.map((r) => r.dividend_yield).filter((x) => x > 0));
  const dyFactor = dyMed != null && dyMed < 0.3 ? 100 : 1;

  const list = rows.map((r) => {
    let stats = {};
    try { stats = JSON.parse(r.stats_json || "{}"); } catch (e) {}
    let industry = null;
    try { industry = (JSON.parse(r.profile_json || "{}") || {}).industry || null; } catch (e) {}
    return {
      ticker: r.ticker, name: r.name, sector: r.sector || "อื่นๆ", industry,
      price: r.price, prevClose: r.prev_close,
      pe: r.pe_ratio, pb: r.pb_ratio,
      dy: r.dividend_yield != null ? r2(r.dividend_yield * dyFactor) : null,
      marketCap: r.market_cap, stats
    };
  });
  const byTicker = {};
  list.forEach((s) => { byTicker[s.ticker] = s; });

  // ค่ากลางของแต่ละกลุ่มธุรกิจ (ใช้เปรียบเทียบ "แพง/ถูกกว่าเพื่อนในกลุ่ม")
  const sectors = {};
  list.forEach((s) => { (sectors[s.sector] = sectors[s.sector] || []).push(s); });
  const sectorMed = {};
  Object.keys(sectors).forEach((sec) => {
    const g = sectors[sec];
    sectorMed[sec] = {
      count: g.length,
      pe: median(g.map((s) => (s.pe > 0 && s.pe < 200 ? s.pe : null))),
      pb: median(g.map((s) => (s.pb > 0 && s.pb < 50 ? s.pb : null))),
      dy: median(g.map((s) => s.dy)),
      roe: median(g.map((s) => s.stats.roe)),
      de: median(g.map((s) => s.stats.de)),
      netMargin: median(g.map((s) => s.stats.netMargin)),
      volatility: median(g.map((s) => s.stats.volatility))
    };
  });
  cache = { list, byTicker, sectorMed, dyFactor };
  cacheAt = Date.now();
  return cache;
}

function dividendYieldFactor() { return cache ? cache.dyFactor : 1; }

// ---------- เติมสถิติให้หุ้นที่ยังไม่มี (รันครั้งเดียวหลังอัปเดตระบบ ไม่ต้องรอรอบดึงข้อมูลถัดไป) ----------
async function backfillStats() {
  const todo = await db.all("SELECT ticker FROM stocks WHERE stats_json IS NULL AND chart_json IS NOT NULL", []);
  if (!todo.length) return 0;
  console.log(`กำลังคำนวณสถิติหุ้นที่ยังไม่มี ${todo.length} ตัว...`);
  let done = 0;
  for (const { ticker } of todo) {
    const r = await db.get("SELECT price, prev_close, chart_json, financials_json FROM stocks WHERE ticker = ?", [ticker]);
    let chart = null, fin = null;
    try { chart = JSON.parse(r.chart_json); } catch (e) {}
    try { fin = r.financials_json ? JSON.parse(r.financials_json) : null; } catch (e) {}
    const stats = computeStats(chart, fin, r.price, r.prev_close);
    await db.run("UPDATE stocks SET stats_json = ? WHERE ticker = ?", [JSON.stringify(stats), ticker]);
    done++;
  }
  cache = null;
  console.log(`คำนวณสถิติเสร็จ ${done} ตัว`);
  return done;
}

async function loadIndex() {
  try {
    const raw = await getSetting("index_SET", null);
    if (!raw) return null;
    const idx = JSON.parse(raw);
    return idx && Array.isArray(idx.t) && idx.t.length > 1 ? idx : null;
  } catch (e) { return null; }
}

// ==================== ภาพรวมตลาด ====================
async function buildMarketOverview() {
  const m = await loadMarket();
  const withChg = m.list.filter((s) => s.stats.changePct != null);
  const up = withChg.filter((s) => s.stats.changePct > 0).length;
  const down = withChg.filter((s) => s.stats.changePct < 0).length;

  // หุ้นที่ซื้อขายน้อยมากราคามักกระโดดแรง จึงจัดอันดับขึ้น/ลงเฉพาะตัวที่มีมูลค่าซื้อขาย ≥ 1 ล้านบาท/วัน
  const LIQ = 1e6;
  const liquid = withChg.filter((s) => (s.stats.turnover || 0) >= LIQ);
  const pick = (s) => ({
    ticker: s.ticker, sector: s.sector, price: s.price, changePct: s.stats.changePct,
    turnover: s.stats.turnover || 0, marketCap: s.marketCap
  });
  const gainers = liquid.slice().sort((a, b) => b.stats.changePct - a.stats.changePct).slice(0, 6).map(pick);
  const losers = liquid.slice().sort((a, b) => a.stats.changePct - b.stats.changePct).slice(0, 6).map(pick);
  const active = m.list.filter((s) => s.stats.turnover).sort((a, b) => b.stats.turnover - a.stats.turnover).slice(0, 8).map(pick);
  const dividend = m.list.filter((s) => s.dy > 0 && s.dy < 20 && (s.stats.avgTurnover20 || 0) >= LIQ)
    .sort((a, b) => b.dy - a.dy).slice(0, 6).map((s) => Object.assign(pick(s), { dy: s.dy }));

  // แผนที่ความร้อนรายกลุ่มธุรกิจ (เฉลี่ยถ่วงน้ำหนักด้วยมูลค่าตลาด)
  const sec = {};
  withChg.forEach((s) => {
    const k = s.sector;
    const w = s.marketCap || 0;
    const o = (sec[k] = sec[k] || { sector: k, count: 0, up: 0, down: 0, wsum: 0, w: 0, turnover: 0, marketCap: 0 });
    o.count++;
    if (s.stats.changePct > 0) o.up++;
    if (s.stats.changePct < 0) o.down++;
    o.wsum += s.stats.changePct * w;
    o.w += w;
    o.turnover += s.stats.turnover || 0;
    o.marketCap += w;
  });
  const sectors = Object.values(sec).map((o) => ({
    sector: o.sector, count: o.count, up: o.up, down: o.down,
    changePct: o.w > 0 ? r2(o.wsum / o.w) : 0, turnover: o.turnover, marketCap: o.marketCap
  })).sort((a, b) => b.marketCap - a.marketCap);

  const idx = await loadIndex();
  let index = null;
  if (idx) {
    const n = idx.c.length;
    const lastC = idx.c[n - 1], prevC = idx.c[n - 2];
    const k = Math.min(66, n); // ~3 เดือน
    index = {
      name: "SET", date: idx.t[n - 1], value: lastC,
      change: r2(lastC - prevC), changePct: r2((lastC - prevC) / prevC * 100),
      spark: idx.c.slice(n - k), sparkDates: [idx.t[n - k], idx.t[n - 1]]
    };
  }

  return {
    totalStocks: m.list.length, up, down, unchanged: withChg.length - up - down,
    totalTurnover: m.list.reduce((a, s) => a + (s.stats.turnover || 0), 0),
    gainers, losers, active, dividend, sectors, index, liquidityThreshold: LIQ
  };
}

// ==================== ตรวจสุขภาพหุ้น ====================
function isFinancial(s) {
  return s.sector === "Financial Services" ||
    /bank|insurance|credit|capital markets|reit|mortgage/i.test(s.industry || "");
}

function grade(score) { return score >= 4 ? "good" : score === 3 ? "mid" : "bad"; }
function fmtPct(x) { return x == null ? "-" : (x > 0 ? "+" : "") + x.toFixed(1) + "%"; }

async function buildHealth(ticker) {
  const m = await loadMarket();
  const s = m.byTicker[ticker];
  if (!s) return null;
  const st = s.stats || {};
  const med = m.sectorMed[s.sector] || {};
  const fin = isFinancial(s);
  const cards = [];

  // 1) ความคุ้มค่าของราคา (P/E เทียบเพื่อนในกลุ่ม)
  {
    let score = null, value = "-", text;
    if (s.pe > 0 && med.pe) {
      const ratio = s.pe / med.pe;
      score = ratio < 0.7 ? 5 : ratio < 0.9 ? 4 : ratio < 1.15 ? 3 : ratio < 1.5 ? 2 : 1;
      value = "P/E " + s.pe.toFixed(1) + " เท่า";
      text = `ราคาหุ้นเท่ากับกำไร ${s.pe.toFixed(1)} ปี ส่วนค่ากลางของกลุ่มอยู่ที่ ${med.pe.toFixed(1)} เท่า ` +
        (ratio < 0.9 ? "จึงถือว่าราคาถูกกว่าเพื่อนในกลุ่ม (อาจเพราะตลาดกังวลบางเรื่อง ควรหาเหตุผลประกอบ)" :
          ratio < 1.15 ? "จึงใกล้เคียงกับเพื่อนในกลุ่ม" : "จึงแพงกว่าเพื่อนในกลุ่ม (ตลาดอาจคาดหวังการเติบโตสูง)");
    } else if (st.netIncome != null && st.netIncome < 0) {
      score = 1; value = "ขาดทุน";
      text = "ปีล่าสุดบริษัทขาดทุน จึงคำนวณ P/E ไม่ได้ การประเมินมูลค่าต้องดูปัจจัยอื่น เช่น P/BV และแนวโน้มการฟื้นตัว";
    } else {
      text = "ยังไม่มีข้อมูล P/E ของหุ้นตัวนี้ หรือของกลุ่มนี้ไม่พอให้เปรียบเทียบ";
    }
    if (s.pb > 0) text += ` · P/BV ${s.pb.toFixed(2)} เท่า` + (med.pb ? ` (ค่ากลางกลุ่ม ${med.pb.toFixed(2)})` : "");
    cards.push({ key: "value", icon: "🏷️", title: "ความคุ้มค่าของราคา", score, value, text,
      learn: "P/E = ราคาหุ้น ÷ กำไรต่อหุ้น บอกว่าเราจ่ายแพงกี่เท่าของกำไร ยิ่งต่ำยิ่งถูก แต่ต้องเทียบกับหุ้นกลุ่มเดียวกัน" });
  }

  // 2) ความสามารถทำกำไร (ROE)
  {
    let score = null, value = "-", text = "ยังไม่มีงบการเงินพอให้คำนวณ";
    if (st.roe != null) {
      score = st.roe >= 20 ? 5 : st.roe >= 15 ? 4 : st.roe >= 10 ? 3 : st.roe >= 5 ? 2 : 1;
      value = "ROE " + st.roe.toFixed(1) + "%";
      text = `ปี ${st.finYear} บริษัทสร้างกำไรได้ ${st.roe.toFixed(1)} บาท จากเงินผู้ถือหุ้นทุก 100 บาท` +
        (med.roe != null ? ` (ค่ากลางกลุ่ม ${med.roe.toFixed(1)}%)` : "") +
        (st.netMargin != null ? ` · อัตรากำไรสุทธิ ${st.netMargin.toFixed(1)}% ของยอดขาย` : "");
    }
    cards.push({ key: "profit", icon: "💪", title: "ความสามารถทำกำไร", score, value, text,
      learn: "ROE = กำไรสุทธิ ÷ ส่วนของผู้ถือหุ้น โดยทั่วไป 15% ขึ้นไปถือว่าดี" });
  }

  // 3) ความแข็งแรงทางการเงิน (หนี้สินต่อทุน)
  {
    let score = null, value = "-", text = "ยังไม่มีงบการเงินพอให้คำนวณ";
    if (st.de != null) {
      value = "D/E " + st.de.toFixed(2) + " เท่า";
      if (fin && med.de) {
        // ธุรกิจการเงินกู้มาปล่อยต่อเป็นปกติ D/E สูงทุกบริษัท จึงเทียบกับเพื่อนในกลุ่มแทน
        const ratio = st.de / med.de;
        score = ratio < 0.7 ? 5 : ratio < 0.9 ? 4 : ratio < 1.15 ? 3 : ratio < 1.5 ? 2 : 1;
        text = `เป็นธุรกิจการเงินซึ่งมีหนี้สูงเป็นปกติ (รับเงินฝาก/กู้มาปล่อยต่อ) จึงเทียบกับค่ากลางกลุ่ม ${med.de.toFixed(2)} เท่าแทน`;
      } else {
        score = st.de <= 0.5 ? 5 : st.de <= 1 ? 4 : st.de <= 1.5 ? 3 : st.de <= 2.5 ? 2 : 1;
        text = `มีหนี้สิน ${st.de.toFixed(2)} บาท ต่อเงินของผู้ถือหุ้นทุก 1 บาท ` +
          (st.de <= 1 ? "ถือว่าหนี้ไม่มาก" : st.de <= 2 ? "หนี้อยู่ในระดับปานกลาง" : "หนี้ค่อนข้างสูง ถ้าดอกเบี้ยขึ้นหรือรายได้ลดจะกดดันกำไร");
      }
    }
    cards.push({ key: "strength", icon: "🛡️", title: "ความแข็งแรงทางการเงิน", score, value, text,
      learn: "D/E = หนี้สินรวม ÷ ส่วนของผู้ถือหุ้น ยิ่งต่ำยิ่งปลอดภัย ยกเว้นธนาคาร/ประกันที่สูงเป็นปกติ" });
  }

  // 4) การเติบโต
  {
    let score = null, value = "-", text = "ยังไม่มีงบการเงินย้อนหลังพอให้เปรียบเทียบ";
    const g = [st.revGrowth, st.niGrowth].filter((x) => x != null);
    if (g.length) {
      const avg = g.reduce((a, b) => a + Math.max(-60, Math.min(60, b)), 0) / g.length;
      score = avg >= 15 ? 5 : avg >= 5 ? 4 : avg >= 0 ? 3 : avg >= -10 ? 2 : 1;
      value = "ยอดขาย " + fmtPct(st.revGrowth);
      text = `ปี ${st.finYear} เทียบปีก่อน: ยอดขาย ${fmtPct(st.revGrowth)} กำไรสุทธิ ${fmtPct(st.niGrowth)}` +
        (avg >= 5 ? " ธุรกิจกำลังขยายตัว" : avg >= 0 ? " ทรงตัว" : " ธุรกิจหดตัว ควรหาสาเหตุ");
    }
    cards.push({ key: "growth", icon: "🌱", title: "การเติบโต", score, value, text,
      learn: "ดูว่ายอดขายและกำไรปีล่าสุดโตขึ้นหรือลดลงจากปีก่อน ดูหลายปีในแท็บงบการเงินจะเห็นแนวโน้มชัดกว่า" });
  }

  // 5) เงินปันผล
  {
    const years = await db.all(
      "SELECT DISTINCT substr(pay_date,1,4) AS y FROM dividends WHERE ticker = ? AND pay_date >= date('now','-3 years')", [ticker]);
    let score, value, text;
    if (s.dy > 0) {
      score = s.dy >= 6 ? 5 : s.dy >= 4 ? 4 : s.dy >= 2.5 ? 3 : 2;
      value = s.dy.toFixed(2) + "% ต่อปี";
      text = `ถ้าถือหุ้นมูลค่า 10,000 บาท จะได้ปันผลประมาณ ${Math.round(s.dy * 100).toLocaleString("th-TH")} บาท/ปี (ถ้าบริษัทจ่ายเท่าเดิม) · ` +
        `จ่ายปันผลใน ${years.length} จาก 3 ปีที่ผ่านมา` + (med.dy != null ? ` · ค่ากลางกลุ่ม ${med.dy.toFixed(2)}%` : "");
      if (years.length < 2 && score > 2) score--;
    } else {
      score = 1; value = "ไม่จ่าย";
      text = "ช่วงที่ผ่านมาไม่มีการจ่ายปันผล บางบริษัทเก็บกำไรไว้ขยายธุรกิจ บางบริษัทขาดทุนจึงจ่ายไม่ได้";
    }
    cards.push({ key: "dividend", icon: "🎁", title: "เงินปันผล", score, value, text,
      learn: "อัตราปันผล = เงินปันผลต่อปี ÷ ราคาหุ้น ปันผลสูงผิดปกติอาจเพราะราคาหุ้นร่วงหนัก ควรดูว่าจ่ายสม่ำเสมอไหม" });
  }

  // 6) ความนิ่งของราคา (ยิ่งผันผวนน้อย คะแนนยิ่งสูง)
  {
    let score = null, value = "-", text = "ข้อมูลราคาย้อนหลังยังไม่พอ";
    if (st.volatility != null) {
      score = st.volatility <= 20 ? 5 : st.volatility <= 30 ? 4 : st.volatility <= 40 ? 3 : st.volatility <= 55 ? 2 : 1;
      value = "ผันผวน " + st.volatility.toFixed(0) + "%/ปี";
      text = `ในรอบ 1 ปี ราคาเคลื่อนไหวขึ้นลงประมาณ ±${st.volatility.toFixed(0)}% ต่อปี ` +
        (st.volatility <= 25 ? "ถือว่านิ่ง เหมาะกับคนรับความเสี่ยงได้น้อย" : st.volatility <= 40 ? "ปานกลาง" : "เหวี่ยงแรง กำไรเร็วแต่ขาดทุนเร็วได้เช่นกัน") +
        (med.volatility != null ? ` (ค่ากลางกลุ่ม ${med.volatility.toFixed(0)}%)` : "");
    }
    cards.push({ key: "stability", icon: "⚓", title: "ความนิ่งของราคา", score, value, text,
      learn: "ความผันผวน (volatility) วัดว่าราคาแกว่งมากแค่ไหน ยิ่งสูงยิ่งเสี่ยง" });
  }

  cards.forEach((c) => { c.grade = c.score == null ? "na" : grade(c.score); });

  // ข้อมูลประกอบ: ช่วงราคา 52 สัปดาห์ สภาพคล่อง เส้นค่าเฉลี่ย
  const extra = {};
  if (st.high52 != null && st.low52 != null && st.high52 > st.low52) {
    extra.range52 = { low: st.low52, high: st.high52, pos: r1((s.price - st.low52) / (st.high52 - st.low52) * 100) };
  }
  extra.ret1y = st.ret1y; extra.ret1m = st.ret1m;
  extra.avgTurnover20 = st.avgTurnover20;
  extra.liquidity = st.avgTurnover20 == null ? null : st.avgTurnover20 >= 100e6 ? "high" : st.avgTurnover20 >= 5e6 ? "mid" : "low";
  if (st.ma50 && st.ma200) {
    extra.trend = s.price > st.ma50 && st.ma50 > st.ma200 ? "up" : s.price < st.ma50 && st.ma50 < st.ma200 ? "down" : "side";
    extra.ma50 = st.ma50; extra.ma200 = st.ma200;
  }

  const scored = cards.filter((c) => c.score != null);
  return {
    ticker, sector: s.sector, isFinancial: fin, sectorCount: med.count || 0,
    overall: scored.length ? r1(scored.reduce((a, c) => a + c.score, 0) / scored.length) : null,
    cards, extra
  };
}

// ==================== วิเคราะห์พอร์ต ====================
async function buildPortfolioAnalysis(studentId) {
  const m = await loadMarket();
  const user = await db.get("SELECT cash, created_at FROM users WHERE student_id = ?", [studentId]);
  if (!user) return null;
  const holdings = await db.all("SELECT ticker, qty, avg_cost FROM holdings WHERE student_id = ? AND qty > 0", [studentId]);

  const items = holdings.map((h) => {
    const s = m.byTicker[h.ticker] || {};
    const price = s.price || h.avg_cost;
    const value = price * h.qty;
    return {
      ticker: h.ticker, sector: s.sector || "อื่นๆ", qty: h.qty, value,
      cost: h.avg_cost * h.qty, volatility: s.stats ? s.stats.volatility : null,
      dy: s.dy || 0, changePct: s.stats ? s.stats.changePct : null
    };
  });
  const stockValue = items.reduce((a, x) => a + x.value, 0);
  const total = stockValue + user.cash;

  // สัดส่วนรายกลุ่มธุรกิจ (รวมเงินสด)
  const bySector = {};
  items.forEach((x) => { bySector[x.sector] = (bySector[x.sector] || 0) + x.value; });
  const allocation = Object.keys(bySector).map((k) => ({ sector: k, value: bySector[k], pct: r1(bySector[k] / total * 100) }))
    .sort((a, b) => b.value - a.value);
  allocation.push({ sector: "เงินสด", value: user.cash, pct: r1(user.cash / total * 100), isCash: true });

  // คะแนนการกระจายความเสี่ยง (0-100): จำนวนหุ้น "ที่มีผลจริง" + จำนวนกลุ่มธุรกิจ
  let diversification = null;
  if (items.length) {
    const w = items.map((x) => x.value / stockValue);
    const effN = 1 / w.reduce((a, b) => a + b * b, 0);
    const nSectors = Object.keys(bySector).length;
    const maxW = Math.max.apply(null, w);
    const score = Math.round(Math.min(effN, 10) / 10 * 60 + Math.min(nSectors, 5) / 5 * 40);
    const top = items.slice().sort((a, b) => b.value - a.value)[0];
    diversification = {
      score, effectiveN: r1(effN), sectors: nSectors, holdings: items.length,
      maxWeight: r1(maxW * 100), maxTicker: top.ticker,
      level: score >= 65 ? "good" : score >= 35 ? "mid" : "bad"
    };
  }

  // ระดับความเสี่ยง: ค่าเฉลี่ยความผันผวนถ่วงน้ำหนัก (เงินสดมีความผันผวน 0)
  let risk = null;
  const withVol = items.filter((x) => x.volatility != null);
  if (withVol.length) {
    const vStock = withVol.reduce((a, x) => a + x.volatility * x.value, 0) / withVol.reduce((a, x) => a + x.value, 0);
    const vPort = vStock * (stockValue / total);
    risk = {
      stockVolatility: r1(vStock), portfolioVolatility: r1(vPort),
      level: vPort <= 15 ? "low" : vPort <= 28 ? "mid" : "high",
      worstDay: r1(-vPort / Math.sqrt(250) * 2.33) // วันที่แย่ราว 1 ใน 100 วัน (ประมาณการ)
    };
  }

  // เงินปันผลที่คาดว่าจะได้ต่อปีจากหุ้นที่ถืออยู่
  const expectedDividend = Math.round(items.reduce((a, x) => a + x.value * (x.dy || 0) / 100, 0));

  // ค่าธรรมเนียม ปันผลที่ได้แล้ว กำไรขาดทุนที่เกิดขึ้นจริง
  const tx = await db.get(
    "SELECT COALESCE(SUM(fee),0) AS fees, COALESCE(SUM(CASE WHEN type='sell' THEN realized_pl END),0) AS realized, COUNT(*) AS n FROM transactions WHERE student_id = ?",
    [studentId]);
  const div = await db.get("SELECT COALESCE(SUM(total_amount),0) AS total FROM dividend_distributions WHERE student_id = ?", [studentId]);
  const unrealized = items.reduce((a, x) => a + (x.value - x.cost), 0);

  // เปรียบเทียบกับดัชนี SET ตั้งแต่วันแรกที่มีบันทึกมูลค่าพอร์ต
  let benchmark = null;
  const snaps = await db.all("SELECT snap_date, total_value FROM portfolio_snapshots WHERE student_id = ? ORDER BY snap_date", [studentId]);
  const idx = await loadIndex();
  if (idx && snaps.length) {
    const start = snaps[0].snap_date;
    let i0 = idx.t.findIndex((d) => d >= start);
    if (i0 < 0) i0 = idx.t.length - 1;
    const base = idx.c[i0];
    const idxMap = {};
    idx.t.forEach((d, i) => { idxMap[d] = idx.c[i]; });
    // จุดเปรียบเทียบรายวัน (ใช้ค่าดัชนีวันล่าสุดที่มีก่อนวันนั้น)
    const series = [];
    let lastIdx = base;
    const snapMap = {};
    snaps.forEach((s) => { snapMap[s.snap_date] = s.total_value; });
    for (let i = i0; i < idx.t.length; i++) {
      lastIdx = idx.c[i];
      const d = idx.t[i];
      if (snapMap[d] != null) series.push({ date: d, port: r2((snapMap[d] / STARTING_CASH - 1) * 100), set: r2((lastIdx / base - 1) * 100) });
    }
    const setRet = r2((idx.c[idx.c.length - 1] / base - 1) * 100);
    benchmark = {
      since: idx.t[i0], setReturn: setRet,
      portReturn: r2((total / STARTING_CASH - 1) * 100),
      series: series.slice(-120)
    };
  }

  return {
    total, cash: user.cash, stockValue,
    cashPct: r1(user.cash / total * 100),
    holdings: items.map((x) => ({ ticker: x.ticker, sector: x.sector, value: x.value, pct: r1(x.value / total * 100), volatility: x.volatility })),
    allocation, diversification, risk, expectedDividend,
    fees: r2(tx.fees), realized: r2(tx.realized), unrealized: r2(unrealized),
    dividendsReceived: r2(div.total), tradeCount: tx.n, benchmark
  };
}

module.exports = { loadMarket, backfillStats, buildMarketOverview, buildHealth, buildPortfolioAnalysis, dividendYieldFactor };
