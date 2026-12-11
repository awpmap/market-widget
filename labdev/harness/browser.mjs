// MW Lab browser harness (R1, R17): runs the real page in Chromium against SYNTHETIC market data and a fake clock,
// then checks the things that matter: it renders, an alert fires and is logged, a feed outage is announced
// loudly and its recovery too, phone alerts carry no tickers or prices, and the live MW's storage is never touched.
// Run: node labdev/harness/browser.mjs [--shots dir]   (needs Playwright with Chromium)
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
const shotsAt = process.argv.indexOf("--shots"), SHOTS = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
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

/* 7.0: a big made-up backup for the QR code checks (60 tickers T0X..., notes that don't compress away, fake keys) */
const QR_T = Array.from({length:60}, (_, i) => "T" + i.toString(36).toUpperCase() + "X");
const QR_BIG = JSON.stringify({holdings:QR_T.slice(0, 25).map((sym, i) => ({sym, shares:3 + i, acct:i % 2 ? "Roth" : "Taxable"})), fixed:[{name:"Cash (Taxable)", value:1000}],
  watch:QR_T.map((sym, i) => ({sym, note:"made-up note " + (i * 7919 % 10007).toString(36) + " " + (i * 104729 % 99991).toString(36), dayDrop:2 + i % 4, levels:[10 + i, 5 + i], near:1.5})),
  _keys:{key:"test-qr-finnhub", tdKey:"test-qr-td"}});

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

/* ---------- the run ---------- */
const browser = await chromium.launch();
const ctx = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago", deviceScaleFactor: 1});
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", e => errors.push("pageerror: " + e.message));
page.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errors.push("console: " + m.text()); });
await mock(page);
const liveCfg = {holdings:[{sym:"CCC", shares:3, acct:"Taxable"}], fixed:[], watch:[{sym:"CCC", levels:[10]}]};
await page.addInitScript(([live]) => {
  if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1");
  localStorage.clear();
  localStorage.setItem("mw_cfg", JSON.stringify(live));
  localStorage.setItem("mw_settings", JSON.stringify({key:"live-key-not-used"}));
  localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", tdKey:"test", ntfy:"mwlab-harness", hcUrl:"https://hc-ping.com/00000000-0000-0000-0000-000000000000", refresh:30}));
  localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));   // the "what's new" card has its own check further down
  localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}, {sym:"BBB", shares:20, acct:"Roth"}, {sym:"QQQ", shares:2, acct:"Roth"}],
    fixed:[{name:"Cash (Taxable)", value:1000}, {name:"Cash (Roth)", value:500}],
    watch:[{sym:"AAA", note:"test", dayDrop:3, offHigh:10, levels:[90, 80], near:1.5, hiDrop:4, sigDrop:2, fastDrop:2, fastMins:15, buyAmt:200},
           {sym:"BBB", dayDrop:3, levels:[], near:1.5, buyAmt:100}]}));
}, [liveCfg]);
await page.clock.install({time: simNow});
const advance = async (ms, step = 5000) => { for (let t = 0; t < ms; t += step) { simNow += step; await page.clock.runFor(step); await page.waitForTimeout(40); } };
const shot = async name => { if (!SHOTS) return;
  // grow the window to the page's full height for the picture, then put it back
  const h = await page.evaluate(() => Math.max(...[document.documentElement, ...document.querySelectorAll("main, #app, .scroll, body")].map(e => e.scrollHeight)));
  await page.setViewportSize({width:420, height:Math.min(Math.max(900, h + 40), 4000)}); await page.waitForTimeout(150);
  await page.screenshot({path: path.join(SHOTS, name + ".png")});
  await page.setViewportSize({width:420, height:900}); };

console.log("MW Beta browser harness");
await page.goto(BASE);
await advance(20000, 1000);
await advance(120000);
check(await page.locator("#pf-body .hero .val").innerText().then(t => /\$/.test(t)), "portfolio total renders");
check(await page.locator("#mk-body .tile").count() >= 10, "market tiles render");
check(await page.locator("#wl-body .wrow").count() === 2, "watchlist renders 2 rows");
check(/MW Beta/.test(await page.title()), "title says MW Beta");
check(await page.locator(".riskx .rk-h").count() === 1 && /measured from price history/.test(await page.locator(".riskx").innerText()), "risk block measured from price history");
await shot("1-start");
// 7.0: a desktop window never gets the phone shell: no phone class, no bottom bar, the 40 px bar with ↻ and the bell
check(await page.evaluate(() => !document.documentElement.classList.contains("phone") && !matchMedia("(hover:none) and (pointer:coarse)").matches), "desktop (420 px): no phone class");
check(await page.evaluate(() => !settings.phoneInit && !settings.riskHide && !(settings.plan || {}).hot), "desktop: the phone's first-start settings (Risk folded, Needs a look) stay unset");
check(await page.evaluate(() => getComputedStyle(document.getElementById("tabbar")).display === "none" && getComputedStyle(document.getElementById("subnav")).display === "none" && getComputedStyle(document.getElementById("bFind")).display === "none"
  && getComputedStyle(document.getElementById("bRefresh")).display !== "none" && getComputedStyle(document.getElementById("bAlerts")).display !== "none" && document.getElementById("titlebar").offsetHeight === 40), "desktop: no bottom bar, no Find button, ↻ and the bell in a 40 px bar");
// J5: hover rules moved into @media (hover:hover) still work with a mouse
await page.mouse.move(2, 2); await advance(300, 100);
const hrowBg = () => page.evaluate(() => getComputedStyle(document.querySelector("#pf-body .hrow")).backgroundColor);
const bg0 = await hrowBg(); await page.hover("#pf-body .hrow"); await advance(300, 100);
check(await hrowBg() !== bg0, "desktop: a holding row still lights up under the mouse");
await page.mouse.move(2, 2);
// J9: in Compact view and Arrange mode a header sits inside its card (it was 10 px above it)
const hdrOff = () => page.evaluate(() => [...document.querySelectorAll("#main > .sec:not(.hide)")].filter(x => x.offsetHeight).slice(0, 2).map(x => x.querySelector(".sec-h").getBoundingClientRect().top - x.getBoundingClientRect().top));
await page.evaluate(() => { settings.compact = true; renderAll(); }); await advance(500, 100);
const offC = await hdrOff();
await page.evaluate(() => { settings.compact = false; renderAll(); setArrange(true); }); await advance(500, 100);
const offA = await hdrOff();
await page.evaluate(() => setArrange(false)); await advance(500, 100);
// J11: in Settings, each checkbox sits beside the first line of its label, at its own size
check(await page.evaluate(() => { openSheet("notif"); const b = document.getElementById("sNtfyFull"), l = b.closest("label"), t = [...l.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
  const r = document.createRange(); r.selectNodeContents(t); const ok = Math.abs(b.getBoundingClientRect().top - r.getClientRects()[0].top) <= 3; closeSheet(); return ok; }), "desktop: a Notifications checkbox lines up with the first line of its label");
check(await page.evaluate(() => { openSheet("alerts"); const w = [...document.querySelectorAll("#shBody .opts label input[type=checkbox]")].map(x => x.getBoundingClientRect().width); closeSheet(); return w.length > 5 && w.every(x => x === w[0]); }), "desktop: every rule checkbox in Settings → Watchlist keeps its size");
// J13: aligned digits, a grey flat breadth bar, a long toast that wraps
check(await page.evaluate(() => ["#pf-body .hero .val", "#pf-body .hrow .v b"].every(q => getComputedStyle(document.querySelector(q)).fontVariantNumeric === "tabular-nums")), "desktop: the total and position values use aligned digits");
check(await page.evaluate(() => { const b = document.querySelector("#mk-body .breadth .bar"), dn = b && b.querySelector("i.dn"); const probe = document.createElement("i"); probe.style.background = "var(--surface-2)"; b.appendChild(probe); const want = getComputedStyle(probe).backgroundColor; probe.remove();
  return !!dn && dn.style.width === "0%" && getComputedStyle(b).backgroundColor === want; }), "desktop: on a flat day the breadth bar is grey, not red");
check(await page.evaluate(() => { toast("x ".repeat(150)); const r = document.getElementById("toast").getBoundingClientRect(); return r.width <= innerWidth - 32 && r.left >= 15; }), "desktop: a long toast wraps inside the window");
await advance(6000, 1000);
check(offC.length === 2 && offA.length === 2 && [...offC, ...offA].every(d => d >= 0 && d <= 2), "desktop: Compact and Arrange headers sit inside their cards (" + [...offC, ...offA].map(d => d.toFixed(1)).join(", ") + ")");
const cashNames = await page.locator("#pf-body .grp-h[data-grp=__cash] + .grp-rows .hrow .s").evaluateAll(els => els.map(e => e.firstChild.textContent.trim()));
check(cashNames.join("|") === "Cash (Taxable)|Cash (Roth)", "cash rows keep their names from Settings (" + cashNames.join(", ") + ")");
check(await page.locator("#pf-body .hrow .tk").count() >= 3, "holding rows show the ticker in its own cell");
// compact view keeps the watchlist in your order, with the columns lined up
await page.keyboard.press("c"); await advance(1000, 250);
check(JSON.stringify(await page.locator("#strip .srow .tk").allInnerTexts()) === JSON.stringify(["AAA","BBB"]), "the compact strip follows the watchlist order");
check(await page.evaluate(() => { const r = [...document.querySelectorAll("#strip .srow")].map(row => Math.round(row.children[1].getBoundingClientRect().right)); return r.length === 2 && r[0] === r[1]; }), "the compact strip's price column lines up across rows");
await page.keyboard.press("c"); await advance(1000, 250);
// Esc in a Settings text box leaves the box first; the next Esc closes Settings
await page.evaluate(() => { openSheet("general"); document.getElementById("sKey").focus(); });
await page.keyboard.press("Escape");
const stillOpen = await page.evaluate(() => !document.getElementById("sheet").classList.contains("hide"));
await page.keyboard.press("Escape");
check(stillOpen && await page.evaluate(() => document.getElementById("sheet").classList.contains("hide")), "Esc leaves a text box, then closes Settings");

// a monitoring tool: no scorecard, rule lab or buy planner anywhere
check(await page.evaluate(() => !document.querySelector('[data-open=journal],[data-open=lab],[data-tab=journal],[data-tab=lab],.lad')), "no Scorecard, Rule lab or buy ladder");
check(!/planned buy|next buy|buy level|scorecard|auto level/i.test(await page.locator("main").innerText()), "no buy-planning text on the main screen");
check(!/planned buy|buy per level|auto levels|size buys/i.test(await page.evaluate(() => { openSheet("alerts"); const t = document.getElementById("shBody").innerText; closeSheet(); return t; })), "no buy-planning options in Settings → Watchlist");
// markets: indexes, other markets and your list share one grid; the sector heatmap has its own refresh
check(await page.locator("#mk-body .idx .c").count() === 8 && !/Other markets|My list/.test(await page.locator("#mk-body").innerText()), "markets combined into one grid (indexes and other markets)");
const xleBefore = quoteCalls.XLE || 0;
await page.locator("#mk-body [data-act=secref]").click(); await advance(70000, 2000);   // waits its turn under the free 60-a-minute limit
check((quoteCalls.XLE || 0) > xleBefore && await page.evaluate(() => logBuf.some(l => /Sectors refreshed: 14 of 14/.test(l))), "the sector ↻ refreshes all 14 sector tiles");
// portfolio: every change figure in a red or green box
check(await page.locator("#pf-body .hero .chg .cbox").count() === 1 && await page.locator("#pf-body .grp-h .cbox").count() >= 2, "portfolio totals use the same red/green boxes as the rows");
// watchlist: add and remove from the main screen, with undo
await page.locator("#wAddSym").fill("ccc"); await page.keyboard.press("Enter"); await advance(3000, 500);
check(await page.locator("#wl-body .wrow").count() === 3 && await page.evaluate(() => cfg.watch.some(w => w.sym === "CCC")), "a ticker added from the main screen joins the watchlist");
check(await page.evaluate(() => { renderAll(); renderAll(); return document.activeElement && document.activeElement.id === "wAddSym" && !document.activeElement.value; }), "the add box stays ready for the next ticker, even through a refresh");
await page.locator("#wAddSym").fill("AAA"); await page.keyboard.press("Enter"); await advance(1000, 500);
check(await page.locator("#wl-body .wrow").count() === 3, "adding a ticker that's already there changes nothing");
const openW = async sym => { if (!(await page.locator(`#wl-body [data-wrm="${sym}"]`).count())) { await page.locator(`#wl-body [data-row="w:${sym}"] .s`).click(); await advance(500, 250); } };
check(await page.locator("#wl-body .wrow [data-wrm], #wl-body .wrow [data-ref]").count() === 0, "a closed watchlist row carries no buttons, only information");
await openW("CCC");
await page.locator('#wl-body [data-wrm="CCC"]').click(); await advance(1000, 500);
check(await page.locator("#wl-body .wrow").count() === 2 && await page.locator("#wl-body .wundo").count() === 1, "Remove (in the open row) takes a ticker off and offers Undo");
await page.locator("#wl-body [data-wundo]").click(); await advance(1000, 500);
check(await page.locator("#wl-body .wrow").count() === 3, "Undo puts it back");
await openW("CCC");
await page.locator('#wl-body [data-wrm="CCC"]').click(); await advance(14000, 1000);
check(await page.locator("#wl-body .wundo").count() === 0 && await page.locator("#wl-body .wrow").count() === 2, "the Undo note goes away by itself");
await page.locator("#wAddSym").blur(); await page.keyboard.press("/"); await advance(500, 250);
check(await page.evaluate(() => document.activeElement && document.activeElement.id === "wAddSym"), "/ jumps to the add box");
await page.locator("#wAddSym").blur();
await shot("5-monitor");

// a sharp drop in AAA: red day, unusual drop, off today's high, near the $90 level
const pc = pcOf("AAA"); px.AAA = +(pc * 0.91).toFixed(2);
note(`AAA drops from ${pc} to ${px.AAA}`);
await page.evaluate(lv => { const c = JSON.parse(localStorage.getItem("mwlab_cfg")); c.watch[0].levels = lv; localStorage.setItem("mwlab_cfg", JSON.stringify(c)); }, [Math.round(pc * 0.905), Math.round(pc * 0.8)]);
await page.reload(); await advance(15000, 1000); await advance(60000);
const log = await page.locator("#log-body").innerText();
check(/AAA/.test(log), "the drop is in today's alerts");
check(sent.ntfy.length > 0, "a phone alert went out");
check(sent.ntfy.every(b => !/AAA|BBB|\$|\d{2,}/.test(b)), "phone alerts carry no tickers or prices");
await shot("2-alert");

// 6.6: "Mute AAA's dip alerts today" leaves the price alerts you set yourself ringing
const pops = () => page.evaluate(() => store.get("ntLog", []).filter(l => !l.held && l.kind === "price").length);
await page.evaluate(() => { const b = document.querySelector('#banner [data-snz="day"]'); if (b && bannerSyms.includes("AAA")) b.click(); else snooze(["AAA"], "day"); });
check(await page.evaluate(() => snoozed("AAA")), "AAA's dip alerts are muted from the alert banner");
const pops0 = await pops(), ntfy0 = sent.ntfy.length;
px.AAA = +(pc * 0.89).toFixed(2); await advance(60000);
check(await pops() - pops0 === 1 && /reached your .* price alert/.test(await page.locator("#log-body").innerText()), "with AAA muted, its price alert still pops up once (" + (await pops() - pops0) + ")");
check(sent.ntfy.length - ntfy0 === 1 && /1 price alert/.test(sent.ntfy[sent.ntfy.length - 1]), "and reaches the phone as a price alert (" + sent.ntfy.slice(ntfy0).join(" | ") + ")");
// 6.6: quiet hours with "Price alerts too" keep the phone quiet as well
await page.evaluate(() => { ntSet("qOn", true); ntSet("qFrom", "00:00"); ntSet("qTo", "23:59"); ntSet("qAll", true); notify.lastPhone = 0; });
const ntfy1 = sent.ntfy.length; px.BBB = +(pcOf("BBB") * 0.95).toFixed(2); await advance(60000);
check(/BBB/.test(await page.locator("#log-body").innerText()) && sent.ntfy.length === ntfy1, "in quiet hours a BBB dip alert is logged but no phone alert goes out");
await page.evaluate(() => { ntSet("qOn", false); ntSet("qAll", false); delete settings.snooze.AAA; saveSettings(); });
px.AAA = +(pc * 0.91).toFixed(2); delete px.BBB; await advance(30000);

// first only Finnhub goes down: the Twelve Data backup keeps the watchlist covered, so no alarm
finnhubDown = true;
await advance(4 * 60e3, 10000);
check(await page.locator("#blind.show").count() === 0, "with Finnhub down, the backup keeps MW watching");
// then both feeds are down for 12 minutes: MW must say it can't see prices
tdDown = true; const before = sent.ntfy.length;
await advance(13 * 60e3, 10000);
check(await page.locator("#blind.show").count() === 1, "a feed outage shows the not-watching banner");
check(sent.ntfy.slice(before).some(b => /can't see prices/.test(b)), "the outage was announced loudly (phone)");
await shot("3-outage");
finnhubDown = false; tdDown = false; const before2 = sent.ntfy.length;
await advance(4 * 60e3, 10000);
check(await page.locator("#blind.show").count() === 0, "the banner clears when prices return");
check(sent.ntfy.slice(before2).some(b => /watching again/.test(b)), "the recovery was announced");
check(sent.hc > 0, "Healthchecks was pinged");
// 6.6 (J2, J4): a Wi-Fi blip trips Finnhub's breaker once, the status says so, and the "online" event recovers at once
for (let i = 0; i < 30 && await page.evaluate(() => busy); i++) await advance(2000, 1000);   // let a refresh already under way finish first, so the blip starts a fresh one
finnhubDown = true; await page.evaluate(() => { fhBreaker = {fails:0, openUntil:0, trips:0}; schedule(true); });
await advance(30000, 2000);
const br = await page.evaluate(() => ({open:E.breakerOpen(fhBreaker, Date.now()), trips:fhBreaker.trips, h4:(renderStatus(), document.querySelector("#statusPop h4").textContent)}));
check(br.open && br.trips === 1, `one burst of failed calls is one trip of the breaker (${br.trips})`);
check(!/Data is live/.test(br.h4) && /Finnhub paused until/.test(br.h4), "while Finnhub is paused the status doesn't say Data is live (" + br.h4 + ")");
finnhubDown = false; const fhQ0 = quoteCalls.AAA || 0, lu0 = await page.evaluate(() => lastUpdate);
await page.evaluate(() => window.dispatchEvent(new Event("online")));
await advance(15000, 1000);
const rec = await page.evaluate(() => ({open:fhBreaker.openUntil, lu:lastUpdate, log:logBuf.some(l => /back online after \d+ s \(network back\)/.test(l))}));
check(rec.open === 0 && rec.lu > lu0 && (quoteCalls.AAA || 0) > fhQ0 && rec.log, `back online: the pause is cleared and prices refresh within seconds (${JSON.stringify({open:rec.open, lu:rec.lu - lu0, q:(quoteCalls.AAA || 0) - fhQ0, log:rec.log})})`);

// a rejected Finnhub key is shown at the top, with a way to fix it, and clears once the key works
finnhubBadKey = true; await page.evaluate(() => { fhBreaker = {fails:0, openUntil:0, trips:0}; schedule(true); });   // the outage above left Finnhub paused; start clean
await advance(150000, 2000);   // a refresh with Finnhub refusing waits on the slower backup feed
check(await page.locator("#keyBad:not(.hide)").count() === 1, "a rejected key shows the fix-your-key notice");
finnhubBadKey = false; await page.evaluate(() => schedule(true)); await advance(150000, 2000);
check(await page.locator("#keyBad.hide").count() === 1, "the notice clears when the key works again");
// every settings tab opens without an error
for (const tab of ["general","holdings","alerts","funds","markets","layout","backup","diag"]) {
  await page.evaluate(t => openSheet(t), tab);
  await advance(2000, 500);
  if (tab === "alerts" || tab === "backup") await shot("tab-" + tab);
}
check(/Copy from MW/.test(await page.evaluate(() => { openSheet("backup"); return document.getElementById("shBody").innerText; })), "Backup offers to copy the live MW setup");
// 6.6: a backup "with settings" carries the preferences too, and Restore waits for something new in the box
check(await page.evaluate(() => document.getElementById("bRestore").disabled && /Choose a backup file/.test(document.getElementById("bPick").textContent)), "Restore stays off until the box holds another setup; a backup file can be chosen");
const keep = await page.evaluate(() => JSON.stringify({nt:settings.nt, tz:settings.tz, cvd:settings.cvd, wireOff:settings.wireOff}));
const bText = await page.evaluate(() => { settings.nt = Object.assign({}, settings.nt, {qOn:true, qFrom:"11:00", qTo:"11:30"}); settings.tz = "America/Denver"; settings.cvd = true; settings.wireOff = {gnw:1};
  openSheet("backup"); const k = document.getElementById("bKeys"); k.checked = true; k.dispatchEvent(new Event("change")); return document.getElementById("bTxt").value; });
await page.evaluate(() => { settings.nt = {}; delete settings.tz; settings.cvd = false; settings.wireOff = {}; openSheet("backup"); });
await page.locator("#bTxt").fill(bText);
check(await page.evaluate(() => !document.getElementById("bRestore").disabled), "pasting a backup turns Restore on");
page.once("dialog", d => d.accept());
await page.locator("#bRestore").click(); await advance(1000, 250);
check(await page.evaluate(() => settings.nt.qOn === true && settings.nt.qFrom === "11:00" && settings.tz === "America/Denver" && settings.cvd === true && document.documentElement.dataset.cvd === "1" && settings.wireOff.gnw === 1), "restoring a backup with settings brings back quiet hours, time zone, colors and news sources");
await page.evaluate(k => { const o = JSON.parse(k); ["nt","tz","cvd","wireOff"].forEach(x => { if (o[x] === undefined) delete settings[x]; else settings[x] = o[x]; }); saveSettings(); applyCvd(); renderAll(); openSheet("backup"); }, keep);
await page.evaluate(() => closeSheet());
await page.keyboard.press(","); await advance(500, 250);
check(await page.evaluate(() => document.querySelector("#tabs button.on").dataset.tab) === "backup", "Settings reopens on the tab used last");
await page.evaluate(() => { openSheet("general"); document.getElementById("sTheme").value = "light"; document.getElementById("sTheme").dispatchEvent(new Event("change")); });
const previewTheme = await page.evaluate(() => document.documentElement.dataset.theme);
await page.evaluate(() => closeSheet());
check(previewTheme === "light" && await page.evaluate(() => document.documentElement.dataset.theme) !== "light", "a theme previews right away and closing without Save puts it back");
await page.locator("#mkt").click(); await advance(1000, 500);
check(/credits/.test(await page.locator("#statusPop").innerText()), "status shows the Twelve Data budget");
await shot("4-status");

// the live MW's storage is untouched
const live = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("mw_")).map(k => [k, localStorage.getItem(k)]));
check(live.length === 2 && JSON.stringify(JSON.parse(live.find(x => x[0] === "mw_cfg")[1])) === JSON.stringify(liveCfg), "the live MW's storage was not changed");
check(errors.length === 0, "no page errors" + (errors.length ? ":\n    " + errors.slice(0, 8).join("\n    ") : ""));

/* ---------- beta channel: opt in from the regular MW, come back, and fall back when the beta won't start ---------- */
console.log("Beta switch");
const LIVE = BASE.replace(/lab\/$/, "");
const ctx2 = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
const p2 = await ctx2.newPage(); await mock(p2);
const errs2 = []; p2.on("pageerror", e => errs2.push(e.message));
await p2.addInitScript(([live]) => {
  if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1");
  localStorage.clear(); localStorage.setItem("mw_cfg", JSON.stringify(live)); localStorage.setItem("mw_settings", JSON.stringify({key:"test", tdKey:"test"}));
}, [liveCfg]);
const ls = k => p2.evaluate(k => localStorage.getItem(k), k);
await p2.goto(LIVE); await p2.waitForTimeout(800);
check(!/\/lab\//.test(p2.url()), "regular MW opens normally before opting in");
const liveBefore = await ls("mw_cfg");   // as the regular MW saved it
await p2.evaluate(() => openSheet("general"));
check(/Try the beta/.test(await p2.locator("#sBeta").innerText()), "regular MW offers Try the beta");
await p2.locator("#sBeta").click(); await p2.waitForURL(/\/lab\//); await p2.waitForTimeout(1500);
check(/MW Beta/.test(await p2.title()), "Try the beta opens MW Beta");
const bcfg = JSON.parse(await ls("mwlab_cfg") || "{}");
check((bcfg.holdings || []).some(h => h.sym === "CCC"), "the beta starts with a copy of the regular setup");
check(+(await ls("mw_betaOk")) > 0 && await ls("mw_channel") === "beta", "the beta reports that it started");
await p2.goto(LIVE); await p2.waitForURL(/\/lab\//); await p2.waitForTimeout(800);
check(/\/lab\//.test(p2.url()), "after opting in, opening MW opens the beta");
await p2.evaluate(() => openSheet("general"));
check(/Switch back to regular MW/.test(await p2.locator("#sChannel").innerText()), "the beta offers Switch back");
check(await p2.locator("#bLeave").evaluate(b => !b.hidden && getComputedStyle(b).display !== "none"), "the beta's ⋯ menu has Switch back to regular MW too");
await p2.evaluate(() => { cfg.watch.push({sym:"YYY", levels:[], dayDrop:3, near:0}); saveCfg(); });   // a change made in the beta only
p2.once("dialog", d => d.accept());
await p2.locator("#sChannel").click(); await p2.waitForURL(u => !/\/lab\//.test(String(u))); await p2.waitForTimeout(800);
check(!/\/lab\//.test(p2.url()) && await ls("mw_channel") === "stable", "Switch back returns to regular MW and stays there");
check(await ls("mw_cfg") === liveBefore, "the regular setup is unchanged after the round trip");
// joining again: by now the beta has an older setup of its own, and the regular MW's is the one in use, so that one comes over,
// with the keys the first copy never knew about. The beta's earlier setup stays in its history.
await p2.evaluate(() => { cfg.watch.push({sym:"ZZZ", levels:[], dayDrop:3, near:0}); saveCfg();
  Object.assign(settings, {alpKey:"test-key-id", alpSec:"test-secret", cvd:true, tdKey:""}); saveSettings(); });
const liveNow = await ls("mw_cfg");
await p2.evaluate(() => openSheet("general"));
await p2.locator("#sBeta").click(); await p2.waitForURL(/\/lab\//); await p2.waitForTimeout(1500);
const again = await p2.evaluate(() => { const g = k => JSON.parse(localStorage.getItem("mwlab_" + k) || "null"), c = g("cfg"), s = g("settings"), has = (x, sym) => x.watch.some(w => w.sym === sym);
  return {zzz: has(c, "ZZZ"), yyy: has(c, "YYY"), alp: s.alpKey === "test-key-id" && s.alpSec === "test-secret", td: s.tdKey, cvd: s.cvd === true && document.documentElement.dataset.cvd === "1",
    hist: (g("cfgHist") || []).map(x => x.why + (has(JSON.parse(x.cfg), "YYY") ? " (YYY)" : "")), toast: document.getElementById("toast").textContent, card: document.getElementById("whatsnew").classList.contains("show")}; });
check(again.zzz && !again.yyy && liveNow !== liveBefore, "joining the beta again brings over the regular setup as it is now");
check(again.alp && again.cvd, "with the fast-price keys and the color setting");
check(again.td === "test", "an empty key box in MW does not wipe a key the beta has");
check(again.hist[0] === "copied from MW" && again.hist.slice(1).some(x => / \(YYY\)$/.test(x)), "the beta's earlier setup, with the change made there, is kept in its history (" + again.hist.join(" < ") + ")");
check(again.toast === "Copied your current setup from MW" && again.card, "it says so, and shows what is new (" + again.toast + ")");
check(await ls("mw_cfg") === liveNow, "and the regular setup is still untouched");
// a beta that never confirms it started: MW must fall back to the regular version
await p2.evaluate(() => { localStorage.setItem("mw_channel", "beta"); localStorage.setItem("mw_betaTry", String(Date.now())); localStorage.setItem("mw_betaOk", "0"); });
await p2.goto(LIVE); await p2.waitForTimeout(800);
check(!/\/lab\//.test(p2.url()), "if the beta didn't start last time, MW opens the regular version");
await p2.evaluate(() => openSheet("general"));
check(/Try the beta again/.test(await p2.locator("#sBeta").innerText()), "and offers to try the beta again");
await p2.goto(LIVE + "?stable"); await p2.waitForTimeout(500);
check(await ls("mw_channel") === "stable", "?stable turns the beta off");
check(errs2.length === 0, "no page errors in the beta switch" + (errs2.length ? ": " + errs2.slice(0, 4).join(" | ") : ""));

/* ---------- MW 4: someone who was using the beta lands on the regular MW with the beta's setup ---------- */
console.log("Beta becomes the regular MW");
const ctx3 = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
const p3 = await ctx3.newPage(); await mock(p3);
const errs3 = []; p3.on("pageerror", e => errs3.push(e.message));
const betaCfg = JSON.parse(JSON.stringify(liveCfg)); betaCfg.watch = (betaCfg.watch || []).concat([{sym:"ZZB", levels:[], dayDrop:3, offHigh:10}]);
await p3.addInitScript(([live, beta]) => {
  if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1");
  localStorage.clear(); localStorage.setItem("mw_cfg", JSON.stringify(live)); localStorage.setItem("mw_settings", JSON.stringify({key:"old", tdKey:"old"}));
  localStorage.setItem("mwlab_cfg", JSON.stringify(beta)); localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", tdKey:"test", compact:false}));
  localStorage.setItem("mw_channel", "beta"); localStorage.setItem("mw_betaOk", String(Date.now()));
}, [liveCfg, betaCfg]);
await p3.goto(LIVE + "lab/"); await p3.waitForURL(u => !/\/lab\//.test(String(u))); await p3.waitForTimeout(1500);
const ls3 = k => p3.evaluate(k => localStorage.getItem(k), k);
check(!/\/lab\//.test(p3.url()), "an open beta page goes back to MW once so the setup can move");
check(await ls3("mw_channel") === "stable" && await ls3("mw_v4") === "1", "MW stops opening the beta after the move");
check(JSON.parse(await ls3("mw_cfg")).watch.some(w => w.sym === "ZZB"), "MW now has the beta's setup");
check(JSON.parse(await ls3("mw_settings")).key === "test", "and the beta's keys and settings");
check(JSON.parse(await ls3("mw_pre4_cfg") || "{}").watch !== undefined, "the old regular setup is kept as a backup");
check(await p3.title() === "MW" || /MW/.test(await p3.title()), "the page is called MW");
check(!(await p3.locator("#titlebar .labtag").count()), "no BETA tag in the title bar");
await p3.evaluate(() => openSheet("general"));
check(/Try the beta/.test(await p3.locator("#sBeta").innerText()) && !(await p3.locator("#sChannel").count()), "Settings offers Try the beta, not Switch back");
check(await p3.locator("#bLeave").evaluate(b => getComputedStyle(b).display === "none"), "the regular MW's menu has no Switch back");
await p3.goto(LIVE); await p3.waitForTimeout(800);
check(!/\/lab\//.test(p3.url()), "and MW keeps opening itself after that");
check(errs3.length === 0, "no page errors in the move" + (errs3.length ? ": " + errs3.slice(0, 4).join(" | ") : ""));

/* ---------- 4.4: fast prices from Alpaca (made-up keys and prices), Ctrl+K, keyboard rows, pasted lists ---------- */
console.log("Fast prices and quality of life (4.4)");
{
  const ctx3 = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const p3 = await ctx3.newPage(); await mock(p3);
  const errs3 = []; p3.on("pageerror", e => errs3.push(e.message));
  p3.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs3.push("console: " + m.text()); });
  let t3 = Date.parse("2026-11-05T15:30:00Z"), alpDeny = false, alpTradeAt = null; const alpPx = {}, alpCalls = [];
  await p3.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
    const r = route.request(), u = new URL(r.url()), h = r.headers();
    alpCalls.push({t:t3, id:h["apca-api-key-id"], sec:h["apca-api-secret-key"], feed:u.searchParams.get("feed")});
    if (alpDeny) return route.fulfill({status:403, json:{message:"forbidden"}});
    const day = new Date(t3).toISOString().slice(0, 10), out = {};
    (u.searchParams.get("symbols") || "").split(",").forEach(s => { const c = alpPx[s] ?? +(priceOf(s) * 1.002).toFixed(2), pc = pcOf(s);
      out[s] = {latestTrade:{t:new Date(alpTradeAt || t3 - 1500).toISOString(), p:c, s:100}, dailyBar:{t:day + "T04:00:00Z", o:pc, h:Math.max(pc, c), l:Math.min(pc, c), c, v:1e5}, prevDailyBar:{t:"2026-11-04T04:00:00Z", o:pc, h:pc, l:pc, c:pc, v:1e5}}; });
    return route.fulfill({json:out});
  });
  const alpNews = [];   // 6.2: Alpaca's news (the live tape), kept apart from the price calls counted above
  await p3.route(/https:\/\/data\.alpaca\.markets\/v1beta1\/news.*/, route => { const h = route.request().headers(); alpNews.push({id:h["apca-api-key-id"]});
    route.fulfill({json:{news:[{id:5001, headline:"AAA wins a made-up contract", summary:"Test summary.", url:"https://example.com/alp/1", created_at:new Date(t3 - 120e3).toISOString(), symbols:["AAA"], source:"testwire"},
      {id:5002, headline:"ZZZ names a new CFO", summary:"", url:"https://example.com/alp/2", created_at:new Date(t3 - 600e3).toISOString(), symbols:["ZZZ"], source:"testwire"}]}}); });
  await p3.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", levels:[90, 80], dayDrop:3, near:1.5}, {sym:"BBB", levels:[], dayDrop:3}, {sym:"CCC", levels:[], dayDrop:3}]}));
  });
  await p3.clock.install({time:t3});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t3 += step; simNow = t3; await p3.clock.runFor(step); await p3.waitForTimeout(25); } };
  simNow = t3; Object.keys(px).forEach(k => delete px[k]);   // a clean synthetic market for this part
  await p3.goto(BASE); await adv(20000);
  check(await p3.evaluate(() => quotes.AAA && quotes.AAA.src === "alpaca"), "fast prices: Alpaca's price is used during the session");
  check(alpCalls.length > 0 && alpCalls.every(c => c.id === "test-key-id" && c.sec === "test-secret" && c.feed === "iex"), "the keys go in Alpaca's headers, on the free IEX feed");
  check(alpNews.length >= 1 && alpNews.every(c => c.id === "test-key-id") && await p3.locator('#nw-body .nw.lv .nw-b', {hasText:"ALP"}).count() === 2 && await p3.locator('#nw-body .nw.lv', {hasText:"ZZZ names a new CFO"}).count() === 1, "Alpaca's news (every ticker) streams into the Live tape with its source badge");
  await p3.locator('#nw-body [data-livef="mine"]').click(); await p3.waitForTimeout(100);
  check(await p3.locator('#nw-body .nw.lv').count() === 1 && /AAA wins/.test(await p3.locator('#nw-body .nw.lv').innerText()), "Your tickers keeps only lines about what you hold or watch");
  await p3.locator('#nw-body [data-livef="all"]').click();
  const n0 = alpCalls.length; await adv(30000);
  check(alpCalls.length - n0 >= 4 && alpCalls.length - n0 <= 7, `about one Alpaca call every 5 seconds while open (${alpCalls.length - n0} in 30 s)`);
  alpPx.BBB = +(priceOf("BBB") * 0.99).toFixed(2);
  const flashed = async () => p3.evaluate(px => { const el = document.querySelector('#wl-body [data-row="w:BBB"] [data-fx]'); return !!el && el.textContent.includes(px.toFixed(2)) && el.classList.contains("fx-dn"); }, alpPx.BBB);
  let fl = false, waited = 0; while (!fl && waited < 8000) { await adv(500, 500); waited += 500; fl = await flashed(); }
  check(fl && waited <= 6000, `a new price shows within about 5 seconds and flashes red when it fell (${waited / 1000} s)`);
  check(await p3.locator('#wl-body [data-row="w:AAA"] .bell').innerText().then(t => t.trim() === "3").catch(() => false), "the bell on a row counts its armed alerts (2 price alerts + red day)");
  check(await p3.locator("#mk-body .macro").count() === 1 && /Jobs|CPI|Fed|PPI|GDP/i.test(await p3.locator("#mk-body .macro").innerText()), "the next Fed or inflation date shows under Markets");
  // Ctrl+K: find a ticker and open its row
  await p3.keyboard.press("Control+k"); await adv(300, 100);
  check(await p3.locator("#pal:not(.hide)").count() === 1, "Ctrl+K opens the finder");
  await p3.keyboard.type("bb"); await adv(200, 100);
  check(/^BBB/.test(await p3.locator("#palList .pi.on").innerText()), "typing finds the ticker first");
  if (SHOTS) await p3.screenshot({path:path.join(SHOTS, "7-finder.png")});
  await p3.keyboard.press("Enter"); await adv(1500, 250);
  check(await p3.evaluate(() => document.getElementById("pal").classList.contains("hide") && openRows.has("w:BBB") && document.activeElement && document.activeElement.dataset.row === "w:BBB"), "Enter opens that ticker's row and focuses it");
  await p3.keyboard.press("Control+k"); await p3.keyboard.type("zzzq"); await adv(200, 100);
  check(/Add ZZZQ to the watchlist/.test(await p3.locator("#palList").innerText()), "an unknown ticker offers Add to the watchlist");
  await p3.keyboard.press("Escape"); await adv(200, 100);
  check(await p3.locator("#pal.hide").count() === 1, "Esc closes the finder");
  // keyboard rows
  await p3.evaluate(() => document.querySelector('[data-row="w:AAA"]').focus());
  await p3.keyboard.press("ArrowDown"); await adv(100, 100);
  check(await p3.evaluate(() => document.activeElement.dataset.row === "w:BBB"), "↓ moves to the next row");
  await p3.keyboard.press("Alt+ArrowUp"); await adv(300, 100);
  check(await p3.evaluate(() => cfg.watch[0].sym === "BBB" && document.activeElement.dataset.row === "w:BBB"), "Alt+↑ moves the watchlist row up and keeps the focus");
  await p3.keyboard.press("Delete"); await adv(300, 100);
  check(await p3.evaluate(() => !cfg.watch.some(w => w.sym === "BBB") && document.querySelectorAll("#wl-body .wundo").length === 1), "Delete takes the row off, with Undo");
  await p3.locator("#wl-body [data-wundo]").click(); await adv(500, 100);
  check(await p3.evaluate(() => cfg.watch.some(w => w.sym === "BBB")), "Undo brings it back");
  // pasting a list
  await p3.evaluate(() => openSheet("alerts"));
  await p3.locator("#aBulk").fill("NASDAQ:ABCD, aaa zz9! $EFG"); await adv(200, 100);
  check(/Adds 2:.*ABCD, EFG/.test(await p3.locator("#aBulkRes").innerText()) && /already on it: AAA/.test(await p3.locator("#aBulkRes").innerText()) && /zz9!/.test(await p3.locator("#aBulkRes").innerText()), "a pasted list previews what it adds, what's already there and what it skips");
  await p3.locator("#aBulkAdd").click(); await adv(1500, 250);
  check(await p3.evaluate(() => ["ABCD","EFG"].every(s => cfg.watch.some(w => w.sym === s && w.dayDrop === 3))), "Add puts the new tickers on with the default rules");
  await p3.evaluate(() => closeSheet());
  // colour-blind friendly colors
  const up0 = await p3.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--up").trim());
  await p3.evaluate(() => { settings.cvd = true; applyCvd(); });
  const up1 = await p3.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--up").trim());
  check(up0 !== up1 && /4da3ff|0b62c4/i.test(up1), "the color-blind option turns up blue");
  await p3.evaluate(() => { settings.cvd = false; applyCvd(); });
  // market brief: no holdings unless asked
  const brief = await p3.evaluate(() => [briefText(false), briefText(true)]);
  check(/Watchlist: /.test(brief[0]) && !/Portfolio/.test(brief[0]) && /Portfolio: \$/.test(brief[1]), "the market brief leaves holdings out unless asked");
  await p3.locator("#mkt").click(); await adv(500, 100);
  check(/Fast prices\s*Alpaca IEX/.test(await p3.locator("#statusPop").innerText()), "the status pop-up shows fast prices working");
  await p3.locator("#mkt").click();
  // after hours: the latest trade is the price shown, every 5 seconds while on screen (4.8)
  t3 = Date.parse("2026-11-05T21:40:00Z"); simNow = t3; await p3.clock.fastForward(Date.parse("2026-11-05T21:40:00Z") - (await p3.evaluate(() => Date.now())));
  alpPx.AAA = +(priceOf("AAA") * 1.03).toFixed(2); const n1 = alpCalls.length; await adv(46000);
  check(alpCalls.length - n1 >= 7 && alpCalls.length - n1 <= 11, `after hours, about one call every 5 seconds (${alpCalls.length - n1} in 46 s)`);
  check(/AH .*\+/.test(await p3.locator('#wl-body [data-row="w:AAA"] .chip.ext').innerText().catch(() => "")), "an after-hours price shows on the row as AH");
  const rowPx = async () => p3.locator('#wl-body [data-row="w:AAA"] [data-fx="AAA"]').first().innerText().catch(() => "");
  check((await rowPx()).includes(alpPx.AAA.toFixed(2)), `the row's price is the after-hours trade (${await rowPx()})`);
  check((await p3.locator('#mk-body [data-tile="AAA"] em, #pf-body [data-fx="AAA"]').allInnerTexts()).some(t => t.includes(alpPx.AAA.toFixed(2))), "the portfolio row shows the after-hours price too");
  if (SHOTS) await p3.screenshot({path:path.join(SHOTS, "6-after-hours.png"), fullPage:true});
  check(/After hours/.test(await p3.locator("#pf-body .hero small.ah").innerText().catch(() => "")), "the portfolio total shows its after-hours move");
  // the weekend: Friday's last after-hours trade stays the price; Monday's pre-market takes over at 4 AM
  const friAH = Date.parse("2026-11-07T00:59:00Z");   // Friday 7:59 PM New York
  alpTradeAt = friAH; alpPx.AAA = +(priceOf("AAA") * 1.007).toFixed(2);
  await p3.evaluate(() => { Object.keys(quotes).forEach(s => { quotes[s].t = Math.floor(Date.parse("2026-11-06T21:00:00Z") / 1000); }); extq = {}; });
  const nW = alpCalls.length;
  t3 = Date.parse("2026-11-08T19:10:00Z"); simNow = t3; await p3.clock.fastForward(t3 - (await p3.evaluate(() => Date.now())));
  await adv(75000, 2500);
  check(alpCalls.length - nW >= 1 && alpCalls.length - nW <= 2, `on Sunday, one check (not every 5 seconds) brings Friday's last trade (${alpCalls.length - nW} in 75 s)`);
  check((await rowPx()).includes(alpPx.AAA.toFixed(2)) && /AH/.test(await p3.locator('#wl-body [data-row="w:AAA"] .chip.ext').innerText().catch(() => "")), `on Sunday the row shows Friday's after-hours price, marked AH (${await rowPx()})`);
  check(/Fri/.test(await p3.locator('#wl-body [data-row="w:AAA"] .chip.ext').getAttribute("title").catch(() => "")), "its tooltip says it's Friday's trade");
  await p3.reload(); await adv(8000, 500);
  check((await rowPx()).includes(alpPx.AAA.toFixed(2)), "and still after MW restarts");
  t3 = Date.parse("2026-11-09T09:00:30Z"); simNow = t3; await p3.clock.fastForward(t3 - (await p3.evaluate(() => Date.now())));
  alpTradeAt = Date.parse("2026-11-09T09:00:20Z"); alpPx.AAA = +(priceOf("AAA") * 1.012).toFixed(2); const nP = alpCalls.length; await adv(20000);
  check(alpCalls.length - nP >= 3 && /Pre/.test(await p3.locator('#wl-body [data-row="w:AAA"] .chip.ext').innerText().catch(() => "")) && (await rowPx()).includes(alpPx.AAA.toFixed(2)), `at 4 AM Monday the pre-market price takes over, every 5 seconds (${await rowPx()}, ${alpCalls.length - nP} calls in 20 s)`);
  if (SHOTS) await p3.screenshot({path:path.join(SHOTS, "6b-pre-market.png"), fullPage:true});
  alpTradeAt = null;
  // rejected keys: pause, say so, no errors
  alpDeny = true; await p3.evaluate(() => { alpSt.pauseUntil = 0; }); await adv(20000);
  check(await p3.evaluate(() => /didn't accept/.test(alpSt.err) && alpSt.pauseUntil > Date.now() + 5*60e3), "rejected Alpaca keys pause fast prices and say why");
  check(errs3.length === 0, "no page errors with fast prices" + (errs3.length ? ":\n    " + errs3.slice(0, 6).join("\n    ") : ""));
  await ctx3.close();
}

/* ---------- 4.5: earnings panel, chart window, price alert repeat and expiry (made-up tickers, dates and numbers) ---------- */
console.log("Earnings, charts and alert repeat (4.5)");
{
  const ctx4 = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const p4 = await ctx4.newPage(); await mock(p4);
  const errs4 = []; p4.on("pageerror", e => errs4.push(e.message));
  p4.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs4.push("console: " + m.text()); });
  let t4 = Date.parse("2026-11-05T15:30:00Z");
  await p4.route(/https:\/\/finnhub\.io\/api\/v1\/(calendar\/earnings|stock\/earnings).*/, route => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith("calendar/earnings")) return route.fulfill({json:{earningsCalendar:[{symbol:"AAA", date:"2026-11-10", hour:"amc", epsEstimate:1.23, revenueEstimate:4.5e9}, {symbol:"BBB", date:"2026-11-12", hour:"bmo", epsEstimate:0.5, revenueEstimate:9e8}]}});
    return route.fulfill({json:[{period:"2026-09-30", actual:1.3, estimate:1.2, surprisePercent:8.3}, {period:"2026-06-30", actual:1.1, estimate:1.15, surprisePercent:-4.3}, {period:"2026-03-31", actual:1, estimate:0.9, surprisePercent:11.1}, {period:"2025-12-31", actual:0.9, estimate:0.85, surprisePercent:5.9}]});
  });
  await p4.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", tdKey:"test", refresh:60})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[], fixed:[], watch:[{sym:"AAA", levels:[], dayDrop:30, near:0}, {sym:"BBB", levels:[], dayDrop:30, near:0}, {sym:"CCC", levels:[], dayDrop:30, near:0}]}));
  });
  await p4.clock.install({time:t4});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t4 += step; simNow = t4; await p4.clock.runFor(step); await p4.waitForTimeout(25); } };
  simNow = t4; Object.keys(px).forEach(k => delete px[k]);
  await p4.goto(BASE); await adv(30000); await adv(150000, 5000);
  const er = await p4.locator("#mk-body .erp").innerText().catch(() => "");
  check(/AAA/.test(er) && /Tue 11\/10 · after the close/.test(er) && /EPS est \$1\.23/.test(er) && /beat by 8\.3%/.test(er), "the earnings panel lists the report with its estimates and last surprise");
  check(/±\d/.test(await p4.locator('#mk-body .erw:has-text("AAA") .mv').innerText().catch(() => "")), "and the typical report-day move from price history");
  // open rows: one at a time, tabs, a Close button and Esc
  await p4.locator('#wl-body [data-row="w:BBB"]').click(); await adv(500, 250);
  await p4.locator('#wl-body [data-row="w:CCC"] .s').click(); await adv(500, 250);
  check(await p4.evaluate(() => [...openRows].filter(k => k.startsWith("w:")).join() === "w:CCC" && document.querySelectorAll("#wl-body .wdet").length === 1), "opening a row closes the one that was open");
  await p4.locator('#wl-body [data-wtab="trend"]').click(); await adv(300, 100);
  check(/50-day average/.test(await p4.locator("#wl-body .wpane").innerText()) && await p4.evaluate(() => settings.wdTab === "trend"), "detail tabs switch, and the choice sticks");
  if (SHOTS) await p4.screenshot({path:path.join(SHOTS, "10-row-open.png")});
  await p4.locator('#wl-body [data-wclose="CCC"]').click(); await adv(300, 100);
  check(await p4.evaluate(() => !openRows.has("w:CCC") && document.activeElement && document.activeElement.dataset.row === "w:CCC"), "Close shuts the details and keeps your place");
  await p4.keyboard.press("Enter"); await adv(300, 100); await p4.keyboard.press("Escape"); await adv(300, 100);
  check(await p4.evaluate(() => !openRows.has("w:CCC")), "Esc closes an open row");
  await p4.evaluate(() => { settings.wdTab = "today"; });
  // chart window from a row's details
  await p4.locator('#wl-body [data-row="w:AAA"]').click(); await adv(1000, 250);
  await p4.locator('#wl-body [data-chart="AAA"]').click(); await adv(3000, 250);
  check(await p4.locator("#chart:not(.hide) #chBox canvas").count() > 0, "Chart opens a candle chart");
  check(await p4.evaluate(() => chSeries && chSeries.data().length >= 120 && chSeries.data().length <= 128), "6M shows about six months of daily candles");
  check(await p4.locator("#chLeg [data-ov=ma50].on").count() === 1 && /50-day avg/.test(await p4.locator("#chLeg").innerText()), "the legend lists the overlays");
  if (SHOTS) await p4.screenshot({path:path.join(SHOTS, "8-chart.png")});
  await p4.locator('#chRange [data-r="1Y"]').click(); await adv(500, 250);
  check(await p4.evaluate(() => chSeries.data().length >= 240), "1Y shows a year of candles");
  await p4.locator('#chRange [data-r="1D"]').click(); await adv(2000, 250);
  check(/5-minute|Loading|Couldn't/.test(await p4.locator("#chNote").innerText()), "1D asks for today's 5-minute bars");
  await p4.evaluate(() => setChartRange("6M"));
  await p4.keyboard.press("Escape"); await adv(300, 100);
  check(await p4.locator("#chart.hide").count() === 1, "Esc closes the chart");
  // price alert: once, then remove
  const pcA = pcOf("AAA");
  await p4.evaluate(L => { const w = cfg.watch.find(x => x.sym === "AAA"); w.levels = [L]; w.lvRepeat = "once"; saveCfg(); }, Math.round(pcA * 0.95));
  px.AAA = +(pcA * 0.94).toFixed(2);
  // the next refresh brings the price through the alert; on a slow runner it can take a few more refresh rounds
  const onceDone = () => p4.evaluate(() => /AAA \$[\d.,]+, reached/.test(firedToday().log.map(l => l.msg).join("|")) && cfg.watch.find(x => x.sym === "AAA").levels.length === 0);
  for (let t = 0; t < 180000 && !(t >= 75000 && await onceDone()); t += 5000) await adv(5000, 5000);
  check(await p4.evaluate(() => /AAA \$[\d.,]+, reached/.test(firedToday().log.map(l => l.msg).join("|")) && cfg.watch.find(x => x.sym === "AAA").levels.length === 0), "a once-only price alert fires, then comes off the list");
  // expired price alerts stay quiet and say so
  await p4.evaluate(L => { const w = cfg.watch.find(x => x.sym === "BBB"); w.levels = [L]; w.lvUntil = "2026-11-04"; saveCfg(); renderAll(); }, Math.round(pcOf("BBB") * 1.05));
  await adv(65000, 5000);
  check(await p4.evaluate(() => !/BBB reached/.test(firedToday().log.map(l => l.msg).join("|"))) && /alerts ended/.test(await p4.locator('#wl-body [data-row="w:BBB"]').innerText()), "price alerts past their end date stay quiet and the row says so");
  // the Settings rule card has the repeat and end-date fields
  await p4.evaluate(() => openSheet("alerts"));
  check(await p4.locator('#aList [data-s="lvRepeat"]').count() === 3 && await p4.locator('#aList [data-s="lvUntil"]').count() === 3, "Settings → Watchlist has repeat and end-date fields");
  await p4.locator('#aList .rule[data-i="2"] [data-s="lvRepeat"]').selectOption("cross"); await adv(300, 100);
  check(await p4.evaluate(() => cfg.watch[2].lvRepeat === "cross"), "choosing every cross saves it");
  await p4.evaluate(() => closeSheet());
  check(errs4.length === 0, "no page errors in 4.5 features" + (errs4.length ? ":\n    " + errs4.slice(0, 6).join("\n    ") : ""));
  await ctx4.close();
}

/* ---------- 4.7: Monitor layout, watchlist sections and sort, headlines (made-up tickers and headlines) ---------- */
console.log("Monitor layout, sections, headlines (4.7)");
{
  const ctx5 = await browser.newContext({viewport:{width:1400, height:900}, timezoneId:"America/Chicago"});
  const p5 = await ctx5.newPage(); await mock(p5);
  const errs5 = []; p5.on("pageerror", e => errs5.push(e.message));
  let t5 = Date.parse("2026-11-05T15:30:00Z");
  await p5.route(/https:\/\/finnhub\.io\/api\/v1\/company-news.*/, route => { const sym = new URL(route.request().url()).searchParams.get("symbol");
    return route.fulfill({json:[{headline:`${sym} test headline one`, source:"Testwire", url:`https://example.com/${sym}/1`, datetime:Math.floor(t5 / 1000) - 600}, {headline:`${sym} test headline two`, source:"Testwire", url:`https://example.com/${sym}/2`, datetime:Math.floor(t5 / 1000) - 7200}]}); });
  await p5.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", refresh:60})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:1, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", grp:"Alpha"}, {sym:"BBB"}, {sym:"CCC", grp:"Alpha"}, {sym:"DDD"}]}));
  });
  await p5.clock.install({time:t5});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t5 += step; simNow = t5; await p5.clock.runFor(step); await p5.waitForTimeout(25); } };
  simNow = t5; Object.keys(px).forEach(k => delete px[k]); px.BBB = +(pcOf("BBB") * 0.95).toFixed(2); px.DDD = +(pcOf("DDD") * 0.98).toFixed(2);
  await p5.goto(BASE); await adv(30000); await adv(60000, 5000);
  check(await p5.evaluate(() => { const L = [...document.querySelectorAll("#cols .sec:not(.hide)")].map(s => Math.round(s.getBoundingClientRect().left)); return document.body.classList.contains("wide") && new Set(L).size >= 2; }), "a wide window lays the sections out side by side");
  check(JSON.stringify(await p5.locator("#wl-body .wgrp").allInnerTexts().then(a => a.map(t => t.replace(/\s+/g, " ").trim()))) === JSON.stringify(["ALPHA 2", "OTHER 2"]) || JSON.stringify(await p5.locator("#wl-body .wgrp").allInnerTexts()).includes("Alpha"), "watchlist sections group the tickers");
  check(JSON.stringify(await p5.locator("#wl-body .wrow .tk").allInnerTexts()) === JSON.stringify(["AAA","CCC","BBB","DDD"]), "rows sit under their section, in your order");
  await p5.locator('#wl-body [data-wsort="day"]').click(); await adv(300, 100);
  check(JSON.stringify(await p5.locator("#wl-body .wrow .tk").allInnerTexts()) === JSON.stringify(["AAA","CCC","BBB","DDD"].length ? await p5.evaluate(() => { const by = s => quotes[s].dp; const a = ["AAA","CCC"].sort((x, y) => by(x) - by(y)), b = ["BBB","DDD"].sort((x, y) => by(x) - by(y)); return [...a, ...b]; }) : []), "Biggest drop sorts within each section");
  check(await p5.evaluate(() => cfg.watch.map(w => w.sym).join() === "AAA,BBB,CCC,DDD"), "the sort doesn't change your saved order");
  await p5.locator('#wl-body [data-wsort="mine"]').click();
  for (let i = 0; i < 24 && !(await p5.evaluate(() => newsItems().length)); i++) await adv(5000, 1000);   // headlines are low-priority calls
  await p5.locator('#nw-body [data-nwtab="all"]').click().catch(() => {}); await adv(300, 100);
  check(/8 new/.test(await p5.locator("#nw-sum .nw-new").innerText().catch(() => "")) && /test headline one/.test(await p5.locator("#nw-body").innerText()), "the News section shows the newest headlines with an N new count");
  check(await p5.locator("#nw-body .nw").count() === 3 && /Show all 8 headlines/.test(await p5.locator("#nw-body .nw-foot").innerText()), "three headlines to start, with a button for the rest");
  if (SHOTS) await p5.screenshot({path:path.join(SHOTS, "9-monitor.png")});
  await p5.setViewportSize({width:420, height:900}); await adv(1000, 250);
  check(await p5.evaluate(() => !document.body.classList.contains("wide") && !document.getElementById("cols")), "a narrow window goes back to one column");
  check(errs5.length === 0, "no page errors in the Monitor layout" + (errs5.length ? ": " + errs5.slice(0, 4).join(" | ") : ""));
  await ctx5.close();
}

/* ---------- 5.0: dollars per holding, mutual funds, the News section (made-up tickers, funds and headlines) ---------- */
console.log("Dollars, mutual funds, News (5.0)");
{
  const ctx6 = await browser.newContext({viewport:{width:440, height:900}, timezoneId:"America/Chicago"});
  const p6 = await ctx6.newPage(); await mock(p6);
  const errs6 = []; p6.on("pageerror", e => errs6.push(e.message)); p6.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs6.push(m.text()); });
  let t6 = Date.parse("2026-11-09T17:05:00Z");   // 12:05 New York time, a Monday
  // two made-up funds: FNDAX moves 0.9x with SPY, FNDBX 1.1x with QQQ. Their prices post a day late, like the free feed.
  const FUNDS = {FNDAX:{like:"SPY", b:0.9, px:20}, FNDBX:{like:"QQQ", b:1.1, px:10}};
  let navDay = "2026-11-06"; const navAsk = {};
  const fundBars = (sym, today) => { const F = FUNDS[sym], pb = dailyBars(F.like, today); let seed = hash(sym), c = F.px; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
    return pb.map((b, i) => { const row = {datetime:b.datetime, open:c.toFixed(4), high:c.toFixed(4), low:c.toFixed(4), close:c.toFixed(4)}; const nx = pb[i + 1]; if (nx) c = c / (1 + F.b * (+b.close / +nx.close - 1) + rnd() * 0.002); return row; }); };
  await p6.route(/https:\/\/api\.twelvedata\.com\/.*/, route => {
    const u = new URL(route.request().url()), sym = u.searchParams.get("symbol"), F = FUNDS[sym];
    if (!F) return route.fallback();
    if (u.pathname === "/time_series") return route.fulfill({json: {values: fundBars(sym, E.etDateOf(simNow))}});
    navAsk[sym] = (navAsk[sym] || 0) + 1;
    const fri = fundBars(sym, "2026-11-09"), late = navDay === "2026-11-09", c = late ? +(F.px * 1.015).toFixed(4) : F.px, pc = late ? F.px : +fri[1].close;
    return route.fulfill({json: {symbol:sym, close:String(c), previous_close:String(pc), datetime:navDay}});
  });
  await p6.route(/https:\/\/finnhub\.io\/api\/v1\/(company-news|news|quote).*/, route => { const u = new URL(route.request().url()), sym = u.searchParams.get("symbol"), now = Math.floor(t6 / 1000);
    if (u.pathname.endsWith("/quote")) return FUNDS[sym] ? (quoteCalls[sym] = (quoteCalls[sym] || 0) + 1, route.fulfill({json:{c:0, d:null, dp:null, h:0, l:0, o:0, pc:0, t:0}})) : route.fallback();
    if (u.pathname.endsWith("/news")) return route.fulfill({json:[{id:900, headline:"Market test headline", summary:"Market summary text.", source:"Testwire", url:"https://example.com/m/1", datetime:now - 300}]});
    return route.fulfill({json:[{id:hash(sym) % 1000, headline:`${sym} test headline one`, summary:`${sym} summary text.`, source:"Testwire", url:`https://example.com/${sym}/1`, datetime:now - 600 - hash(sym) % 600},
      {id:777, headline:"A story about both tickers", summary:"", source:"Testwire", url:"https://example.com/both", datetime:now - 3600},
      {id:hash(sym) % 1000 + 1000, headline:`${sym} older headline`, summary:"", source:"Testwire", url:`https://example.com/${sym}/2`, datetime:now - 30 * 3600}]}); });
  await p6.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", tdKey:"test", refresh:60})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}, {sym:"BBB", shares:4, acct:"Taxable"}, {sym:"CCC", shares:2, acct:"Roth"}, {sym:"FNDBX", shares:50, avg:9, acct:"Roth"}],
      fixed:[{name:"Test fund", sym:"FNDAX", shares:100}, {name:"Cash", value:500}], watch:[{sym:"AAA"}, {sym:"DDD"}]}));
  });
  await p6.clock.install({time:t6});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t6 += step; simNow = t6; await p6.clock.runFor(step); await p6.waitForTimeout(25); } };
  simNow = t6; Object.keys(px).forEach(k => delete px[k]);
  px.AAA = +(pcOf("AAA") * 1.03).toFixed(2); px.BBB = +(pcOf("BBB") * 0.98).toFixed(2); px.CCC = +(pcOf("CCC") * 1.01).toFixed(2); px.SPY = +(pcOf("SPY") * 1.02).toFixed(2); px.QQQ = +(pcOf("QQQ") * 1.03).toFixed(2);
  await p6.goto(BASE); await adv(30000); await adv(9 * 60e3, 5000);   // price history loads at 8 a minute
  // dollars
  const aUsd = (px.AAA - pcOf("AAA")) * 10;
  const rowUsd = await p6.locator('[data-row="h:AAA:Taxable"] .v small').innerText();
  check(rowUsd === "+$" + (Math.abs(aUsd) < 100 ? aUsd.toFixed(2) : Math.round(aUsd).toLocaleString("en-US")), "a holding shows the day's change on the position in dollars, under its value (" + rowUsd + ")");
  check(/^−\$/.test(await p6.locator('[data-row="h:BBB:Taxable"] .v small').innerText()) && await p6.locator('[data-row="h:BBB:Taxable"] .v small.down').count() === 1, "a falling holding shows its dollars in the red");
  check(/\$/.test(await p6.locator('.grp-h[data-grp="Taxable"] .cbox i').innerText()), "account headers show the day in dollars too");
  check(await p6.locator('#pf-body .flow-l [data-jump="h:AAA:Taxable"]').count() === 1 && await p6.locator('#pf-body .flow-l [data-jump="h:BBB:Taxable"]').count() === 1 && /gains\s*\+\$/.test(await p6.locator("#pf-body .flow-h").innerText()) && /losses\s*−\$/.test(await p6.locator("#pf-body .flow-h").innerText()), "the day's-dollars bar names the biggest dollar gain and loss, with the totals");
  await p6.locator('#sortSeg [data-sort="usd"]').click(); await adv(300, 100);
  check(JSON.stringify(await p6.locator('.grp-h[data-grp="Taxable"] + .grp-rows .hrow .tk').allInnerTexts()) === JSON.stringify(["AAA", "BBB"]), "Today $ sorts by dollars");
  await p6.locator('#sortSeg [data-sort="value"]').click();
  // mutual funds between official prices
  const fit = await p6.evaluate(() => fundFit);
  check(fit.FNDAX && fit.FNDAX.sym === "SPY" && Math.abs(fit.FNDAX.beta - 0.9) < 0.08 && fit.FNDBX && fit.FNDBX.sym === "QQQ", "each fund is matched to the ETF it moves with (" + JSON.stringify(fit.FNDAX) + ")");
  const fA = '[data-row="f:FNDAX:"]', fB = '[data-row="f:FNDBX:Roth"]';
  const pill = async sel => (await p6.locator(sel + " .ps .dchg").evaluate(e => [...e.children].map(c => c.textContent).join(" ")).catch(() => ""));
  check(await p6.locator(fA + " .dchg.est").count() === 1 && /^\+\$0\.3\d \+1\.[6-9]\d%$/.test(await pill(fA)) && /^est\. \+\$3\d\.\d\d$/.test(await p6.locator(fA + " .v small.est").innerText()), "a fund without today's price shows an estimate in a dashed box, per share and on the position (" + await pill(fA) + ")");
  check(/est\. since\s*Fri 11\/6/.test(await p6.locator(fA + " .navd").innerText()), "the row says the estimate runs from Friday's price");
  check(/as of 11\/6/.test(await p6.locator('.grp-h[data-grp="__funds"]').innerText()) && await p6.locator('.grp-h[data-grp="__funds"] .cbox.est').count() === 1, "the Mutual funds header says which day the prices are from");
  check(await p6.evaluate(() => { const P = portfolioCalc(), stocks = P.rows.filter(r => !r.fund).reduce((a, r) => a + r.dayUsd, 0); return P.est && P.est.n === 2 && Math.abs(P.dayUsd - stocks) < 0.005; }) && /Funds est\./.test(await p6.locator("#pf-body .hero .chg").innerText()), "estimates are shown apart and never added to the day's total");
  check(await p6.locator(fB).count() === 1 && /\$500/.test(await p6.locator(fB + " .v").innerText()) && (quoteCalls.FNDBX || 0) <= 2, "a fund typed into Holdings is priced as a fund, not asked for a live quote every refresh (" + (quoteCalls.FNDBX || 0) + " asks)");
  await p6.locator(fA + " .s").click(); await adv(500, 100);
  const fdet = await p6.locator(fA + " .wdet").innerText();
  check(/Price \(NAV\)\s*\$20\.00/.test(fdet) && /Priced\s*Fri 11\/6/.test(fdet) && /Moves most like\s*SPY/.test(fdet) && /Est\. since then/.test(fdet), "a fund's details give its price, the day it is from, the estimate and the ETF it follows");
  const asks = navAsk.FNDAX; await p6.locator(fA + " [data-navref]").click(); await adv(3000, 500);
  check(navAsk.FNDAX === asks + 1, "Check price asks for the fund's price right away");
  await p6.locator(fA + " [data-rclose]").click(); await adv(300, 100);
  check(await p6.locator(fA + " .wdet").count() === 0, "Close shuts a fund's details");
  await p6.evaluate(() => { settings.fundEst = false; saveSettings(); renderAll(); });
  check(await p6.locator("#pf-body .dchg.est").count() === 0 && await p6.locator(fA + " .dchg.old").count() === 1, "with estimates off, the last official change shows faded with its day");
  await p6.evaluate(() => { settings.fundEst = true; saveSettings(); renderAll(); });
  if (SHOTS) await p6.screenshot({path:path.join(SHOTS, "10-funds-estimate.png"), fullPage:true});
  // news
  for (let i = 0; i < 12 && (await p6.evaluate(() => newsItems().length)) < 8; i++) await adv(5000, 1000);
  const nws = await p6.evaluate(() => newsItems().map(n => ({h:n.h, syms:n.syms})));
  check(nws.filter(n => n.h === "A story about both tickers").length === 1 && nws.find(n => n.h === "A story about both tickers").syms.length >= 2, "the same story on several tickers is one headline");
  check(JSON.stringify(await p6.locator("#nw-body [data-nwtab]").evaluateAll(els => els.map(e => e.dataset.nwtab))) === JSON.stringify(["live", "all", "mine", "watch", "market"]), "News has tabs for Live, All, Holdings, Watchlist and Market");
  check(await p6.locator('#nw-body [data-nwtab="live"].on').count() === 1 && await p6.locator("#nw-body .nw-list.live .nw.lv").count() >= 3 && await p6.locator("#nw-body .callout.nw-up").count() === 1, "News opens on the Live tape; in a browser it says wires and SEC need the desktop app");
  await p6.locator('#nw-body [data-nwtab="all"]').click(); await adv(300, 100);
  check(await p6.locator("#nw-body .nw").count() === 3 && /Market test headline/.test(await p6.locator("#nw-body .nw").first().innerText()), "the newest three headlines show first, market news included");
  await p6.locator('#nw-body [data-nw="more"]').click(); await adv(300, 100);
  const allN = await p6.locator("#nw-body .nw").count();
  check(allN === nws.length && await p6.locator("#nw-body .nw-day").count() >= 2, "Show all lists every headline under day headings (" + allN + ")");
  const newBefore = await p6.locator("#nw-body .nw.new").count();
  const row = p6.locator("#nw-body .nw", {hasText:"AAA test headline one"});
  await row.locator(".nw-h").click(); await adv(300, 100);
  check(/AAA summary text\./.test(await p6.locator("#nw-body .nw.open .nw-x").innerText()) && await p6.locator('#nw-body .nw.open .nw-x a[href="https://example.com/AAA/1"]').count() === 1, "clicking a headline opens its summary with a link to the article");
  check(await p6.locator("#nw-body .nw.new").count() === newBefore - 1 && newBefore > 0, "an opened headline is no longer new");
  check(await p6.locator('#nw-body .nw.open .nw-go[target="_blank"][rel="noopener"]').count() === 1, "the article link opens in the browser");
  await p6.keyboard.press("Escape"); await adv(300, 100);
  check(await p6.locator("#nw-body .nw.open").count() === 0, "Esc closes the summary");
  await p6.locator('#nw-body .nw-chips [data-nwsym="AAA"]').click(); await adv(300, 100);
  check(await p6.locator("#nw-body .nw").evaluateAll(els => els.length >= 2 && els.every(e => [...e.querySelectorAll(".nw-tk")].some(t => t.textContent.startsWith("AAA")))), "a ticker chip filters the list to that ticker");
  await p6.locator('#nw-body .nw-foot [data-nwsym]').click(); await adv(300, 100);
  await p6.locator('#nw-body [data-nwtab="market"]').click(); await adv(300, 100);
  check(await p6.locator("#nw-body .nw").count() === 1 && /Market/.test(await p6.locator("#nw-body .nw .nw-tk").innerText()), "the Market tab shows only general market news");
  await p6.locator('#nw-body [data-nwtab="all"]').click(); await adv(300, 100);
  await p6.locator('#nw-body [data-nw="read"]').click(); await adv(300, 100);
  check(await p6.locator("#nw-body .nw.new").count() === 0 && await p6.locator("#nw-sum .nw-new").count() === 0 && await p6.locator('#nw-body [data-nw="read"]').isDisabled(), "✓ Read marks everything read");
  await p6.locator('[data-toggle="news"]').click(); await adv(300, 100);
  check(/Market test headline/.test(await p6.locator("#nw-sum .nw-latest").innerText()), "collapsed, the News header shows the newest headline");
  await p6.locator("#wl-sec .sec-h").focus(); await p6.keyboard.press("n"); await adv(500, 100);
  check(await p6.evaluate(() => !document.getElementById("nw-sec").classList.contains("collapsed") && !!document.activeElement.closest("#nw-sec .nw")), "N opens News and puts the keyboard on the first headline");
  await p6.locator('[data-row="h:AAA:Taxable"] .s').click(); await adv(1000, 250);
  await p6.locator('[data-row="h:AAA:Taxable"] [data-htab="news"]').click(); await adv(1500, 250);
  check(await p6.locator('[data-row="h:AAA:Taxable"] .news a').count() >= 2 && await p6.locator('[data-row="h:AAA:Taxable"] .news [data-nwjump="AAA"]').count() === 1, "an open holding's News tab lists its own headlines with a link to all of them");
  await p6.locator('[data-row="h:AAA:Taxable"] [data-htab="position"]').click(); await adv(300, 100);
  await p6.locator('[data-row="h:AAA:Taxable"] .s').click(); await adv(300, 100);
  if (SHOTS) await p6.screenshot({path:path.join(SHOTS, "11-news.png"), fullPage:true});
  // the next morning: Monday's prices have been posted
  navDay = "2026-11-09"; await p6.clock.fastForward(20 * 3600e3); t6 += 20 * 3600e3; simNow = t6;   // 8:05 New York time, Tuesday
  for (let i = 0; i < 40 && (await p6.evaluate(() => (navs.FNDAX || {}).date)) !== "2026-11-09"; i++) await adv(60000, 5000);
  await adv(5000, 1000);
  check(await p6.locator(fA + " .dchg.est").count() === 0 && await p6.locator(fA + " .dchg.old").count() === 0 && await pill(fA) === "+$0.30 +1.50%" && await p6.locator(fA + " .v small").innerText() === "+$30.00", "once the official price is posted it replaces the estimate (" + await pill(fA) + ", " + await p6.locator(fA + " .v small").innerText() + " on the position)");
  check(/priced Mon 11\/9/.test(await p6.locator('.grp-h[data-grp="__funds"]').innerText()), "the header says the funds are priced for Monday");
  check(await p6.evaluate(() => { const P = portfolioCalc(), stocks = P.rows.filter(r => !r.fund).reduce((a, r) => a + r.dayUsd, 0); return !P.est && Math.abs(P.dayUsd - (stocks + 30 + 50 * 10 * 0.015)) < 0.01; }), "official fund changes count in the day's total");
  check(/Gain/.test(await p6.evaluate(() => { openRows.add("f:FNDBX:Roth"); renderPortfolio(); return document.querySelector('[data-row="f:FNDBX:Roth"] .wdet').innerText; })), "a fund in Holdings shows its gain against your cost");
  if (SHOTS) await p6.screenshot({path:path.join(SHOTS, "12-funds-official.png"), fullPage:true});
  check(errs6.length === 0, "no page errors in the 5.0 checks" + (errs6.length ? ": " + [...new Set(errs6)].slice(0, 4).join(" | ") : ""));
  await ctx6.close();
}

/* ---------- 6.0: dollars for one share next to every day's percent, hide amounts, shared tabs, tile details, sticky headers (made-up tickers) ---------- */
console.log("Per-share dollars and the 6.0 screen (6.0)");
{
  const ctx7 = await browser.newContext({viewport:{width:400, height:760}, timezoneId:"America/Chicago"});   // the desktop app's default window
  const p7 = await ctx7.newPage(); await mock(p7);
  const errs7 = []; p7.on("pageerror", e => errs7.push(e.message)); p7.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs7.push(m.text()); });
  let t7 = Date.parse("2026-11-09T17:05:00Z");   // 12:05 New York time, a Monday
  await p7.addInitScript(() => {
    if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    // a setup saved by 5.0: it has never seen a "what's new" card, so the 6.0 one is due
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", tdKey:"test", refresh:60}));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, avg:100, acct:"Taxable"}, {sym:"BBB", shares:4, acct:"Taxable"}, {sym:"CCC", shares:2, acct:"Roth"}],
      fixed:[{name:"Cash", value:500}], watch:[{sym:"AAA", levels:[], dayDrop:3, near:0}, {sym:"DDD", levels:[], dayDrop:30, near:0}]}));
  });
  await p7.clock.install({time:t7});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t7 += step; simNow = t7; await p7.clock.runFor(step); await p7.waitForTimeout(25); } };
  simNow = t7; Object.keys(px).forEach(k => delete px[k]);
  px.AAA = +(pcOf("AAA") * 1.03).toFixed(2); px.BBB = +(pcOf("BBB") * 0.98).toFixed(2); px.CCC = +(pcOf("CCC") * 1.01).toFixed(2);
  px.SPY = +(pcOf("SPY") * 1.02).toFixed(2); px.QQQ = +(pcOf("QQQ") * 0.99).toFixed(2); px.XLK = +(pcOf("XLK") * 1.012).toFixed(2);
  // how MW writes a change: "+$4.50" and "+3.00%", with a real minus sign
  const sgn = v => v >= 0 ? "+" : "−", usd = v => sgn(v) + "$" + Math.abs(v).toFixed(2), pctS = (v, d = 2) => sgn(v) + Math.abs(v).toFixed(d) + "%";
  const dOf = s => px[s] - pcOf(s), pOf = s => (px[s] / pcOf(s) - 1) * 100, pair = s => usd(dOf(s)) + " " + pctS(pOf(s));
  const pill = async sel => (await p7.locator(sel + " .dchg").first().evaluate(e => [...e.children].map(c => c.textContent).join(" ")).catch(() => ""));
  const hA = '[data-row="h:AAA:Taxable"]', hB = '[data-row="h:BBB:Taxable"]';
  await p7.goto(BASE); await adv(30000);
  check(await p7.evaluate(() => !document.documentElement.classList.contains("phone")), "desktop app window (400 x 760): no phone class");
  // what's new: once, after the update
  const wn = await p7.locator("#whatsnew").innerText();
  check(await p7.locator("#whatsnew.show").count() === 1 && /New in MW Beta 7\.0/.test(wn) && /iPhone/.test(wn), "after the update, one card says what is new in 7.0");
  await p7.locator('#whatsnew .btn[data-wn="ok"]').click(); await adv(300, 100);
  check(await p7.locator("#whatsnew.show").count() === 0 && await p7.evaluate(() => { renderWhatsNew(); return JSON.parse(localStorage.getItem("mwlab_seenVer")) === "7.0.0" && !document.getElementById("whatsnew").classList.contains("show"); }), "Got it puts the card away for good");
  await adv(9 * 60e3, 5000);   // price history loads at 8 a minute
  // dollars for one share, next to the percent
  check(await pill(hA + " .ps") === pair("AAA") && await p7.locator(hA + " .ps .dchg.up").count() === 1, "a holding shows the day's change for one share in dollars, then in percent (" + await pill(hA + " .ps") + ")");
  const posA = await p7.locator(hA + " .v small").innerText();
  check(posA === usd(dOf("AAA") * 10), "and the change on the position is that figure times the shares (" + usd(dOf("AAA")) + " × 10 = " + posA + ")");
  check(await pill(hB + " .ps") === pair("BBB") && await p7.locator(hB + " .ps .dchg.down").count() === 1, "a falling holding shows a minus and a red box (" + await pill(hB + " .ps") + ")");
  check(await pill('[data-row="w:AAA"] .c') === pair("AAA"), "a watchlist row shows the same pair");
  check(await p7.locator('[data-row="w:DDD"] .c .dchg.flat').count() === 1 && await pill('[data-row="w:DDD"] .c') === "$0.00 0.00%", "a price that hasn't moved gets a grey box, not a green one, and no plus sign (" + await pill('[data-row="w:DDD"] .c') + ")");
  check(await p7.locator('#mk-body .idx .c[data-tile="SPY"] u').innerText() === usd(dOf("SPY")), "an index cell shows the dollars for one share under its percent (" + usd(dOf("SPY")) + ")");
  check(await p7.locator('#mk-body .tile[data-tile="XLK"] .d .u').innerText() === usd(dOf("XLK")), "and so does a sector tile");
  await p7.keyboard.press("c"); await adv(1000, 250);
  const cells = await p7.locator("#strip .srow").first().evaluate(r => [...r.children].map(c => c.textContent.trim()));
  check(cells[0].startsWith("AAA") && cells[1] === "$" + px.AAA.toFixed(2) && cells[2] === usd(dOf("AAA")) && cells[3] === pctS(pOf("AAA"), 1), "the compact strip shows the price, the dollars for one share and the percent (" + cells.slice(0, 4).join(" | ") + ")");
  const flatRow = await p7.locator("#strip .srow").evaluateAll(rs => { const r = rs.find(x => x.textContent.trim().startsWith("DDD")); return r ? [...r.children].map(c => c.textContent.trim() + "|" + c.className) : []; });
  check(flatRow[2] === "$0.00|" && flatRow[3] === "0.0%|", "an unchanged ticker has no sign and no color there (" + flatRow.slice(2, 4).join(" ") + ")");
  await p7.keyboard.press("c"); await adv(1000, 250);
  // where the day's dollars came from
  check(await p7.locator("#pf-body .flow-bar button.g").count() === 2 && await p7.locator("#pf-body .flow-bar button.l").count() === 1, "the day's-dollars bar has one piece for each holding that moved");
  await p7.locator('#pf-body .flow-bar [data-jump="h:BBB:Taxable"]').click(); await adv(600, 100);
  check(await p7.evaluate(() => { const a = document.activeElement; return !!a && a.dataset.row === "h:BBB:Taxable" && a.classList.contains("hl"); }), "clicking a piece goes to that holding and marks it");
  // an open holding: the same tabs as a watchlist row, behind a Position tab
  await p7.locator(hA + " .s").click(); await adv(800, 200);
  const tabs = await p7.locator(hA + " [data-htab]").evaluateAll(els => els.map(e => e.dataset.htab));
  const posTxt = (await p7.locator(hA + " .wpane").innerText()).replace(/\s+/g, " ");
  check(tabs[0] === "position" && ["today", "trend", "news"].every(k => tabs.includes(k)), "an open holding has Position, Today, Trend and News tabs (" + tabs.join(", ") + ")");
  check(posTxt.includes("Today " + usd(dOf("AAA") * 10) + " " + usd(dOf("AAA")) + " × 10") && /Gain a share \+\$/.test(posTxt), "Position shows the day's dollars as one share's change times your shares, and your gain for one share");
  await p7.locator(hA + ' [data-htab="today"]').click(); await adv(300, 100);
  const tdTxt = (await p7.locator(hA + " .wpane").innerText()).replace(/\s+/g, " ");
  check(tdTxt.includes(usd(dOf("AAA")) + " a share") && tdTxt.includes("Previous close $" + pcOf("AAA").toFixed(2)), "Today gives the change for one share and the previous close");
  await p7.locator(hB + " .s").click(); await adv(600, 100);
  check(await p7.locator(hB + ' [data-htab="today"].on').count() === 1 && await p7.evaluate(() => settings.hdTab === "today"), "the tab you chose stays for the next holding");
  await p7.locator(hB + ' [data-htab="position"]').click(); await adv(300, 100);
  await p7.locator(hB + " [data-rclose]").click(); await adv(300, 100);
  check(await p7.locator("#pf-body .wdet").count() === 0, "Close shuts the holding's details");
  // hide amounts: what you own is masked, what the market did stays
  await p7.keyboard.press("h"); await adv(500, 100);
  const scan = () => p7.evaluate(() => { const sec = document.getElementById("pf-sec"), bad = [];
    const w = document.createTreeWalker(sec, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) if (/\$\d/.test(n.textContent) && !n.parentElement.closest(".ps, .wpane")) bad.push(n.textContent.trim().slice(0, 50));
    sec.querySelectorAll("[title]").forEach(e => { if (/\$\d/.test(e.title) && !e.closest(".ps, .wpane")) bad.push("tooltip: " + e.title.slice(0, 70)); });
    return {bad, total: sec.querySelector(".hero .val span").textContent.trim(), vals: [...sec.querySelectorAll(".hrow .v")].map(e => e.textContent.trim()),
      sh: [...sec.querySelectorAll(".hrow:not(.cash) .s small")].map(e => e.textContent.trim()), ps: [...sec.querySelectorAll(".hrow:not(.cash) .ps")].map(e => e.textContent.trim()), eye: !!sec.querySelector(".eye.on")}; });
  const hd = await scan();
  check(hd.total === "•••" && hd.eye && hd.vals.length === 4 && hd.vals.every(t => !/\d/.test(t)) && hd.sh.every(t => t.startsWith("••• sh")), "H hides the total, every value, share count and cash (" + hd.vals.join(" | ") + ")");
  check(hd.bad.length === 0, "and no dollar amount of yours is left on screen or in a tooltip" + (hd.bad.length ? ": " + hd.bad.slice(0, 4).join(" | ") : ""));
  check(hd.ps.length === 3 && hd.ps.every(t => /^\$\d/.test(t) && /%/.test(t)), "prices, per-share changes and percents stay (" + hd.ps[0] + ")");
  await p7.locator(hA + " .s").click(); await adv(600, 100);
  const hidPos = (await p7.locator(hA + " .wpane").innerText()).replace(/\s+/g, " ");
  check(!/\d/.test(hidPos.replace(/[+−]?\d+(\.\d+)?%/g, "")) && /Shares •••/.test(hidPos), "an open holding's Position tab is masked too (" + hidPos.slice(0, 90) + ")");
  await p7.locator(hA + " [data-rclose]").click(); await adv(300, 100);
  await p7.locator("#pf-body .eye").click(); await adv(500, 100);
  const sh = await scan();
  check(/^\$[\d,]+/.test(sh.total) && !sh.eye && sh.vals.every(t => /\$\d/.test(t)), "the eye next to the total shows them again (" + sh.total + ")");
  // the Risk block folds away
  await p7.locator('#pf-body [data-act="risk"]').click(); await adv(300, 100);
  check(await p7.locator("#pf-body .riskx.shut").count() === 1 && /1-in-20 bad day/.test(await p7.locator("#pf-body .riskx").innerText()) && await p7.evaluate(() => settings.riskHide === true), "the Risk block folds to one line");
  await p7.locator('#pf-body [data-act="risk"]').click(); await adv(300, 100);
  check(await p7.locator("#pf-body .riskx.shut").count() === 0 && await p7.locator("#pf-body .riskx .rk").count() >= 1, "and opens again");
  // section headers stay in view
  await p7.evaluate(() => { const m = document.getElementById("main"), s = document.getElementById("pf-sec"); m.scrollTop += s.getBoundingClientRect().top - m.getBoundingClientRect().top + 140; }); await adv(400, 100);
  const frames = () => p7.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));   // scroll events go out with the next frame
  await frames();
  const st = await p7.evaluate(() => { const m = document.getElementById("main"), s = document.getElementById("pf-sec"), h = s.querySelector(".sec-h"); return {stuck: s.classList.contains("stuck"), gap: Math.round(h.getBoundingClientRect().top - m.getBoundingClientRect().top)}; });
  check(st.stuck && Math.abs(st.gap) <= 1, "a section's header stays at the top while you scroll through the section (" + JSON.stringify(st) + ")");
  await p7.evaluate(() => { document.getElementById("main").scrollTop = 0; }); await adv(400, 100); await frames();
  check(await p7.evaluate(() => !document.getElementById("pf-sec").classList.contains("stuck")), "and lets go when you are back at the top");
  // a market tile opens a details bar
  await p7.locator('#mk-body .idx .c[data-tile="QQQ"]').click(); await adv(1500, 250);
  check(await p7.locator('#mk-body .mkf[data-mkf="QQQ"]').count() === 1 && await pill("#mk-body .mkf") === pair("QQQ"), "clicking an index opens its details bar with the change for one share (" + await pill("#mk-body .mkf") + ")");
  check(await p7.locator('#mk-body .mkf [data-chart="QQQ"]').count() === 1 && await p7.locator('#mk-body .mkf [data-wadd="QQQ"]').count() === 1, "the bar offers its chart and + Watchlist");
  await p7.locator('#mk-body .mkf [data-wadd="QQQ"]').click(); await adv(1500, 250);
  check(await p7.evaluate(() => cfg.watch.some(w => w.sym === "QQQ")) && await p7.locator('#wl-body [data-row="w:QQQ"]').count() === 1 && await p7.locator('#mk-body .mkf [data-wgo="QQQ"]').count() === 1, "+ Watchlist adds the ticker, and the button becomes Open in Watchlist");
  await p7.locator('#mk-body .mkf [data-act="mkclose"]').click(); await adv(300, 100);
  check(await p7.locator("#mk-body .mkf").count() === 0 && await p7.evaluate(() => settings.focus === ""), "✕ closes the bar");
  // the chart's readout
  await p7.locator(hA + " .s").click(); await adv(600, 100);
  await p7.locator(hA + ' [data-chart="AAA"]').click(); await adv(3000, 250);
  const ro = (await p7.locator("#chHover").innerText()).replace(/\s+/g, " ");
  check(/Close [\d.]+ [+−]\$[\d.]+ [+−][\d.]+%/.test(ro) && /Open [\d.]+ High [\d.]+ Low [\d.]+/.test(ro), "the chart's readout gives the candle under the pointer: close, change in dollars and percent, open, high and low (" + ro + ")");
  await p7.mouse.move(399, 2); await adv(500, 100);
  const ro2 = (await p7.locator("#chHover").innerText()).replace(/\s+/g, " ");
  check(ro2.startsWith("Mon, 11/9 Close " + px.AAA.toFixed(2) + " " + pair("AAA")), "with the pointer away it gives today's candle (" + ro2 + ")");
  check((await p7.locator("#chPx").innerText()).replace(/\s+/g, " ").includes(pair("AAA")), "and the chart's header carries today's pair");
  await p7.keyboard.press("Escape"); await adv(300, 100);
  await p7.locator(hA + " [data-rclose]").click(); await adv(300, 100);
  // an alert reads "AAA $126.72, down 4.0% ($5.28) today" (6.6.1: "$5.28 a share" read like a price)
  px.AAA = +(pcOf("AAA") * 0.96).toFixed(2); await adv(75000, 5000);
  const msgs = await p7.evaluate(() => firedToday().log.map(l => l.msg));
  check(msgs.some(m => m.includes("AAA $" + px.AAA.toFixed(2) + ", down " + (-pOf("AAA")).toFixed(1) + "% ($" + (-dOf("AAA")).toFixed(2) + ") today")), "an alert reads price first, then the drop in percent with its dollars (" + (msgs.find(m => /AAA/.test(m)) || "no AAA alert") + ")");
  check(await pill(hA + " .ps") === pair("AAA") && await p7.locator(hA + " .v small.down").count() === 1, "and the row turns red with the new figures (" + await pill(hA + " .ps") + ")");
  // nothing is cut short: a price under $1, a four-digit price, a long note, and a window narrower than the app allows
  pcFix.PNY = 0.4821; px.PNY = 0.4659; pcFix.BIG = 7843.2; px.BIG = 7973.12;
  await p7.evaluate(() => { cfg.watch.push({sym:"PNY", levels:[], dayDrop:30, near:0}, {sym:"BIG", levels:[7500], dayDrop:30, near:0});
    cfg.watch.find(w => w.sym === "DDD").note = "A made-up note that is long enough to need a second line in a narrow window, and then a few words more"; saveCfg(); renderAll(); });
  await adv(75000, 5000);
  const pny = '[data-row="w:PNY"]', pnyPx = (await p7.locator(pny + " .v").innerText()).trim();
  check(pnyPx === "$0.4659" && await pill(pny + " .c") === "−$0.0162 −3.36%", "a price under $1 shows four decimals, and so does its change (" + pnyPx + " " + await pill(pny + " .c") + ")");
  check(await pill('[data-row="w:BIG"] .c') === pair("BIG") && (await p7.locator('[data-row="w:BIG"] .v').innerText()).trim() === "$7,973.12", "a four-digit price keeps its cents and its pair (" + await pill('[data-row="w:BIG"] .c') + ")");
  check(await p7.evaluate(() => { const r = document.querySelector('[data-row="w:DDD"]'), n = r.querySelector(".wnote"); return r.classList.contains("nl") && n.scrollWidth <= n.clientWidth + 1 && n.getBoundingClientRect().height > 24 && n.textContent.endsWith("a few words more"); }), "a long note wraps onto more lines and is never cut");
  const cutIn = sel => p7.evaluate(s => [...document.querySelectorAll(s)].filter(e => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map(e => e.textContent.trim().slice(0, 24)), sel);
  const FULL = "#pf-body .grp-h > .muted, #pf-body .hrow .s, #wl-body .wrow > .s, #wl-body .wl, #wl-body .wnote, #nw-body .nw-bar .seg";
  const stripState = () => p7.evaluate(() => { const st = document.getElementById("strip"); return {cls: st.className,
    cut: st.scrollWidth > st.clientWidth + 1 || [...st.querySelectorAll(".s, .er")].some(c => c.scrollWidth > c.clientWidth + 1), wrapped: [...st.querySelectorAll(".srow")].some(r => r.getBoundingClientRect().height > 30),
    big: [...st.querySelectorAll(".srow")].find(r => r.textContent.includes("BIG")).querySelector(".d").innerText.trim()}; });
  for (const w of [400, 360]) {
    await p7.setViewportSize({width:w, height:760}); await adv(800, 200);
    const cut = await cutIn(FULL);
    check(cut.length === 0, `at ${w} px no ticker, account label, alert status, note or news tab is cut` + (cut.length ? ": " + cut.join(" | ") : ""));
    await p7.keyboard.press("c"); await adv(1200, 200);
    const s = await stripState();
    check(!s.cut && !s.wrapped, `at ${w} px the compact view cuts and wraps nothing` + (s.cls ? " (" + s.cls + ")" : ""));
    await p7.keyboard.press("c"); await adv(800, 200);
  }
  // narrower than the app's own minimum, the compact view sheds detail in steps instead of cutting. The window is squeezed
  // while the compact view is open, until the alert price goes; where that happens depends on the font, so the width is found, not fixed
  await p7.keyboard.press("c"); await adv(1200, 200);
  let sq = await stripState(), sqW = 360, sqClean = !sq.cut && !sq.wrapped;
  while (!/\btighter\b/.test(sq.cls) && sqW > 240) {
    sqW -= 20; await p7.setViewportSize({width:sqW, height:760}); await adv(1200, 200);
    sq = await stripState(); sqClean = sqClean && !sq.cut && !sq.wrapped;
  }
  check(sqClean && /\btighter\b/.test(sq.cls) && /^[\d.]+%$/.test(sq.big), `squeezed to ${sqW} px it drops the alert price and keeps the distance (${sq.big}), cutting nothing on the way`);
  await p7.keyboard.press("c"); await p7.setViewportSize({width:400, height:760}); await adv(800, 200);
  check(await p7.evaluate(() => !document.getElementById("strip").className), "and back in the full view the strip is reset");
  if (SHOTS) await p7.screenshot({path:path.join(SHOTS, "13-per-share.png"), fullPage:true});
  check(errs7.length === 0, "no page errors in the 6.0 checks" + (errs7.length ? ": " + [...new Set(errs7)].slice(0, 4).join(" | ") : ""));
  await ctx7.close();
}

/* ---------- 6.1: the market map (synthetic Alpaca and Finnhub answers; every price here is made up) ---------- */
console.log("Market map (6.1)");
{
  const ctx8 = await browser.newContext({viewport:{width:1400, height:900}, timezoneId:"America/Chicago"});
  const p8 = await ctx8.newPage(); await mock(p8);
  const errs8 = []; p8.on("pageerror", e => errs8.push(e.message)); p8.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs8.push(m.text()); });
  let t8 = Date.parse("2026-11-10T21:30:00Z");   // 4:30 PM New York, a Tuesday: after hours
  const calls = {snap:0, bars:0, coin:0};
  const day = "2026-11-10", synth = s => { const pc = pcOf(s), c = +(pc * (1 + ((hash(s) % 9) - 4) / 100)).toFixed(2); return {c, pc}; };
  await p8.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
    const u = new URL(route.request().url()), syms = (u.searchParams.get("symbols") || "").split(",").filter(Boolean);
    if (u.pathname.includes("/crypto/") && u.pathname.endsWith("snapshots")) { calls.coin++; return route.fulfill({json:{snapshots:Object.fromEntries(syms.map(s => [s, {latestTrade:{p:110, t:new Date(t8).toISOString()}, dailyBar:{t:new Date(t8).toISOString().slice(0, 10) + "T00:00:00Z", o:100, h:111, l:99, c:110, v:5, vw:105}, prevDailyBar:{c:100}}]))}}); }
    if (u.pathname.includes("/crypto/")) return route.fulfill({json:{bars:{}}});
    if (u.pathname.endsWith("snapshots")) { if (!syms.includes("AAA")) calls.snap++;   // MW's own fast prices always ask for the watchlist's AAA; the map never does
      return route.fulfill({json:Object.fromEntries(syms.map(s => { const {c, pc} = synth(s);
      return [s, {dailyBar:{t:day + "T05:00:00Z", o:pc, h:Math.max(c, pc) * 1.01, l:Math.min(c, pc) * 0.99, c, v:1e5 + hash(s) % 1e6, vw:c}, prevDailyBar:{t:"2026-11-09T05:00:00Z", c:pc},
        latestTrade:{p: s === "SPY" ? +(c * 1.01).toFixed(2) : c, t: new Date(s === "SPY" ? Date.parse("2026-11-10T21:20:00Z") : Date.parse("2026-11-10T20:59:00Z")).toISOString()}}]; }))}); }
    if (u.pathname.endsWith("bars")) { calls.bars++; return route.fulfill({json:{bars:Object.fromEntries(syms.map(s => [s, dailyBars(s, day).slice(0, 300).reverse().map(b => ({t:b.datetime + "T05:00:00Z", c:+b.close}))])), next_page_token:null}}); }
    return route.fulfill({json:{}});
  });
  await p8.route(/https:\/\/data\.alpaca\.markets\/v1beta1\/news.*/, route => route.fulfill({json:{news:[]}}));
  await p8.addInitScript(() => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[], fixed:[], watch:[{sym:"AAA", levels:[], dayDrop:3, near:0}]})); });
  await p8.clock.install({time:t8});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t8 += step; simNow = t8; await p8.clock.runFor(step); await p8.waitForTimeout(25); } };
  simNow = t8; Object.keys(px).forEach(k => delete px[k]);
  await p8.goto(BASE); await adv(8000);
  check(await p8.locator('#mk-body [data-act="map"]').count() === 1, "Markets has a Map button");
  await p8.keyboard.press("m"); await adv(3000, 500);
  const nT = await p8.locator("#mpGrid .mt").count(), nP = await p8.locator("#mpGrid .mp-p").count();
  check(nP === 11 && nT >= 200, `M opens the map: ${nP} panels, ${nT} tiles`);
  check(calls.snap >= 3 && calls.snap <= 4, `every fund came in ${calls.snap} snapshot calls (100 tickers each)`);
  const geo = await p8.evaluate(() => { const bad = []; document.querySelectorAll(".mp-tm").forEach(tm => { const R = tm.getBoundingClientRect();
    tm.querySelectorAll(".mt").forEach(t => { const r = t.getBoundingClientRect(); if (r.left < R.left - 1 || r.right > R.right + 1 || r.top < R.top - 1 || r.bottom > R.bottom + 1) bad.push(t.dataset.ms); }); }); return bad; });
  check(geo.length === 0, "every tile sits inside its panel" + (geo.length ? ": " + geo.slice(0, 5).join(", ") : ""));
  const spy = await p8.evaluate(() => { const el = document.querySelector('#mpGrid .mt[data-ms="SPY"]'), r = el.getBoundingClientRect(), d = document.querySelector('#mpGrid .mt[data-ms="DOG"]').getBoundingClientRect();
    return {pct: el.children[1].textContent, area: r.width * r.height, dog: d.width * d.height, tip: el.dataset.tip, bg: el.style.background}; });
  const sq = synth("SPY"), want = (sq.c / sq.pc - 1) * 100;
  check(spy.pct === E.fmtPct(want, 2), `a tile shows the regular session's change (SPY ${spy.pct}, expected ${E.fmtPct(want, 2)})`);
  check(spy.area > spy.dog * 8, "a big fund gets a much bigger tile than a tiny one");
  check(/After hours/.test(spy.tip) && /against the close/.test(spy.tip), "the tooltip carries the after-hours trade");
  check(/color-mix/.test(spy.bg), "tiles are colored by their move");
  const crypto = await p8.locator('#mpGrid .mt[data-ms="BTC/USD"] i').innerText();
  check(crypto === "+10.00%", "spot coins price from the crypto feed (" + crypto + ")");
  // Since close: the after-hours move against the close
  await p8.locator('#mpBar [data-mv="ext"]').click(); await adv(600, 200);
  const ext = await p8.locator('#mpGrid .mt[data-ms="SPY"] i').innerText();
  check(ext === E.fmtPct(1, 2), "Since close shows the after-hours trade against the close (" + ext + ")");
  await p8.locator('#mpBar [data-mv="day"]').click(); await adv(300, 100);
  // details
  await p8.locator('#mpGrid .mt[data-ms="SPY"]').click(); await adv(600, 200);
  const det = (await p8.locator("#mpDet").innerText()).replace(/\s+/g, " ");
  check(/SPY/.test(det) && /S&P 500/.test(det) && /After hours/.test(det) && await p8.locator("#mpDet .pe").count() >= 5, "clicking a tile opens its details with its group ranked");
  check(await p8.locator('#mpDet [data-chart="SPY"]').count() === 1 && await p8.locator('#mpDet [data-wadd="SPY"]').count() === 1, "the details offer Chart and + Watchlist");
  // a longer time frame loads daily bars once
  await p8.keyboard.press("3"); await adv(3000, 500);
  const b1 = calls.bars, p3 = await p8.locator('#mpGrid .mt[data-ms="QQQ"] i').innerText();
  check(b1 >= 3 && /%$/.test(p3) && p3 !== "—", `3M comes from daily bars (${b1} calls; QQQ ${p3})`);
  await p8.keyboard.press("5"); await adv(2000, 500);
  check(calls.bars === b1, "switching time frames again costs no more calls");
  // find, Esc, M
  await p8.keyboard.press("/"); await p8.keyboard.type("XLE"); await adv(300, 100);
  check(await p8.locator("#mpGrid .mt.dim").count() > 150 && await p8.locator('#mpGrid .mt[data-ms="XLE"].dim').count() === 0, "Find dims every other tile");
  await p8.keyboard.press("Escape"); await p8.keyboard.press("Escape"); await adv(200, 100);
  await p8.keyboard.press("Escape"); await adv(200, 100);   // details
  await p8.keyboard.press("Escape"); await adv(200, 100);   // the map
  check(await p8.locator("#map.hide").count() === 1, "Esc closes the details and then the map");
  const before = calls.snap; await adv(60000, 5000);
  check(calls.snap === before, "nothing is fetched for the map while it is closed");
  // panels can be hidden, and a narrow window stacks them
  await p8.setViewportSize({width:400, height:760}); await p8.keyboard.press("m"); await adv(1500, 500);
  await p8.locator('[data-act="mpPanels"]').click(); await p8.locator('[data-mpp="bonds"]').uncheck(); await adv(500, 100);
  check(await p8.locator("#mpGrid .mp-p").count() === 10 && await p8.locator('#mpGrid .mt[data-ms="TLT"]').count() === 0, "a panel can be hidden");
  const narrow = await p8.evaluate(() => { const g = document.getElementById("mpGrid"); return g.scrollWidth <= g.clientWidth + 1 && [...g.querySelectorAll(".mp-p")].every(p => p.getBoundingClientRect().width <= innerWidth); });
  check(narrow, "at 400 px the panels stack in one column with no sideways scroll");
  if (SHOTS) await p8.screenshot({path:path.join(SHOTS, "14-market-map-400.png")});
  await p8.locator('[data-mpp="bonds"]').check(); await p8.keyboard.press("m"); await adv(300, 100);
  check(errs8.length === 0, "no page errors in the map checks" + (errs8.length ? ": " + [...new Set(errs8)].slice(0, 4).join(" | ") : ""));
  await ctx8.close();
}

/* ---------- 6.2: the live wire inside the desktop app (a fake Tauri bridge; every feed, ticker and company is made up) ---------- */
console.log("Live wire (6.2)");
for (const OLD of [false, true]) {
  const ctx9 = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const p9 = await ctx9.newPage(); await mock(p9);
  const errs9 = []; p9.on("pageerror", e => errs9.push(e.message)); p9.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs9.push(m.text()); });
  let t9 = Date.parse("2026-11-23T15:00:00Z");   // 10:00 New York, a Monday
  await p9.addInitScript(OLD => {
    if (!sessionStorage.getItem("seeded")){ sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", refresh:60, sound:"off"})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
      localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA"}, {sym:"CCC"}]})); }
    const W = window.__wire = {calls:[], notes:[], extra:false};
    const rss = items => `<?xml version="1.0"?><rss version="2.0"><channel>${items.map(i => `<item><title>${i.h}</title><link>${i.u}</link>${(i.c || []).map(c => `<category domain="https://www.globenewswire.com/rss/stock">${c}</category>`).join("")}<description><![CDATA[<p>${i.d || ""}</p>]]></description><pubDate>${new Date(i.t).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
    const tickers = {}; for (let i = 0; i < 1200; i++) tickers[i] = {cik_str:100000 + i, ticker:"T" + i, title:"Test " + i}; tickers[2000] = {cik_str:111, ticker:"AAA", title:"Alpha Test"}; tickers[2001] = {cik_str:333, ticker:"CCC", title:"Gamma Test"};
    const feed = url => {
      const now = Date.now(), m = 60e3;
      if (/company_tickers/.test(url)) return {status:200, body:JSON.stringify(tickers)};
      if (/globenewswire/.test(url)) return {status:200, body:rss([
        ...(W.extra ? [{h:"Alpha Test Inc. announces a made-up buyback", u:"https://www.globenewswire.com/news-release/x/3.html", c:["Nasdaq:AAA"], d:"Alpha Test Inc. (NASDAQ: AAA) today...", t:now - 20e3}] : []),
        {h:"Zeta Test Corp reports third quarter results", u:"https://www.globenewswire.com/news-release/x/1.html", c:["NYSE:ZZT"], t:now - 9 * m},
        {h:"Alpha Test Inc. to present at a test conference", u:"https://www.globenewswire.com/news-release/x/2.html", c:["Nasdaq:AAA"], t:now - 40 * m}])};
      if (/prnewswire/.test(url)) return {status:200, body:rss([{h:"Beta Test Co (NYSE: BBT) names a new CEO", u:"https://www.prnewswire.com/news-releases/x-1.html", t:now - 5 * m}])};
      if (/getcurrent/.test(url)) return {status:200, body:`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>8-K - GAMMA TEST CORP (0000000333) (Filer)</title><link rel="alternate" type="text/html" href="https://www.sec.gov/Archives/edgar/data/333/x-index.htm"/><summary type="html">&lt;b&gt;Filed:&lt;/b&gt; 2026-11-23 Item 5.02: Departure of Directors&lt;br&gt;Item 9.01: Exhibits</summary><updated>${new Date(now - 3 * m).toISOString()}</updated><category term="8-K"/></entry></feed>`};
      if (/getcompany/.test(url)) return {status:200, body:`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>4 - Statement of changes in beneficial ownership of securities</title><link rel="alternate" href="https://www.sec.gov/Archives/edgar/data/111/y-index.htm"/><updated>${new Date(now - 30 * m).toISOString()}</updated><category term="4"/></entry></feed>`};
      if (/federalreserve/.test(url)) return {status:200, body:rss([{h:"Federal Reserve test statement", u:"https://www.federalreserve.gov/newsevents/pressreleases/test.htm", t:now - 50 * m}])};
      if (/businesswire/.test(url)) return {status:403, body:""};
      return {status:304, body:""};
    };
    window.__TAURI__ = {
      core:{invoke: async (cmd, args) => {
        if (cmd === "shell_fetch"){ W.calls.push(args.url); if (OLD) throw "Command shell_fetch not found"; const r = feed(args.url); return Object.assign({etag:"", modified:"", ms:120}, r); }
        if (cmd === "shell_notify"){ W.notes.push(args); return null; }
        if (cmd === "shell_state") return {version:"1.3.0", on_top:false, autostart:true, start_hidden:false, hotkey:true, hotkey_ok:true, hotkey_label:"Ctrl+Alt+M"};
        if (cmd === "shell_logs") return "";
        return null; }},
      event:{listen: async () => () => {}},
      window:{getCurrentWindow: () => ({minimize: async () => {}, startDragging: async () => {}, setAlwaysOnTop: async () => {}, isAlwaysOnTop: async () => false, hide: async () => {}, show: async () => {}, setFocus: async () => {}})},
      opener:{openUrl: async () => {}}
    };
  }, OLD);
  await p9.clock.install({time:t9});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t9 += step; simNow = t9; await p9.clock.runFor(step); await p9.waitForTimeout(25); } };
  simNow = t9; Object.keys(px).forEach(k => delete px[k]);
  await p9.goto(BASE); await adv(45000, 1000);
  if (OLD){
    check(await p9.locator("#nw-body .callout.nw-up", {hasText:"Update the desktop app"}).count() === 1, "an older desktop app (no feed reader) is told to update for wires and SEC, and nothing breaks");
    check(errs9.length === 0, "no page errors with an older desktop app" + (errs9.length ? ": " + [...new Set(errs9)].slice(0, 4).join(" | ") : ""));
    await ctx9.close(); continue;
  }
  const W = () => p9.evaluate(() => window.__wire);
  const w0 = await W();
  check(w0.calls.some(u => /globenewswire/.test(u)) && w0.calls.some(u => /prnewswire/.test(u)) && w0.calls.some(u => /getcurrent/.test(u)) && w0.calls.some(u => /federalreserve/.test(u)), "the desktop app reads GlobeNewswire, PR Newswire, SEC and the Fed through the shell");
  check(w0.calls.every(u => /^https:\/\/(www\.globenewswire\.com|www\.prnewswire\.com|feed\.businesswire\.com|feeds\.newsfilecorp\.com|www\.sec\.gov|www\.federalreserve\.gov|www\.bls\.gov|fred\.stlouisfed\.org|nfs\.faireconomy\.media|www\.bea\.gov)\//.test(u)), "it only asks for public news feeds (and, from 6.5, the release results)");
  const tape = await p9.locator("#nw-body .nw.lv").allInnerTexts();
  check(tape.length >= 6 && /Beta Test Co/.test(tape.join("|")) && /Gamma Test filed 8-K: exec\/board change/.test(tape.join("|")) && /(AAA|CCC) filed 4: insider trade/.test(tape.join("|")), "Live shows wires, an 8-K in plain words and an insider filing for a watched ticker (" + tape.length + " lines)");
  check(await p9.locator('#nw-body .nw.lv .nw-b.b-filing').count() >= 2 && await p9.locator('#nw-body .nw.lv .nw-b.b-macro', {hasText:"FED"}).count() === 1 && await p9.locator('#nw-body .nw.lv .nw-b.b-wire', {hasText:"GNW"}).count() >= 2, "each line carries its source badge (wire, filing, Fed)");
  check(await p9.locator('#nw-body .nw.lv', {hasText:"Gamma Test filed"}).locator('.nw-tk', {hasText:"CCC"}).count() === 1, "an 8-K is tagged with its ticker from SEC's CIK list");
  check(w0.notes.length === 0, "the first read of each feed is backlog: no pop-ups");
  check(await p9.locator('#nw-body .nw-hl .hl-bad', {hasText:"BW"}).count() === 1 && await p9.locator('#nw-body .nw-hl .hl-ok').count() >= 4, "the health strip shows which feeds are fine and which one is refusing");
  await p9.evaluate(() => { window.__wire.extra = true; }); await adv(25000, 1000);
  const w1 = await W();
  check(w1.notes.length === 1 && /AAA news/.test(w1.notes[0].title) && /buyback/.test(w1.notes[0].body), "a new release about a held ticker pops up once (" + JSON.stringify(w1.notes.map(n => n.title)) + ")");
  const hot = p9.locator("#nw-body .nw.lv.hot").first();
  check(/buyback/.test(await hot.innerText()) && /\+\d+s/.test(await hot.locator(".nw-lag").innerText().catch(() => "")), "it leads the tape, marked, with how many seconds after release MW had it");
  check(await p9.locator("#nw-body .nw.lv").first().evaluate(e => e.classList.contains("hot")), "newest first");
  await adv(25000, 1000);
  check((await W()).notes.length === 1, "the same story never pops up twice");
  await p9.locator('#nw-body [data-livef="filing"]').click(); await adv(200, 100);
  check((await p9.locator("#nw-body .nw.lv").allInnerTexts()).every(t => /filed/.test(t)), "Filings shows only SEC filings");
  await p9.locator('#nw-body [data-livef="all"]').click(); await adv(200, 100);
  if (SHOTS) await p9.screenshot({path:path.join(SHOTS, "15-live-wire.png"), fullPage:true});
  await p9.locator('#nw-body [data-tab-open="news"]').click(); await adv(500, 100);
  const st = await p9.locator("#shBody").innerText();
  check(/GlobeNewswire/.test(st) && /refused \(403\)/.test(st) && /SEC contact/.test(st) && /Bloomberg/.test(st), "Settings → News lists every source with its health, the SEC contact box and what isn't free");
  if (SHOTS) await p9.screenshot({path:path.join(SHOTS, "16-news-settings.png"), fullPage:true});
  await p9.locator('#shBody [data-wsrc="prn"]').uncheck(); await adv(300, 100);
  const nP = (await W()).calls.filter(u => /prnewswire/.test(u)).length; await adv(40000, 2000);
  check((await W()).calls.filter(u => /prnewswire/.test(u)).length === nP, "a source switched off is not read again");
  // 6.4.1: no news pop-ups after hours, overnight, weekends or holidays; pre-market and regular hours only
  const pingAt = async (iso, id) => { t9 = Date.parse(iso); simNow = t9; await p9.clock.setSystemTime(t9); await adv(1000, 500);
    const n0 = (await W()).notes.length;
    await p9.evaluate(id => { const now = Date.now(); wirePing([{id, h:"Example Corp news line " + id, url:"https://example.com/" + id, t:now, seen:now, src:"Example", syms:["AAA"], w:"gnw"}]); }, id);
    await adv(500, 250); return (await W()).notes.length - n0; };
  check(await pingAt("2026-11-23T21:30:00Z", "ah1") === 0, "no news pop-up after hours (4:30 pm ET)");
  check(await pingAt("2026-11-24T03:00:00Z", "on1") === 0, "no news pop-up overnight (10 pm ET)");
  check(await pingAt("2026-11-24T09:30:00Z", "pm1") === 1, "news pop-ups come back in pre-market (4:30 am ET)");
  check(await pingAt("2026-11-26T15:00:00Z", "hd1") === 0, "no news pop-up on a market holiday (Thanksgiving)");
  check(await pingAt("2026-11-28T15:00:00Z", "we1") === 0, "no news pop-up on a weekend");
  check(errs9.length === 0, "no page errors in the live wire checks" + (errs9.length ? ": " + [...new Set(errs9)].slice(0, 4).join(" | ") : ""));
  await ctx9.close();
}

/* ===== PULSE HARNESS BEGIN (6.3). Only this builder edits between BEGIN and END. ===== */
/* ---------- 6.3: sections you arrange on the main screen, and the Market pulse (made-up keys; every price is synthetic) ---------- */
console.log("Arrange sections and Market pulse (6.3)");
{
  // the pulse's funds move like a risk-on day; anything else (sectors, MW's own tickers) moves by a small made-up amount
  const PDP = {SMH:2.1, SPY:0.5, QQQ:0.9, IWM:1.5, SPHB:2.4, SPLV:-0.3, XLY:1.1, XLP:-0.4, HYG:0.35, IEF:-0.1, VIXY:-4.5, UUP:-0.3, TLT:-0.2, GLD:0.4, USO:-0.8,
    XLK:1.2, XLC:0.8, XLF:0.6, XLV:-0.2, XLI:0.7, XLE:-0.5, XLB:0.3, XLU:-0.6, XLRE:0.1};
  const dpOf = s => PDP[s] ?? ((hash(s) % 5) - 2) * 0.3;
  const mkAlp = (page, tRef, calls) => page.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
    const u = new URL(route.request().url()), syms = (u.searchParams.get("symbols") || "").split(",").filter(Boolean), now = tRef(), day = E.etDateOf(now);
    const pulse = syms.includes("SPHB") && syms.includes("XLRE");   // the pulse always asks for these together
    if (u.pathname.includes("/v1beta1/news")) return route.fulfill({json:{news:[]}});
    if (u.pathname.includes("/crypto/")) { calls.coin++; return route.fulfill({json:{snapshots:{"BTC/USD":{latestTrade:{p:61234.5, t:new Date(now).toISOString()}, dailyBar:{t:new Date(now).toISOString().slice(0, 10) + "T00:00:00Z", o:60000, h:61500, l:59800, c:61234.5, v:5, vw:60900}, prevDailyBar:{c:60000}}}}}); }
    if (u.pathname.endsWith("/bars")) { if (pulse) calls.bars++;
      return route.fulfill({json:{bars:Object.fromEntries(syms.map(s => [s, dailyBars(s, day).slice(0, 32).reverse().map(b => ({t:b.datetime + "T05:00:00Z", c:+b.close}))])), next_page_token:null}}); }
    if (u.pathname.endsWith("/snapshots")) { if (pulse) calls.snap++; else calls.other++;
      return route.fulfill({json:Object.fromEntries(syms.map(s => { const pc = pcOf(s), c = +(pc * (1 + dpOf(s) / 100)).toFixed(2);
        return [s, {latestTrade:{p:c, t:new Date(now - 1500).toISOString()}, dailyBar:{t:day + "T05:00:00Z", o:pc, h:Math.max(pc, c), l:Math.min(pc, c), c, v:1e5, vw:c}, prevDailyBar:{t:E.prevTradingDay(day) + "T05:00:00Z", c:pc}}]; }))}); }
    return route.fulfill({json:{}});
  });
  const seed = (page, st) => page.addInitScript(st => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify(st)); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:1, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", levels:[], dayDrop:3, near:0}, {sym:"BBB", levels:[], dayDrop:3, near:0}]})); }, st);
  const order = page => page.evaluate(() => [...document.querySelectorAll("#main .sec[data-sec]:not(.hide)")].map(s => s.dataset.sec));
  const colsOf = page => page.evaluate(() => [...document.querySelectorAll("#cols > .col")].map(c => [...c.querySelectorAll(":scope > .sec:not(.hide)")].map(s => s.dataset.sec)));
  // press on a header, move in small steps (like a hand), release
  const drag = async (page, fromSel, to, opts = {}) => { const b = await page.locator(fromSel).boundingBox(); const x0 = b.x + (opts.dx ?? b.width / 2), y0 = b.y + b.height / 2;
    await page.mouse.move(x0, y0); await page.mouse.down();
    for (let i = 1; i <= 12; i++) { await page.mouse.move(x0 + (to.x - x0) * i / 12, y0 + (to.y - y0) * i / 12); await page.waitForTimeout(16); }
    if (opts.hold) return; await page.waitForTimeout(60); await page.mouse.up(); await page.waitForTimeout(80); };
  const shotEl = async (page, sel, name) => { if (SHOTS) await page.locator(sel).screenshot({path:path.join(SHOTS, name + ".png")}); };

  /* ----- A: narrow window, Alpaca keys: drag, keyboard, focus, the pulse itself ----- */
  const ctxA = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const pA = await ctxA.newPage(); await mock(pA);
  const errsA = []; pA.on("pageerror", e => errsA.push(e.message)); pA.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errsA.push(m.text()); });
  let tA = Date.parse("2026-11-05T15:30:00Z"); const cA = {snap:0, bars:0, coin:0, other:0};
  await mkAlp(pA, () => tA, cA);
  await seed(pA, {key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60, theme:"dark"});
  await pA.clock.install({time:tA});
  const advA = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { tA += step; simNow = tA; await pA.clock.runFor(step); await pA.waitForTimeout(20); } };
  simNow = tA; Object.keys(px).forEach(k => delete px[k]); Object.keys(PDP).forEach(s => { px[s] = +(pcOf(s) * (1 + PDP[s] / 100)).toFixed(2); });
  await pA.goto(BASE); await advA(20000);
  check(await pA.locator("#pulse-sec.collapsed").count() === 1, "Market pulse starts closed the first time");
  await advA(60000, 5000);
  check(cA.snap + cA.bars + cA.coin === 0, `nothing is fetched for the pulse while it is closed (${cA.snap} snapshot, ${cA.bars} bars, ${cA.coin} coin calls)`);
  check(/risk-on\s*[+]\d+/i.test(await pA.locator("#pulse-sum").innerText()), "the closed header still shows a reading, from prices MW already has: " + (await pA.locator("#pulse-sum").innerText()).replace(/\s+/g, " "));
  // the header is still the collapse button
  await pA.locator('#pulse-sec > .sec-h').click(); await advA(4000, 500);
  check(await pA.locator("#pulse-sec.collapsed").count() === 0, "a plain click on a header still opens the section");
  check(cA.snap === 1 && cA.bars === 1 && cA.coin === 1, `open: one snapshot call for every fund, one for daily bars, one for bitcoin (${cA.snap}, ${cA.bars}, ${cA.coin})`);
  await advA(60000, 2000);
  check(cA.snap >= 3 && cA.snap <= 5 && cA.bars === 1, `in market hours the funds refresh every 20 s and the bars stay cached (${cA.snap} snapshots, ${cA.bars} bars in 64 s)`);
  const pv = await pA.evaluate(() => ({rows: document.querySelectorAll("#pulse-body .pulse-r").length, xs: document.querySelectorAll("#pulse-body .pulse-x").length, dots: document.querySelectorAll("#pulse-body .pulse-dots i").length,
    up: document.querySelectorAll("#pulse-body .pulse-dots i.up").length, score: document.querySelector(".pulse-gv").textContent, v: document.querySelector(".pulse-v").textContent, lbl: document.querySelector(".pulse-gl b").textContent,
    chips: document.querySelector('#pulse-body [data-pk="chips"]').innerText.replace(/\s+/g, " "), tips: [...document.querySelectorAll("#pulse-body .pulse-r,#pulse-body .pulse-x")].every(e => (e.dataset.tip || "").length > 40),
    btc: document.querySelector('#pulse-body .pulse-x:not([data-chart])').innerText.replace(/\s+/g, " "), wide: document.getElementById("pulse-body").scrollWidth <= document.getElementById("pulse-body").clientWidth + 1}));
  check(pv.rows === 6 && pv.xs === 6 && pv.dots === 11, `the pulse shows 6 pairs, 6 cross-asset tiles and 11 sector marks (${pv.rows}, ${pv.xs}, ${pv.dots})`);
  check(/^\+\d+$/.test(pv.score) && /risk-on/i.test(pv.lbl) && /leading/.test(pv.v), `a risk-on day reads as risk-on: ${pv.score} ${pv.lbl} · ${pv.v}`);
  const pxDp = s => (+(pcOf(s) * (1 + PDP[s] / 100)).toFixed(2) / pcOf(s) - 1) * 100, chipsToday = E.fmtPct(E.pulseRel(pxDp("SMH"), pxDp("SPY")), 1);
  check(pv.chips.includes(chipsToday), `Chips vs S&P shows how SMH did against SPY (${chipsToday}): ${pv.chips}`);
  check(pv.up === 7, `breadth counts the sectors up today (${pv.up} of 11)`);
  check(/\$61,234\.50/.test(pv.btc) && /\+\$1,234\.50 \+2\.06%/.test(pv.btc), "bitcoin shows its price, then dollars and percent: " + pv.btc);
  check(pv.tips, "every pulse line explains itself in a tooltip");
  check(pv.wide, "at 420 px the pulse fits with no sideways scroll");
  await shotEl(pA, "#pulse-sec", "pulse-dark-narrow");
  // a pair opens the chart of its first fund
  await pA.locator('#pulse-body [data-pk="chips"]').click(); await advA(1500, 500);
  check(await pA.locator("#chart:not(.hide)").count() === 1 && (await pA.locator("#chSym").innerText()) === "SMH", "clicking a pair opens the chart of its first fund");
  await pA.keyboard.press("Escape"); await advA(500, 250);
  // light theme
  await pA.evaluate(() => { settings.theme = "light"; document.documentElement.dataset.theme = "light"; }); await advA(500, 250);
  await shotEl(pA, "#pulse-sec", "pulse-light-narrow");
  await pA.evaluate(() => { settings.theme = "dark"; document.documentElement.dataset.theme = "dark"; });
  // drag a section by its header: Today's alerts goes to the top
  const n0 = await order(pA);
  await pA.locator("#main").evaluate(m => m.scrollTo({top:0}));
  await pA.evaluate(() => { settings.collapsed = {news:true, portfolio:true, markets:true, watch:true, log:true, pulse:true}; saveSettings(); renderAll(); }); await advA(500, 250);
  await pA.locator("#main").evaluate(m => m.scrollTo({top:0, behavior:"instant"}));
  const nb = await pA.locator("#nw-sec > .sec-h").boundingBox();
  await drag(pA, "#log-sec > .sec-h", {x:nb.x + nb.width / 2 + 30, y:nb.y + 6}, {hold:true});
  check(await pA.locator(".bd-ghost").count() === 1 && await pA.locator(".bd-line").count() === 1 && /Above News/.test(await pA.locator(".bd-ghost").innerText()), "while dragging, a copy of the header follows the pointer and a line shows where it lands");
  if (SHOTS) await pA.screenshot({path:path.join(SHOTS, "drag-narrow.png")});
  await pA.mouse.up(); await advA(600, 200);
  const n1 = await order(pA);
  check(n1[0] === "log" && n1.slice(1).join() === n0.filter(k => k !== "log").join(), "dropping it there moves the section: " + n1.join(", "));
  check(await pA.locator("#log-sec.collapsed").count() === 1, "a drag never collapses or opens the section");
  check(await pA.evaluate(() => settings.layout[0] === "log"), "the new order is saved");
  // Esc cancels a drag
  const lb = await pA.locator("#mk-sec > .sec-h").boundingBox();
  await drag(pA, "#pulse-sec > .sec-h", {x:lb.x + 50, y:lb.y + 4}, {hold:true}); await pA.keyboard.press("Escape"); await pA.mouse.up(); await advA(400, 200);
  check((await order(pA)).join() === n1.join() && await pA.locator(".bd-ghost").count() === 0, "Esc cancels a drag and leaves everything where it was");
  // keyboard: Alt + arrows on a focused header
  await pA.locator("#mk-sec > .sec-h").focus(); await pA.keyboard.press("Alt+ArrowUp"); await advA(400, 200);
  const n2 = await order(pA), i1 = n1.indexOf("markets");
  check(n2.indexOf("markets") === i1 - 1 && await pA.evaluate(() => document.activeElement === document.querySelector("#mk-sec > .sec-h")), "Alt + ↑ on a focused header moves the section up and keeps the focus on it");
  check(/Markets/.test(await pA.evaluate(() => document.getElementById("secLive").textContent)), "the move is announced to screen readers: " + await pA.evaluate(() => document.getElementById("secLive").textContent));
  await pA.keyboard.press("Alt+ArrowDown"); await advA(300, 100);
  check((await order(pA)).join() === n1.join(), "Alt + ↓ moves it back");
  // a box being typed in keeps the focus when another section moves
  await pA.evaluate(() => { settings.collapsed.watch = false; saveSettings(); renderAll(); }); await advA(500, 250);
  await pA.locator("#wAddSym").focus(); await pA.keyboard.type("ZZ");
  await pA.evaluate(() => { secMoveTo("pulse", 0, layoutOrder()[0]); renderAll(); renderAll(); }); await advA(400, 200);
  check(await pA.evaluate(() => document.activeElement && document.activeElement.id === "wAddSym" && document.activeElement.value === "ZZ"), "moving another section doesn't take the focus out of the watchlist's add box");
  check((await order(pA))[0] === "pulse", "secMoveTo puts the section where asked");
  await pA.locator("#wAddSym").fill(""); await pA.locator("#main").click({position:{x:5, y:5}}).catch(() => {});
  // it survives a reload
  const saved = await order(pA);
  await pA.reload(); await advA(4000, 500);
  check((await order(pA)).join() === saved.join(), "the narrow order is the same after a reload");
  // keys 1 to 9 follow the order on screen
  await pA.locator("body").press("1"); await advA(600, 200);
  check(await pA.evaluate(() => !settings.collapsed.pulse), "key 1 opens the first section on screen (Market pulse)");
  // collapse it again: nothing more is fetched
  await pA.evaluate(() => { settings.collapsed.pulse = true; saveSettings(); renderAll(); }); await advA(1000, 500);
  const sA = cA.snap + cA.coin; await advA(60000, 5000);
  check(cA.snap + cA.coin === sA, "closing the pulse again stops its calls");
  check(errsA.length === 0, "no page errors in the narrow checks" + (errsA.length ? ": " + [...new Set(errsA)].slice(0, 4).join(" | ") : ""));
  await ctxA.close();

  /* ----- B: no keys at all: the pulse says what it needs and calls nothing ----- */
  const ctxB = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const pB = await ctxB.newPage(); await mock(pB);
  const errsB = []; pB.on("pageerror", e => errsB.push(e.message));
  let tB = Date.parse("2026-11-05T15:30:00Z"); const cB = {snap:0, bars:0, coin:0, other:0};
  await mkAlp(pB, () => tB, cB);
  await seed(pB, {key:"", refresh:60, collapsed:{pulse:false}, pulse63:1});
  await pB.clock.install({time:tB});
  await pB.goto(BASE); for (let i = 0; i < 20; i++) { tB += 1000; await pB.clock.runFor(1000); await pB.waitForTimeout(20); }
  check(/Add your free Alpaca key for the pulse/.test(await pB.locator("#pulse-body").innerText()) && await pB.locator('#pulse-body [data-open="general"]').count() === 1, "without a key the pulse asks for the free Alpaca key, with a button to Settings");
  check(cB.snap + cB.bars + cB.coin === 0, "and fetches nothing");
  await shotEl(pB, "#pulse-sec", "pulse-no-key");
  check(errsB.length === 0, "no page errors without a key" + (errsB.length ? ": " + errsB.slice(0, 4).join(" | ") : ""));
  await ctxB.close();

  /* ----- C: a wide window: real columns, kept after a reload; Arrange mode; Settings → Layout ----- */
  const ctxC = await browser.newContext({viewport:{width:1400, height:900}, timezoneId:"America/Chicago"});
  const pC = await ctxC.newPage(); await mock(pC);
  const errsC = []; pC.on("pageerror", e => errsC.push(e.message)); pC.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errsC.push(m.text()); });
  let tC = Date.parse("2026-11-05T15:30:00Z"); const cC = {snap:0, bars:0, coin:0, other:0};
  await mkAlp(pC, () => tC, cC);
  await seed(pC, {key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60, theme:"dark", collapsed:{pulse:false}, pulse63:1});
  await pC.clock.install({time:tC});
  const advC = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { tC += step; simNow = tC; await pC.clock.runFor(step); await pC.waitForTimeout(20); } };
  simNow = tC;
  await pC.goto(BASE); await advC(25000);
  const c0 = await colsOf(pC);
  check(c0.length === 3 && c0.flat().length >= 6, "1400 px: three columns (" + c0.map(c => c.join("+")).join(" | ") + ")");
  await shotEl(pC, "#pulse-sec", "pulse-dark-wide");
  // drag Market pulse to the top of the right-hand column
  await pC.locator("#main").evaluate(m => m.scrollTo({top:0, behavior:"instant"})); await advC(300, 100);
  const right = await pC.locator("#cols > .col").nth(2).boundingBox(), top3 = await pC.locator("#cols > .col").nth(2).locator(".sec").first().boundingBox();
  await drag(pC, "#pulse-sec > .sec-h", {x:right.x + right.width / 2, y:top3.y + 8}, {hold:true});
  const gh = await pC.evaluate(() => { const g = document.querySelector(".bd-ghost"), l = document.querySelector(".bd-line"); return g && l ? {g: g.getBoundingClientRect().toJSON(), l: l.getBoundingClientRect().toJSON(), t: g.innerText} : null; });
  check(gh && gh.g.left < right.x + right.width / 2 && gh.g.right > right.x + right.width / 2 && gh.l.left >= right.x - 1 && /Above Markets/.test(gh.t), "the header copy is under the pointer and the line marks the right column: " + (gh && gh.t.replace(/\s+/g, " ")));
  if (SHOTS) await pC.screenshot({path:path.join(SHOTS, "drag-wide.png")});
  await pC.mouse.up(); await advC(800, 200);
  const c1 = await colsOf(pC);
  check(c1[2][0] === "pulse" && c1.flat().filter(k => k === "pulse").length === 1, "dragged into the right column, Market pulse sits at its top: " + c1.map(c => c.join("+")).join(" | "));
  check(await pC.evaluate(() => Array.isArray(settings.board && settings.board[3]) && settings.board[3][2][0] === "pulse"), "the 3-column board is saved");
  // the other columns didn't get dealt again
  const others = c0.map(c => c.filter(k => k !== "pulse")), nowOthers = c1.map(c => c.filter(k => k !== "pulse"));
  check(JSON.stringify(others) === JSON.stringify(nowOthers), "every other section stayed in its column");
  // Alt + → moves a focused section to the next column
  await pC.locator("#nw-sec > .sec-h").focus(); const fromCol = (await colsOf(pC)).findIndex(c => c.includes("news"));
  await pC.keyboard.press(fromCol < 2 ? "Alt+ArrowRight" : "Alt+ArrowLeft"); await advC(500, 250);
  const c2 = await colsOf(pC), toCol = c2.findIndex(c => c.includes("news"));
  check(toCol === (fromCol < 2 ? fromCol + 1 : fromCol - 1) && await pC.evaluate(() => document.activeElement === document.querySelector("#nw-sec > .sec-h")), `Alt + ${fromCol < 2 ? "→" : "←"} moves News to the next column (${fromCol + 1} → ${toCol + 1}) and keeps the focus`);
  // a click on a header still collapses
  const wasC = await pC.evaluate(() => !!settings.collapsed.markets);
  await pC.locator("#mk-sec > .sec-h .sec-t").click(); await advC(400, 200);
  check(await pC.evaluate(() => !!settings.collapsed.markets) === !wasC, "a click on a header in a wide window still collapses it");
  await pC.locator("#mk-sec > .sec-h .sec-t").click(); await advC(400, 200);
  if (SHOTS) await pC.screenshot({path:path.join(SHOTS, "board-3col-custom.png")});
  // reload: the columns are the same
  const keep = await colsOf(pC); await pC.reload(); await advC(5000, 500);
  check(JSON.stringify(await colsOf(pC)) === JSON.stringify(keep), "the custom columns are the same after a reload");
  // two columns (1100 px) start from the 3-column board instead of dealing again; back to 3 is unchanged
  await pC.setViewportSize({width:1100, height:900}); await advC(800, 200);
  const two = await colsOf(pC);
  check(two.length === 2 && JSON.stringify(two[0]) === JSON.stringify(keep[0]) && JSON.stringify(two[1]) === JSON.stringify([...keep[1], ...keep[2]]), "at 1100 px the third column goes under the second: " + two.map(c => c.join("+")).join(" | "));
  await pC.setViewportSize({width:1400, height:900}); await advC(800, 200);
  check(JSON.stringify(await colsOf(pC)) === JSON.stringify(keep), "back at 1400 px the three columns are as you left them");
  // hide a section: its column closes up, and showing it again puts it back
  await pC.evaluate(() => { settings.hideSec = {log:true}; saveSettings(); applyLayout(); }); await advC(300, 100);
  check(!(await colsOf(pC)).flat().includes("log"), "a hidden section leaves the board");
  await pC.evaluate(() => { settings.hideSec = {}; saveSettings(); applyLayout(); }); await advC(300, 100);
  check(JSON.stringify(await colsOf(pC)) === JSON.stringify(keep), "shown again, it is back in its place");
  // Arrange mode from the ⋯ menu
  await pC.locator("#bMore").click(); await pC.locator("#bArrange").click(); await advC(600, 200);
  const ar = await pC.evaluate(() => ({on: document.body.classList.contains("arranging"), bar: !!document.getElementById("arrBar"), bodies: [...document.querySelectorAll("#main .sec:not(.hide) .sec-b")].every(b => b.offsetParent === null)}));
  check(ar.on && ar.bar && ar.bodies, "Arrange (⋯ menu) shrinks every section to its header, with a bar of presets and Done");
  if (SHOTS) await pC.screenshot({path:path.join(SHOTS, "arrange-mode-wide.png")});
  const colBefore = await pC.evaluate(() => JSON.stringify(settings.collapsed));
  await pC.locator("#wl-sec > .sec-h").click(); await advC(300, 100);
  check(await pC.evaluate(() => JSON.stringify(settings.collapsed)) === colBefore, "in Arrange mode a click on a header doesn't collapse anything");
  const s0 = cC.snap; await advC(45000, 5000);
  check(cC.snap === s0, "the pulse fetches nothing while Arrange mode hides it");
  await pC.locator('#arrBar [data-arr="trading"]').click(); await advC(400, 200);
  check(await pC.evaluate(() => settings.layout[0] === "pulse" || settings.layout[0] === "radar") && await pC.evaluate(() => settings.board == null), "the Trading day preset puts the trading sections first");
  await pC.locator('#arrBar [data-arr="undo"]').click(); await advC(400, 200);
  check(JSON.stringify(await colsOf(pC)) === JSON.stringify(keep), "Undo puts the board back");
  await pC.locator('#arrBar [data-arr="done"]').click(); await advC(400, 200);
  check(await pC.evaluate(() => !document.body.classList.contains("arranging") && !document.getElementById("arrBar")), "Done leaves Arrange mode");
  // Settings → Layout shows the same columns, and Reset puts everything back
  await pC.evaluate(() => openSheet("layout")); await advC(300, 100);
  const ly = await pC.evaluate(() => [...document.querySelectorAll("#lyList > .ly-col")].map(c => [...c.querySelectorAll(".ly-row")].map(r => r.dataset.ly).filter(k => !settings.hideSec[k])));
  check(JSON.stringify(ly) === JSON.stringify(keep), "Settings → Layout shows the same three columns");
  await pC.locator('.ly-row[data-ly="news"] [data-lymv$=":left"]').click().catch(() => {}); await advC(300, 100);
  check(JSON.stringify(await pC.evaluate(() => [...document.querySelectorAll("#lyList > .ly-col")].map(c => [...c.querySelectorAll(".ly-row")].map(r => r.dataset.ly)))) === JSON.stringify(await colsOf(pC)), "a move in Settings shows on the main screen at once");
  await pC.locator("#lyReset").click(); await advC(300, 100);
  check(await pC.evaluate(() => settings.board == null && settings.layout.slice(0, 5).join() === "news,portfolio,markets,watch,log"), "Reset to default resets the columns and the order");
  await pC.evaluate(() => closeSheet());
  check(errsC.length === 0, "no page errors in the wide checks" + (errsC.length ? ": " + [...new Set(errsC)].slice(0, 4).join(" | ") : ""));
  await ctxC.close();
}
/* ===== PULSE HARNESS END ===== */

// (spacer)

/* ===== RADAR HARNESS BEGIN (6.3). Only this builder edits between BEGIN and END. ===== */
/* ---------- 6.3: the in-play radar (synthetic Alpaca and Finnhub answers; every ticker's price and volume here is made up) ---------- */
console.log("In-play radar (6.3)");
{
  const T_OPEN = Date.parse("2026-11-10T15:45:00Z");   // 10:45 New York, a Tuesday: 75 minutes into the session
  const T_PRE = Date.parse("2026-11-10T13:30:00Z");    // 8:30 the same morning
  const T_SAT = Date.parse("2026-11-14T15:00:00Z");    // the Saturday after
  Object.keys(px).forEach(k => delete px[k]); pcFix.F = 12.4;   // one low-priced ticker, for the price filter
  ["AAA", "BBB", "CCC"].forEach(s => { px[s] = +(pcOf(s) * ({AAA:1.07, BBB:1.02, CCC:0.955})[s]).toFixed(2); });   // Finnhub's answer for the same tickers (the no-key part)
  const volOf = s => ({AAA:1e6, BBB:8e5, CCC:6e5})[s] ?? 2e5 + hash(s) % 8e5;   // every day's volume, so the 20-day average is this number
  /* what each ticker is doing, as multiples of its previous close: o open, c price, hi/lo, vw VWAP; rv volume against usual;
     surge: the last minute against its usual pace; pre: the pre-market trade against the last close */
  const SC = {AAA:{o:1.04, c:1.06, hi:1.062, lo:1.038, vw:1.05, rv:4.2, surge:12, pre:0.05}, BBB:{o:1.05, c:1.02, hi:1.053, lo:1.017, vw:1.035, rv:2.4, pre:-0.03},
    CCC:{o:0.97, c:0.955, hi:0.972, lo:0.95, vw:0.96, rv:2.6, pre:0.002}, F:{o:1.001, c:1.012, hi:1.014, lo:0.999, vw:1.008, rv:3, pre:0.004}, SPY:{o:1.001, c:1.004, hi:1.006, lo:0.999, vw:1.002, rv:1, pre:0.003}};
  const scOf = s => SC[s] || (k => ({o:1 + k / 3, c:1 + k, hi:1 + Math.max(k, k / 3) + 0.002, lo:1 + Math.min(k, k / 3) - 0.002, vw:1 + k / 2, rv:0.45 + (hash(s + "v") % 10) / 10, pre:k / 2}))(((hash(s) % 17) - 8) / 500);
  const r2 = (v, s) => +v.toFixed(pcOf(s) < 1 ? 4 : 2);
  const sessBar = (s, d) => { const pc = pcOf(s), sc = scOf(s); return {t:d + "T05:00:00Z", o:r2(pc * sc.o, s), h:r2(pc * sc.hi, s), l:r2(pc * sc.lo, s), c:r2(pc * sc.c, s), v:Math.round(sc.rv * volOf(s)), vw:r2(pc * sc.vw, s)}; };
  // a calm year of daily bars up to the session before `sess`: closes within 3% of the last close, the same volume every day
  const yearBars = (s, sess) => { const out = [], pc = pcOf(s); let d = sess;
    for (let i = 0; i < 262; i++) { d = E.prevTradingDay(d); const c = r2(pc * (1 + 0.03 * Math.sin(i / 11)), s); out.push({t:d + "T05:00:00Z", o:c, h:r2(c * 1.008, s), l:r2(c * 0.992, s), c, v:volOf(s), vw:c}); }
    return out.reverse(); };
  const snapOf = (s, t) => {
    const ph = E.radarPhase(t), pc = pcOf(s), sc = scOf(s), db = sessBar(s, ph.sess), iso = ms => new Date(ms).toISOString();
    const out = {dailyBar:db, prevDailyBar:{t:E.prevTradingDay(ph.sess) + "T05:00:00Z", o:pc, h:r2(pc * 1.008, s), l:r2(pc * 0.992, s), c:pc, v:volOf(s), vw:pc}};
    if (ph.ph === "open") { const m = ph.mins - 570; db.v = Math.round(sc.rv * volOf(s) * E.radarDayFrac(m));
      out.latestTrade = {t:iso(t - 2000), p:db.c};
      out.minuteBar = {t:iso(Math.floor((t - 60e3) / 60e3) * 60e3), o:db.c, h:db.c, l:db.c, c:db.c, v:Math.round((sc.surge || 1) * volOf(s) * (E.radarDayFrac(m) - E.radarDayFrac(m - 1)))}; }
    else if (ph.ph === "pre") out.latestTrade = {t:iso(t - 5000), p:r2(db.c * (1 + sc.pre), s)};
    else out.latestTrade = {t:iso(E.etMs(ph.sess, 959) + 50e3), p:db.c};
    return out;
  };
  const open = async (t0, width) => {
    const ctx = await browser.newContext({viewport:{width, height:900}, timezoneId:"America/Chicago"}), p = await ctx.newPage(); await mock(p);
    const errs = [], rc = {snap:0, bars:0, er:0}; let t = t0;
    p.on("pageerror", e => errs.push(e.message)); p.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs.push(m.text()); });
    await p.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
      const u = new URL(route.request().url()), syms = (u.searchParams.get("symbols") || "").split(",").filter(Boolean);
      if (u.pathname.includes("/news")) return route.fulfill({json:{news:[{id:9001, headline:"AAA lands a made-up order", summary:"", url:"https://example.com/radar/1", created_at:new Date(t - 12 * 60e3).toISOString(), symbols:["AAA"], source:"testwire"}]}});
      if (u.pathname.includes("/crypto/")) return route.fulfill({json:{snapshots:{}, bars:{}}});
      if (u.pathname.endsWith("snapshots")) { if (syms.includes("AAPL") || syms.includes("BABA")) rc.snap++;   // MW's own fast prices never ask for these two
        return route.fulfill({json:Object.fromEntries(syms.map(s => [s, snapOf(s, t)]))}); }
      if (u.pathname.endsWith("bars")) { rc.bars++; const today = E.etDateOf(t), sess = E.lastSessionDate(t);
        return route.fulfill({json:{bars:Object.fromEntries(syms.map(s => [s, [...yearBars(s, sess), ...(sess < today ? [sessBar(s, sess)] : [])]])), next_page_token:null}}); }
      return route.fulfill({json:{}});
    });
    await p.route(/https:\/\/finnhub\.io\/api\/v1\/calendar\/earnings.*/, route => { const u = new URL(route.request().url()), today = E.etDateOf(t);
      if (u.searchParams.get("to") === today) rc.er++;   // the radar asks for yesterday and today; MW's own calendar asks five weeks ahead
      route.fulfill({json:{earningsCalendar:[{symbol:"BBB", date:today, hour:"bmo"}, {symbol:"NVDA", date:E.prevTradingDay(today), hour:"amc"}]}}); });
    await p.addInitScript(() => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60, theme:"dark", sound:"off"})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
      localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", levels:[], dayDrop:30, near:0}, {sym:"BBB", levels:[], dayDrop:30, near:0}, {sym:"CCC", levels:[], dayDrop:30, near:0}]})); });
    await p.clock.install({time:t});
    const adv = async (ms, step = 1000) => { for (let x = 0; x < ms; x += step) { t += step; simNow = t; await p.clock.runFor(step); await p.waitForTimeout(25); } };
    simNow = t; await p.goto(BASE);
    return {ctx, p, errs, rc, adv, now: () => t};
  };
  const syms = p => p.locator("#radar-body .radar-row").evaluateAll(els => els.map(e => e.dataset.chart));
  const tagsOf = (p, s) => p.locator(`#radar-body .radar-row[data-chart="${s}"] .radar-tag`).allInnerTexts();
  const cell = async (p, s, c) => (await p.locator(`#radar-body .radar-row[data-chart="${s}"] ${c}`).innerText()).replace(/\s+/g, " ").trim();
  const shotR = async (p, name, sel) => { if (!SHOTS) return; await p.mouse.move(2, 2); await p.waitForTimeout(700);
    if (sel) return p.locator(sel).screenshot({path:path.join(SHOTS, name + ".png")});
    const size = p.viewportSize(), h = await p.evaluate(() => Math.max(document.querySelector("main").scrollHeight + 80, 900));
    await p.setViewportSize({width:size.width, height:Math.min(h, 4200)}); await p.waitForTimeout(250);
    await p.screenshot({path:path.join(SHOTS, name + ".png")});
    await p.locator("#radar-sec").screenshot({path:path.join(SHOTS, name + "-section.png")}); await p.setViewportSize(size); };
  const pctOf = s => (r2(pcOf(s) * scOf(s).c, s) / pcOf(s) - 1) * 100, rsTxt = s => { const d = pctOf(s) - pctOf("SPY"); return "vs SPY " + E.sgn(d) + Math.abs(d).toFixed(2) + " pts"; };
  const pair = s => { const pc = pcOf(s), c = r2(pc * scOf(s).c, s); return E.sgn(c - pc) + "$" + Math.abs(c - pc).toFixed(2) + " " + E.fmtPct((c / pc - 1) * 100); };

  /* --- market hours --- */
  const A = await open(T_OPEN, 440), pR = A.p;
  await A.adv(40000);
  check(await pR.locator('#radar-sec .sec-t').innerText().then(x => /in-play radar/i.test(x)) && await pR.locator("#radar-sec.collapsed").count() === 1, "the radar is its own section and starts closed the first time");
  check((await pR.locator("#radar-sum").innerText()).trim() === "Open to scan" && A.rc.snap === 0 && A.rc.bars === 0 && A.rc.er === 0, `closed, it says "Open to scan" and fetches nothing (${A.rc.snap} snapshot, ${A.rc.bars} bar calls in 40 s)`);
  check(await pR.evaluate(() => { openSheet("layout"); const x = document.getElementById("shBody").innerText; closeSheet(); return /In-play radar/i.test(x); }).catch(() => false), "Settings → Layout lists it with the other sections");
  await pR.locator('#radar-sec .sec-h').click(); await A.adv(7000);
  check(A.rc.snap === 2, `opening it scans the universe in ${A.rc.snap} snapshot calls (100 tickers each)`);
  check(A.rc.bars >= 2 && A.rc.bars <= 6, `the 20-day averages come from daily bars once (${A.rc.bars} calls)`);
  let order = await syms(pR);
  check(order.length === 10 && order.slice(0, 4).join() === "AAA,F,CCC,BBB", "In play ranks by relative volume, busiest first (" + order.slice(0, 5).join(", ") + ")");
  check(await cell(pR, "AAA", ".radar-rv") === "4.2×" && await pR.locator('#radar-body .radar-row[data-chart="AAA"] .radar-bar i').evaluate(e => Math.round(parseFloat(e.style.width))) === 84, "relative volume is today's volume against the usual for this time of day (AAA " + await cell(pR, "AAA", ".radar-rv") + ")");
  check(/usual volume for this time of day/.test(await pR.locator('#radar-body .radar-row[data-chart="AAA"] .radar-rv').getAttribute("data-tip")) , "the volume cell explains itself on hover, with the shares behind it");
  check(await cell(pR, "AAA", ".radar-p") === E.fmt$(r2(pcOf("AAA") * 1.06, "AAA")) && await cell(pR, "AAA", ".radar-c") === pair("AAA"), "a row shows the price, then the day's change in dollars for one share and percent (" + await cell(pR, "AAA", ".radar-c") + ")");
  const tA = await tagsOf(pR, "AAA"), tB = await tagsOf(pR, "BBB"), tC = await tagsOf(pR, "CCC");
  check(["Volume surge", "News", "Unusual volume", "Gap up holding", "New 52-wk high", "Above VWAP"].every(x => tA.includes(x)) && tA.some(x => /^Range \d\.\d× ATR$/.test(x)), "AAA's tags: " + tA.join(" · "));
  check(["Earnings today", "Unusual volume", "Gap up fading", "Below VWAP"].every(x => tB.includes(x)), "BBB's tags: " + tB.join(" · "));
  check(["Unusual volume", "Gap down holding", "New 52-wk low", "Below VWAP"].every(x => tC.includes(x)), "CCC's tags: " + tC.join(" · "));
  check(await pR.locator("#radar-body .radar-tag").evaluateAll(els => els.length > 10 && els.every(e => (e.dataset.tip || "").length > 20)), "every tag has a one-sentence explanation");
  check(/AAA lands a made-up order/.test(await pR.locator('#radar-body .radar-row[data-chart="AAA"] .radar-tag[data-rdt="news"]').getAttribute("data-tip")), "the News tag carries the headline from MW's live tape");
  check((await pR.locator("#radar-sum").innerText()).replace(/\s+/g, " ").trim() === "4 in play" && (await pR.locator("#radar-body .radar-ses").innerText()).trim() === "Market open", "the header counts what is in play and the session is labelled (" + (await pR.locator("#radar-sum").innerText()).trim() + ")");
  // the scope
  const sc = await pR.evaluate(() => { const d = s => document.querySelector(`#radar-body .radar-dot[data-chart="${s}"]`), r = s => d(s).getBoundingClientRect(), box = document.querySelector("#radar-body .radar-scope").getBoundingClientRect();
    return {n: document.querySelectorAll("#radar-body .radar-dot").length, cls: d("AAA").className, lab: d("AAA").textContent, above: r("AAA").top < r("SPY").top - 20, right: r("AAA").left > r("SPY").left + 20, left: r("CCC").left < r("SPY").left - 20,
      inside: [...document.querySelectorAll("#radar-body .radar-dot")].every(e => { const b = e.getBoundingClientRect(); return b.left >= box.left - 1 && b.right <= box.right + 1 && b.top >= box.top - 1 && b.bottom <= box.bottom + 1; }), tip: d("AAA").dataset.tip}; });
  check(sc.n >= 140 && sc.inside, `the scope plots every ticker once (${sc.n} dots), all inside it`);
  check(sc.above && sc.right && sc.left, "a dot sits higher for more volume, right for a gain and left for a loss");
  check(/\bhot\b/.test(sc.cls) && /\bmine\b/.test(sc.cls) && /\bping\b/.test(sc.cls) && sc.lab === "AAA" && /4\.2× its usual volume/.test(sc.tip), "your own busiest ticker is ringed, named, and pulses on a volume surge");
  check(/AAA/.test(await pR.locator("#radar-body .radar-pings").innerText()) && await pR.locator('#radar-body .radar-row.surge[data-chart="AAA"]').count() === 1, "a volume surge is flagged on the row and listed under the scope (on screen only)");
  await shotR(pR, "radar-1-dark-440"); await shotR(pR, "radar-5-scope", "#radar-body .radar-scope");
  // calm: two calls every 30 s, prices follow each read, the order waits a minute and ignores near-ties
  const n0 = A.rc.snap, b0 = A.rc.bars; SC.AAA.c = 1.07; SC.AAA.hi = 1.072; SC.BBB.rv = 2.78;
  await A.adv(34000, 2000);
  check(await cell(pR, "AAA", ".radar-p") === E.fmt$(r2(pcOf("AAA") * 1.07, "AAA")), "a new price shows with the next read (" + await cell(pR, "AAA", ".radar-p") + ")");
  await A.adv(36000, 2000);
  check(A.rc.snap - n0 >= 4 && A.rc.snap - n0 <= 5 && A.rc.bars === b0, `two snapshot calls every 30 s while open (${A.rc.snap - n0} in 70 s), and no more daily bars`);
  order = await syms(pR);
  check(order.slice(0, 4).join() === "AAA,F,CCC,BBB" && await cell(pR, "BBB", ".radar-rv") === "2.8×", "a near-tie does not reshuffle the rows (BBB 2.8× stays under CCC 2.6×)");
  SC.BBB.rv = 3.6; await A.adv(70000, 2000);
  order = await syms(pR);
  check(order.slice(0, 4).join() === "AAA,BBB,F,CCC", "a real change moves the row on the next one-minute ranking (" + order.slice(0, 4).join(", ") + ")");
  // leaders and laggards against SPY
  await pR.locator('#radar-body [data-rdv="rs"]').click(); await A.adv(600, 200);
  const gh = await pR.locator("#radar-body .radar-gh").allInnerTexts(), rs = await syms(pR);
  check(gh.length === 2 && /Leading the market/.test(gh[0]) && gh[0].includes("SPY " + E.fmtPct(pctOf("SPY"))) && /Lagging the market/.test(gh[1]), "Leaders / laggards splits the list around SPY (" + gh.join(" | ").replace(/\s+/g, " ") + ")");
  check(rs[0] === "AAA" && rs[5] === "CCC" && rs.length === 10 && (await tagsOf(pR, "AAA"))[0] === rsTxt("AAA") && (await tagsOf(pR, "CCC"))[0] === rsTxt("CCC"), "the leader and the laggard lead their halves, with the gap to SPY in points (" + (await tagsOf(pR, "AAA"))[0] + ", " + (await tagsOf(pR, "CCC"))[0] + ")");
  // mine
  await shotR(pR, "radar-8-leaders");
  await pR.locator('#radar-body [data-rdv="mine"]').click(); await A.adv(600, 200);
  check((await syms(pR)).join() === "AAA,BBB,CCC" && await pR.locator("#radar-body .radar-add").count() === 0 && await pR.locator("#radar-body .radar-me").count() === 3 && await pR.locator("#radar-body .radar-dot").count() === 3, "Mine lists only your watchlist and holdings, in the list and on the scope");
  // + adds to the watchlist; a click opens the chart
  await pR.locator('#radar-body [data-rdv="inplay"]').click(); await A.adv(600, 200);
  check(await pR.locator('#radar-body .radar-row[data-chart="F"] .radar-add').count() === 1 && await pR.locator('#radar-body .radar-row[data-chart="AAA"] .radar-add').count() === 0, "a ticker that is not on your watchlist offers +");
  await pR.locator('#radar-body .radar-row[data-chart="F"] .radar-add').click(); await A.adv(1500, 250);
  check(await pR.evaluate(() => cfg.watch.some(w => w.sym === "F") && document.getElementById("chart").classList.contains("hide")) && await pR.locator('#radar-body .radar-row[data-chart="F"] .radar-add').count() === 0 && await pR.locator('#radar-body .radar-row[data-chart="F"] .radar-me').count() === 1, "+ adds it to the watchlist, marks the row, and does not open the chart");
  await pR.locator('#radar-body .radar-row[data-chart="CCC"] .radar-p').click(); await A.adv(800, 200);
  check(await pR.locator("#chart:not(.hide)").count() === 1 && (await pR.locator("#chSym").innerText()).trim() === "CCC", "clicking a row opens that ticker's chart");
  await pR.keyboard.press("Escape"); await A.adv(300, 100);
  await pR.locator('#radar-body .radar-row[data-chart="AAA"]').focus(); await pR.keyboard.press("ArrowDown"); await pR.keyboard.press("Enter"); await A.adv(800, 200);
  check(await pR.locator("#chart:not(.hide)").count() === 1 && (await pR.locator("#chSym").innerText()).trim() === "BBB", "the rows work from the keyboard (↓ then Enter)");
  await pR.keyboard.press("Escape"); await A.adv(300, 100);
  await pR.locator('#radar-body .radar-scope .radar-dot[data-chart="AAA"]').click({force:true}); await A.adv(800, 200);
  check(await pR.locator("#chart:not(.hide)").count() === 1 && (await pR.locator("#chSym").innerText()).trim() === "AAA", "and so does a dot on the scope");
  await pR.keyboard.press("Escape"); await A.adv(300, 100);
  // filters
  await pR.locator('#radar-body [data-rdact="filt"]').click(); await pR.locator('#radar-body [data-rdf="minPx"]').selectOption("20"); await A.adv(600, 200);
  order = await syms(pR);
  check(!order.includes("F") && order.length === 10 && await pR.locator('#radar-body [data-rdact="filt"].set').count() === 1 && await pR.locator('#radar-body .radar-dot[data-chart="F"]').count() === 0, "the price filter drops a $12 ticker from the list and the scope, and the filter button shows it is on");
  await pR.locator('#radar-body [data-rdact="clear"]').first().click(); await A.adv(600, 200);
  check((await syms(pR)).includes("F") && await pR.locator('#radar-body [data-rdact="filt"].set').count() === 0, "Clear brings it back");
  await pR.locator('#radar-body [data-rdact="filt"]').click(); await A.adv(300, 100);
  // wide, narrow, light
  await pR.setViewportSize({width:1400, height:900}); await A.adv(1500, 500);
  check(await pR.evaluate(() => document.body.classList.contains("wide") && !!document.querySelector("#cols #radar-sec") && document.querySelectorAll("#radar-body .radar-row").length === 10), "on a wide window it takes its place in the columns");
  await shotR(pR, "radar-2-dark-1400");
  for (const w of [440, 380]) {
    await pR.setViewportSize({width:w, height:900}); await A.adv(1500, 500);
    const cut = await pR.evaluate(() => { const bad = [], L = document.querySelector("#radar-body .radar-list"), R = document.querySelector("#radar-body .radar").getBoundingClientRect();
      if (L.scrollWidth > L.clientWidth + 1) bad.push("list");
      document.querySelectorAll("#radar-body .radar-row > span, #radar-body .radar-top, #radar-body .radar-st, #radar-body .radar-cap > span").forEach(e => { if (e.offsetParent && (e.scrollWidth > e.clientWidth + 1 || e.getBoundingClientRect().right > R.right + 13)) bad.push(e.className + ":" + e.textContent.trim().slice(0, 16)); });
      return bad; });
    check(cut.length === 0, `at ${w} px nothing in the radar is cut or pushed off the side` + (cut.length ? ": " + cut.slice(0, 5).join(" | ") : ""));
  }
  check(await pR.evaluate(() => getComputedStyle(document.querySelector("#radar-body .radar-bar")).display === "none" && !!document.querySelector('#radar-body .radar-row .radar-rv b')), "at 380 px the volume bar steps aside and the number stays");
  await shotR(pR, "radar-6-dark-380");
  await pR.setViewportSize({width:440, height:900});
  await pR.evaluate(() => { settings.theme = "light"; saveSettings(); document.documentElement.dataset.theme = "light"; renderAll(); }); await A.adv(800, 200);
  await shotR(pR, "radar-3-light-440");
  await pR.evaluate(() => { settings.theme = "dark"; saveSettings(); document.documentElement.dataset.theme = "dark"; renderAll(); });
  // closed again: nothing more is fetched
  await pR.locator('#radar-sec .sec-h').click(); await A.adv(1000, 500);
  const n1 = A.rc.snap; await A.adv(70000, 5000);
  check(A.rc.snap === n1 && (await pR.locator("#radar-sum").innerText()).trim() === "Open to scan", "closed again, it stops asking Alpaca (0 calls in 70 s)");
  // without an Alpaca key: a friendly note, and your own tickers from the prices MW already has
  await pR.evaluate(() => { settings.alpKey = ""; settings.alpSec = ""; settings.collapsed.radar = false; saveSettings(); renderAll(); }); await A.adv(40000, 5000);
  const noKey = (await pR.locator("#radar-body .radar-note").innerText()).replace(/\s+/g, " ");
  check(/Add your free Alpaca key to scan the market/.test(noKey) && /no volume/.test(noKey) && await pR.locator('#radar-body .radar-note [data-open="general"]').count() === 1, "without an Alpaca key it says what the key adds and offers Settings");
  check((await syms(pR)).length === 4 && (await pR.locator("#radar-body .radar-rv").allInnerTexts()).every(x => x.trim() === "—") && await pR.locator("#radar-body .radar-scope.hide").count() === 1 && await pR.locator("#radar-body .seg.hide").count() === 1 && A.rc.snap === n1,
    "and still lists your own tickers by today's move, with no volume column, no scope and no new calls");
  check(/^[+−]\$\d/.test(await cell(pR, "AAA", ".radar-c")), "those rows keep MW's dollars-then-percent change (" + await cell(pR, "AAA", ".radar-c") + ")");
  await shotR(pR, "radar-4-no-key");
  await pR.evaluate(() => { cfg.watch = []; cfg.holdings = []; saveCfg(); renderAll(); }); await A.adv(800, 200);
  check(/No tickers yet/.test(await pR.locator("#radar-body .radar-list").innerText()), "with no key and no tickers it points to the watchlist");
  check(A.rc.er <= 1, `the earnings calendar for yesterday and today costs at most one Finnhub call, in MW's background lane (${A.rc.er})`);
  check(A.errs.length === 0, "no page errors in the radar checks" + (A.errs.length ? ": " + [...new Set(A.errs)].slice(0, 4).join(" | ") : ""));
  await A.ctx.close();

  /* --- pre-market: volume has not started counting, so the move since the last close ranks --- */
  SC.AAA.c = 1.06; SC.AAA.hi = 1.062; SC.BBB.rv = 2.4;
  const B = await open(T_PRE, 440), pP = B.p;
  await B.adv(6000); await pP.locator('#radar-sec .sec-h').click(); await B.adv(7000);
  const po = await syms(pP);
  check((await pP.locator("#radar-body .radar-ses").innerText()).trim() === "Pre-market" && /ranked by gap from the close/.test(await pP.locator("#radar-body .radar-stx").innerText()), "before the open the radar says Pre-market and what it ranks by");
  check(po[0] === "AAA" && po[1] === "BBB" && (await tagsOf(pP, "AAA")).includes("Gapping up") && (await tagsOf(pP, "BBB")).includes("Gapping down") && (await tagsOf(pP, "AAA")).includes("Heavy volume last session"), "the biggest pre-market moves lead, tagged Gapping up / down (" + po.slice(0, 3).join(", ") + ": " + (await tagsOf(pP, "AAA")).join(" · ") + ")");
  const lastC = r2(pcOf("AAA") * 1.06, "AAA"), preC = r2(lastC * 1.05, "AAA");
  check(await cell(pP, "AAA", ".radar-p") === E.fmt$(preC) && /pre-market trade/.test(await pP.locator('#radar-body .radar-row[data-chart="AAA"] .radar-p span').getAttribute("data-tip")) && await cell(pP, "AAA", ".radar-c") === "+$" + (preC - lastC).toFixed(2) + " " + E.fmtPct((preC / lastC - 1) * 100), "the price is the pre-market trade, against the last close (" + await cell(pP, "AAA", ".radar-p") + " " + await cell(pP, "AAA", ".radar-c") + ")");
  check(await pP.locator("#radar-body .radar-scope.hide").count() === 1 && /gapping/.test(await pP.locator("#radar-sum").innerText()) && /Since close/i.test(await pP.locator("#radar-body .radar-cap").innerText()), "the scope waits for the open, and the columns are relabelled");
  await shotR(pP, "radar-7-premarket");
  check(B.errs.length === 0, "no page errors before the open" + (B.errs.length ? ": " + [...new Set(B.errs)].slice(0, 4).join(" | ") : ""));
  await B.ctx.close();

  /* --- the weekend: the last session's list, read once --- */
  const C = await open(T_SAT, 440), pC = C.p;
  await C.adv(6000); await pC.locator('#radar-sec .sec-h').click(); await C.adv(8000);
  check((await pC.locator("#radar-body .radar-ses").innerText()).trim() === "Last session · Fri, 11/13" && (await syms(pC))[0] === "AAA" && await cell(pC, "AAA", ".radar-rv") === "4.2×", "with the market closed it shows the last session's list, labelled (" + (await pC.locator("#radar-body .radar-ses").innerText()).trim() + ")");
  check(/Traded 4\.2× its 20-day average volume in the last session/.test(await pC.locator('#radar-body .radar-row[data-chart="AAA"] .radar-tag[data-rdt="vol"]').getAttribute("data-tip")) && /Last session/.test(await pC.locator("#radar-sum").innerText()), "and its figures are the full day's, said in the past tense");
  const c0 = C.rc.snap; await C.adv(150000, 5000);
  check(c0 === 2 && C.rc.snap === 2, `closed, it reads the market once and then rests (${C.rc.snap} snapshot calls in 2.5 minutes)`);
  check(C.errs.length === 0, "no page errors on the weekend" + (C.errs.length ? ": " + [...new Set(C.errs)].slice(0, 4).join(" | ") : ""));
  await C.ctx.close();
  delete pcFix.F;
}
/* ===== RADAR HARNESS END ===== */

// (spacer)

/* ===== PLAN HARNESS BEGIN (6.3). Only this builder edits between BEGIN and END. ===== */
/* Game plan: made-up tickers (AAA, BBB, SPY, QQQ) and prices, a fake clock, Playwright route mocks for Alpaca.
   Runs at 10:00 AM New York time on Mon 2026-12-07 (two days before the Fed's December decision), then on the
   decision day itself, then without an Alpaca key. */
console.log("Game plan (6.3)");
{
  const mk = async (start, settingsExtra, o = {}) => {
    const st = {now:Date.parse(start), log:[], vw:{}, alpDeny:false, bars5:true};
    const ctx = await browser.newContext({viewport:{width:o.w || 440, height:o.h || 900}, timezoneId:"America/Chicago", colorScheme: o.light ? "light" : "dark"});
    const p = await ctx.newPage(); await mock(p);
    const errs = []; p.on("pageerror", e => errs.push(e.message)); p.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs.push(m.text()); });
    if (!o.noAlp) await p.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
      const u = new URL(route.request().url()), syms = (u.searchParams.get("symbols") || "").split(",").filter(Boolean), today = E.etDateOf(st.now), at = (h, m) => new Date(E.etMs(today, h * 60 + m)).toISOString();
      st.log.push({path:u.pathname, tf:u.searchParams.get("timeframe"), n:syms.length, t:st.now, hdr:route.request().headers()["apca-api-key-id"], feed:u.searchParams.get("feed")});
      if (st.alpDeny) return route.fulfill({status:403, json:{message:"forbidden"}});
      if (u.pathname.includes("/v1beta1/news")) return route.fulfill({json:{news:[]}});
      if (u.pathname.includes("/crypto/")) return route.fulfill({json:{snapshots:{}, bars:{}}});
      if (u.pathname.endsWith("/snapshots")) return route.fulfill({json:Object.fromEntries(syms.map(s => { const c = priceOf(s), pc = pcOf(s);
        return [s, {latestTrade:{p:c, t:new Date(st.now - 1500).toISOString(), s:100}, dailyBar:{t:today + "T05:00:00Z", o:pc, h:Math.max(pc, c), l:Math.min(pc, c), c, v:1e5, vw:st.vw[s] ?? +(pc * 1.005).toFixed(2)}, prevDailyBar:{t:E.prevTradingDay(today) + "T05:00:00Z", o:pc, h:pc, l:pc, c:pc, v:1e5}}]; }))});
      if (u.pathname.endsWith("/bars") && u.searchParams.get("timeframe") === "1Day")
        return route.fulfill({json:{bars:Object.fromEntries(syms.map(s => [s, dailyBars(s, today).slice(0, 300).reverse().map(b => ({t:b.datetime + "T05:00:00Z", o:+b.open, h:+b.high, l:+b.low, c:+b.close, v:+b.volume}))])), next_page_token:null}});
      if (u.pathname.endsWith("/bars") && u.searchParams.get("timeframe") === "5Min") {
        const bar = (t, h, l) => ({t, o:l, h, l, c:h, v:1000});
        return route.fulfill({json:{bars:Object.fromEntries(syms.map(s => { const pc = pcOf(s), f = x => +(pc * x).toFixed(2);
          return [s, st.bars5 ? [bar(at(4, 0), f(1.002), f(0.995)), bar(at(8, 0), f(1.012), f(0.99)), bar(at(9, 25), f(1.008), f(1.0)), bar(at(9, 30), f(1.015), f(1.005)), bar(at(9, 35), f(1.02), f(1.01)), bar(at(9, 40), f(1.018), f(1.012))] : []]; })), next_page_token:null}}); }
      return route.fulfill({json:{}});
    });
    await p.addInitScript(([ex]) => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify(Object.assign({key:"test", refresh:60, sound:"off", theme:"dark"}, ex))); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
      localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", levels:[], dayDrop:3}, {sym:"BBB", levels:[], dayDrop:3}]})); }, [settingsExtra]);
    await p.clock.install({time:st.now});
    const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { st.now += step; simNow = st.now; await p.clock.runFor(step); await p.waitForTimeout(25); } };
    simNow = st.now; Object.keys(px).forEach(k => delete px[k]);
    return {ctx, p, st, errs, adv};
  };
  const shotPlan = async (p, name, w) => { if (!SHOTS) return; const vh = p.viewportSize().height; await p.setViewportSize({width:w, height:2600}); await p.waitForTimeout(250);
    await p.locator("#plan-sec").screenshot({path:path.join(SHOTS, name + ".png")}); await p.setViewportSize({width:w, height:vh}); };
  const barsCalls = st => st.log.filter(c => /\/bars$/.test(c.path));
  const rowTxt = (p, s) => p.locator(`#plan-body .pl-row[data-k="${s}"]`).innerText();

  /* --- 1. a normal Monday, key present: starts closed, fetches nothing until opened --- */
  const A = await mk("2026-12-07T14:50:00Z", {alpKey:"test-key-id", alpSec:"test-secret"});
  {
    const {p, st, errs, adv} = A, today = "2026-12-07";
    const dB = dailyBars("AAA", today)[0], pdhA = +dB.high;
    px.AAA = +(pdhA * 1.004).toFixed(2);   // just above yesterday's high
    await p.goto(BASE); await adv(12000);
    check(await p.locator("#plan-sec").count() === 1 && /^game plan$/i.test(await p.locator("#plan-sec .sec-t").innerText()), "Game plan is a section with its own header");
    check(await p.locator("#plan-sec.collapsed").count() === 1, "Game plan starts closed the first time");
    check(/FOMC decision in 2d \d+h/.test(await p.locator("#plan-sum").innerText()), "the closed header still counts down to the next big event: " + (await p.locator("#plan-sum").innerText()));
    await adv(60000, 5000);
    check(barsCalls(st).length === 0, "closed: not one bars call to Alpaca (" + barsCalls(st).length + ")");
    const layoutNames = await p.evaluate(() => layoutOrder().map(k => SEC_NAMES[k]));
    check(layoutNames.includes("Game plan"), "Settings → Layout lists it with the others (" + layoutNames.join(", ") + ")");
    // open it
    await p.locator('#plan-sec [data-toggle="plan"]').click(); await adv(20000, 1000);
    check(await p.locator("#plan-sec.collapsed").count() === 0 && await p.locator("#plan-body .pl").count() === 1, "opening it draws the sheet");
    const nb = barsCalls(st);
    check(nb.some(c => c.tf === "1Day") && nb.some(c => c.tf === "5Min"), "opening it asks for daily bars and 5-minute bars (" + nb.map(c => c.tf + "×" + c.n).join(", ") + ")");
    check(nb.every(c => c.hdr === "test-key-id" && c.feed === "iex"), "the keys go in Alpaca's headers, on the free IEX feed");
    check(nb.filter(c => c.tf === "1Day").length === 1 && nb.filter(c => c.tf === "5Min").length === 1, "one call each, not one per ticker");
    // next up
    const cards = await p.locator("#pl-cards .pl-nx").allInnerTexts();
    check(cards.length >= 3 && /FOMC decision/.test(cards[0]) && /2d \d+h/.test(cards[0]), "the first card is the Fed with a live countdown: " + cards[0].replace(/\n+/g, " | "));
    check(await p.locator("#pl-cards .pl-nx.fed").count() >= 1, "Fed cards stand out");
    check(/CPI/.test(cards.join("|")) && /Quad witching/.test(cards.join("|")), "CPI and quad witching are next up too");
    check(/Dec 9/.test(cards[0]) && /1:00 PM CST/.test(cards[0]), "the 2:00 PM ET decision shows in your time zone: 1:00 PM CST");
    // the calendar
    const list = await p.locator("#pl-list").innerText();
    check(/Dec 8/.test(list) && /Dec 9/.test(list) && /FOMC decision/.test(list) && /FOMC meeting, day 1/.test(list) && /projections/i.test(list), "the list has both Fed days, with the new-projections note");
    check(/7:30 AM[\s\S]*CPI/.test(list) && /November/.test(list), "CPI at 7:30 AM CST (8:30 ET), with the month it covers");
    check(/Quad witching/.test(list) && /Dec 18/.test(list), "options expiration on the third Friday (Dec 18 is quad witching)");
    check(await p.locator("#pl-list .pl-er.fed").count() === 2, "both FOMC days are marked");
    check(/FOMC minutes/.test(await p.locator("#pl-cov").innerText()), "the page says what is not published yet instead of guessing");
    check(await p.locator("#pl-list .pl-er.holiday").count() === 0, "no holiday inside this 14-day window");
    await p.locator('#pl-dy [data-pl-days="30"]').click(); await adv(500, 100);
    check(/Dec 24|Dec 25/.test(await p.locator("#pl-list").innerText()) && /Market closed/.test(await p.locator("#pl-list").innerText()) && /Early close/.test(await p.locator("#pl-list").innerText()), "30 days adds the Christmas closure and the early close");
    await p.locator('#pl-dy [data-pl-days="14"]').click(); await adv(300, 100);
    // levels
    const names = await p.locator("#pl-rows .pl-row").evaluateAll(els => els.map(e => e.dataset.k));
    check(names.join(",") === "SPY,QQQ,AAA,BBB", "All: SPY, QQQ, then your tickers, in order (" + names.join(",") + ")");
    const aaa = await rowTxt(p, "AAA");
    check(/Broke PDH/.test(aaa), "AAA just above yesterday's high says Broke PDH: " + aaa.replace(/\n+/g, " | "));
    const dn = await p.locator('#pl-rows .pl-row[data-k="AAA"] .pl-dn').innerText(), upT = await p.locator('#pl-rows .pl-row[data-k="AAA"] .pl-up').innerText();
    check(/▲ 20d high/.test(upT) && /▼ OR15 high/.test(dn), "the nearest level above (20-day high) and below (opening-range high): " + upT + " / " + dn);
    check(/\+?[−-]?\$0\.\d\d [−-]0\.\d\d%/.test(dn), "distance is dollars then percent: " + dn);
    check(await p.locator('#pl-rows .pl-row[data-k="AAA"] .pl-lad .pl-t').count() >= 2 && await p.locator('#pl-rows .pl-row[data-k="AAA"] .pl-p').count() === 1, "the ladder has ticks and one price marker");
    check(/Above VWAP/.test(aaa), "VWAP from the snapshot shows (" + (aaa.match(/(Above|Below) VWAP/) || [""])[0] + ")");
    const bbb = await rowTxt(p, "BBB"), pcB = pcOf("BBB");
    px.BBB = +(pcB * 1.012).toFixed(2); await adv(12000, 1000);
    const bbb2 = await rowTxt(p, "BBB"); check(/Inside opening range/.test(bbb2), "BBB between the 15-minute high and low says Inside opening range: " + bbb2.replace(/\n+/g, " | "));
    check(await p.locator('#pl-rows .pl-c[title*="first 15 minutes"]').count() >= 1, "chip tips are one sentence that name the level");
    // hover text on every label
    const tipless = await p.locator("#pl-rows .pl-c").evaluateAll(els => els.filter(e => !(e.title || e.dataset.tip)).length);
    check(tipless === 0, "every label has a tooltip");
    // a crossing: AAA falls back under PDH and VWAP
    st.vw.AAA = +(pdhA * 1.0).toFixed(2); px.AAA = +(pdhA * 1.004).toFixed(2); await adv(40000, 1000);
    px.AAA = +(pdhA * 0.992).toFixed(2); await adv(20000, 1000);
    const flipped = await p.locator('#pl-rows .pl-row[data-k="AAA"] .pl-c.fresh').allInnerTexts();
    check(flipped.some(t => /Lost VWAP/.test(t)) && flipped.some(t => /Back under PDH/.test(t)), "crossing a level says so: " + flipped.join(" | "));
    check(await p.locator('#pl-rows .pl-row.hot[data-k="AAA"]').count() === 1, "a row with a fresh crossing is marked");
    // scope and filter
    await p.locator('#pl-sc [data-pl-sc="index"]').click(); await adv(500, 100);
    check(await p.locator("#pl-rows .pl-row").count() === 2, "Index shows SPY and QQQ only");
    await p.locator('#pl-sc [data-pl-sc="mine"]').click(); await adv(500, 100);
    check((await p.locator("#pl-rows .pl-row").evaluateAll(els => els.map(e => e.dataset.k))).join(",") === "AAA,BBB", "Mine shows your tickers");
    check(await p.evaluate(() => settings.plan && settings.plan.scope === "mine"), "the choice is remembered");
    await p.locator('#pl-sc [data-pl-sc="all"]').click(); await adv(500, 100);
    await p.locator("#pl-hotb").click(); await adv(300, 100);
    check(await p.locator("#pl-rows .pl-row").evaluateAll(els => els.every(e => e.classList.contains("hot"))) , "Needs a look keeps only rows that are near or just crossed a level");
    await p.locator("#pl-hotb").click(); await adv(300, 100);
    // expanding a row lists every level
    await p.locator('#pl-rows [data-pl-open="AAA"]').click(); await adv(300, 100);
    const ex = await p.locator('#pl-rows .pl-row[data-k="AAA"] .pl-ex').innerText();
    check(/Prior-day high/.test(ex) && /Prior-day low/.test(ex) && /Pre-market high/.test(ex) && /15-minute range high/.test(ex) && /20-day high/.test(ex) && /52-week high/.test(ex) && /Today's VWAP/.test(ex) && /Price now/.test(ex), "clicking a row lists every level around the price");
    await p.locator('#pl-rows [data-pl-open="AAA"]').click(); await adv(300, 100);
    // layout and money
    check(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways scrolling at 440 px");
    check(await p.evaluate(() => [...document.querySelectorAll("#plan-body .pl-row")].every(r => r.scrollWidth <= r.clientWidth + 1)), "rows fit their box at 440 px");
    // budget over the next 10 minutes of market time
    const n0 = barsCalls(st).length, s0 = await p.evaluate(() => mwPlanCalls().s);
    await adv(10 * 60e3, 5000);
    check(barsCalls(st).length === n0, "no more bars calls once the opening range is done (" + (barsCalls(st).length - n0) + " extra in 10 minutes)");
    const s1 = await p.evaluate(() => mwPlanCalls().s) - s0;
    check(s1 >= 15 && s1 <= 22, "the VWAP snapshot is one call every 30 seconds while trading: " + s1 + " in 10 minutes");
    await p.locator("#plan-sec").scrollIntoViewIfNeeded();
    await shotPlan(p, "plan-1-dark-narrow", 440);
    // a wide window, then the light theme
    await p.setViewportSize({width:1400, height:1000}); await adv(1500, 250);
    check(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "no sideways scrolling at 1400 px");
    await shotPlan(p, "plan-2-dark-wide", 1400);
    await p.setViewportSize({width:440, height:900}); await p.evaluate(() => { document.documentElement.dataset.theme = "light"; }); await adv(1500, 250);
    await shotPlan(p, "plan-3-light", 440);
    // closing it stops the calls
    await p.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await p.locator('#plan-sec [data-toggle="plan"]').click(); await adv(1000, 250);
    const nc = st.log.filter(c => !/snapshots$|news/.test(c.path)).length; await adv(30 * 60e3, 15000);
    check(st.log.filter(c => !/snapshots$|news/.test(c.path)).length === nc, "closed again: no Game plan calls");
    check(errs.length === 0, "no page errors in Game plan" + (errs.length ? ": " + [...new Set(errs)].slice(0, 4).join(" | ") : ""));
    await A.ctx.close();
  }

  /* --- 2. the Fed's decision day: 1:15 PM New York, 45 minutes before the statement --- */
  const B = await mk("2026-12-09T18:15:00Z", {alpKey:"test-key-id", alpSec:"test-secret", planInit:1, collapsed:{plan:false}});
  {
    const {p, errs, adv} = B;
    await p.goto(BASE); await adv(20000, 1000);
    const sum = await p.locator("#plan-sum").innerText();
    check(/FOMC decision/.test(sum) && /today 1:00 PM|in \d+ min/.test(sum) || /FOMC decision/.test(sum), "the header names the Fed's decision on its day: " + sum);
    check(await p.locator("#pl-cards .pl-nx.fed.today").count() === 1 && /TODAY/.test(await p.locator("#pl-cards .pl-nx.fed.today").innerText()), "the Fed card carries a TODAY badge");
    check(/4\dm\b/.test(await p.locator("#pl-cards .pl-nx").first().innerText()), "and counts down in minutes: " + (await p.locator("#pl-cards .pl-nx").first().innerText()).replace(/\n+/g, " | "));
    check(await p.locator("#pl-list .pl-er.fed.today").count() === 1 && await p.locator("#pl-list .pl-dh.today").count() === 1, "the list marks the day and the Fed row");
    check(await p.locator("#pl-tl .pl-nowm").count() === 1 && await p.locator("#pl-tl .pl-pin.fed").count() === 1 && await p.locator("#pl-tl .pl-sg").count() === 7, "the day's bar has a now marker and the FOMC pin");
    await shotPlan(p, "plan-4-event-day", 440);
    // 50 minutes later the statement is out: the card shows "just out"
    await adv(50 * 60e3, 10000);
    check(/just out/.test(await p.locator("#pl-cards .pl-nx").first().innerText()), "after 2:00 PM ET the decision reads just out");
    check(errs.length === 0, "no page errors on the decision day" + (errs.length ? ": " + errs.slice(0, 3).join(" | ") : ""));
    await B.ctx.close();
  }

  /* --- 3. no Alpaca key: prior-day and 52-week levels from MW's own history, a clear note, not a single Alpaca call --- */
  const C = await mk("2026-12-07T14:50:00Z", {tdKey:"test", planInit:1, collapsed:{plan:false}}, {noAlp:true});
  {
    const {p, errs, adv} = C; const alp = [];
    await p.route(/https:\/\/data\.alpaca\.markets\/.*/, route => { alp.push(route.request().url()); route.fulfill({json:{}}); });
    await p.goto(BASE); await adv(40000, 1000);
    const st = await p.locator("#pl-st").innerText();
    check(/free Alpaca key/.test(st) && /Pre-market, opening-range and VWAP/.test(st), "no key: the note says what the free Alpaca key adds");
    const aaa = await rowTxt(p, "AAA");
    check(/PDH|PDL|PDC|20d|52w/.test(aaa) && !/Waiting/.test(aaa), "prior-day, 20-day and 52-week levels still show from MW's own history: " + aaa.replace(/\n+/g, " | "));
    check(!/PM high|OR5|OR15|VWAP/.test(await p.locator("#pl-rows").innerText().then(t => t.replace(/Pre-market, opening-range and VWAP/g, ""))), "and no pre-market, opening-range or VWAP level is made up");
    check(await p.locator("#pl-cards .pl-nx").count() >= 3, "the calendar needs no key");
    check(alp.length === 0, "not one Alpaca call without a key (" + alp.length + ")");
    await shotPlan(p, "plan-5-no-key", 440);
    check(errs.length === 0, "no page errors without a key" + (errs.length ? ": " + errs.slice(0, 3).join(" | ") : ""));
    await C.ctx.close();
  }

  /* --- 4. Alpaca refuses the keys: a friendly line, no crash --- */
  const D = await mk("2026-12-07T14:50:00Z", {alpKey:"bad", alpSec:"bad", planInit:1, collapsed:{plan:false}});
  {
    const {p, st, errs, adv} = D; st.alpDeny = true;
    await p.goto(BASE); await adv(30000, 1000);
    check(/didn't accept the keys|forbidden|Alpaca/.test(await p.locator("#pl-st").innerText()), "a refused key shows a short warning: " + (await p.locator("#pl-st").innerText()).slice(0, 120));
    check(await p.locator("#pl-cards .pl-nx").count() >= 3, "the calendar still works");
    check(errs.length === 0, "no page errors when Alpaca refuses" + (errs.length ? ": " + errs.slice(0, 3).join(" | ") : ""));
    await D.ctx.close();
  }
}

/* ===== PLAN HARNESS END ===== */

// (spacer)

/* ---------- 6.6: data correctness and reliability (made-up tickers and prices) ---------- */
console.log("Data correctness and reliability (6.6)");
{
  const mkCtx = async (t0, settingsObj, cfgObj, init) => {
    const ctx = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
    const p = await ctx.newPage(); await mock(p);
    const errs = []; p.on("pageerror", e => errs.push(e.message)); p.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs.push(m.text()); });
    await p.addInitScript(([st, cf]) => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify(st)); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0")); localStorage.setItem("mwlab_cfg", JSON.stringify(cf)); }, [settingsObj, cfgObj]);
    if (init) await p.addInitScript(init);
    let t = t0; await p.clock.install({time:t});
    const adv = async (ms, step = 1000) => { for (let i = 0; i < ms; i += step) { t += step; simNow = t; await p.clock.runFor(step); await p.waitForTimeout(20); } };
    simNow = t; Object.keys(px).forEach(k => delete px[k]);
    return {ctx, p, errs, adv};
  };

  // J3: browser storage full for the "already fired" list: the alert still fires once, not every few seconds, and MW says so
  {
    const {ctx, p, errs, adv} = await mkCtx(Date.parse("2026-11-05T15:30:00Z"), {key:"test", refresh:60, sound:"off"},
      {holdings:[], fixed:[], watch:[{sym:"AAA", dayDrop:3, levels:[]}]},
      () => { const set = Storage.prototype.setItem;
        set.call(localStorage, "mwlab_fired", JSON.stringify({day:"2026-11-05", ids:{}, log:[], unseen:0}));   // an older copy that a failed write would leave behind
        Storage.prototype.setItem = function (k, v){ if (k === "mwlab_fired") throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); return set.call(this, k, v); }; });
    await p.goto(BASE); await adv(5000);
    await p.evaluate(() => { const orig = notify; window.__nIds = []; notify = (list, T) => { window.__nIds.push(...list.map(a => a.id)); return orig(list, T); }; });
    px.AAA = +(pcOf("AAA") * 0.95).toFixed(2); await p.evaluate(() => schedule(true));
    await adv(20000);
    for (let i = 0; i < 3; i++) { await p.evaluate(() => checkAlerts()); await adv(5000); }
    const r = await p.evaluate(() => ({ids:window.__nIds, log:firedToday().log.length, full:document.getElementById("storeFull").classList.contains("show"), txt:document.getElementById("storeFull").textContent, ds:dataState().why}));
    check(r.ids.length >= 1 && new Set(r.ids).size === r.ids.length && r.log === r.ids.length, `with storage full an alert pops up once, not again and again (${r.ids.join(", ")}; ${r.log} log line(s))`);
    check(r.full && /Storage is full: changes aren't being saved/.test(r.txt) && r.ds === "Browser storage is full", "a lasting line says storage is full");
    await p.evaluate(() => openSheet("diag")); await adv(300, 100);
    check(/Storage used\s*\d+ KB/.test(await p.locator("#shBody").innerText()), "Diagnostics shows the storage used");
    check(errs.length === 0, "no page errors with storage full" + (errs.length ? ": " + [...new Set(errs)].slice(0, 4).join(" | ") : ""));
    await ctx.close(); delete px.AAA;
  }

  // J4: in pre-market, fast prices that stop turn the pill amber, and an old pre-market trade shows its time
  {
    let alpFail = true;
    const {ctx, p, errs, adv} = await mkCtx(Date.parse("2026-11-05T13:00:00Z"), {key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60, sound:"off"},
      {holdings:[], fixed:[], watch:[{sym:"AAA", dayDrop:3, levels:[]}]});
    await p.route(/https:\/\/data\.alpaca\.markets\/.*/, route => alpFail ? route.fulfill({status:500, body:"error"}) : route.fulfill({json:{}}));
    await p.goto(BASE); await adv(20000);
    const pill = await p.evaluate(() => ({cls:document.getElementById("mkt").className, why:dataState().why}));
    check(/\bstale\b/.test(pill.cls) && /Pre-market\/after-hours prices stopped/.test(pill.why), "pre-market with fast prices failing: the pill turns amber and says why (" + pill.why + ")");
    // 4:12 New York is 3:12 on this Chicago clock
    const tag = await p.evaluate(() => { extq.AAA = {p:quotes.AAA.c * 1.01, t:etMs(etNow().date, 252), ph:"pre"}; renderAll(); const el = document.querySelector("#wl-body .xt"); return el ? {t:el.textContent, c:el.className, tip:el.title} : null; });
    check(tag && tag.t === "Pre 3:12" && /stale/.test(tag.c) && /Last pre-market trade 3h 48m ago on IEX/.test(tag.tip), "an old pre-market trade shows its time (" + (tag && tag.t) + ")");
    check(errs.length === 0, "no page errors in the pre-market checks" + (errs.length ? ": " + [...new Set(errs)].slice(0, 4).join(" | ") : ""));
    await ctx.close();
  }

  // J5 and J6 on a Saturday: 5D is 5 sessions before Friday's close; a flat sector is grey and counts as flat
  {
    const sat = Date.parse("2026-11-07T17:00:00Z");
    const {ctx, p, errs, adv} = await mkCtx(sat, {key:"test", tdKey:"test", refresh:60, sound:"off", period:"1D"}, {holdings:[], fixed:[], watch:[{sym:"AAA"}]});
    px.XLK = +(pcOf("XLK") * 1.01).toFixed(2);
    await p.goto(BASE); await adv(150000, 2000);
    const t6 = await p.evaluate(() => { const g = s => document.querySelector(`#mk-body .tile[data-tile="${s}"]`);
      const probe = document.createElement("div"); probe.style.background = "var(--surface-2)"; document.body.appendChild(probe); const want = getComputedStyle(probe).backgroundColor; probe.remove();
      return {xlk:g("XLK") && g("XLK").style.background, xlu:g("XLU") && g("XLU").style.background, xluC:g("XLU") && getComputedStyle(g("XLU")).backgroundColor, want, br:(document.querySelector("#mk-body .breadth") || {}).textContent || ""}; });
    check(/color-mix/.test(t6.xlk) && t6.xlu === "var(--surface-2)" && t6.xluC === t6.want, "a flat (0.00%) sector tile is grey, a moving one is tinted");
    check(/^1 up · 0 down · 10 flat/.test(t6.br.trim()), "the breadth line counts flat sectors as flat (" + t6.br.trim().slice(0, 40) + ")");
    await p.evaluate(() => { settings.period = "5D"; saveSettings(); renderAll(); });
    const bars = dailyBars("SPY", "2026-11-07"), want5 = E.fmtPct((pcOf("SPY") / +bars[5].close - 1) * 100, 1);
    const got5 = await p.locator('#mk-body .idx [data-tile="SPY"] b').innerText();
    check(got5 === want5 && bars[5].datetime === "2026-10-30", `on a Saturday 5D runs from 5 sessions before Friday (SPY ${got5}, expected ${want5})`);
    check(errs.length === 0, "no page errors on the Saturday checks" + (errs.length ? ": " + [...new Set(errs)].slice(0, 4).join(" | ") : ""));
    await ctx.close(); delete px.XLK;
  }

  // J7: GitHub slow to publish: after 3 tries MW tries again by itself; offline it never clears the offline copy
  {
    const {ctx, p, errs, adv} = await mkCtx(Date.parse("2026-11-07T17:00:00Z"), {key:"test", refresh:60, sound:"off"}, {holdings:[], fixed:[], watch:[{sym:"AAA"}]});
    let offline = false; const reloads = [];
    await p.route(/\/market-widget\/lab\/version\.json.*/, route => offline ? route.abort() : route.fulfill({json:{widget:"9.9.9"}}));
    await p.route(/\/market-widget\/lab\/.*/, route => offline ? route.abort() : route.fallback());
    p.on("framenavigated", f => { if (f === p.mainFrame() && /[?&]v=9\.9\.9/.test(f.url())) reloads.push(f.url()); });
    await p.goto(BASE); await adv(8000);
    await p.evaluate(() => reloadForUpdate()); await p.waitForLoadState("load");
    for (let i = 0; i < 3; i++) { await adv(62000, 2000); await p.waitForLoadState("load"); }
    const n3 = reloads.length;
    await adv(25 * 60e3, 10000); await p.waitForLoadState("load");
    check(n3 === 3 && reloads.length >= 4, `after 3 tries and 25 minutes a 4th reload happens by itself (${n3}, then ${reloads.length})`);
    await adv(5000);
    await p.evaluate(async () => { await caches.open("mwlab-shell-harness"); sessionStorage.removeItem("mwlab_updTry"); });
    const n4 = reloads.length; offline = true;
    await p.evaluate(() => reloadForUpdate()); await adv(15000);
    const keys = await p.evaluate(async () => await caches.keys());
    check(keys.includes("mwlab-shell-harness") && reloads.length === n4, "offline, an update keeps the offline copy and doesn't reload");
    check(errs.length === 0, "no page errors in the update checks" + (errs.length ? ": " + [...new Set(errs)].slice(0, 4).join(" | ") : ""));
    await ctx.close();
  }
}

/* ---------- 6.6 polish: the session name in the clock, readable colours on "Match Windows", visible keyboard focus,
   gentler tile colours in dark, fast prices at once, and a map that rests when hidden (made-up tickers and prices) ---------- */
console.log("Polish: clock, colours, focus, speed (6.6)");
{
  const mkC = async (iso, scheme, width = 420) => {
    const ctx = await browser.newContext({viewport:{width, height:900}, timezoneId:"America/Chicago", colorScheme:scheme});
    const p = await ctx.newPage(); await mock(p);
    const errs = []; p.on("pageerror", e => errs.push(e.message)); p.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs.push(m.text()); });
    const S = {t:Date.parse(iso), t0:Date.parse(iso), own:[], big:0};
    await p.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
      const u = new URL(route.request().url()), syms = (u.searchParams.get("symbols") || "").split(",").filter(Boolean);
      if (u.pathname.includes("/crypto/")) return route.fulfill({json:u.pathname.endsWith("snapshots") ? {snapshots:{}} : {bars:{}}});
      if (u.pathname.endsWith("snapshots")) { if (syms.includes("AAA")) S.own.push(S.t - S.t0); else if (syms.length >= 50) S.big++;   // MW's own fast prices ask for the watchlist's AAA; the map asks for 100 funds at a time
        const day = new Date(S.t).toISOString().slice(0, 10);
        return route.fulfill({json:Object.fromEntries(syms.map(s => { const c = priceOf(s), pc = pcOf(s);
          return [s, {latestTrade:{t:new Date(S.t - 1500).toISOString(), p:c, s:100}, dailyBar:{t:day + "T05:00:00Z", o:pc, h:Math.max(pc, c), l:Math.min(pc, c), c, v:1e5, vw:c}, prevDailyBar:{t:"2026-11-04T05:00:00Z", o:pc, h:pc, l:pc, c:pc, v:1e5}}]; }))}); }
      if (u.pathname.endsWith("bars")) return route.fulfill({json:{bars:{}, next_page_token:null}});
      return route.fulfill({json:{}});
    });
    await p.route(/https:\/\/data\.alpaca\.markets\/v1beta1\/news.*/, route => route.fulfill({json:{news:[]}}));
    await p.addInitScript(() => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:60, sound:"off"})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
      localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", levels:[], dayDrop:3}, {sym:"BBB", levels:[], dayDrop:3}, {sym:"CCC", levels:[], dayDrop:3}]})); });
    await p.clock.install({time:S.t});
    const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { S.t += step; simNow = S.t; await p.clock.runFor(step); await p.waitForTimeout(25); } };
    simNow = S.t; Object.keys(px).forEach(k => delete px[k]);
    return {ctx, p, errs, S, adv};
  };
  const shot66 = async (p, name) => { if (SHOTS) await p.screenshot({path: path.join(SHOTS, name + ".png"), fullPage:true}); };
  const mktTxt = p => p.evaluate(() => document.getElementById("mkt").lastElementChild.textContent);

  // pre-market, on a light Windows desktop with the default "Match Windows" theme
  const A = await mkC("2026-11-05T13:18:00Z", "light");   // 8:18 AM New York, a Thursday
  px.XLK = +(pcOf("XLK") * 0.97).toFixed(2); px.XLE = +(pcOf("XLE") * 1.03).toFixed(2);   // a −3% and a +3% sector
  await A.p.goto(BASE); await A.adv(900, 100);
  check(A.S.own.length >= 1 && A.S.own[0] <= 1000, `with Alpaca keys the first fast prices are asked for within a second of launch (${A.S.own[0]} ms)`);
  await A.adv(8000);
  const preLong = await mktTxt(A.p);
  check(preLong === "Pre-market · opens in 1h 12m", "before the open the clock names the session: " + preLong);
  const tbH = async w => { await A.p.setViewportSize({width:w, height:900}); await A.adv(1000, 250); return A.p.evaluate(() => { const tb = document.getElementById("titlebar"), m = document.getElementById("mkt"); renderPill(); return {h:tb.offsetHeight, fits:tb.scrollWidth <= tb.clientWidth + 1, one:m.getClientRects().length === 1 && m.offsetHeight < 40, txt:m.lastElementChild.textContent}; }); };
  const w900 = await tbH(900), w440 = await tbH(440), w380 = await tbH(380), w330 = await tbH(330);
  check(w440.h === w900.h && w380.h === w900.h && w440.fits && w380.fits && w440.one && w380.one, `the title bar stays on one line at 440 px and 380 px ("${w380.txt}")`);
  check(/^Pre · \d/.test(w330.txt), "a narrow window gets the short form: " + w330.txt);
  await A.p.setViewportSize({width:420, height:900}); await A.adv(500, 250);
  const names = await A.p.evaluate(() => { const at = iso => { const t = Date.parse(iso), mc = E.marketClock(t, {}); return [clockText(mc, t, false), clockText(mc, t, true)]; };
    return {sat: at("2026-11-07T17:00:00Z"), night: at("2026-11-05T02:00:00Z"), open: at("2026-11-05T15:30:00Z"), hol: at("2026-11-26T15:00:00Z")}; });
  check(names.sat[0] === "Weekend · opens Mon 8:30 AM" && names.sat[1] === "Weekend · Mon", "on a weekend it says when the market opens next: " + names.sat.join(" | "));
  check(names.night[0] === "Closed · opens in 12h 30m" && names.open[0] === "Open · 5h 30m left" && names.open[1] === "5h 30m left" && /^Holiday · opens /.test(names.hol[0]), "closed, open and holiday read the same way: " + [names.night[0], names.open[0], names.hol[0]].join(" | "));
  // colours on the default theme in light
  const col = await A.p.evaluate(() => { const mk = (c, tag = "i") => { const e = document.createElement(tag); e.className = c; document.body.appendChild(e); const v = getComputedStyle(e).color; e.remove(); return v; };
    const cs = getComputedStyle(document.documentElement), tok = k => cs.getPropertyValue(k).trim();
    return {theme: document.documentElement.dataset.theme, wire: mk("nw-b b-wire"), filing: mk("nw-b b-filing"), macro: mk("nw-b b-macro"), intl: mk("nw-b b-intl"), tr: mk("nw-tr", "span"), up: tok("--up"), warn: tok("--warn"), down: tok("--down"), span: tok("--heat-span")}; });
  check(col.theme === "auto" && col.wire === "rgb(26, 95, 214)" && col.filing === "rgb(138, 82, 0)" && col.macro === "rgb(108, 43, 217)" && col.intl === "rgb(11, 122, 104)" && col.tr === "rgb(11, 122, 104)", "on a light Windows desktop the News source badges use the dark-on-light colours (" + col.wire + ")");
  check(col.up === "#0b7a43" && col.warn === "#8a5200" && col.down === "#d93025" && col.span === "62", "and the light greens and ambers are the stronger ones");
  await shot66(A.p, "66-premarket-auto-light");
  // keyboard focus
  await A.p.keyboard.press("Tab");
  const foc = await A.p.evaluate(() => { const out = {}; const see = (k, sel) => { const e = document.querySelector(sel); if (!e){ out[k] = "missing"; return; } e.focus(); const s = getComputedStyle(e); out[k] = s.outlineStyle + " " + s.outlineWidth; };
    see("tile", "#mk-body .tile"); see("eye", ".eye"); document.getElementById("bMore").click(); see("menu", "#menu button"); return out; });
  await A.p.keyboard.press("Escape"); await A.adv(300, 100);
  check(foc.tile === "solid 2px" && foc.menu === "solid 2px" && foc.eye !== "missing" && !/^none/.test(foc.eye), "the keyboard's place shows on a sector tile, a menu item and the eye button: " + JSON.stringify(foc));
  await A.p.evaluate(() => document.querySelector('[data-row="w:BBB"]').focus());
  await A.p.keyboard.press("Backspace"); await A.adv(300, 100);
  check(await A.p.evaluate(() => cfg.watch.length === 3 && cfg.watch.some(w => w.sym === "BBB")), "a stray Backspace on a watchlist row removes nothing");
  await A.p.evaluate(() => document.querySelector('[data-row="w:BBB"]').focus());
  await A.p.keyboard.press("Delete"); await A.adv(300, 100);
  check(await A.p.evaluate(() => !cfg.watch.some(w => w.sym === "BBB") && document.querySelectorAll("#wl-body .wundo").length === 1), "Delete still takes the row off, with Undo");
  // toasts: announced, and long ones stay long enough to read
  await A.p.evaluate(() => toast("A made-up message that is long enough to need more than two seconds to read in full"));
  await A.adv(3000, 500);
  const t1 = await A.p.evaluate(() => { const t = document.getElementById("toast"); return {on:t.classList.contains("show"), role:t.getAttribute("role"), live:t.getAttribute("aria-live")}; });
  await A.adv(4000, 500);
  check(t1.on && t1.role === "status" && t1.live === "polite" && await A.p.evaluate(() => !document.getElementById("toast").classList.contains("show")), "a long toast stays up past 3 s, goes by 7 s, and is announced to a screen reader");
  await A.p.evaluate(() => toast("Short one")); await A.adv(2500, 500);
  check(await A.p.evaluate(() => !document.getElementById("toast").classList.contains("show")), "a short toast still goes after about 2 s");
  // sector tiles: the colour is capped lower in dark, and the ticker on a tile is full strength
  const mixOf = () => A.p.evaluate(() => { const g = s => { const e = document.querySelector(`#mk-body .tile[data-tile="${s}"]`), m = /(\d+)%/.exec(e.style.background); return m ? +m[1] : null; };
    const t = document.querySelector("#mk-body .tile .t"), s = getComputedStyle(t); return {dn: g("XLK"), up: g("XLE"), op: s.opacity, tc: s.color, fg2: (e => { e.style.color = "var(--fg-2)"; document.body.appendChild(e); const v = getComputedStyle(e).color; e.remove(); return v; })(document.createElement("i"))}; });
  const mixL = await mixOf();
  await A.p.evaluate(() => { settings.theme = "dark"; document.documentElement.dataset.theme = "dark"; renderAll(); }); await A.adv(500, 250);
  const mixD = await mixOf(), dkDown = await A.p.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--down").trim());
  check(mixL.dn === 80 && mixL.up === 80 && mixD.dn === 50 && mixD.up === 50, `a ±3% sector tile mixes ${mixD.dn}% colour in dark (${mixL.dn}% in light), so the text stays readable`);
  check(mixD.op === "1" && mixD.tc === mixD.fg2 && dkDown === "#ff6b6b", "the ticker on a tile is full strength, and the dark red is the brighter one");
  await shot66(A.p, "66-tiles-dark");
  // the map rests while the window is hidden
  await A.p.keyboard.press("m"); await A.adv(4000, 500);
  const big0 = A.S.big;
  await A.p.evaluate(() => { Object.defineProperty(document, "hidden", {configurable:true, get:() => true}); });
  await A.adv(90000, 5000);
  const bigHid = A.S.big - big0;
  await A.p.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); }); await A.adv(20000, 1000);
  check(big0 >= 2 && bigHid === 0 && A.S.big > big0, `the open Market map stops scanning while MW is hidden (${bigHid} calls in 90 s) and picks up again when it is back (${A.S.big - big0})`);
  check(A.errs.length === 0, "no page errors in the 6.6 polish checks" + (A.errs.length ? ": " + A.errs.slice(0, 3).join(" | ") : ""));
  await A.ctx.close();

  // after hours
  const B = await mkC("2026-11-05T22:10:00Z", "dark");   // 5:10 PM New York
  await B.p.goto(BASE); await B.adv(8000);
  const ahLong = await mktTxt(B.p);
  check(ahLong === "After hours · to 7:00 PM", "after the close the clock says how long after-hours trading runs (shown in this PC's time zone): " + ahLong);
  await B.p.setViewportSize({width:330, height:900}); await B.adv(1000, 250);
  const ahShort = await B.p.evaluate(() => { renderPill(); return document.getElementById("mkt").lastElementChild.textContent; });
  check(ahShort === "AH · to 7:00 PM", "and its short form starts with AH: " + ahShort);
  await B.p.setViewportSize({width:420, height:900}); await B.adv(500, 250);
  await shot66(B.p, "66-afterhours-dark");
  check(B.errs.length === 0, "no page errors after hours" + (B.errs.length ? ": " + B.errs.slice(0, 3).join(" | ") : ""));
  await B.ctx.close();
  Object.keys(px).forEach(k => delete px[k]);
}

/* ---------- 6.4: headlines in English, and the world press on your stocks (made-up companies and texts) ---------- */
console.log("Translation and world press (6.4)");
{
  const ctx10 = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const p10 = await ctx10.newPage(); await mock(p10);
  const errs10 = []; p10.on("pageerror", e => errs10.push(e.message)); p10.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errs10.push(m.text()); });
  let t10 = Date.parse("2026-11-24T15:00:00Z");
  const asked = {tr:[], gd:[]};
  const DICT = {"Beispiel AG hebt die Prognose für das Jahr an":["Example AG raises its forecast for the year", "de"], "예시전자, 신제품 양산 돌입":["Example Electronics begins mass production of new product", "ko"]};
  await p10.route(/https:\/\/translate\.googleapis\.com\/.*/, route => { const q = new URL(route.request().url()).searchParams.get("q"); asked.tr.push(q); const d = DICT[q] || [q, "en"]; route.fulfill({json:[[[d[0], q, null]], null, d[1]]}); });
  await p10.route(/https:\/\/api\.gdeltproject\.org\/.*/, route => { asked.gd.push(new URL(route.request().url()).searchParams.get("query"));
    route.fulfill({json:{articles:[{url:"https://news.example.kr/1", title:"예시전자, 신제품 양산 돌입", seendate:"20261124T144500Z", domain:"news.example.kr", language:"Korean", sourcecountry:"South Korea"}]}}); });
  await p10.route(/https:\/\/finnhub\.io\/api\/v1\/(company-news|news|stock\/profile2).*/, route => { const u = new URL(route.request().url()), now = Math.floor(t10 / 1000);
    if (u.pathname.endsWith("profile2")) return route.fulfill({json:{name:"Example Electronics Co Ltd", finnhubIndustry:"Semiconductors"}});
    if (u.pathname.endsWith("/news")) return route.fulfill({json:[{id:1, headline:"Beispiel AG hebt die Prognose für das Jahr an", summary:"", source:"Testwire", url:"https://example.com/de/1", datetime:now - 600},
      {id:2, headline:"Stocks edge higher in a made-up session", summary:"", source:"Testwire", url:"https://example.com/en/1", datetime:now - 900}]});
    return route.fulfill({json:[]}); });
  await p10.addInitScript(() => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
    localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", refresh:60, sound:"off"})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
    localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"EXEL", shares:3, acct:"Taxable"}], fixed:[], watch:[{sym:"EXEL"}]})); });
  await p10.clock.install({time:t10});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { t10 += step; simNow = t10; await p10.clock.runFor(step); await p10.waitForTimeout(25); } };
  simNow = t10; Object.keys(px).forEach(k => delete px[k]);
  await p10.goto(BASE); await adv(150000, 2000);
  const txt = await p10.locator("#nw-body").innerText();
  check(/Example AG raises its forecast for the year/.test(txt) && !/Beispiel AG hebt/.test(txt), "a German headline shows in English");
  check(/Example Electronics begins mass production/.test(txt) && await p10.locator('#nw-body .nw-b.b-intl').count() >= 1, "Korean press on a held stock comes in through GDELT, in English, with a World badge");
  check(await p10.locator('#nw-body .nw-tr', {hasText:"KO→EN"}).count() === 1 && await p10.locator('#nw-body .nw-tr', {hasText:"DE→EN"}).count() === 1, "translated lines carry a small DE→EN / KO→EN tag");
  check(!asked.tr.includes("Stocks edge higher in a made-up session"), "English headlines are never sent to the translator");
  check(asked.gd.length >= 1 && asked.gd.every(q => /"Example Electronics" -sourcelang:english/.test(q)), "the world press is searched by company name, other languages only (" + asked.gd[0] + ")");
  if (await p10.locator("#nw-body .nw", {hasText:"mass production"}).count()) { await p10.locator("#nw-body .nw", {hasText:"mass production"}).locator(".nw-h").click(); await adv(300, 100); }
  check(/Original \(Korean\): 예시전자/.test(await p10.locator("#nw-body .nw.open .nw-x").innerText()), "opening a translated line shows the original headline");
  await p10.locator('#nw-body [data-livef="intl"]').click(); await adv(300, 100);
  check((await p10.locator("#nw-body .nw.lv").count()) === 2, "World shows only translated and foreign-press lines");
  if (SHOTS) await p10.screenshot({path:path.join(SHOTS, "17-translated-news.png"), fullPage:true});
  await p10.evaluate(() => { settings.trOn = false; settings.liveF = "all"; saveSettings(); renderNews(); });
  check(/Beispiel AG hebt/.test(await p10.locator("#nw-body").innerText()), "with translation off, the original shows");
  check(errs10.length === 0, "no page errors in the translation checks" + (errs10.length ? ": " + [...new Set(errs10)].slice(0, 4).join(" | ") : ""));
  await ctx10.close();
}

/* ---------- 6.5: economic release results and Settings → Notifications (a fake desktop app; release text in BLS wording, numbers made up) ---------- */
console.log("Economic results and notifications (6.5)");
{
  const ctxE = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"});
  const pE = await ctxE.newPage(); await mock(pE);
  const errsE = []; pE.on("pageerror", e => errsE.push(e.message)); pE.on("console", m => { if (m.type() === "error" && !/Failed to load resource|sentry/i.test(m.text())) errsE.push(m.text()); });
  let tE = Date.parse("2026-12-04T13:20:00Z");   // 7:20 New York, jobs report day
  await pE.addInitScript(() => {
    if (!sessionStorage.getItem("seeded")){ sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", refresh:60, sound:"off", wireOff:{gnw:1, prn:1, bw:1, nf:1, sec:1, secco:1, secpr:1, fed:1, bls:1, alp:1, fh:1, intl:1}})); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
      localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA"}]})); }
    const W = window.__ec = {calls:[], notes:[], out:false};
    const page = `<html><body><pre>Transmission of material in this news release is embargoed until 8:30 a.m. (ET) Friday, December 4, 2026
Total nonfarm payroll employment was essentially unchanged in November (-6,000), and the unemployment rate changed little
at 4.0 percent, the U.S. Bureau of Labor Statistics reported today. In November, average hourly earnings for all employees on private nonfarm payrolls increased by 8 cents, or 0.2 percent, to $38.10.
The change in total nonfarm payroll employment for September was revised down by 57,000, from +60,000 to +3,000, and the change for October was revised down by 21,000, from +165,000 to +144,000.</pre></body></html>`;
    const oldPage = page.replace("December 4, 2026", "November 6, 2026");
    const ff = JSON.stringify([{title:"Non-Farm Employment Change", country:"USD", date:"2026-12-04T08:30:00-05:00", impact:"High", forecast:"50K", previous:"119K"},
      {title:"Unemployment Rate", country:"USD", date:"2026-12-04T08:30:00-05:00", impact:"High", forecast:"4.0%", previous:"4.1%"},
      {title:"Average Hourly Earnings m/m", country:"USD", date:"2026-12-04T08:30:00-05:00", impact:"High", forecast:"0.3%", previous:"0.4%"},
      {title:"CPI m/m", country:"USD", date:"2026-12-10T08:30:00-05:00", impact:"High", forecast:"0.3%", previous:"0.4%"}]);
    window.__TAURI__ = {
      core:{invoke: async (cmd, args) => {
        if (cmd === "shell_fetch"){ W.calls.push(args.url);
          if (/faireconomy/.test(args.url)) return {status:200, body:ff, etag:"", modified:"", ms:80};
          if (/empsit/.test(args.url)) return {status:200, body:W.out ? page : oldPage, etag:"", modified:"", ms:90};
          if (/fred\.stlouisfed/.test(args.url)) return {status:200, body:"observation_date,X\n", etag:"", modified:"", ms:90};
          return {status:404, body:"", etag:"", modified:"", ms:50}; }
        if (cmd === "shell_notify"){ W.notes.push(args); return null; }
        if (cmd === "shell_state") return {version:"1.4.0", on_top:false, autostart:true, start_hidden:false, hotkey:true, hotkey_ok:true, hotkey_label:"Ctrl+Alt+M"};
        if (cmd === "shell_logs") return "";
        return null; }},
      event:{listen: async () => () => {}},
      window:{getCurrentWindow: () => ({minimize: async () => {}, startDragging: async () => {}, setAlwaysOnTop: async () => {}, isAlwaysOnTop: async () => false, hide: async () => {}, show: async () => {}, setFocus: async () => {}})},
      opener:{openUrl: async () => {}}
    };
  });
  await pE.clock.install({time:tE});
  const adv = async (ms, step = 1000) => { for (let t = 0; t < ms; t += step) { tE += step; simNow = tE; await pE.clock.runFor(step); await pE.waitForTimeout(20); } };
  simNow = tE; Object.keys(px).forEach(k => delete px[k]);
  await pE.goto(BASE); await adv(20000, 1000);
  const EC = () => pE.evaluate(() => window.__ec);
  check((await EC()).calls.some(u => /faireconomy/.test(u)), "the forecast calendar is read ahead of the release");
  check(/Jobs report/.test(await pE.locator("#mk-body .macro").first().innerText()), "before 8:30 the strip counts down to the jobs report");
  // the release: BLS posts the page at 8:30
  await adv(60*60e3 + 10*60e3 - 20000 - 2*60e3, 5000);   // to 8:28
  await pE.evaluate(() => { window.__ec.out = true; });
  await adv(4*60e3, 2000);   // to 8:32
  const strip = await pE.locator("#mk-body .macro.out").innerText().catch(() => "");
  check(/Payrolls −6K vs \+50K est\. \(prior \+144K\)/.test(strip) && /Unemployment 4\.0%/.test(strip), "after the release the strip shows actual vs forecast vs prior (" + strip.replace(/\s+/g, " ").slice(0, 120) + ")");
  check(await pE.locator('#mk-body .macro.out a.ec-src[href="https://www.bls.gov/news.release/empsit.nr0.htm"]').count() === 1, "with a link to the official BLS release");
  const n = (await EC()).notes;
  check(n.length === 1 && /Jobs report out/.test(n[0].title) && /−6K vs \+50K/.test(n[0].body), "one pop-up when the numbers arrive (" + JSON.stringify(n.map(x => x.title)) + ")");
  await pE.locator("#mk-body .macro.out").click(); await adv(300, 100);
  const card = await pE.locator("#mk-body .ec-card").first().innerText();
  check(/Actual/.test(card) && /Forecast/.test(card) && /Prior/.test(card) && /▼ below/.test(card) && /= in line/.test(card) && /Wages m\/m/.test(card), "clicking opens the full card: actual, forecast, prior, above/below");
  if (SHOTS) { await pE.locator("#sec-markets, [data-sec=markets]").first().screenshot({path:path.join(SHOTS, "18-econ-results.png")}).catch(() => pE.screenshot({path:path.join(SHOTS, "18-econ-results.png")})); }
  await adv(5*60e3, 5000);
  check((await EC()).notes.length === 1, "the result pops up only once");
  check((await EC()).calls.every(u => /^https:\/\/(www\.bls\.gov|www\.bea\.gov|www\.federalreserve\.gov|fred\.stlouisfed\.org|nfs\.faireconomy\.media|www\.census\.gov)\//.test(u)), "it only reads the publishers, FRED and the forecast calendar" + ((await EC()).calls.filter(u => !/^https:\/\/(www\.bls\.gov|www\.bea\.gov|www\.federalreserve\.gov|fred\.stlouisfed\.org|nfs\.faireconomy\.media|www\.census\.gov)\//.test(u)).slice(0, 3).join(" ")));
  // Settings → Notifications
  await pE.evaluate(() => openSheet("notif")); await adv(300, 100);
  const st = await pE.locator("#shBody").innerText();
  check(/Quiet hours/.test(st) && /Economic releases/.test(st) && /Recent pop-ups/.test(st) && /Jobs report out/.test(st) && /Phone alerts/.test(st), "Settings → Notifications has sound, price, news, economic, quiet hours, phone and the recent pop-ups");
  if (SHOTS) await pE.screenshot({path:path.join(SHOTS, "19-notifications.png"), fullPage:true});
  await pE.locator('#shBody [data-ek="cpi"]').uncheck(); await adv(200, 100);
  check(await pE.evaluate(() => settings.nt.econKinds.cpi === false), "an economic release type can be switched off");
  await pE.locator("#nQOn").check(); await adv(200, 100);
  await pE.evaluate(() => { ntSet("qFrom", "00:00"); ntSet("qTo", "23:59"); });
  const n0 = (await EC()).notes.length;
  await pE.evaluate(() => { const now = Date.now(); wirePing([{id:"q1", h:"Example news in quiet hours", url:"https://example.com/q1", t:now, seen:now, src:"Example", syms:["AAA"], w:"gnw"}]); });
  await adv(500, 250);
  check((await EC()).notes.length === n0, "quiet hours keep news pop-ups away");
  await pE.evaluate(() => { ntSet("qOn", false); ntSet("newsMute", "AAA"); const now = Date.now(); wirePing([{id:"q2", h:"Example news for a muted ticker", url:"https://example.com/q2", t:now, seen:now, src:"Example", syms:["AAA"], w:"gnw"}]); });
  await adv(500, 250);
  check((await EC()).notes.length === n0, "a ticker on the never-pop-up list stays quiet");
  // 6.6: routine filings stay in the list; a material 8-K pops up
  await pE.evaluate(() => { ntSet("newsMute", ""); const now = Date.now(); wirePing([{id:"f4", h:"AAA filed 4: insider trade", url:"https://example.com/f4", t:now, seen:now, src:"SEC", syms:["AAA"], w:"sec", form:"4", sum:""}]); });
  await adv(500, 250);
  check((await EC()).notes.length === n0, "a Form 4 insider-trade line doesn't pop up");
  await pE.evaluate(() => { const now = Date.now(); wirePing([{id:"k8", h:"AAA filed 8-K: results", url:"https://example.com/k8", t:now, seen:now, src:"SEC", syms:["AAA"], w:"sec", form:"8-K", sum:"Item 2.02 Results of Operations and Financial Condition; Item 9.01 Financial Statements and Exhibits"}]); });
  await adv(500, 250);
  check((await EC()).notes.length === n0 + 1, "an 8-K with results (Item 2.02) pops up");
  await pE.evaluate(() => closeSheet());
  check(errsE.length === 0, "no page errors in the economic results checks" + (errsE.length ? ": " + [...new Set(errsE)].slice(0, 4).join(" | ") : ""));
  await ctxE.close();
}

/* ===== LANES D AND E ON THE DESKTOP (7.0): the few changes that reach the desktop on purpose (J16 to J19) ===== */
{
  console.log("\nLanes D and E on the desktop (7.0)");
  const ALLSYM = [...new Set([...fs.readFileSync(path.join(ROOT, "lab/app.js"), "utf8").matchAll(/\{sym:"([A-Z]+)"/g)].map(m => m[1]).concat(["AAA", "BBB", "CCC", "DDD", "EEE", "FFF"]))];   // every ticker these pages can show
  const deskPage = async (o = {}) => {
    const c = await browser.newContext({viewport:{width:420, height:900}, timezoneId:"America/Chicago"}), p = await c.newPage(); await mock(p);
    const errs = []; p.on("pageerror", e => errs.push(e.message));
    await p.addInitScript(([cfg, st]) => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify(st)); localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0")); localStorage.setItem("mwlab_cfg", JSON.stringify(cfg)); },
      [o.cfg || {holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:[{sym:"AAA", levels:[90], dayDrop:3}, {sym:"BBB", levels:[], dayDrop:3}]}, Object.assign({key:"test", refresh:30}, o.settings || {})]);
    let t = Date.parse("2026-11-05T15:30:00Z"); simNow = t; Object.keys(px).forEach(k => delete px[k]);
    await p.clock.install({time:t}); if (o.paused) await p.clock.pauseAt(t);   // paused: only adv() moves the clock (two pages in lockstep)
    const adv = async (ms, step = 1000) => { for (let i = 0; i < ms; i += step) { t += step; simNow = t; await p.clock.runFor(step); await p.waitForTimeout(25); } };
    if (o.before) await o.before(p);
    await p.goto(BASE + (o.hash || "")); await adv(o.wait || 8000);
    return {c, p, adv, errs, now:() => t};
  };
  /* J16: after a Finnhub 429 the refresh stretches ×1.5 and eases back over about 10 minutes */
  { let n429 = 0; const D = await deskPage({before:p => p.route(/https:\/\/finnhub\.io\/api\/v1\/quote.*/, r => n429++ === 0 ? r.fulfill({status:429, json:{error:"API limit reached"}}) : r.fallback())}), p = D.p;
    const base = await p.evaluate(() => Math.round(refreshMs() / share.k));
    check(await p.evaluate(b => share.k === 1.5 && refreshMs() === Math.round(b * 1.5), base), "desktop: one Finnhub 429 stretches the refresh ×1.5 (another MW may be using the key)");
    await D.adv(11 * 60e3, 5000);
    check(await p.evaluate(() => share.k === 1 && !document.getElementById("err").textContent), "desktop: after 11 clean minutes the refresh is back to normal");
    await D.c.close(); }
  /* J16: the PC and the phone in lockstep on one key (Finnhub's 60 a minute, counted across both) */
  { const calls = [], hits = []; let simT = Date.parse("2026-11-05T15:30:00Z");
    const shared = route => { const now = simT; while (calls.length && now - calls[0] >= 60e3) calls.shift();
      if (calls.length >= 60){ hits.push(now); return route.fulfill({status:429, json:{error:"API limit reached"}}); } calls.push(now); return route.fallback(); };
    const metricsSeed = p => p.addInitScript(([syms, day]) => { if (sessionStorage.getItem("met")) return; sessionStorage.setItem("met", "1");
      localStorage.setItem("mwlab_metrics", JSON.stringify(Object.fromEntries(syms.map(s => [s, {date:day, hi:null, lo:null, r:{}, beta:null, mv:2, f:{}}])))); }, [ALLSYM, "2026-11-05"]);
    const Dk = await deskPage({wait:1000, paused:true, before:async p => { await p.route(/https:\/\/finnhub\.io\/.*/, shared); await metricsSeed(p); }});
    for (let i = 0; i < 120; i++){ simT += 1000; await Dk.adv(1000); }   // the PC has run for 2 minutes when the phone opens
    const ph = await browser.newContext({viewport:{width:390, height:844}, deviceScaleFactor:3, isMobile:true, hasTouch:true, timezoneId:"America/Chicago",
      userAgent:"Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1"});
    const pp = await ph.newPage(); await mock(pp); await metricsSeed(pp); await pp.route(/https:\/\/finnhub\.io\/.*/, shared);
    await pp.route(/https:\/\/data\.alpaca\.markets\/.*/, route => { const u = new URL(route.request().url()), day = new Date(simT).toISOString().slice(0, 10), out = {};
      if (!u.pathname.includes("/stocks/snapshots")) return route.fulfill({json:{news:[]}});
      (u.searchParams.get("symbols") || "").split(",").forEach(s => { const c = priceOf(s), pc = pcOf(s); out[s] = {latestTrade:{t:new Date(simT - 1500).toISOString(), p:c, s:100}, dailyBar:{t:day + "T04:00:00Z", o:pc, h:Math.max(pc, c), l:Math.min(pc, c), c, v:1e5}, prevDailyBar:{t:"2026-11-04T04:00:00Z", o:pc, h:pc, l:pc, c:pc, v:1e5}}; });
      return route.fulfill({json:out}); });
    await pp.addInitScript(() => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1");
      localStorage.setItem("mwlab_settings", JSON.stringify({key:"test", alpKey:"test-key-id", alpSec:"test-secret", refresh:30, planInit:1, radarInit:1, pulse63:1}));
      localStorage.setItem("mwlab_seenVer", JSON.stringify("99.0.0"));
      localStorage.setItem("mwlab_cfg", JSON.stringify({holdings:[{sym:"AAA", shares:10, acct:"Taxable"}], fixed:[], watch:["AAA","BBB","CCC","DDD","EEE","FFF"].map(sym => ({sym, levels:[], dayDrop:5}))})); });
    await pp.clock.install({time:simT}); await pp.clock.pauseAt(simT); await pp.goto(BASE);
    const h0 = hits.length;
    for (let i = 0; i < 600; i++){ simT += 1000; simNow = simT; await Dk.p.clock.runFor(1000); await pp.clock.runFor(1000); await Dk.p.waitForTimeout(12); await pp.waitForTimeout(12); }
    const err = await Dk.p.evaluate(() => document.getElementById("err").textContent);
    // a 429 stops the rest of that MW's refresh, but calls already on their way (up to 6) get one too: count the times the limit was hit
    const hit = hits.slice(h0), times = hit.filter((t, i) => !i || t - hit[i - 1] > 5e3).length;
    check(times < 5 && !err, `desktop and phone on one key for 10 minutes: the limit was hit ${times} time(s) (${hit.length} answers), under 5, and the PC shows no error${err ? " (" + err + ")" : ""}`);
    await ph.close(); await Dk.c.close(); }
  /* J17: a setup link no longer stores data keys inside the saved setup */
  { const code = Buffer.from(JSON.stringify({holdings:[{sym:"CCC", shares:2}], watch:[{sym:"CCC", levels:[]}], _keys:{key:"test-key"}, _settings:{theme:"light"}})).toString("base64");
    const D = await deskPage({before:p => p.on("dialog", d => d.accept())}), p = D.p;
    check(await p.evaluate(() => document.getElementById("shWhere").textContent === "Saved on this PC only"), "desktop: Settings still says \"Saved on this PC only\"");
    await p.goto(BASE + "#setup=" + code); await p.reload(); await D.adv(4000);
    check(await p.evaluate(() => cfg.holdings[0].sym === "CCC" && JSON.parse(localStorage.getItem("mwlab_cfg"))._keys === undefined && settings.key === "test" && settings.theme !== "light"), "desktop: a setup link with data keys applies the setup, but stores no keys inside it");
    await p.evaluate(() => openSheet("backup"));
    check(!/test-key/.test(await p.locator("#bTxt").inputValue()) && !(await p.evaluate(() => localStorage.getItem("mwlab_cfgHist") || "")).includes("test-key"), "desktop: a plain backup and the History don't carry the keys");
    check(await p.evaluate(() => !document.getElementById("bPaste") && !/Deleting the/.test(document.getElementById("shBody").innerText)), "desktop: Backup has no phone Paste button or icon warning");
    await p.evaluate(() => closeSheet());
    // the one-time clean-up of a setup saved with keys inside it (by 6.6 or earlier)
    await p.evaluate(() => { const c = JSON.parse(localStorage.getItem("mwlab_cfg")); c._keys = {key:"test-key"}; localStorage.setItem("mwlab_cfg", JSON.stringify(c));
      localStorage.setItem("mwlab_cfgHist", JSON.stringify([{t:Date.now(), why:"old", cfg:JSON.stringify(Object.assign({}, c, {_settings:{theme:"light"}}))}])); });
    await p.reload(); await D.adv(3000);
    check(await p.evaluate(() => !/test-key|_settings/.test(localStorage.getItem("mwlab_cfg") + localStorage.getItem("mwlab_cfgHist"))), "desktop: keys saved inside an older setup (and its History) are removed once");
    check(await p.evaluate(() => !document.querySelector('#tabs [data-tab="widget"]') && !document.getElementById("widgetNote")), "desktop: no widget tab or widget note left in the page");
    check(await p.evaluate(() => { openSheet("general"); const t = document.getElementById("shBody").innerText; closeSheet(); return /Stored on this PC/.test(t) && /^Match (Windows|system)$/.test(document.getElementById("sTheme").options[0].text) && !/this iPhone|Tap the/.test(t); }), "desktop: the wording stays \"this PC\" and \"Click\"");
    check(!D.errs.length, "desktop: no page errors (setup link)" + (D.errs.length ? ": " + D.errs.slice(0, 3).join(" | ") : ""));
    await D.c.close(); }
  /* J18: a #t=SYM link opens that ticker's chart in any browser */
  { const D = await deskPage({hash:"#t=aaa", wait:4000}), p = D.p;
    check(await p.evaluate(() => !document.getElementById("chart").classList.contains("hide") && document.getElementById("chSym").textContent.trim().startsWith("AAA") && location.hash === ""), "desktop: a #t=AAA link opens AAA's chart and clears the address");
    await p.evaluate(() => closeChart()); await D.adv(500, 100);
    await p.evaluate(() => { location.hash = "#t=BBB"; }); await D.adv(2000, 200);
    check(await p.evaluate(() => !document.getElementById("chart").classList.contains("hide") && document.getElementById("chSym").textContent.trim().startsWith("BBB")), "desktop: on an open page, #t=BBB opens BBB's chart");
    await p.evaluate(() => closeChart()); await D.adv(500, 100);
    for (const h of ["#t=%3Cb%3E", "#t=ABCDEFGHIJK"]){
      await p.goto(BASE + h); await p.reload(); await D.adv(3000);
      check(await p.evaluate(() => document.getElementById("chart").classList.contains("hide")), `desktop: ${h} opens nothing`);
    }
    check(!D.errs.length, "desktop: no page errors (#t= links)" + (D.errs.length ? ": " + D.errs.slice(0, 3).join(" | ") : ""));
    await D.c.close(); }
  /* 7.0: Settings → Backup → Show as QR code (desktop, 420 px; then the desktop app's 400 x 700). The codes are read back
     with jsQR in the page and must give the identical backup text. Every ticker and key here is made up. */
  { const D = await deskPage({wait:4000}), p = D.p, reqs = [];
    const vis = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); return !!e && e.getClientRects().length > 0; }, sel);
    p.on("request", r => reqs.push(r.url()));
    check(await p.evaluate(() => typeof window.qrcode === "undefined" && typeof window.jsQR === "undefined" && !document.querySelector('script[src*="qrcode"],script[src*="jsQR"]')), "QR: the code libraries aren't loaded until a code is shown or scanned");
    await p.evaluate(() => openSheet("backup")); await D.adv(300, 100);
    check(await vis(p, "#bQr") && !(await p.locator("#bScan").count()), "QR (desktop): Backup has Show as QR code, and no Scan button");
    await p.locator("#bTxt").fill(QR_BIG); await p.locator("#bQr").click();
    for (let i = 0; i < 20 && !(await p.evaluate(() => QR.frames.length)); i++) await p.waitForTimeout(50);
    const q1 = await p.evaluate(async () => { const cv = document.getElementById("qrCv"), r = cv.getBoundingClientRect(), w = document.querySelector("#qr .qrwin").getBoundingClientRect(), pk = await E.qrPack(document.getElementById("bTxt").value);
      return {n:QR.frames.length, want:Math.ceil(pk.length / E.QR_MAX), part:document.getElementById("qrPart").textContent, cvw:cv.width, cssw:r.width, left:r.left, right:r.right, wTop:w.top, wBot:w.bottom, vw:innerWidth, vh:innerHeight,
        open:!document.getElementById("qr").classList.contains("hide"), auto:document.getElementById("qrAuto").checked,
        warn:/This code holds your portfolio \(and keys if ticked\)\. Show it only to your own phone\./.test(document.getElementById("qr").innerText), cam:/not the iPhone's Camera app/.test(document.getElementById("qr").innerText),
        white:(g => { const d = g.getImageData(0, 0, 3, 3).data; return d.every((v, k) => k % 4 === 3 || v === 255); })(cv.getContext("2d")),
        url:QR.frames.some(f => /:\/\/|^https?:/i.test(f)) }; });
    check(q1.open && q1.n > 1 && q1.n === q1.want && q1.part === `Part 1 of ${q1.n}`, `QR (desktop): a big backup (${QR_BIG.length} characters) shows as ${q1.n} codes, "Part 1 of ${q1.n}"`);
    check(q1.cvw > 0 && q1.cssw >= 300 && q1.left >= 0 && q1.right <= q1.vw && q1.wTop >= 0 && q1.wBot <= q1.vh, `QR (desktop): the code is large and fits the 420 px window (${Math.round(q1.cssw)} px)`);
    check(q1.white && q1.warn && q1.cam && !q1.url && q1.auto, "QR (desktop): white quiet zone, the one-line warning, the Camera-app line, no link in any code, auto-advance on");
    await D.adv(1600, 100);
    check(await p.evaluate(() => document.getElementById("qrPart").textContent) === `Part 2 of ${q1.n}`, "QR (desktop): the next part shows after 1.5 seconds");
    // read every part back off the screen (Next / Back), join and unpack: the identical backup text
    await p.locator("#qrPrev").click();
    const parts = [];
    for (let i = 0; i < q1.n; i++){ parts.push(await p.evaluate(() => qrRead(document.getElementById("qrCv")))); if (i < q1.n - 1) await p.locator("#qrNext").click(); }
    check(await p.evaluate(() => !document.getElementById("qrAuto").checked), "QR (desktop): Next or Back stops the auto-advance");
    const back = await p.evaluate(async ps => { const st = {}; let last = ""; for (const t of ps.slice().reverse()) last = E.qrAdd(st, t); const j = E.qrJoin(st); return {last, text:j ? await E.qrUnpack(j) : null}; }, parts);
    check(back.last === "done" && back.text === QR_BIG, "QR (desktop): every rendered code reads back with jsQR, and together they give the identical backup text");
    check(await p.evaluate(() => typeof window.jsQR === "function" && !!document.querySelector('script[src="vendor/jsQR-1.4.0.js"]')), "QR: the reader library loads from MW's own vendor folder on first use");
    // the desktop app's window
    await p.setViewportSize({width:400, height:700}); await D.adv(300, 100);
    check(await p.evaluate(() => { const r = document.getElementById("qrCv").getBoundingClientRect(), w = document.querySelector("#qr .qrwin").getBoundingClientRect(); return r.right <= innerWidth && w.bottom <= innerHeight && r.width >= 250; }), "QR (desktop app, 400 x 700): the code scales to the window");
    await p.keyboard.press("Escape"); await D.adv(200, 100);
    check(await p.evaluate(() => document.getElementById("qr").classList.contains("hide") && document.getElementById("qrCv").width === 0 && !QR.frames.length && !document.getElementById("sheet").classList.contains("hide")), "QR (desktop): Esc closes the code (and wipes it), Settings stays open");
    // a small backup is one code: no Back / Next
    await p.locator("#bTxt").fill(JSON.stringify({holdings:[{sym:"AAA", shares:1}], watch:[{sym:"AAA", levels:[]}]})); await p.locator("#bQr").click();
    for (let i = 0; i < 20 && !(await p.evaluate(() => QR.frames.length)); i++) await p.waitForTimeout(50);
    check(await p.evaluate(() => QR.frames.length === 1 && document.getElementById("qrNav").hidden && document.getElementById("qrAutoL").hidden && getComputedStyle(document.getElementById("qrNav")).display === "none"), "QR (desktop): a small backup is one code, with no Back or Next");
    await p.locator("#qrX").click();
    const own = new URL(BASE).origin, off = reqs.filter(u => !u.startsWith(own) && !/finnhub\.io|twelvedata\.com|alpaca\.markets|api\.github\.com|sentry/.test(u));
    check(!off.length && !reqs.some(u => /MWQR|\bZ[A-Za-z0-9_-]{40}/.test(u)), "QR: nothing about the code goes over the network" + (off.length ? " (" + off.slice(0, 3).join(" | ") + ")" : ""));
    check(await p.evaluate(big => !logBuf.some(l => l.includes("T0X") || l.includes("MWQR") || l.includes(big.slice(20, 60))) && logBuf.some(l => /shown as a QR code: \d+ part\(s\), \d+ characters/.test(l)), QR_BIG), "QR: the log says how many parts and characters, never the content");
    check(!D.errs.length, "QR (desktop): no page errors" + (D.errs.length ? ": " + D.errs.slice(0, 3).join(" | ") : ""));
    await D.c.close(); }
}

/* ===== PHONE HARNESS (7.0) BEGIN: iPhone contexts (Safari, the Home Screen app, 360 x 740, sideways). J1 to J13 here;
   Lanes D and E and J21 add their checks below. Every context above is a desktop one. ===== */
{
  console.log("\nPhone (7.0)");
  const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
  const phoneCtx = async (w, h, app) => { const c = await browser.newContext({viewport:{width:w, height:h}, deviceScaleFactor:3, isMobile:true, hasTouch:true, userAgent:IPHONE_UA, timezoneId:"America/Chicago"});
    if (app) await c.addInitScript(() => Object.defineProperty(navigator, "standalone", {get: () => true})); return c; };
  const T10 = ["AAA","BBB","CCC","DDD","EEE","FFF","GGG","HHH","III","JJJ"], lvJ = Math.round(pcOf("JJJ") * 0.97);
  const PCFG = {holdings:T10.map((sym, i) => ({sym, shares:5 + i, acct:i < 5 ? "Taxable" : "Roth"})), fixed:[{name:"Cash (Taxable)", value:1000}, {name:"Cash (Roth)", value:500}],
    watch:T10.map(sym => ({sym, dayDrop:10, levels:sym === "JJJ" ? [lvJ] : [], near:0}))};
  const FACTORY = {planInit:1, radarInit:1, pulse63:1, collapsed:{plan:true, radar:true, pulse:true}};
  const phonePage = async (w, h, o = {}) => {
    const c = await phoneCtx(w, h, o.app), p = await c.newPage(); await mock(p);
    const errs = []; p.on("pageerror", e => errs.push(e.message));
    await p.addInitScript(([cfg, st, seen]) => { if (sessionStorage.getItem("seeded")) return; sessionStorage.setItem("seeded", "1"); localStorage.clear();
      localStorage.setItem("mwlab_settings", JSON.stringify(st)); localStorage.setItem("mwlab_seenVer", JSON.stringify(seen)); localStorage.setItem("mwlab_cfg", JSON.stringify(cfg)); },
      [o.cfg || PCFG, Object.assign({key:"test", tdKey:"test", refresh:30}, FACTORY, o.alp ? {alpKey:"test-key-id", alpSec:"test-secret"} : {}, o.settings || {}), o.seen || "99.0.0"]);
    let t = Date.parse(o.at || "2026-11-05T15:30:00Z"); simNow = t; Object.keys(px).forEach(k => delete px[k]);
    await p.clock.install({time:t});
    const adv = async (ms, step = 1000) => { for (let i = 0; i < ms; i += step) { t += step; simNow = t; await p.clock.runFor(step); await p.waitForTimeout(25); } };
    const settle = async (ms = 600) => { await adv(ms, 100); await p.waitForTimeout(250); };   // also lets a smooth scroll finish
    const jump = async ms => { t += ms; simNow = t; await p.clock.fastForward(ms); };   // fires overdue timers once, as iOS does when it unfreezes a page
    if (o.alp) await alpRoute(p, () => t);
    if (o.before) await o.before(p);
    await p.goto(BASE + (o.hash || "")); await adv(o.wait || 20000);
    return {c, p, adv, settle, jump, errs, now:() => t};
  };
  /* Alpaca's snapshots for a phone page (fast prices): every symbol it is asked for, at the synthetic market's price */
  const alpRoute = (p, now) => p.route(/https:\/\/data\.alpaca\.markets\/.*/, route => {
    const u = new URL(route.request().url()), t = now(), day = new Date(t).toISOString().slice(0, 10), out = {};
    if (!u.pathname.includes("/stocks/snapshots")) return route.fulfill({json:u.pathname.includes("/news") ? {news:[]} : {}});
    (u.searchParams.get("symbols") || "").split(",").forEach(s => { const c = priceOf(s), pc = pcOf(s);
      out[s] = {latestTrade:{t:new Date(t - 1500).toISOString(), p:c, s:100}, dailyBar:{t:day + "T04:00:00Z", o:pc, h:Math.max(pc, c), l:Math.min(pc, c), c, v:1e5}, prevDailyBar:{t:"2026-11-04T04:00:00Z", o:pc, h:pc, l:pc, c:pc, v:1e5}}; });
    return route.fulfill({json:out}); });
  /* iOS hides and shows a page; Chromium's own visibility can't be switched, so document.hidden is set by hand */
  const setHidden = (p, h) => p.evaluate(h => { for (const [k, v] of [["hidden", h], ["visibilityState", h ? "hidden" : "visible"]]) Object.defineProperty(document, k, {configurable:true, get:() => v}); document.dispatchEvent(new Event("visibilitychange")); }, h);
  const quotesNow = () => Object.values(quoteCalls).reduce((a, b) => a + b, 0);
  const clip = p => p.evaluate(() => { window.__clip = []; Object.defineProperty(navigator, "clipboard", {configurable:true, value:{writeText:t => { window.__clip.push(t); return Promise.resolve(); }, readText:() => Promise.resolve(window.__clipIn || "")}}); });
  const noTemplate = (p, tabs) => p.evaluate(tabs => tabs.filter(t => { openSheet(t); const bad = /\$\{/.test(document.getElementById("shBody").innerText); closeSheet(); return bad; }), tabs);
  const vis = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); return !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden"; }, sel);
  const tap = async (P, sel) => { await P.p.locator(sel).first().tap(); await P.settle(); };

  /* ---------- iPhone Safari, 390 x 844 ---------- */
  const A = await phonePage(390, 844, {seen:"6.6.0"}), pA = A.p;
  // J1: the switch
  check(await pA.evaluate(() => ["phone", "ios", "ios-safari"].every(c => document.documentElement.classList.contains(c)) && !document.documentElement.classList.contains("ios-app") && PHONE && IOS && !IOS_APP), "phone: an iPhone in Safari gets phone ios ios-safari");
  // J3: the app bar
  check(await pA.evaluate(() => { const r = document.getElementById("bFind").getBoundingClientRect(); return r.width >= 44 && r.height >= 44; }), "phone: Find is in the bar, at least 44 x 44");
  check(await pA.evaluate(() => getComputedStyle(document.getElementById("bRefresh")).display === "none" && getComputedStyle(document.getElementById("bAlerts")).display === "none"), "phone: ↻ and the bell leave the bar");
  await tap(A, "#bFind");
  check(await pA.evaluate(() => !document.getElementById("pal").classList.contains("hide")), "phone: tapping Find opens the ticker finder");
  await pA.evaluate(() => palClose()); await A.settle(200);
  // J6, J7: Home
  check(await pA.evaluate(() => { const b = [...document.querySelectorAll("#tabbar [data-view]")]; return b.length === 5 && b.every(x => x.getBoundingClientRect().height >= 44); }), "phone: five tab buttons, each at least 44 px tall");
  check(await pA.evaluate(() => document.querySelector('#tabbar [data-view="home"]').getAttribute("aria-current") === "page" && document.body.classList.contains("compact") && document.body.dataset.view === "home"), "phone: MW opens on Home, in the compact view");
  check(await pA.evaluate(() => { const v = document.querySelector("#pf-body .hero .val"); return !!v && v.getClientRects().length > 0 && getComputedStyle(v).fontSize === "28px"; }), "phone: Home shows the big total (28 px)");
  check(await vis(pA, "#log-sec") && await pA.evaluate(() => [...document.querySelectorAll("#log-body > div")].filter(d => d.getClientRects().length).length <= 3), "phone: Home shows Today's alerts, 3 lines at most");
  check(await pA.evaluate(() => settings.riskHide === true && (settings.plan || {}).hot === true && settings.phoneInit === 1), "phone: the first start folds Risk and opens Game plan on Needs a look");
  check(await pA.evaluate(() => [...document.querySelectorAll(".sec-grip")].every(g => !g.getClientRects().length)), "phone: no drag grips on the section headers");
  check(await pA.evaluate(() => !settings.compact && JSON.parse(localStorage.mwlab_settings).compact !== true), "phone: Home doesn't touch the saved Compact setting");
  // an alert on the 10th ticker
  px.JJJ = +(lvJ * 0.99).toFixed(2); await A.adv(40000);
  check(await pA.evaluate(() => { const r = [...document.querySelectorAll("#strip .srow")], v = r.map(x => x.getClientRects().length > 0); return r.length === 10 && v.slice(0, 8).every(Boolean) && !v[8] && v[9]; }), "phone: Home shows watchlist rows 1-8 and the alerting 10th");
  check(await pA.evaluate(() => /All 10 on the Watchlist/.test(document.getElementById("strip").innerText)), "phone: Home links to all 10 on the Watchlist");
  check(await pA.evaluate(() => { const b = document.getElementById("tbW"); return !b.hidden && b.textContent === "1"; }), "phone: the Watchlist tab shows 1 unseen alert");
  // J8: alerts first
  check(await pA.evaluate(() => { const b = document.getElementById("banner"), w = document.getElementById("whatsnew"); return b.classList.contains("show") && w.classList.contains("show") && b.getBoundingClientRect().top < w.getBoundingClientRect().top && w.getBoundingClientRect().height < 100; }), "phone: the alert banner sits above a one-line What's-new card");
  check(await pA.evaluate(() => /Show the list/.test(document.getElementById("whatsnew").innerText)), "phone: the What's-new card offers Show the list");
  // J6: Portfolio
  await tap(A, '#tabbar [data-view="portfolio"]');
  check(await pA.evaluate(() => [...document.querySelectorAll("#main > .sec")].filter(s => s.getClientRects().length).map(s => s.id).join() === "pf-sec" && settings.compact === false && JSON.parse(localStorage.mwlab_settings).compact !== true), "phone: the Portfolio page shows Portfolio only, and Compact stays off in Settings");
  check(await pA.evaluate(() => { const b = document.getElementById("banner"); return b.classList.contains("show") && b.getBoundingClientRect().height < 40; }), "phone: on another page the banner is one line");
  const scrollTo = y => pA.evaluate(y => { const m = document.getElementById("main"); m.style.scrollBehavior = "auto"; m.scrollTop = y; m.style.scrollBehavior = ""; }, y);
  const top = () => pA.evaluate(() => Math.round(document.getElementById("main").scrollTop));
  await scrollTo(300); await A.settle(200);
  await tap(A, '#tabbar [data-view="news"]'); await tap(A, '#tabbar [data-view="portfolio"]');
  check(await top() === 300, "phone: each page remembers where you were");
  { // the point on the bar farthest from any button or link: Chromium snaps a finger tap to a control nearby
    const at = await pA.evaluate(() => { const bar = document.getElementById("titlebar"), b = bar.getBoundingClientRect(), y = b.top + b.height / 2;
      const ctl = [...bar.querySelectorAll("button,a")].map(e => e.getBoundingClientRect()).filter(r => r.width);
      let best = {x:b.width / 2, d:-1};
      for (let x = b.left + 4; x < b.right - 4; x += 2){ const e = document.elementFromPoint(x, y); if (!e || !bar.contains(e) || e.closest("button,a")) continue;
        const d = Math.min(...ctl.map(r => x < r.left ? r.left - x : x > r.right ? x - r.right : 0)); if (d > best.d) best = {x, d}; }
      return {x:best.x - b.left, y:y - b.top}; });
    globalThis.__tapAt = at; await pA.locator("#titlebar").tap({position:at}); await A.settle(); }
  check(await top() === 0, "phone: a tap on the bar's empty space goes back to the top" + (await top() ? " (tapped " + JSON.stringify(globalThis.__tapAt) + ", still at " + await top() + ")" : ""));
  await scrollTo(300); await A.settle(200); await tap(A, '#tabbar [data-view="portfolio"]');
  check(await top() === 0, "phone: tapping the page you're on goes back to the top");
  await tap(A, "#banner");
  check(await pA.evaluate(() => document.body.dataset.view === "home" && document.getElementById("banner").classList.contains("show")), "phone: a tap on the one-line banner goes to Home and keeps the alert");
  // J7: a watchlist row on Home opens on the Watchlist page
  await tap(A, '#strip [data-wsym="JJJ"]'); await A.settle(1200);
  check(await pA.evaluate(() => { const r = document.querySelector('[data-row="w:JJJ"]'), b = r && r.getBoundingClientRect(), m = document.getElementById("main").getBoundingClientRect();
    return document.body.dataset.view === "watch" && !!r && r.getAttribute("aria-expanded") === "true" && b.top >= m.top - 1 && b.top < m.bottom; }), "phone: a watchlist row on Home opens that row on the Watchlist page");
  // J6: the Watchlist tab with an unseen alert opens Today's alerts and marks it seen
  await tap(A, '#tabbar [data-view="home"]'); await tap(A, '#tabbar [data-view="watch"]');
  check(await pA.evaluate(() => { const r = document.getElementById("log-sec").getBoundingClientRect(), m = document.getElementById("main").getBoundingClientRect(); return firedToday().unseen === 0 && r.top >= m.top - 1 && r.top < m.bottom - 40 && document.getElementById("tbW").hidden; }), "phone: the Watchlist tab with an alert waiting opens Today's alerts and marks it seen");
  check(await pA.evaluate(() => { const l = document.querySelector("#log-body [data-chart]"); return !!l && l.dataset.chart === "JJJ" && getComputedStyle(l).cursor === "pointer"; }), "phone: an alert line opens its chart");
  // J7, J6: the Game plan line on Home, then its page
  await tap(A, '#tabbar [data-view="home"]');
  const fold0 = await pA.evaluate(() => JSON.stringify(settings.collapsed));
  await tap(A, "#plan-sec .sec-h"); await A.adv(8000);
  check(await pA.evaluate(f => document.body.dataset.view === "markets" && document.body.dataset.sub === "plan" && JSON.stringify(settings.collapsed) === f, fold0), "phone: the Game plan line on Home opens its page and folds nothing");
  check(await pA.evaluate(() => document.querySelectorAll("#plan-sec .pl-row").length > 0 && secLive("plan") && !secLive("pulse") && !secLive("radar")), "phone: Game plan has rows and is the only Markets section that fetches");
  await tap(A, "#plan-sec .sec-h");
  check(await vis(pA, "#plan-sec .sec-b"), "phone: a header tap on a page never folds it");
  check(await pA.evaluate(() => document.getElementById("subnav").innerText.replace(/\s+/g, " ").trim() === "Overview Pulse Radar Game plan"), "phone: the Markets switcher reads Overview, Pulse, Radar, Game plan");
  check(await pA.evaluate(() => /Needs a look \d/.test(document.getElementById("pl-hotb").textContent)), "phone: Needs a look carries its count");
  // J3: Refresh now, in the clock pill's pop-up
  await tap(A, "#mkt");
  const q0 = Object.values(quoteCalls).reduce((a, b) => a + b, 0);
  await tap(A, '#statusPop [data-act="refreshnow"]'); await A.adv(5000);
  check(Object.values(quoteCalls).reduce((a, b) => a + b, 0) > q0 && await pA.evaluate(() => document.getElementById("statusPop").classList.contains("hide")), "phone: Refresh now in the clock pill's pop-up refreshes prices");
  // J4: no zoom when a field is tapped, and the right keyboard
  const small = tab => pA.evaluate(tab => { openSheet(tab); const bad = [...document.querySelectorAll("#shBody input:not([type=checkbox]):not([type=radio]), #shBody select, #shBody textarea")].filter(e => e.getClientRects().length && parseFloat(getComputedStyle(e).fontSize) < 16).map(e => e.id || e.dataset.n || e.tagName); closeSheet(); return bad; }, tab);
  const sG = await small("general"), sW = await small("alerts");
  check(!sG.length && !sW.length, "phone: every field in Settings → General and Watchlist is at least 16 px" + (sG.length + sW.length ? " (" + [...sG, ...sW].join(", ") + ")" : ""));
  check(await pA.evaluate(() => { const i = document.getElementById("wAddSym"); return i.getAttribute("autocapitalize") === "characters" && i.getAttribute("enterkeyhint") === "go"; }), "phone: Add a ticker opens the keyboard in capitals");
  check(await pA.evaluate(() => { openSheet("alerts"); const n = [...document.querySelectorAll('#shBody input[type="number"]')]; closeSheet(); return n.length > 0 && n.every(x => x.inputMode === "decimal"); }), "phone: rule numbers bring up the number keypad");
  // J11: Settings as a phone sheet
  check(await pA.evaluate(() => { openSheet("general"); const t = document.getElementById("tabs"), r = t.getBoundingClientRect(); return r.height <= 60 && t.scrollWidth > t.clientWidth; }), "phone: Settings' tabs are one row to swipe");
  await pA.evaluate(() => showTab("diag")); await A.settle(800);
  check(await pA.evaluate(() => { const t = document.getElementById("tabs").getBoundingClientRect(), b = document.querySelector('#tabs [data-tab="diag"]').getBoundingClientRect(); return b.left >= t.left - 1 && b.right <= t.right + 1; }), "phone: the open tab slides into view (Diagnostics)");
  await pA.evaluate(() => showTab("alerts")); await A.settle(300);
  check(await pA.evaluate(() => document.querySelectorAll("#shBody .rl-tip").length >= 5 && [...document.querySelectorAll("#shBody .rl-tip")].some(x => x.getClientRects().length) && getComputedStyle(document.querySelector("#shBody .field label")).fontSize === "14.5px"), "phone: each rule's explanation shows under it, and labels are 14.5 px");
  await pA.evaluate(() => closeSheet());
  // J13: readable figures and an open row's thumb-sized actions
  await tap(A, '#tabbar [data-view="portfolio"]');
  check(await pA.evaluate(() => getComputedStyle(document.querySelector("#pf-body .hrow .v b")).fontSize === "15px"), "phone: position values are 15 px");
  await tap(A, '#tabbar [data-view="watch"]');
  if (!(await pA.locator('#wl-body [data-wrm="AAA"]').count())) await tap(A, '#wl-body [data-row="w:AAA"] .s');
  check(await pA.evaluate(() => { const bs = [...document.querySelectorAll('#wl-body [data-row="w:AAA"] .wacts .rbtn')], rm = document.querySelector('#wl-body [data-wrm="AAA"]'), first = bs[0];
    return bs.length >= 6 && bs.every(b => b.getBoundingClientRect().height >= 38) && !!rm.closest(".mv") && rm.getBoundingClientRect().top >= first.getBoundingClientRect().bottom; }), "phone: an open row's actions are 38 px buttons, with ⤒ ↑ ↓ and Remove on their own row");
  // 02-T4: in each small control's 44 x 44 box (and just inside its own edges), a point of its own tap area never goes to a neighbour's grown area
  const CONTROL = "button,a,input,select,textarea,label,[role=button],[data-row],[data-act]";
  const stolen = async () => pA.evaluate(C => { const out = [];
    document.querySelectorAll(":is(.x,.eye,.nw-go,.radar-add,.nw-tk,[data-jump],.rk-h,.sec-t,.pl-hd,#mkt,#chRange button,#chLeg button,label.sw)").forEach(t => {
      const r = t.getBoundingClientRect(); if (!r.width || !t.getClientRects().length) return;
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2, a = getComputedStyle(t, "::after"), px = v => -parseFloat(v) || 0;
      const bar = document.elementFromPoint(cx, cy), under = bar && bar.closest("#titlebar,#tabbar,#subnav,#chart,#sheet,#map"); if (under && !under.contains(t)) return;   // scrolled under a bar, or under an open sheet: it can't be tapped
      const area = {l:r.left - px(a.left), r:r.right + px(a.right), t:r.top - px(a.top), b:r.bottom + px(a.bottom)};   // the target's own tap area
      for (const x of [cx - 21, r.left + 1, cx, r.right - 1, cx + 21]) for (const y of [cy - 21, cy, cy + 21]){ if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || x < area.l || x > area.r || y < area.t || y > area.b) continue;
        const h = document.elementFromPoint(x, y); if (!h || t === h || t.contains(h) || h.contains(t)) continue;
        const c = h.closest(C); if (!c || c.contains(t)) continue;
        const b = c.getBoundingClientRect(); if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) continue;   // that control's own box: it is really there
        const own = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom, ca = getComputedStyle(c, "::after");
        if (!own && ca.content !== "none" && x >= b.left - px(ca.left) && x <= b.right + px(ca.right) && y >= b.top - px(ca.top) && y <= b.bottom + px(ca.bottom)) continue;   // the gap between two controls: both areas reach it, either may answer
        out.push((t.className || t.id || t.tagName) + " → " + (c.className || c.id || c.tagName)); } });
    return [...new Set(out)]; }, CONTROL);
  const st1 = await stolen(); await tap(A, '#tabbar [data-view="home"]'); const st2 = await stolen();
  await pA.evaluate(() => openChart("AAA")); await A.settle(2500); const st3 = await stolen();
  check(![...st1, ...st2, ...st3].length, "phone: no grown tap area answers for a neighbour" + ([...st1, ...st2, ...st3].length ? " (" + [...st1, ...st2, ...st3].slice(0, 4).join("; ") + ")" : ""));
  // J12: the chart is a sheet from the bottom, and the crosshair lets go
  check(await pA.evaluate(() => { const r = document.querySelector(".chwin").getBoundingClientRect(); return Math.abs(r.width - innerWidth) <= 1 && Math.abs(r.bottom - innerHeight) <= 1; }), "phone: the chart opens as a full-width sheet from the bottom");
  await pA.evaluate(() => { window.__clr = 0; const f = chObj.clearCrosshairPosition.bind(chObj); chObj.clearCrosshairPosition = () => { window.__clr++; return f(); }; });
  { const b = await pA.evaluate(() => { const r = document.getElementById("chBox").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    const cdp0 = await A.c.newCDPSession(pA); await cdp0.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[{x:b[0], y:b[1], id:1}]}); await cdp0.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]}); await A.settle(300); }
  check(await pA.evaluate(() => window.__clr) === 1, "phone: lifting the finger lets the chart's crosshair go");
  await pA.evaluate(() => closeChart()); await A.settle(300);
  await pA.evaluate(() => openMap()); await A.adv(3000);
  await pA.locator("#mpGrid .mt").first().tap(); await A.settle(800);
  check(await pA.evaluate(() => { const d = document.getElementById("mpDet"), r = d.getBoundingClientRect(); return !d.classList.contains("hide") && getComputedStyle(d).position === "fixed" && Math.abs(r.bottom - innerHeight) <= 1; }), "phone: a fund's details on the map open as a sheet from the bottom");
  await pA.evaluate(() => closeMap()); await A.settle(300);
  // J10: Settings → Layout: a swipe scrolls, only ⠿ moves a row
  await pA.evaluate(() => openSheet("layout")); await A.settle(300);
  const cdp = await A.c.newCDPSession(pA);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints: type === "touchEnd" ? [] : [{x, y, id: 1}]});
  const swipe = async (x, y, dx, dy) => { await touch("touchStart", x, y); for (let i = 1; i <= 12; i++){ await touch("touchMove", x + dx * i / 12, y + dy * i / 12); await A.adv(32, 16); } await touch("touchEnd", x + dx, y + dy); await A.settle(300); };
  const ly0 = await pA.evaluate(() => JSON.stringify(layoutOrder()));
  const nameAt = await pA.evaluate(() => { const r = document.querySelectorAll("#lyList .ly-row b")[3].getBoundingClientRect(); return [r.left + 20, r.top + r.height / 2]; });
  await swipe(nameAt[0], nameAt[1], 0, -200);
  check(await pA.evaluate(() => JSON.stringify(layoutOrder())) === ly0, "phone: a swipe on a Layout row's name moves nothing");
  const gripAt = await pA.evaluate(() => { const r = document.querySelector("#lyList .ly-row .grip").getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  await swipe(gripAt[0], gripAt[1], 0, 150);
  check(await pA.evaluate(() => JSON.stringify(layoutOrder())) !== ly0, "phone: a drag on ⠿ moves the row");
  check(await pA.evaluate(() => /Drag ⠿ to move a section/.test(document.getElementById("shBody").innerText) && !document.getElementById("lyArr")), "phone: Layout says to drag ⠿, with no Arrange button");
  await pA.evaluate(() => closeSheet());
  check(A.errs.length === 0, "phone: no page errors (Safari)" + (A.errs.length ? ": " + [...new Set(A.errs)].slice(0, 3).join(" | ") : ""));
  await A.c.close();

  /* ---------- the Home Screen app ---------- */
  const B = await phonePage(390, 844, {app:true, wait:5000});
  check(await B.p.evaluate(() => ["phone", "ios", "ios-app"].every(c => document.documentElement.classList.contains(c)) && IOS_APP), "phone: from the Home Screen it is phone ios ios-app");
  await B.c.close();
  /* ---------- the right theme from the first frame, before app.js loads ---------- */
  { const c = await phoneCtx(390, 844), p = await c.newPage(); await mock(p); await p.route("**/app.js", r => r.abort());
    await p.addInitScript(() => { localStorage.setItem("mwlab_settings", JSON.stringify({theme:"light"})); });
    await p.goto(BASE); await p.waitForTimeout(300);
    check(await p.evaluate(() => document.documentElement.dataset.theme === "light" && typeof settings === "undefined"), "phone: the light theme is set before app.js has loaded");
    await c.close(); }
  /* ---------- J2: the touch icon ---------- */
  { const r = await fetch(BASE + "icons/apple-touch-icon.png"), b = Buffer.from(await r.arrayBuffer());
    check(r.status === 200 && b.readUInt32BE(16) === 180 && b.readUInt32BE(20) === 180, "phone: icons/apple-touch-icon.png is served, 180 x 180"); }
  /* ---------- 360 x 740 ---------- */
  const S = await phonePage(360, 740, {wait:15000});
  check(await S.p.evaluate(() => { const s = document.querySelector("#mkt span"); return s.textContent.length > 3 && s.scrollWidth <= s.clientWidth; }), "phone (360 px): the clock pill's text isn't cut");
  await tap(S, '#tabbar [data-view="markets"]');
  check(await S.p.evaluate(() => { const n = document.getElementById("subnav"); return n.getClientRects().length > 0 && n.scrollWidth <= n.clientWidth; }), "phone (360 px): the Markets switcher fits");
  await S.c.close();
  /* ---------- sideways, 844 x 390 ---------- */
  const L = await phonePage(844, 390, {wait:10000});
  check(await L.p.evaluate(() => { const r = document.getElementById("tabbar").getBoundingClientRect(); return wideCols() === 0 && Math.round(r.left) === 0 && Math.abs(r.width - 64) <= 2; }), "phone (sideways): one column and a 64 px rail on the left");
  await L.p.evaluate(() => openChart("AAA")); await L.settle(2500);
  check(await L.p.evaluate(() => document.getElementById("chBox").getBoundingClientRect().height >= 270), "phone (sideways): the chart fills the screen");
  await L.c.close();
  /* ---------- Lane D, J14: coming back after 45 minutes (the Home Screen app, 10:30 ET) ---------- */
  { const R = await phonePage(390, 844, {app:true}), p = R.p;
    await R.adv(70000);
    const diag0 = await p.evaluate(() => (JSON.parse(localStorage.getItem("mwlab_diag") || "[]")).length);
    await setHidden(p, true);
    px.JJJ = +(lvJ * 0.99).toFixed(2);   // the price alert is reached while MW sleeps
    const slow = async route => { await new Promise(r => setTimeout(r, 1500)); route.fallback(); };
    await p.route(/https:\/\/finnhub\.io\/api\/v1\/quote.*/, slow);
    const q0 = quotesNow(); let sweep = 0; const count = rq => { if (/finnhub\.io\/api\/v1\/quote/.test(rq.url())) sweep++; }; p.on("request", count);
    await R.jump(45 * 60e3);
    await setHidden(p, false);
    check(await p.evaluate(() => document.body.classList.contains("stale") && /Updating… prices are from/.test(document.getElementById("since").textContent)), "phone: back after 45 minutes, the old prices are dimmed with \"Updating… prices are from …\"");
    for (let i = 0; i < 30 && await p.evaluate(() => document.body.classList.contains("stale")); i++){ await p.waitForTimeout(500); await R.adv(200, 200); }
    check(await p.evaluate(() => !document.body.classList.contains("stale") && /^Since /.test(document.getElementById("since").textContent)), "phone: once fresh prices are in, the dimming goes and \"Since …\" shows");
    await R.adv(12000, 1000); p.off("request", count); await p.unroute(/https:\/\/finnhub\.io\/api\/v1\/quote.*/, slow);
    const all = await p.evaluate(() => allSyms().length);
    check(sweep > 0 && sweep <= all, `phone: one refresh on return, not two (${sweep} Finnhub quotes in 20 s, at most ${all})`);
    check(await p.evaluate(n => !(JSON.parse(localStorage.getItem("mwlab_diag") || "[]")).slice(n).some(l => /back online.*\(wake\)$/.test(l)), diag0), "phone: the 30-second beat doesn't start a second recovery (no \"back online … (wake)\")");
    check(await p.evaluate(() => { const f = firedToday(), L = JSON.parse(localStorage.getItem("mwlab_ntLog") || "[]");
      return document.getElementById("banner").classList.contains("show") && /noticed on return/.test(document.querySelector("#log-body > div").textContent) && f.log[0].ret === 1 && L[0] && L[0].held === true; }),
      "phone: an alert noticed on return shows on the banner and in Today's alerts as \"noticed on return\", and its pop-up is held");
    check(R.errs.length === 0, "phone: no page errors on return" + (R.errs.length ? ": " + R.errs.slice(0, 3).join(" | ") : ""));
    await R.c.close(); }
  /* a waiting update installs on return after the close, and waits during market hours */
  for (const [at, want] of [["2026-11-05T22:30:00Z", true], ["2026-11-05T16:00:00Z", false]]){
    const U = await phonePage(390, 844, {app:true, at, wait:15000}), p = U.p;
    await setHidden(p, true);
    await p.route(/\/lab\/version\.json/, r => r.fulfill({json:{widget:"7.0.1"}}));
    await U.jump(45 * 60e3); await setHidden(p, false);
    const went = await p.waitForURL(/\?v=7\.0\.1/, {timeout:10000}).then(() => true, () => false);
    check(went === want, want ? "phone: a waiting update installs when MW comes back after the close (17:30 ET)" : "phone: during market hours (11:00 ET) the update waits");
    await U.c.close();
  }
  /* cold start: iOS ended MW in the background; "Since" comes from the stored snapshot */
  { const look = {t:Date.parse("2026-11-05T14:50:00Z"), total:1, px:{AAA:pcOf("AAA") * 1.05}, alerts:0, day:"2026-11-05"};
    const K = await phonePage(390, 844, {app:true, wait:15000, before:p => p.addInitScript(l => { if (!sessionStorage.getItem("look")){ sessionStorage.setItem("look", "1"); localStorage.setItem("mwlab_look", JSON.stringify(l)); } }, look)});
    check(await K.p.evaluate(() => /^Since 8:50/.test(document.getElementById("since").textContent) && localStorage.getItem("mwlab_look") === "null"), "phone: after iOS ended MW, \"Since 8:50 AM\" shows from the stored snapshot, once");
    await K.c.close(); }

  /* ---------- Lane D, J15: the phone never sends ntfy or Healthchecks ---------- */
  { const N = await phonePage(390, 844, {app:true, settings:{ntfy:"test-topic-x", hcUrl:"https://hc-ping.com/test-check"}}), p = N.p;
    const out = []; p.on("request", r => { if (/^https:\/\/(ntfy\.sh|hc-ping\.com)\//.test(r.url())) out.push(r.url()); });   // this page only: the desktop pages still open keep their own pings
    px.JJJ = +(lvJ * 0.99).toFixed(2); await N.adv(6 * 60e3, 2000);
    check(await p.evaluate(() => firedToday().log.length > 0) && !out.length, "phone: an alert and 6 minutes of market hours send nothing to ntfy or Healthchecks" + (out.length ? " (" + out.slice(0, 3).join(" | ") + ")" : ""));
    await p.evaluate(() => openSheet("notif"));
    const nt = await p.evaluate(() => document.getElementById("shBody").innerText);
    check(/This iPhone receives MW alerts in the ntfy app/.test(nt) && /never sends/.test(nt) && /ring\/silent switch/.test(nt) && /Notification for price, red-day and drop alerts/.test(nt), "phone: Settings → Notifications says what an iPhone can do (ntfy receives, ring switch, Notification)");
    check(/✓ Allowed|Allow notifications|Blocked/.test(nt) && !/Not supported/.test(nt), "phone: the Home Screen app offers to allow notifications");
    await p.evaluate(() => closeSheet()); await N.c.close(); }

  /* ---------- Lane D, J16: one Finnhub key, two MWs ---------- */
  { const F = await phonePage(390, 844, {app:true, alp:true, wait:30000}), p = F.p;
    await F.adv(90000, 1000);
    let hi = 0; for (let i = 0; i < 25; i++){ await F.adv(10000, 1000); hi = Math.max(hi, await p.evaluate(() => health.total)); }
    check(hi > 0 && hi <= 10, `phone with Alpaca: each refresh asks Finnhub for at most 10 symbols (largest: ${hi})`);
    check(await p.evaluate(() => Object.keys(fhAt).length === allSyms().length), "phone with Alpaca: every symbol still gets a Finnhub quote in turn (close, high and low stay right)");
    await tap(F, "#mkt");
    check(await p.evaluate(() => /Sharing the key with your PC: 10 symbols a refresh, prices every 5 s from Alpaca/.test(document.getElementById("statusPop").innerText)), "phone: the data pop-up says it shares the key with the PC");
    await p.evaluate(() => document.getElementById("statusPop").classList.add("hide"));
    check(await p.evaluate(async () => { tdLedger = {date:etNow().date, n:98, by:{hist:98}}; return await tdCall("time_series?symbol=AAA&interval=1day&outputsize=1", "hist").then(() => "", e => e.message); }) === "Twelve Data budget: hist share used (98 of 98)", "phone: Twelve Data stops at 35% of each share (history 98 of 280)");
    await F.c.close(); }
  { const H = await phonePage(390, 844, {wait:20000}), p = H.p;   // no Alpaca: your own tickers, the market tiles on Markets or every 4th refresh
    await H.adv(120000, 2000);
    let homeOk = false;
    for (let i = 0; i < 4 && !homeOk; i++){ await H.adv(30000, 2000); homeOk = await p.evaluate(() => { const mine = new Set([...mySyms(), settings.bench, "SPY", "QQQ", "DIA", "IWM"]); return tickSyms.n % 4 !== 1 && health.total === allSyms().filter(s => mine.has(s)).length && health.total < allSyms().length; }); }
    check(homeOk, "phone without Alpaca: a refresh on Home asks only for your own tickers and the indexes");
    await tap(H, '#tabbar [data-view="markets"]');
    for (let i = 0, seen = 0, at0 = await p.evaluate(() => health.at); i < 40 && seen < 2; i++){ await H.adv(5000, 1000); const a = await p.evaluate(() => health.at); if (a !== at0){ seen++; at0 = a; } }   // a refresh that started on Markets
    check(await p.evaluate(() => health.total === allSyms().length), "phone without Alpaca: on Markets a refresh asks for everything");
    await H.c.close(); }

  /* ---------- Lane D, J17: install, storage and moving the setup ---------- */
  { const D = await phonePage(390, 844, {wait:8000, before:p => p.addInitScript(() => { delete window.Notification; })}), p = D.p;
    check(await vis(p, "#iosHint") && /Put MW Beta on your Home Screen/.test(await p.locator("#iosHint").innerText()), "phone (Safari): a card offers to put MW Beta on the Home Screen");
    await tap(D, '#iosHint [data-act="ioshow"]');
    check(/Add to Home Screen/.test(await p.locator("#iosHint").innerText()), "phone (Safari): How shows the three steps");
    check(await p.evaluate(() => document.getElementById("shWhere").textContent === "Saved in Safari on this iPhone only"), "phone (Safari): Settings says \"Saved in Safari on this iPhone only\"");
    await p.evaluate(() => openSheet("notif"));
    check(await p.evaluate(() => { const t = document.getElementById("shBody").innerText; return /Add to Home Screen/.test(t) && !/Not supported/.test(t); }), "phone (Safari): Notifications explains the Home Screen app instead of \"Not supported\"");
    await p.evaluate(() => closeSheet());
    await tap(D, '#iosHint [data-act="iosno"]');
    await p.reload(); await D.adv(5000);
    check(!(await vis(p, "#iosHint")), "phone (Safari): after Not now the card stays away on reload");
    const cfg0 = await p.evaluate(() => localStorage.getItem("mwlab_cfg"));
    const code = Buffer.from(JSON.stringify({holdings:[{sym:"KKK", shares:1}], watch:[{sym:"KKK", levels:[]}]})).toString("base64");
    await p.goto(BASE + "#setup=" + code); await p.reload(); await D.adv(5000);
    check(await p.evaluate(c0 => localStorage.getItem("mwlab_cfg") === c0 && /This setup link opened in Safari/.test(document.getElementById("update").innerText) && document.getElementById("update").classList.contains("show"), cfg0), "phone (Safari): a setup link changes nothing and offers to copy it to the Home Screen app");
    await clip(p); await tap(D, '#update [data-upd="setupcopy"]');
    check(await p.evaluate(c => window.__clip[0] === location.origin + location.pathname + "#setup=" + c, code), "phone (Safari): Copy the setup code copies the link");
    p.once("dialog", d => d.accept()); await tap(D, '#update [data-upd="setuphere"]');
    check(await p.evaluate(() => cfg.holdings.length === 1 && cfg.holdings[0].sym === "KKK" && !document.getElementById("update").classList.contains("show")), "phone (Safari): Use it here in Safari applies it");
    check(D.errs.length === 0, "phone: no page errors (Safari, Lanes D and E)" + (D.errs.length ? ": " + D.errs.slice(0, 3).join(" | ") : ""));
    await D.c.close(); }
  { const G = await phonePage(390, 844, {app:true, wait:8000}), p = G.p;
    check(!(await vis(p, "#iosHint")) && await p.evaluate(() => document.getElementById("shWhere").textContent === "Saved in this Home Screen app only"), "phone (Home Screen app): no install card, and \"Saved in this Home Screen app only\"");
    const code = Buffer.from(JSON.stringify({holdings:[{sym:"KKK", shares:1}], watch:[{sym:"KKK", levels:[]}]})).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
    await clip(p); await p.evaluate(c => { window.__clipIn = "https://example.com/lab/#setup=" + c; openSheet("backup"); }, code); await G.settle(200);
    check(/Deleting the MW Beta icon deletes everything saved in it/.test(await p.locator("#shBody").innerText()), "phone (Home Screen app): Backup warns that deleting the icon deletes everything");
    await tap(G, "#bPaste");
    check(await p.evaluate(() => { try{ return JSON.parse(document.getElementById("bTxt").value).holdings[0].sym === "KKK" && !document.getElementById("bRestore").disabled; }catch(e){ return false; } }), "phone (Home Screen app): Backup → Paste turns a setup link into a backup, ready to Restore");
    await p.evaluate(() => showTab("diag")); await G.settle(200);
    check(await p.evaluate(() => /iPhone · Home Screen app · iOS 18\.6 \(as Safari reports it\)/.test(document.getElementById("shBody").innerText) && !!document.getElementById("dRestart")), "phone (Home Screen app): Diagnostics starts with the device and offers Restart MW Beta");
    check(!(await noTemplate(p, ["general", "notif", "backup", "diag", "news", "funds"])).length, "phone: no settings tab shows a raw ${…}");
    await p.evaluate(() => closeSheet());
    check(G.errs.length === 0, "phone: no page errors (the Home Screen app, Lanes D and E)" + (G.errs.length ? ": " + G.errs.slice(0, 3).join(" | ") : ""));
    await G.c.close(); }

  /* ---------- 7.0: Scan from my PC (the setup moves by QR code). The camera is a canvas stream that shows the PC's codes;
     the codes are made in Node (zlib), so the iPhone side's DecompressionStream is checked against another deflater. ---------- */
  { const QR_FR = E.qrFrames(await E.qrPack(QR_BIG));
    /* a fake rear camera: a 720 x 1280 canvas stream with the PC's codes on a grey desk, the next code every 0.7 s */
    const fakeCam = (p, mode) => p.addInitScript(([fr, mode]) => {
      window.__cam = {asked:0, streams:[]};
      navigator.mediaDevices.getUserMedia = async c => { window.__cam.asked++; window.__cam.c = c;
        if (mode === "deny") throw new DOMException("Permission denied", "NotAllowedError");
        if (!window.qrcode){ const s = document.createElement("script"); s.src = "vendor/qrcode-generator-2.0.4.js"; document.head.appendChild(s); await new Promise(r => s.onload = r); }
        const cv = document.createElement("canvas"); cv.width = 720; cv.height = 1280; const g = cv.getContext("2d"); let i = 0;
        const draw = () => { g.fillStyle = "#3a3f47"; g.fillRect(0, 0, 720, 1280); if (window.__camBlank) return; const q = window.qrcode(0, "M"); q.addData(fr[i % fr.length], "Byte"); q.make();
          const m = q.getModuleCount(), px = Math.floor(600 / (m + 8)), x = (720 - (m + 8) * px) / 2, y = (1280 - (m + 8) * px) / 2;
          g.fillStyle = "#fff"; g.fillRect(x, y, (m + 8) * px, (m + 8) * px); g.fillStyle = "#000";
          for (let r = 0; r < m; r++) for (let k = 0; k < m; k++) if (q.isDark(r, k)) g.fillRect(x + (k + 4) * px, y + (r + 4) * px, px, px); };
        draw(); setInterval(() => { i++; draw(); }, 700);
        const st = cv.captureStream(15); window.__cam.streams.push(st); return st; };
    }, [QR_FR, mode]);
    const camOff = p => p.evaluate(() => window.__cam.streams.every(s => s.getTracks().every(t => t.readyState === "ended")));
    const S = await phonePage(390, 844, {app:true, wait:8000, before:p => fakeCam(p, "ok")}), p = S.p;
    await p.evaluate(() => openSheet("backup")); await S.settle(200);
    check(await vis(p, "#bScan") && await vis(p, "#bQr") && /holds no link/.test(await p.locator("#shBody").innerText()), "phone: Backup has Scan from my PC (and Show as QR code), and says to scan inside MW");
    await tap(S, "#bScan");
    check(await p.evaluate(() => !document.getElementById("qrScan").classList.contains("hide") && window.__cam.asked === 1 && JSON.stringify(window.__cam.c.video.facingMode).includes("environment")), "phone: Scan from my PC opens a full-screen scanner with the rear camera");
    let seen = "";
    for (let i = 0; i < 160 && !(await p.evaluate(() => document.getElementById("qrScan").classList.contains("hide"))); i++){ await S.adv(250, 250); const t = await p.locator("#qsSt").innerText(); if (/^Got \d of \d$/.test(t)) seen = t; }
    check(new RegExp(`^Got \\d of ${QR_FR.length}$`).test(seen), `phone: the scanner counts the parts ("${seen}")`);
    check(await p.evaluate(big => document.getElementById("qrScan").classList.contains("hide") && document.getElementById("bTxt").value === big && !document.getElementById("bRestore").disabled, QR_BIG), `phone: all ${QR_FR.length} codes scanned through the camera give the identical backup in the box, ready to Restore`);
    check(await camOff(p), "phone: the camera is off once the scan is done");
    p.once("dialog", d => d.accept()); await tap(S, "#bRestore");
    check(await p.evaluate(() => cfg.holdings.length === 25 && cfg.holdings[0].sym === "T0X" && settings.key === "test-qr-finnhub"), "phone: Restore brings in the scanned holdings and keys");
    // the decoder entry with the PC's own rendering: parts out of order and twice, then a link someone else's code holds
    await p.evaluate(() => { openSheet("backup"); document.getElementById("bTxt").value = ""; document.getElementById("bTxt").dispatchEvent(new Event("input")); });
    const fed = await p.evaluate(async fr => { const out = [], cv = document.createElement("canvas"), q0 = await loadVendor("gen");
      out.push(qrFeed("https://example.com/#setup=abc"), document.getElementById("qsSt").textContent);
      for (const f of [fr[fr.length - 1], fr[0], fr[0], ...fr.slice(1, -1)]){ const q = q0(0, "M"); q.addData(f, "Byte"); q.make(); const m = q.getModuleCount(), px = 4;
        cv.width = cv.height = (m + 8) * px; const g = cv.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height); g.fillStyle = "#000";
        for (let r = 0; r < m; r++) for (let k = 0; k < m; k++) if (q.isDark(r, k)) g.fillRect((k + 4) * px, (r + 4) * px, px, px);
        out.push(qrFeed(await qrRead(cv))); }
      await new Promise(r => setTimeout(r, 0)); return out; }, QR_FR);
    await S.settle(300);
    check(fed[0] === "bad" && /isn't a code from MW/.test(fed[1]) && fed.includes("dup") && fed[fed.length - 1] === "done", "phone: the decoder takes parts in any order, skips repeats, and turns away a link");
    check(await p.evaluate(big => document.getElementById("bTxt").value === big, QR_BIG), "phone: codes fed straight to the decoder give the identical backup too");
    // MW leaves the screen mid-scan (the camera sees no code yet): the camera goes off, and comes back on a tap
    await p.evaluate(() => { window.__camBlank = true; openSheet("backup"); }); await tap(S, "#bScan"); await S.adv(1500, 250);
    await setHidden(p, true); await S.adv(300, 100);
    check(await camOff(p) && await vis(p, "#qsGo") && /back on/.test(await p.locator("#qsGo").innerText()), "phone: the camera turns off when MW leaves the screen, with a button to turn it back on");
    await setHidden(p, false); await tap(S, "#qsX");
    check(await p.evaluate(() => document.getElementById("qrScan").classList.contains("hide")) && await camOff(p), "phone: Close shuts the scanner and the camera");
    // the phone can show a code too, sized to the screen
    await tap(S, "#bQr"); for (let i = 0; i < 20 && !(await p.evaluate(() => QR.frames.length)); i++) await p.waitForTimeout(50);
    check(await p.evaluate(() => { const r = document.getElementById("qrCv").getBoundingClientRect(); return r.width >= 300 && r.right <= innerWidth; }), "phone: Show as QR code fits the 390 px screen");
    await tap(S, "#qrX");
    check(S.errs.length === 0, "phone: no page errors (QR scan)" + (S.errs.length ? ": " + S.errs.slice(0, 3).join(" | ") : ""));
    await S.c.close();
    const R = await phonePage(390, 844, {app:true, wait:6000, before:p => fakeCam(p, "deny")}), pr = R.p;
    await pr.evaluate(() => openSheet("backup")); await R.settle(200); await tap(R, "#bScan"); await R.adv(500, 100);
    const t = await pr.locator("#qsErr").innerText();
    check(/isn't allowed to use the camera/.test(t) && /Settings → Safari → Camera/.test(t) && /Allow/.test(t) && /Paste/.test(t) && await vis(pr, "#qsGo"), "phone: a refused camera says how to allow it and points to the paste box");
    check(R.errs.length === 0, "phone: no page errors (camera refused)" + (R.errs.length ? ": " + R.errs.slice(0, 3).join(" | ") : ""));
    await R.c.close(); }

}
/* ===== PHONE HARNESS END ===== */

await browser.close(); server.close();
console.log(fail.length ? `\n${fail.length} check(s) failed` : "\nAll browser checks passed");
process.exit(fail.length ? 1 : 0);
