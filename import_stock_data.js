// import_stock_data.js — นำเข้าข้อมูลหุ้นเข้าฐานข้อมูล
// รันด้วย: node import_stock_data.js
//
// ถ้ามีไฟล์ set_data.json (ผลลัพธ์จาก fetch_set_data.py) อยู่ในโฟลเดอร์เดียวกัน
// จะอ่านไฟล์นั้นและนำเข้าข้อมูลจริงทั้งหมด (รวมประวัติการจ่ายปันผลจริง)
// ถ้าไม่มี จะสร้างข้อมูลจำลอง 5 บริษัทไว้ให้ทดสอบระบบได้ทันที (พร้อมปันผลจำลอง)
//
// ใช้ได้ทั้งฐานข้อมูลไฟล์ในเครื่องและ Turso (ตั้งค่า TURSO_DATABASE_URL/TURSO_AUTH_TOKEN
// ก่อนรันคำสั่งนี้ ถ้าต้องการนำเข้าข้อมูลเข้า Turso โดยตรง)
//
// หลังนำเข้าข้อมูลเสร็จ จะเรียก pay_dividends.js ต่อให้อัตโนมัติ เพื่อจ่ายปันผล
// ให้นักเรียนที่ถือหุ้นอยู่ ตามวันจ่ายจริงที่เพิ่งนำเข้ามา

const fs = require("fs");
const path = require("path");
const db = require("./db");
const { distributePendingDividends } = require("./pay_dividends");
const { applyPendingSplits } = require("./apply_splits");
const { markFetchedTickers, liquidateDelistedHoldings } = require("./handle_delisting");
const { takeAllSnapshots, setSetting } = require("./stats");
const { computeStats } = require("./stock_stats");
const INDEX_FILE = path.join(__dirname, "set_index.json");

const DATA_FILE = path.join(__dirname, "set_data.json");

// profile_json / financials_json ใช้ COALESCE: ถ้ารอบนี้ไม่ได้ดึงมา (ค่าเป็น null) ให้เก็บของเดิมไว้
// (งบการเงินดึงแค่วันละรอบ รอบอื่นจะส่ง null มา ห้ามลบของเดิมทิ้ง)
const UPSERT_SQL = `
  INSERT INTO stocks (ticker, name, price, sector, pe_ratio, pb_ratio, dividend_yield, market_cap, history_json,
                      chart_json, prev_close, profile_json, financials_json, stats_json, status, missed_count, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, datetime('now'))
  ON CONFLICT(ticker) DO UPDATE SET
    name = excluded.name, price = excluded.price, sector = excluded.sector,
    pe_ratio = excluded.pe_ratio, pb_ratio = excluded.pb_ratio,
    dividend_yield = excluded.dividend_yield, market_cap = excluded.market_cap,
    history_json = excluded.history_json,
    chart_json = COALESCE(excluded.chart_json, stocks.chart_json),
    prev_close = COALESCE(excluded.prev_close, stocks.prev_close),
    profile_json = COALESCE(excluded.profile_json, stocks.profile_json),
    financials_json = COALESCE(excluded.financials_json, stocks.financials_json),
    stats_json = excluded.stats_json,
    status = 'active', missed_count = 0,
    updated_at = excluded.updated_at
`;

// ราคาปิดรายวันของ 1 เดือนล่าสุด ใช้แสดง % เปลี่ยนแปลงในหน้ารายชื่อหุ้น (ส่งไปทีเดียวทุกตัว จึงเก็บแค่สั้นๆ)
// กราฟละเอียดเก็บแยกใน chart_json โหลดเฉพาะตอนเปิดหน้ารายละเอียดหุ้น
function buildListHistory(chart, legacy) {
  if (chart && chart.d && Array.isArray(chart.d.c) && chart.d.c.length >= 2) {
    return { "1M": chart.d.c.slice(-22) };
  }
  const h1m = (legacy && legacy["1mo"]) || [];
  return { "1M": h1m };
}

// รอบที่ไม่ได้ดึงงบการเงิน ให้ใช้งบเดิมในฐานข้อมูลคำนวณ ROE/D/E แทน
async function existingFinancials(ticker) {
  const row = await db.get("SELECT financials_json FROM stocks WHERE ticker = ?", [ticker]);
  if (!row || !row.financials_json) return null;
  try { return JSON.parse(row.financials_json); } catch (e) { return null; }
}

// ดัชนี SET (ใช้เปรียบเทียบผลตอบแทนพอร์ตกับตลาด) เก็บใน settings key = index_SET
async function importIndex() {
  if (!fs.existsSync(INDEX_FILE)) return false;
  try {
    const idx = JSON.parse(fs.readFileSync(INDEX_FILE, "utf-8"));
    if (!idx || !Array.isArray(idx.t) || idx.t.length < 2) return false;
    await setSetting("index_SET", JSON.stringify(idx));
    console.log(`บันทึกดัชนี SET ${idx.t.length} วัน (ล่าสุด ${idx.t[idx.t.length - 1]} = ${idx.c[idx.c.length - 1]})`);
    return true;
  } catch (e) {
    console.error("อ่าน set_index.json ไม่สำเร็จ:", e.message);
    return false;
  }
}

function jsonOrNull(v) {
  if (v == null) return null;
  if (typeof v === "object" && Object.keys(v).length === 0) return null;
  return JSON.stringify(v);
}

const DIVIDEND_UPSERT_SQL = `
  INSERT INTO dividends (ticker, pay_date, amount_per_share)
  VALUES (?, ?, ?)
  ON CONFLICT(ticker, pay_date) DO UPDATE SET amount_per_share = excluded.amount_per_share
`;

const SPLIT_UPSERT_SQL = `
  INSERT INTO splits (ticker, split_date, ratio)
  VALUES (?, ?, ?)
  ON CONFLICT(ticker, split_date) DO UPDATE SET ratio = excluded.ratio
`;

async function saveSplitHistory(ticker, splitHistory) {
  if (!Array.isArray(splitHistory)) return;
  for (const s of splitHistory) {
    if (!s.date || typeof s.ratio !== "number" || s.ratio <= 0) continue;
    await db.run(SPLIT_UPSERT_SQL, [ticker, s.date, s.ratio]);
  }
}

async function saveDividendHistory(ticker, dividendHistory) {
  if (!Array.isArray(dividendHistory)) return;
  for (const d of dividendHistory) {
    if (!d.date || typeof d.amount !== "number" || d.amount <= 0) continue;
    await db.run(DIVIDEND_UPSERT_SQL, [ticker, d.date, d.amount]);
  }
}

async function seedFromRealData() {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf-8"));
  let count = 0;
  let divCount = 0;
  let splitCount = 0;
  const fetchedTickers = [];

  for (const ticker of Object.keys(raw)) {
    const r = raw[ticker];
    const chart = r.chart || null;
    const listHistory = buildListHistory(chart, r.history);
    const closes = listHistory["1M"];
    if (closes.length < 2) continue;

    const price = r.current_price || closes[closes.length - 1];

    await db.run(UPSERT_SQL, [
      ticker,
      r.name || ticker,
      Math.round(price * 100) / 100,
      r.sector || null,
      r.pe_ratio ?? null,
      r.pb_ratio ?? null,
      r.dividend_yield ?? null,
      r.market_cap ?? null,
      JSON.stringify(listHistory),
      jsonOrNull(chart),
      r.previous_close ?? null,
      jsonOrNull(r.profile),
      jsonOrNull(r.financials),
      JSON.stringify(computeStats(chart, r.financials || (await existingFinancials(ticker)), price, r.previous_close))
    ]);
    count++;
    fetchedTickers.push(ticker);

    if (r.dividend_history && r.dividend_history.length) {
      await saveDividendHistory(ticker, r.dividend_history);
      divCount += r.dividend_history.length;
    }
    if (r.split_history && r.split_history.length) {
      await saveSplitHistory(ticker, r.split_history);
      splitCount += r.split_history.length;
    }
  }
  console.log(`นำเข้าข้อมูลจริงจาก set_data.json สำเร็จ: ${count} บริษัท (ปันผล ${divCount} รายการ, แตกพาร์ ${splitCount} รายการ)`);
  return fetchedTickers;
}

async function seedMockData() {
  // dividend yield เป็น "เปอร์เซ็นต์" แบบเดียวกับ Yahoo (เช่น 4.2 = 4.2%)
  const MOCK = {
    PTT:    { name: "PTT Public Company Limited", price: 34.50, sector: "Energy", pe: 8.4, pb: 0.9, div: 4.2, cap: 980e9, divAmt: 1.20 },
    PTTEP:  { name: "PTT Exploration and Production", price: 128.0, sector: "Energy", pe: 6.9, pb: 1.0, div: 6.5, cap: 510e9, divAmt: 4.25 },
    TOP:    { name: "Thai Oil Public Company Limited", price: 42.0, sector: "Energy", pe: 11.2, pb: 0.6, div: 3.1, cap: 94e9, divAmt: 1.00 },
    AOT:    { name: "Airports of Thailand", price: 66.00, sector: "Industrials", pe: 32.1, pb: 5.2, div: 1.2, cap: 950e9, divAmt: 0.40 },
    BEM:    { name: "Bangkok Expressway and Metro", price: 7.9, sector: "Industrials", pe: 28.0, pb: 3.0, div: 2.2, cap: 120e9, divAmt: 0.17 },
    KBANK:  { name: "Kasikornbank", price: 143.00, sector: "Financial Services", pe: 7.8, pb: 0.7, div: 4.8, cap: 340e9, divAmt: 3.50 },
    SCB:    { name: "SCB X Public Company Limited", price: 118.0, sector: "Financial Services", pe: 9.1, pb: 0.8, div: 7.1, cap: 397e9, divAmt: 4.20 },
    KTC:    { name: "Krungthai Card", price: 44.0, sector: "Financial Services", pe: 16.4, pb: 3.2, div: 3.0, cap: 113e9, divAmt: 0.65 },
    CPALL:  { name: "CP ALL Public Company Limited", price: 58.25, sector: "Consumer Defensive", pe: 24.6, pb: 4.1, div: 2.1, cap: 630e9, divAmt: 0.65 },
    CPF:    { name: "Charoen Pokphand Foods", price: 22.4, sector: "Consumer Defensive", pe: 10.5, pb: 0.8, div: 3.5, cap: 190e9, divAmt: 0.40 },
    TU:     { name: "Thai Union Group", price: 13.2, sector: "Consumer Defensive", pe: 12.8, pb: 1.0, div: 5.0, cap: 60e9, divAmt: 0.33 },
    ADVANC: { name: "Advanced Info Service", price: 282.00, sector: "Communication Services", pe: 18.3, pb: 8.6, div: 3.5, cap: 780e9, divAmt: 4.85 },
    TRUE:   { name: "True Corporation", price: 11.5, sector: "Communication Services", pe: null, pb: 2.4, div: null, cap: 400e9, divAmt: 0 },
    DELTA:  { name: "Delta Electronics (Thailand)", price: 152.0, sector: "Technology", pe: 85.0, pb: 18.0, div: 0.3, cap: 1890e9, divAmt: 0.40 },
    HANA:   { name: "Hana Microelectronics", price: 24.6, sector: "Technology", pe: 20.0, pb: 0.9, div: 2.0, cap: 20e9, divAmt: 0.50 },
    BDMS:   { name: "Bangkok Dusit Medical Services", price: 25.75, sector: "Healthcare", pe: 25.0, pb: 4.0, div: 2.9, cap: 410e9, divAmt: 0.40 },
    BH:     { name: "Bumrungrad Hospital", price: 190.0, sector: "Healthcare", pe: 21.0, pb: 5.5, div: 2.6, cap: 150e9, divAmt: 2.40 },
    CPN:    { name: "Central Pattana", price: 58.0, sector: "Real Estate", pe: 15.0, pb: 2.0, div: 2.9, cap: 260e9, divAmt: 1.10 },
    SPALI:  { name: "Supalai", price: 17.8, sector: "Real Estate", pe: 6.5, pb: 0.8, div: 6.2, cap: 35e9, divAmt: 0.55 },
    SCC:    { name: "Siam Cement", price: 215.0, sector: "Basic Materials", pe: 30.0, pb: 0.6, div: 2.3, cap: 258e9, divAmt: 2.50 },
    IVL:    { name: "Indorama Ventures", price: 22.0, sector: "Basic Materials", pe: null, pb: 0.7, div: 1.6, cap: 124e9, divAmt: 0.18 },
    GULF:   { name: "Gulf Development", price: 47.0, sector: "Utilities", pe: 30.0, pb: 2.8, div: 1.8, cap: 690e9, divAmt: 0.44 },
    EGCO:   { name: "Electricity Generating", price: 115.0, sector: "Utilities", pe: 9.0, pb: 0.5, div: 5.6, cap: 60e9, divAmt: 3.25 },
    CRC:    { name: "Central Retail Corporation", price: 29.0, sector: "Consumer Cyclical", pe: 20.0, pb: 2.4, div: 2.2, cap: 175e9, divAmt: 0.33 },
    MINT:   { name: "Minor International", price: 26.5, sector: "Consumer Cyclical", pe: 23.0, pb: 2.0, div: 1.5, cap: 150e9, divAmt: 0.25 }
  };


  // กราฟจำลองแบบมีวันที่ (ระหว่างวัน/รายวัน/รายสัปดาห์) โครงสร้างเดียวกับข้อมูลจริง
  function bars(dates, endPrice, vol) {
    const n = dates.length;
    const c = new Array(n);
    c[n - 1] = endPrice;
    for (let i = n - 2; i >= 0; i--) c[i] = Math.max(endPrice * 0.3, c[i + 1] / (1 + (Math.random() - 0.5) * vol));
    const r2 = (x) => Math.round(x * 100) / 100;
    const out = { t: dates, o: [], h: [], l: [], c: [], v: [] };
    for (let i = 0; i < n; i++) {
      const close = r2(c[i]);
      const open = r2(i > 0 ? c[i - 1] : c[i]);
      out.o.push(open); out.c.push(close);
      out.h.push(r2(Math.max(open, close) * (1 + Math.random() * vol / 3)));
      out.l.push(r2(Math.min(open, close) * (1 - Math.random() * vol / 3)));
      out.v.push(Math.round(1e5 + Math.random() * 5e6));
    }
    return out;
  }
  function mockChart(price) {
    const iso = (d) => d.toISOString().slice(0, 10);
    const days = [];
    const d = new Date();
    while (days.length < 280) { if (d.getDay() !== 0 && d.getDay() !== 6) days.unshift(iso(d)); d.setDate(d.getDate() - 1); }
    const weeks = [];
    const w = new Date();
    while (weeks.length < 260) { weeks.unshift(iso(w)); w.setDate(w.getDate() - 7); }
    const slots = [];
    const pad = (x) => String(x).padStart(2, "0");
    days.slice(-5).forEach((day) => {
      for (let m = 10 * 60; m <= 16 * 60 + 15; m += 15) {
        if (m > 12 * 60 + 30 && m < 14 * 60 + 30) continue; // พักเที่ยง
        slots.push(day + " " + pad(Math.floor(m / 60)) + ":" + pad(m % 60));
      }
    });
    return { i: bars(slots, price, 0.004), d: bars(days, price, 0.02), w: bars(weeks, price, 0.05) };
  }
  function mockFinancials(cap) {
    const base = cap / 10;
    const years = [2022, 2023, 2024, 2025];
    const g = years.map((_, i) => 1 + i * 0.06 + (Math.random() - 0.5) * 0.05);
    return {
      periods: years.map((y) => y + "-12-31"),
      revenue: g.map((x) => Math.round(base * x)),
      netIncome: g.map((x) => Math.round(base * 0.09 * x * (0.8 + Math.random() * 0.4))),
      eps: g.map((x) => Math.round(2.5 * x * 100) / 100),
      totalAssets: g.map((x) => Math.round(base * 1.8 * x)),
      totalLiabilities: g.map((x) => Math.round(base * 0.9 * x)),
      equity: g.map((x) => Math.round(base * 0.9 * x)),
      operatingCashFlow: g.map((x) => Math.round(base * 0.14 * x)),
      freeCashFlow: g.map((x) => Math.round(base * 0.06 * x))
    };
  }

  // สร้างวันจ่ายปันผลจำลอง: จ่ายปีละ 2 ครั้ง ย้อนหลัง 2 ปี บวกอีก 1 ครั้งที่ "เพิ่งจ่ายไปเมื่อวาน"
  // (เอาไว้ทดสอบว่าระบบจ่ายปันผลอัตโนมัติทำงานจริงได้ทันทีหลังรันสคริปต์นี้)
  function mockDividendDates() {
    const dates = [];
    const now = new Date();
    for (let yearsAgo = 2; yearsAgo >= 0; yearsAgo--) {
      [3, 9].forEach((month) => {
        const d = new Date(now.getFullYear() - yearsAgo, month, 15);
        if (d < now) dates.push(d.toISOString().slice(0, 10));
      });
    }
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    dates.push(yesterday.toISOString().slice(0, 10));
    return dates;
  }

  for (const ticker of Object.keys(MOCK)) {
    const s = MOCK[ticker];
    const chart = mockChart(s.price);
    const history = buildListHistory(chart);
    const prevClose = chart.d.c[chart.d.c.length - 2];
    const profile = { summary_en: s.name + " (mock company for testing).", website: null, employees: null, industry: s.sector, currency: "THB" };
    const fin = mockFinancials(s.cap);
    await db.run(UPSERT_SQL, [ticker, s.name, s.price, s.sector, s.pe, s.pb, s.div, s.cap, JSON.stringify(history),
      JSON.stringify(chart), prevClose, JSON.stringify(profile), JSON.stringify(fin),
      JSON.stringify(computeStats(chart, fin, s.price, prevClose))]);

    if (s.divAmt) {
      const dividendHistory = mockDividendDates().map((date) => ({ date, amount: s.divAmt }));
      await saveDividendHistory(ticker, dividendHistory);
    }
  }
  // ดัชนี SET จำลอง
  const idxChart = mockChart(1350).d;
  await setSetting("index_SET", JSON.stringify({ t: idxChart.t, c: idxChart.c }));
  console.log(`ไม่พบ set_data.json — สร้างข้อมูลจำลอง ${Object.keys(MOCK).length} บริษัทแทน (พร้อมปันผลจำลอง ใช้ทดสอบระบบได้)`);
  return Object.keys(MOCK);
}

// ถ้ารอบนี้ดึงข้อมูลสำเร็จน้อยกว่า 80% ของหุ้นที่มีอยู่ในระบบ ถือว่าการดึงข้อมูลมีปัญหา (เช่น Yahoo บล็อกชั่วคราว)
// จะไม่ตัดสินว่าหุ้นตัวไหนถูกเพิกถอน เพื่อไม่ให้ล้างพอร์ตนักเรียนผิดพลาด
const MIN_FETCH_RATIO = 0.8;
const MOCK_MODE_MAX_STOCKS = 30; // ถ้ามีหุ้นในระบบเกินนี้ แปลว่าเป็นข้อมูลจริงแล้ว ห้ามเอาข้อมูลจำลองไปทับ

async function main() {
  await db.init();

  const before = await db.get("SELECT COUNT(*) AS c FROM stocks WHERE status = 'active'", []);
  const previousActive = before ? before.c : 0;

  let fetchedTickers;
  if (fs.existsSync(DATA_FILE)) {
    fetchedTickers = await seedFromRealData();
    await importIndex();
  } else {
    if (previousActive > MOCK_MODE_MAX_STOCKS) {
      console.error("ไม่พบ set_data.json แต่ในระบบมีข้อมูลหุ้นจริงอยู่แล้ว (" + previousActive + " ตัว)");
      console.error("หยุดทำงานเพื่อไม่ให้ข้อมูลจำลองไปทับข้อมูลจริง — ตรวจสอบว่าขั้นตอนดึงข้อมูลจาก Yahoo สำเร็จหรือไม่");
      process.exit(1);
    }
    fetchedTickers = await seedMockData();
  }

  console.log("กำลังตรวจสอบหุ้นที่อาจถูกเพิกถอน...");
  const fetchLooksBroken = previousActive >= 20 && fetchedTickers.length < previousActive * MIN_FETCH_RATIO;
  if (fetchLooksBroken) {
    console.error("⚠ รอบนี้ดึงข้อมูลได้เพียง " + fetchedTickers.length + " จาก " + previousActive + " ตัว (ต่ำกว่า " + (MIN_FETCH_RATIO * 100) + "%)");
    console.error("ข้ามการตรวจหุ้นที่ถูกเพิกถอนในรอบนี้ เพื่อป้องกันการล้างพอร์ตนักเรียนผิดพลาด");
    process.exitCode = 1; // ให้รอบนี้ขึ้น ❌ ใน GitHub Actions จะได้รู้ว่ามีปัญหา
  } else {
    const newlyDelisted = await markFetchedTickers(fetchedTickers);
    if (newlyDelisted.length > 0) {
      console.log(`พบหุ้นที่ถูกเพิกถอนจริง: ${newlyDelisted.join(", ")}`);
      const delistResult = await liquidateDelistedHoldings(newlyDelisted);
      console.log(`ล้างพอร์ตนักเรียนที่ถือหุ้นเหล่านี้ ${delistResult.affectedCount} รายการ (มูลค่าที่สูญเสีย ${delistResult.totalLostValue.toLocaleString("th-TH")} บาท)`);
    } else {
      console.log("ไม่พบหุ้นที่ถูกเพิกถอนใหม่");
    }
  }

  console.log("กำลังตรวจสอบและปรับหุ้นที่แตกพาร์/รวมพาร์...");
  const splitResult = await applyPendingSplits();
  console.log(`ปรับพอร์ตนักเรียนจากการแตกพาร์/รวมพาร์ ${splitResult.count} รายการ`);

  console.log("กำลังตรวจสอบและจ่ายเงินปันผลที่ถึงกำหนด...");
  const result = await distributePendingDividends();
  console.log(`จ่ายปันผลให้นักเรียนรวม ${result.count} รายการ (${result.totalAmount.toLocaleString("th-TH")} บาท)`);

  // บันทึกมูลค่าพอร์ตของนักเรียนทุกคน (ใช้ทำสรุปรายสัปดาห์ และกราฟในรายงานสรุปผล)
  const snapCount = await takeAllSnapshots();
  console.log(`บันทึกมูลค่าพอร์ตของนักเรียน ${snapCount} คน`);
}

main().catch((e) => { console.error(e); process.exit(1); });
