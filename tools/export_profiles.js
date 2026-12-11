// tools/export_profiles.js — ส่งออกข้อมูลบริษัท (ชื่อ กลุ่มธุรกิจ คำอธิบายภาษาอังกฤษ) จากฐานข้อมูลเป็น profiles_export.json
// ใช้เป็นวัตถุดิบเขียนคำอธิบายภาษาไทยใน company_profiles_th.json (รันผ่าน GitHub Actions: Export Company Profiles)
const fs = require("fs");
const db = require("../db");

(async () => {
  await db.init();
  const rows = await db.all(
    "SELECT ticker, name, sector, market_cap, profile_json, financials_json IS NOT NULL AS has_fin FROM stocks WHERE status = 'active' ORDER BY market_cap DESC",
    []
  );
  const out = rows.map((r) => {
    let p = {};
    try { p = JSON.parse(r.profile_json || "{}"); } catch (e) {}
    return { ticker: r.ticker, name: r.name, sector: r.sector, industry: p.industry || null,
      marketCap: r.market_cap, website: p.website || null, summary_en: p.summary_en || null, hasFinancials: !!r.has_fin };
  });
  fs.writeFileSync("profiles_export.json", JSON.stringify(out, null, 1));
  const withSummary = out.filter((x) => x.summary_en).length;
  const withFin = out.filter((x) => x.hasFinancials).length;
  console.log(`ส่งออก ${out.length} บริษัท | มีคำอธิบายภาษาอังกฤษ ${withSummary} | มีงบการเงิน ${withFin}`);
})();
