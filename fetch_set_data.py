"""
fetch_set_data.py
==================

ดึงข้อมูลราคา + ข้อมูลการเงินจริงของบริษัทจดทะเบียนในตลาดหลักทรัพย์แห่งประเทศไทย (SET)
ให้ครบทุกบริษัท แบบไม่ต้องดาวน์โหลดรายชื่อบริษัทเองและไม่ต้อง scrape เว็บไหนเลย

แหล่งข้อมูล 2 ชั้น (ทั้งคู่ถูกกฎ ไม่มีปัญหาเรื่อง robots.txt/ToS)
-------------------------------------------------------------
1. รายชื่อบริษัท (ticker, ชื่อ, กลุ่มอุตสาหกรรม)
   -> ใช้ไลบรารี "financedatabase" (โอเพนซอร์ส สัญญาอนุญาต MIT)
      เป็นฐานข้อมูลนิ่งที่รวบรวมไว้แล้ว ไม่ใช่การ scrape สดจากเว็บไหน
      ครอบคลุมหุ้นที่จดทะเบียนใน SET ประมาณ 700+ บริษัท
2. ราคา + ข้อมูลการเงิน (P/E, P/B, ปันผล, กราฟราคาย้อนหลัง 5 ปี, ระหว่างวัน, งบการเงินรายปี)
   -> ใช้ yfinance (Yahoo Finance) ตามที่คุยกันไว้ก่อนหน้า

ทำไมไม่ scrape จาก set.or.th หรือ Yahoo โดยตรงเพื่อเอารายชื่อ
--------------------------------------------------------------
- set.or.th มี robots.txt ห้ามการเข้าถึงไฟล์ดาวน์โหลดแบบอัตโนมัติ (เช็คแล้วจริง)
- Yahoo Finance ไม่มี endpoint ทางการสำหรับ "ขอรายชื่อหุ้นทั้งหมดในตลาด" ให้ใช้
  วิธีที่มีคนทำ (scrape หน้า screener) ก็ยังเป็นการดึงจากหน้าเว็บที่ไม่ได้ตั้งใจให้ทำแบบนั้น
- financedatabase แก้ปัญหานี้ตรงจุด: เป็นฐานข้อมูลที่ถูกรวบรวมและเผยแพร่แบบเปิดไว้แล้ว
  เราแค่ import มาใช้ ไม่ได้ไปแตะเว็บของ SET หรือ Yahoo เพื่อเอารายชื่อเลย

ใช้เพื่อการศึกษา/ในห้องเรียนเท่านั้น ไม่ควรนำไปแจกจ่ายต่อสาธารณะแบบเชิงพาณิชย์

วิธีใช้งาน
----------
1. pip install financedatabase yfinance pandas --break-system-packages
2. รันคำสั่ง:
       python fetch_set_data.py --output set_data.json
   (ไม่ต้องเตรียมไฟล์ CSV เองแล้ว สคริปต์จะดึงรายชื่อให้อัตโนมัติจาก financedatabase)

   เพิ่ม --fundamentals ถ้าต้องการงบการเงินรายปีด้วย (GitHub Actions ทำให้เองวันละรอบ)

   ถ้าอยากใช้รายชื่อของตัวเอง (เช่น เฉพาะ SET50) ยังส่ง --input ไฟล์ CSV เข้ามาแทนได้เหมือนเดิม

ข้อควรระวังเรื่องความเร็ว/ปริมาณ
--------------------------------
SET มีบริษัทจดทะเบียนกว่า 700 บริษัท การดึงข้อมูล fundamentals (.info) ทีละตัวจาก
Yahoo ใช้เวลานานและอาจโดน rate-limit ได้ สคริปต์นี้จึง:
- ใส่ delay ระหว่างคำขอแต่ละตัว (ปรับได้ที่ SLEEP_SECONDS)
- บันทึกผลแบบ resumable — ถ้ารันค้างไว้แล้วรันใหม่ จะข้ามตัวที่ดึงไปแล้ว
- แนะนำให้เริ่มทดสอบด้วย --limit 20 ก่อน แล้วค่อยรันเต็มทั้งตลาด
"""

import argparse
import json
import math
import os
import sys
import time

try:
    import yfinance as yf
    import pandas as pd
except ImportError:
    print("ต้องติดตั้งไลบรารีก่อน: pip install yfinance pandas financedatabase --break-system-packages")
    sys.exit(1)

SLEEP_SECONDS = 1.2  # หน่วงเวลาระหว่างบริษัท กันโดน rate-limit

# กราฟราคาแบบละเอียด (มีวันที่ + ราคาเปิด/สูง/ต่ำ/ปิด + ปริมาณซื้อขาย)
#   "i" = ระหว่างวัน แท่งละ 15 นาที ย้อนหลัง 5 วันทำการ  -> ใช้กับช่วง 1 วัน / 5 วัน
#   "d" = รายวัน ย้อนหลังประมาณ 13 เดือน                -> ใช้กับช่วง 1 เดือน ถึง 1 ปี
#   "w" = รายสัปดาห์ ย้อนหลัง 5 ปี                       -> ใช้กับช่วง 3 ปี / 5 ปี
DAILY_KEEP_DAYS = 400
INTRADAY_INTERVAL = "15m"

# แถวที่ต้องการจากงบการเงินรายปีของ Yahoo (ชื่อแถวอาจต่างกันในแต่ละบริษัท จึงลองหลายชื่อ)
FINANCIAL_ROWS = {
    "revenue": ("income", ["Total Revenue", "Operating Revenue"]),
    "netIncome": ("income", ["Net Income Common Stockholders", "Net Income", "Net Income From Continuing Operation Net Minority Interest"]),
    "eps": ("income", ["Diluted EPS", "Basic EPS"]),
    "totalAssets": ("balance", ["Total Assets"]),
    "totalLiabilities": ("balance", ["Total Liabilities Net Minority Interest", "Total Liabilities"]),
    "equity": ("balance", ["Stockholders Equity", "Common Stock Equity", "Total Equity Gross Minority Interest"]),
    "operatingCashFlow": ("cashflow", ["Operating Cash Flow", "Cash Flow From Continuing Operating Activities"]),
    "freeCashFlow": ("cashflow", ["Free Cash Flow"]),
}


def to_yahoo_ticker(set_ticker: str) -> str:
    """แปลงชื่อย่อหุ้นไทย (เช่น PTT) เป็นรูปแบบที่ Yahoo Finance ใช้ (PTT.BK)"""
    t = set_ticker.strip().upper()
    if not t.endswith(".BK"):
        t += ".BK"
    return t


def load_company_list_from_financedatabase():
    """ดึงรายชื่อบริษัททั้งหมดที่จดทะเบียนใน SET จากฐานข้อมูลเปิด (MIT license)
    ไม่ต้องดาวน์โหลดไฟล์เอง ไม่ต้อง scrape เว็บไหน"""
    import financedatabase as fd
    equities = fd.Equities()
    df = equities.select(country="Thailand")
    set_df = df[df["exchange"] == "SET"]
    clean = set_df[~set_df.index.str.contains("-")]  # ตัดหุ้น NVDR/rights ที่ซ้ำออก
    records = []
    for ticker, row in clean.iterrows():
        records.append({
            "ticker": ticker.replace(".BK", ""),
            "name": row.get("name", ""),
            "sector": row.get("sector", ""),
        })
    return records


def load_company_list(csv_path: str):
    df = pd.read_csv(csv_path)
    df.columns = [c.strip().lower() for c in df.columns]
    if "ticker" not in df.columns:
        raise ValueError("ไฟล์ CSV ต้องมีคอลัมน์ชื่อ 'ticker' อย่างน้อย")
    records = []
    for _, row in df.iterrows():
        records.append({
            "ticker": str(row["ticker"]).strip().upper(),
            "name": str(row.get("name", "")).strip(),
        })
    return records


def load_existing_output(output_path: str) -> dict:
    if os.path.exists(output_path):
        try:
            with open(output_path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}
    return {}


def deep_clean(obj):
    """แปลงค่า NaN/Infinity ทุกจุดให้เป็น None (= null ใน JSON)
    Yahoo ส่งตัวเลขบางช่องมาเป็น NaN ได้ ถ้าไม่กรอง จะเขียน JSON ที่ Node อ่านได้ไม่ได้
    (ไม่ตัดช่องทิ้ง เพราะข้อมูลกราฟ/งบการเงินเก็บเป็นคอลัมน์ ต้องยาวเท่ากันทุกคอลัมน์)"""
    if isinstance(obj, float):
        return None if (math.isnan(obj) or math.isinf(obj)) else obj
    if isinstance(obj, dict):
        return {k: deep_clean(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [deep_clean(v) for v in obj]
    return obj


def _num(v, digits=2):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return round(f, digits)


def bars_from_df(df, date_fmt):
    """แปลงตารางราคาของ yfinance เป็นข้อมูลกราฟแบบคอลัมน์ {t,o,h,l,c,v} (ตัดวันที่ไม่มีราคาปิดทิ้ง)"""
    out = {"t": [], "o": [], "h": [], "l": [], "c": [], "v": []}
    if df is None or df.empty:
        return out
    for ts, row in df.iterrows():
        c = _num(row.get("Close"))
        if c is None or c <= 0:
            continue
        o = _num(row.get("Open")) or c
        h = _num(row.get("High")) or max(o, c)
        l = _num(row.get("Low")) or min(o, c)
        vol = row.get("Volume")
        vol = 0 if vol is None or (isinstance(vol, float) and math.isnan(vol)) else int(vol)
        out["t"].append(ts.strftime(date_fmt))
        out["o"].append(o); out["h"].append(max(h, o, c)); out["l"].append(min(l, o, c))
        out["c"].append(c); out["v"].append(vol)
    return out


def to_weekly(df):
    """ย่อกราฟรายวันเป็นรายสัปดาห์ (สัปดาห์สิ้นสุดวันศุกร์) ใช้กับกราฟ 3-5 ปี"""
    if df is None or df.empty:
        return df
    df = df.dropna(subset=["Close"]).copy()
    df["LastDay"] = df.index
    w = df.resample("W-FRI").agg({"Open": "first", "High": "max", "Low": "min", "Close": "last",
                                  "Volume": "sum", "LastDay": "last"})
    w = w.dropna(subset=["Close"])
    return w.set_index("LastDay")  # ใช้วันทำการสุดท้ายของสัปดาห์เป็นวันที่ของแท่ง


def fetch_financials(tk):
    """ดึงงบการเงินรายปีย้อนหลัง (ปกติ Yahoo ให้ 4 ปี) คืนค่าเป็นคอลัมน์เรียงจากปีเก่าไปปีใหม่"""
    sources = {}
    try:
        sources["income"] = tk.income_stmt
    except Exception:
        sources["income"] = None
    try:
        sources["balance"] = tk.balance_sheet
    except Exception:
        sources["balance"] = None
    try:
        sources["cashflow"] = tk.cashflow
    except Exception:
        sources["cashflow"] = None

    # รวมปีที่มีในงบใดงบหนึ่ง
    cols = set()
    for df in sources.values():
        if df is not None and not df.empty:
            cols.update(df.columns)
    if not cols:
        return None
    periods = sorted(cols)[-5:]  # เก็บไม่เกิน 5 ปีล่าสุด

    result = {"periods": [p.strftime("%Y-%m-%d") for p in periods]}
    has_any = False
    for key, (src, candidates) in FINANCIAL_ROWS.items():
        df = sources.get(src)
        values = [None] * len(periods)
        if df is not None and not df.empty:
            for row_name in candidates:
                if row_name in df.index:
                    row = df.loc[row_name]
                    values = [(_num(row[p], 4 if key == "eps" else 0) if p in row.index else None) for p in periods]
                    if any(v is not None for v in values):
                        break
        if any(v is not None for v in values):
            has_any = True
        result[key] = values
    return result if has_any else None


def fetch_one(set_ticker: str, name: str, with_fundamentals: bool = False) -> dict | None:
    yahoo_ticker = to_yahoo_ticker(set_ticker)
    try:
        tk = yf.Ticker(yahoo_ticker)
        info = tk.info or {}

        # ราคาย้อนหลัง 5 ปีรายวันในคำขอเดียว (ราคาจริงตามที่ซื้อขาย ไม่ปรับปันผล; ปรับแตกพาร์แล้ว)
        # actions=True ทำให้ได้ข้อมูลปันผล/แตกพาร์มาในตารางเดียวกัน ไม่ต้องขอเพิ่ม
        daily_df = tk.history(period="5y", interval="1d", auto_adjust=False, actions=True)
        try:
            intraday_df = tk.history(period="5d", interval=INTRADAY_INTERVAL, auto_adjust=False, actions=False)
        except Exception:
            intraday_df = None

        if daily_df is None or daily_df.empty:
            # ไม่มีข้อมูลราคาเลย น่าจะเป็น ticker ที่ไม่ตรงกับ Yahoo หรือถูกเพิกถอนแล้ว
            return None

        if intraday_df is not None and not intraday_df.empty and intraday_df.index.tz is not None:
            intraday_df = intraday_df.tz_convert("Asia/Bangkok")
        cutoff_daily = daily_df.index.max() - pd.Timedelta(days=DAILY_KEEP_DAYS)
        chart = {
            "i": bars_from_df(intraday_df, "%Y-%m-%d %H:%M"),
            "d": bars_from_df(daily_df[daily_df.index >= cutoff_daily], "%Y-%m-%d"),
            "w": bars_from_df(to_weekly(daily_df[["Open", "High", "Low", "Close", "Volume"]]), "%Y-%m-%d"),
        }
        if len(chart["d"]["c"]) < 2:
            return None

        def clean_num(v):
            # Yahoo บางครั้งส่งค่า NaN มา ซึ่งเขียนเป็น JSON ตรงๆ ไม่ได้ (JS อ่านไม่ได้)
            # แปลงเป็น None (จะกลายเป็น null ใน JSON ที่ถูกต้อง) แทน
            if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
                return None
            return v

        # ดึงประวัติการจ่ายปันผลจริง (วันที่ + จำนวนเงินต่อหุ้น) ย้อนหลังสูงสุด 3 ปี
        dividend_history = []
        try:
            div_series = daily_df["Dividends"] if "Dividends" in daily_df.columns else None
            if div_series is not None:
                div_series = div_series[div_series > 0]
            if div_series is not None and not div_series.empty:
                cutoff = div_series.index.max() - pd.Timedelta(days=365 * 3)
                recent = div_series[div_series.index >= cutoff]
                for pay_date, amount in recent.items():
                    amt = clean_num(round(float(amount), 4))
                    if amt is not None and amt > 0:
                        dividend_history.append({
                            "date": pay_date.strftime("%Y-%m-%d"),
                            "amount": amt
                        })
        except Exception:
            pass  # บริษัทบางตัวไม่มีประวัติปันผล ไม่ต้องทำให้สคริปต์หยุด

        # ดึงประวัติการแตกพาร์/รวมพาร์จริง (วันที่ + อัตราส่วน) ย้อนหลังสูงสุด 1 ปี
        # เอาไว้ปรับจำนวนหุ้น/ต้นทุนเฉลี่ยของนักเรียนให้ถูกต้องเมื่อเกิดเหตุการณ์นี้จริง
        split_history = []
        try:
            split_series = daily_df["Stock Splits"] if "Stock Splits" in daily_df.columns else None
            if split_series is not None:
                split_series = split_series[split_series > 0]
            if split_series is not None and not split_series.empty:
                cutoff = split_series.index.max() - pd.Timedelta(days=365)
                recent = split_series[split_series.index >= cutoff]
                for split_date, ratio in recent.items():
                    r = clean_num(round(float(ratio), 6))
                    if r is not None and r > 0 and r != 1:
                        split_history.append({
                            "date": split_date.strftime("%Y-%m-%d"),
                            "ratio": r
                        })
        except Exception:
            pass

        return deep_clean({
            "ticker": set_ticker,
            "name": name or info.get("longName", ""),
            "yahoo_ticker": yahoo_ticker,
            "sector": info.get("sector", ""),
            "industry": info.get("industry", ""),
            "current_price": clean_num(info.get("currentPrice") or info.get("regularMarketPrice")),
            "pe_ratio": clean_num(info.get("trailingPE")),
            "pb_ratio": clean_num(info.get("priceToBook")),
            "dividend_yield": clean_num(info.get("dividendYield")),
            "market_cap": clean_num(info.get("marketCap")),
            "previous_close": clean_num(info.get("regularMarketPreviousClose") or info.get("previousClose")),
            "chart": chart,
            # ข้อมูลบริษัท (ภาษาอังกฤษจาก Yahoo ใช้เป็นข้อมูลสำรอง ถ้ายังไม่มีคำอธิบายภาษาไทย)
            "profile": {
                "summary_en": info.get("longBusinessSummary") or None,
                "website": info.get("website") or None,
                "employees": info.get("fullTimeEmployees") or None,
                "industry": info.get("industry") or None,
                "currency": info.get("financialCurrency") or info.get("currency") or None,
            },
            # งบการเงินดึงเฉพาะรอบที่สั่ง --fundamentals (วันละครั้งพอ เพราะงบเปลี่ยนแค่ไตรมาสละครั้ง)
            "financials": fetch_financials(tk) if with_fundamentals else None,
            "dividend_history": dividend_history,
            "split_history": split_history,
            "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        })
    except Exception as e:
        print(f"  ⚠ ดึงข้อมูล {set_ticker} ไม่สำเร็จ: {e}")
        return None


def save_output(path, results):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(deep_clean(results), f, ensure_ascii=False, allow_nan=False)


def fetch_index(path):
    """ดึงดัชนี SET (^SET.BK) รายวันย้อนหลัง 5 ปี ใช้เปรียบเทียบผลตอบแทนพอร์ตนักเรียนกับตลาด"""
    try:
        df = yf.Ticker("^SET.BK").history(period="5y", interval="1d", auto_adjust=False)
        df = df.dropna(subset=["Close"])
        if df.empty:
            print("ดึงดัชนี SET ไม่ได้ (ข้อมูลว่าง)")
            return
        out = {"t": [ts.strftime("%Y-%m-%d") for ts in df.index],
               "c": [round(float(x), 2) for x in df["Close"].tolist()]}
        with open(path, "w", encoding="utf-8") as f:
            json.dump(out, f, allow_nan=False)
        print(f"ดึงดัชนี SET {len(out['t'])} วัน -> {path}")
    except Exception as e:  # ดัชนีเป็นข้อมูลเสริม ดึงไม่ได้ก็ไม่ต้องหยุดทั้งรอบ
        print(f"ดึงดัชนี SET ไม่สำเร็จ: {e}")


def main():
    parser = argparse.ArgumentParser(description="ดึงข้อมูลหุ้น SET ทุกบริษัทผ่าน yfinance")
    parser.add_argument("--input", default=None, help="ไฟล์ CSV รายชื่อบริษัทของตัวเอง (ticker,name) ถ้าไม่ระบุจะดึงอัตโนมัติจาก financedatabase")
    parser.add_argument("--output", default="set_data.json", help="ไฟล์ JSON ผลลัพธ์")
    parser.add_argument("--limit", type=int, default=None, help="จำกัดจำนวนบริษัทสำหรับทดสอบ")
    parser.add_argument("--fundamentals", action="store_true",
                        help="ดึงงบการเงินรายปีย้อนหลังด้วย (ช้าลง ใช้แค่วันละรอบ)")
    args = parser.parse_args()

    if args.input:
        companies = load_company_list(args.input)
    else:
        print("ไม่ได้ระบุ --input จะดึงรายชื่อบริษัททั้งหมดจาก financedatabase อัตโนมัติ...")
        companies = load_company_list_from_financedatabase()

    if args.limit:
        companies = companies[: args.limit]

    results = load_existing_output(args.output)
    total = len(companies)
    print(f"พบบริษัททั้งหมด {total} รายการ | มีข้อมูลอยู่แล้ว {len(results)} รายการ")

    for i, company in enumerate(companies, start=1):
        ticker = company["ticker"]
        if ticker in results:
            continue  # ข้ามตัวที่ดึงไปแล้ว (resumable)

        print(f"[{i}/{total}] กำลังดึง {ticker} ...")
        data = fetch_one(ticker, company["name"], with_fundamentals=args.fundamentals)
        if data:
            results[ticker] = data
            # เซฟทุก 25 บริษัท กันข้อมูลหายถ้าสคริปต์ถูกหยุดกลางทาง (เซฟทุกตัวทำให้ช้าเพราะไฟล์ใหญ่หลายสิบ MB)
            if len(results) % 25 == 0:
                save_output(args.output, results)

        time.sleep(SLEEP_SECONDS)

    save_output(args.output, results)
    fetch_index(os.path.join(os.path.dirname(os.path.abspath(args.output)), "set_index.json"))

    print(f"\nเสร็จสิ้น ดึงข้อมูลได้ {len(results)}/{total} บริษัท -> บันทึกที่ {args.output}")

    # ถ้าสำเร็จน้อยกว่า 70% แปลว่า Yahoo น่าจะบล็อก/จำกัดการเข้าถึง ให้รอบนี้ "ล้มเหลว" (❌ ใน GitHub Actions)
    # ขั้นตอนนำเข้า Turso ที่ตามมาจะถูกข้ามไปอัตโนมัติ ข้อมูลเดิมในระบบจึงไม่ถูกแตะ
    # (ปกติสำเร็จประมาณ 90% เพราะบางบริษัทไม่มีข้อมูลใน Yahoo)
    if total >= 20 and len(results) < total * 0.7:
        print(f"ผิดปกติ: สำเร็จเพียง {len(results)}/{total} (ต่ำกว่า 70%) — Yahoo Finance อาจจำกัดการเข้าถึง", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
