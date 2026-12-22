// stock_stats.js — คำนวณสถิติสรุปของหุ้นแต่ละตัว (ใช้ทั้งตอนนำเข้าข้อมูล และตอนเซิร์ฟเวอร์เริ่มทำงาน)
//
// ผลลัพธ์เก็บในคอลัมน์ stocks.stats_json เพื่อให้หน้า "ภาพรวมตลาด" "สุขภาพหุ้น" และ "วิเคราะห์พอร์ต"
// ไม่ต้องอ่านกราฟเต็มของหุ้นทุกตัวทุกครั้ง (กราฟเต็มรวมกันหลายสิบ MB)

function last(arr) { return arr && arr.length ? arr[arr.length - 1] : null; }

function round(x, d) {
  if (x == null || !isFinite(x)) return null;
  const m = Math.pow(10, d);
  return Math.round(x * m) / m;
}

/**
 * @param {object} chart  กราฟแบบ {i,d,w} (แต่ละชุดเป็น {t,o,h,l,c,v})
 * @param {object} fin    งบการเงิน {periods, revenue, netIncome, totalLiabilities, equity, ...}
 * @param {number} price  ราคาล่าสุด
 * @param {number} prevClose ราคาปิดวันก่อน
 */
function computeStats(chart, fin, price, prevClose) {
  const s = {};
  const d = chart && chart.d;
  const closes = d && Array.isArray(d.c) ? d.c : [];
  const n = closes.length;

  // ---- การเปลี่ยนแปลงวันนี้ ----
  let prev = prevClose;
  if (!prev && n >= 2) prev = closes[n - 2];
  const px = price || last(closes);
  if (prev && px) s.changePct = round((px - prev) / prev * 100, 2);

  // ---- ปริมาณ/มูลค่าซื้อขาย ----
  if (d && d.v && n) {
    s.volume = last(d.v) || 0;
    s.turnover = Math.round((last(d.v) || 0) * (last(closes) || 0));
    const k = Math.min(20, n);
    let sum = 0;
    for (let i = n - k; i < n; i++) sum += (d.v[i] || 0) * (closes[i] || 0);
    s.avgTurnover20 = Math.round(sum / k);
  }

  // ---- ช่วงราคา 52 สัปดาห์ / ผลตอบแทน / ความผันผวน ----
  if (n >= 20) {
    const k = Math.min(250, n);
    let hi = -Infinity, lo = Infinity;
    for (let i = n - k; i < n; i++) {
      hi = Math.max(hi, (d.h && d.h[i]) || closes[i]);
      lo = Math.min(lo, (d.l && d.l[i]) || closes[i]);
    }
    s.high52 = round(hi, 2);
    s.low52 = round(lo, 2);
    const base = closes[n - k];
    if (base) s.ret1y = round((last(closes) / base - 1) * 100, 2);
    if (n >= 22 && closes[n - 22]) s.ret1m = round((last(closes) / closes[n - 22] - 1) * 100, 2);

    // ความผันผวนต่อปี = ส่วนเบี่ยงเบนมาตรฐานของผลตอบแทนรายวัน × √250
    const rets = [];
    for (let i = n - k + 1; i < n; i++) {
      if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
    }
    if (rets.length >= 15) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
      s.volatility = round(Math.sqrt(varr) * Math.sqrt(250) * 100, 1);
    }
    // ค่าเฉลี่ยเคลื่อนที่ 50 และ 200 วัน
    const ma = (m) => (n >= m ? closes.slice(n - m).reduce((a, b) => a + b, 0) / m : null);
    s.ma50 = round(ma(50), 2);
    s.ma200 = round(ma(200), 2);
  }

  // ---- อัตราส่วนจากงบการเงินปีล่าสุด ----
  if (fin && Array.isArray(fin.periods) && fin.periods.length) {
    const pick = (arr) => {
      if (!Array.isArray(arr)) return [null, null];
      let a = null, b = null;
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i] != null) { if (a == null) a = { v: arr[i], i }; else { b = { v: arr[i], i }; break; } }
      }
      return [a, b];
    };
    const [rev, revPrev] = pick(fin.revenue);
    const [ni, niPrev] = pick(fin.netIncome);
    const [eq] = pick(fin.equity);
    const [liab] = pick(fin.totalLiabilities);
    if (ni && eq && eq.v > 0) s.roe = round(ni.v / eq.v * 100, 1);
    if (ni && rev && rev.v > 0) s.netMargin = round(ni.v / rev.v * 100, 1);
    if (liab && eq && eq.v > 0) s.de = round(liab.v / eq.v, 2);
    if (rev && revPrev && revPrev.v > 0) s.revGrowth = round((rev.v / revPrev.v - 1) * 100, 1);
    if (ni && niPrev && niPrev.v !== 0) s.niGrowth = round((ni.v - niPrev.v) / Math.abs(niPrev.v) * 100, 1);
    if (ni) s.netIncome = ni.v;
    s.finYear = fin.periods[fin.periods.length - 1].slice(0, 4);
  }
  return s;
}

module.exports = { computeStats };
