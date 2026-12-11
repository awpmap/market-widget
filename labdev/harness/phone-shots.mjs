// MW Lab phone shots: screenshots of the phone shell at iPhone sizes, sideways, and the desktop tray, against SYNTHETIC
// market data and a fake clock, to look at by eye. It checks nothing; the checks are in browser.mjs.
// Run: node labdev/harness/phone-shots.mjs [dir]   (needs Playwright with Chromium; default dir /tmp/phone-shots)
// All tickers here (AAA, BBB, CCC) and all prices are made up.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const E = require("../../lab/engine.js");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SHOTS = process.argv[2] || "/tmp/phone-shots", ROOTARG = process.argv[3];
if (SHOTS) fs.mkdirSync(SHOTS, {recursive:true});
const fail = [], note = m => console.log("  " + m);
const check = (ok, what) => { console.log((ok ? "  ✓ " : "  ✗ ") + what); if (!ok) fail.push(what); };

/* ---------- a tiny static server: the repo root served at /market-widget/, like GitHub Pages ---------- */
const TYPES = {".html":"text/html", ".js":"text/javascript", ".json":"application/json", ".webmanifest":"application/manifest+json", ".png":"image/png", ".css":"text/css"};
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (!u.startsWith("/market-widget/")) { res.writeHead(404); return res.end(); }
  let f = path.join(ROOT, u.slice("/market-widget/".length));
  if (!f.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, "index.html");
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, {"content-type": TYPES[path.extname(f)] || "application/octet-stream"}); fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}/market-widget/lab/`;

/* ---------- synthetic market ---------- */
let simNow = Date.parse("2026-11-05T15:30:00Z");   // 10:30 New York time, a Thursday
const hash = s => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
const px = {}, pcFix = {}, pcOf = s => pcFix[s] ?? 50 + hash(s) % 200;   // pcFix: a previous close set by hand (a price under $1, a four-digit one)
const priceOf = s => px[s] ?? pcOf(s);
let finnhubDown = false, tdDown = false, finnhubBadKey = false;
const sent = {ntfy:[], hc:0}, quoteCalls = {};
function dailyBars(sym, today) {
  let seed = hash(sym) || 1; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out = []; let d = E.prevTradingDay(today), c = pcOf(sym);
  for (let i = 0; i < 1300; i++) {
    const r = 0.018 * Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    const o = c / (1 + r * 0.3);
    out.push({datetime:d, open:o.toFixed(2), high:(Math.max(o, c) * 1.008).toFixed(2), low:(Math.min(o, c) * 0.992).toFixed(2), close:c.toFixed(2), volume:String(1e6 + (hash(sym + d) % 5e5))});
    c = c / (1 + r); d = E.prevTradingDay(d);
  }
  return out;   // newest first, like Twelve Data
}
const quote = s => { const c = priceOf(s), pc = pcOf(s); return {c, pc, d:c - pc, dp:(c / pc - 1) * 100, h:Math.max(pc, c), l:Math.min(pc, c), o:pc, t:Math.floor(simNow / 1000)}; };

async function mock(page) {
  await page.route(/https:\/\/finnhub\.io\/.*/, route => {
    const u = new URL(route.request().url()), p = u.pathname.replace("/api/v1/", ""), sym = u.searchParams.get("symbol");
    if (finnhubBadKey) return route.fulfill({status:401, json:{error:"Invalid API key"}});
    if (p === "quote") quoteCalls[sym] = (quoteCalls[sym] || 0) + 1;
    if (p === "quote") return finnhubDown ? route.fulfill({status:502, body:"bad gateway"}) : route.fulfill({json: quote(sym)});
    if (p === "stock/metric") return route.fulfill({json: {metric: {"52WeekHigh": pcOf(sym) * 1.08, "52WeekLow": pcOf(sym) * 0.7, beta: 1.2}}});
    if (p === "stock/market-status") return route.fulfill({json: {isOpen: true, holiday: null}});
    if (p === "calendar/earnings") return route.fulfill({json: {earningsCalendar: []}});
    if (p === "company-news" || p === "news") return route.fulfill({json: []});
    return route.fulfill({json: {}});
  });
  await page.route(/https:\/\/api\.twelvedata\.com\/.*/, route => {
    const u = new URL(route.request().url()), sym = u.searchParams.get("symbol"), today = E.etDateOf(simNow);
    if (u.pathname === "/time_series" && u.searchParams.get("interval") === "1day") return route.fulfill({json: {values: dailyBars(sym, today)}});
    if (u.pathname === "/time_series") return route.fulfill({json: {values: []}});
    if (u.pathname === "/quote" && tdDown) return route.fulfill({status:502, body:"bad gateway"});
    if (u.pathname === "/quote") { const q = quote(sym); return route.fulfill({json: {close:String(q.c), previous_close:String(q.pc), change:String(q.d), percent_change:String(q.dp), high:String(q.h), low:String(q.l), open:String(q.o), timestamp:q.t, datetime:today}}); }
    return route.fulfill({json: {status:"error", message:"not mocked"}});
  });
  await page.route(/https:\/\/ntfy\.sh\/.*/, route => { sent.ntfy.push(route.request().postData() || ""); route.fulfill({json: {}}); });
  await page.route(/https:\/\/hc-ping\.com\/.*/, route => { sent.hc++; route.fulfill({body: "OK"}); });
  await page.route(/https:\/\/api\.github\.com\/.*/, route => route.fulfill({json: []}));
  await page.route(/https:\/\/browser\.sentry-cdn\.com\/.*/, route => route.abort());
}
/* phone shots: every page of the phone shell at iPhone sizes, a few sheets, landscape, and the desktop tray for comparison.
   Run: node labdev/harness/phone-shots.mjs [dir]   (default /tmp/phone-shots) */
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
const DEV = [["iphone", 390, 844], ["app", 390, 844, "app"], ["small", 360, 740], ["land", 844, 390], ["tray", 420, 900, "desktop"]];   // iphone: Safari; app: the Home Screen app
const CFG = {holdings:[{sym:"AAA", shares:10, acct:"Taxable"}, {sym:"BBB", shares:20, acct:"Roth"}, {sym:"QQQ", shares:2, acct:"Roth"}, {sym:"CCC", shares:5, acct:"Roth"}],
  fixed:[{name:"Cash (Taxable)", value:1000}, {name:"Cash (Roth)", value:500}],
  watch:[{sym:"AAA", dayDrop:3, offHigh:10, levels:[90, 80], near:1.5}, {sym:"BBB", dayDrop:3, levels:[], near:1.5}, {sym:"CCC", dayDrop:3, levels:[]},
    ...["DDD","EEE","FFF","GGG","HHH","III","JJJ"].map(sym => ({sym, dayDrop:3, levels:[]}))]};
const browser = await chromium.launch();
for (const [name, w, h, kind] of DEV) {
  const phone = kind !== "desktop";
  const ctx = await browser.newContext(Object.assign({viewport:{width:w, height:h}, deviceScaleFactor:2, timezoneId:"America/Chicago"}, phone ? {isMobile:true, hasTouch:true, userAgent:IPHONE_UA} : {}));
  if (kind === "app") await ctx.addInitScript(() => Object.defineProperty(navigator, "standalone", {get: () => true}));
  const page = await ctx.newPage(); const errs = [];
  page.on("pageerror", e => errs.push(e.message));
  await mock(page);
  await page.addInitScript(cfg => {
    if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", tdKey:"test", refresh:30}));
    localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify(cfg));
  }, CFG);
  await page.clock.install({time: simNow});
  await page.goto(BASE);
  for (let t = 0; t < 60000; t += 2000) { simNow += 2000; await page.clock.runFor(2000); await page.waitForTimeout(30); }
  const settle = async ms => { await page.clock.runFor(ms || 800); await page.waitForTimeout(120); };
  const snap = async (n, full) => page.screenshot({path: path.join(SHOTS, `${name}-${n}.png`), fullPage: !!full});
  const ow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  console.log(name, "classes:", await page.evaluate(() => document.documentElement.className), "· horizontal overflow px:", ow);
  if (!phone) { await snap("0-tray"); }
  else {
    const tap = async sel => { await page.locator(sel).tap(); await settle(900); };
    await snap("1-home");
    await tap('#tabbar [data-view="portfolio"]'); await snap("2-portfolio");
    await tap('#tabbar [data-view="watch"]'); await snap("3-watchlist");
    await tap('#tabbar [data-view="markets"]');
    for (const sub of ["markets", "pulse", "radar", "plan"]) { if (await page.locator(`#subnav [data-sub="${sub}"]`).count()) { await tap(`#subnav [data-sub="${sub}"]`); await settle(1200); await snap("4-markets-" + sub); } }
    await tap('#tabbar [data-view="news"]'); await snap("5-news");
    await tap('#tabbar [data-view="home"]');
  }
  for (const [k, fn] of [["6-settings", () => openSheet("general")], ["7-watchlist-settings", () => openSheet("alerts")], ["8-layout-settings", () => openSheet("layout")],
    ["11-notifications", () => openSheet("notif")], ["12-backup", () => openSheet("backup")], ["13-diagnostics", () => openSheet("diag")], ...(phone ? [["14-iphone-widget", () => openSheet("widget")]] : [])]) {
    await page.evaluate(fn); await settle(600); await snap(k);
    await page.evaluate(() => closeSheet()); await settle(300);
  }
  await page.evaluate(() => openChart("AAA")); await settle(2500); await snap("9-chart");
  await page.evaluate(() => closeChart()); await settle(300);
  await page.evaluate(() => openMap()); await settle(1500); await snap("10-map");
  await page.evaluate(() => closeMap && closeMap()).catch(() => {}); await settle(300);
  console.log(name, "errors:", errs.length ? errs.join(" | ") : "none");
  await ctx.close();
}
await browser.close(); server.close();
