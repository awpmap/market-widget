// MW 7.0: the iPhone widget script (lab/widgets/mw-widget.js, for Scriptable) and its setup code (E.widgetCode).
// The script's pure part runs here in Node: Scriptable's own API (ListWidget, Keychain …) is never touched, because the
// script only calls run() when ListWidget exists. Run: cd labdev && npm test. Every ticker, key and number is made up.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const E = require("../../lab/engine.js");

const FILE = new URL("../../lab/widgets/mw-widget.js", import.meta.url);
const src = fs.readFileSync(FILE, "utf8");
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
const load = async (globals = {}) => { const mod = {exports:null}; await new AsyncFunction("module", ...Object.keys(globals), src)(mod, ...Object.values(globals)); return mod.exports; };
const W = await load();
const at = (date, h, m = 0) => E.etMs(date, h * 60 + m);   // New York wall clock -> ms
const OPEN = at("2026-11-05", 10, 0);   // a Thursday, 10:00 ET

/* ---------- loading ---------- */
test("the script is valid JavaScript and exports its pure part outside Scriptable", () => {
  assert.equal(typeof W, "object");
  for (const k of ["clock", "parseParam", "decodeSetup", "hash8", "pickSyms", "plan", "nextRefresh", "alertLine", "rowText", "isStale", "rowsFor"]) assert.equal(typeof W[k], "function", k);
  assert.match(src, /^\/\/ Variables used by Scriptable\./, "Scriptable's header comes first");
  assert.match(src, /const MWW_VERSION = "1\.0";/);
});

test("with Scriptable's globals present it runs the widget, not the export", async () => {
  // stubbed Scriptable: a widget run with no setup saved draws the "run MW Widget" message with a link back to Scriptable
  const made = [];
  class Stack { constructor(){ this.items = []; } addText(t){ const x = {text:t, rightAlignText(){}, centerAlignText(){}}; this.items.push(x); made.push(t); return x; }
    addStack(){ const s = new Stack(); this.items.push(s); return s; } addSpacer(){} layoutHorizontally(){} layoutVertically(){} centerAlignContent(){} setPadding(){} }
  class ListWidget extends Stack {}
  let shown = null;
  const g = {ListWidget, Font:{mediumSystemFont:() => ({}), systemFont:() => ({})}, Color:class { constructor(h){ this.h = h; } },
    Script:{name:() => "MW Widget", setWidget:w => { shown = w; }, complete(){}},
    FileManager:{local:() => ({documentsDirectory:() => "/docs", joinPath:(a, b) => a + "/" + b, fileExists:() => false})},
    Keychain:{contains:() => false}, config:{runsInWidget:true, widgetFamily:"small"}, args:{widgetParameter:""}};
  const out = await load(g);
  assert.equal(out, null, "no export inside Scriptable");
  assert.ok(shown, "a widget was set");
  assert.match(made.join(" "), /Run MW Widget in Scriptable to paste your setup code/);
  assert.equal(shown.url, "scriptable:///run/MW%20Widget");
});

/* ---------- the calendar stays pinned to engine.js ---------- */
test("the widget's NYSE calendar equals engine.js's", () => {
  assert.deepEqual([...W.HOLIDAYS].sort(), [...E.HOLIDAYS].sort());
  assert.deepEqual(W.EARLY_CLOSE, E.EARLY_CLOSE);
  assert.equal(W.CAL_VALID_FROM, E.CAL_VALID_FROM);
  assert.equal(W.CAL_VALID_TO, E.CAL_VALID_TO);
});

test("the widget's market clock agrees with engine.js's", () => {
  const times = [
    ...[[3, 59], [4, 0], [9, 29], [9, 30], [12, 0], [15, 59], [16, 0], [19, 59], [20, 0]].map(([h, m]) => at("2026-11-09", h, m)),   // a Monday
    at("2026-11-07", 12), at("2026-11-26", 12), at("2026-11-27", 12, 59), at("2026-11-27", 13), at("2026-11-02", 10), at("2029-01-02", 12)];
  for (const t of times) assert.equal(W.clock(t).ph, E.marketClock(t).ph, new Date(t).toISOString());
  assert.equal(W.clock(at("2029-01-02", 12)).ph, "unknown");
  assert.equal(W.clock(at("2026-11-27", 13)).ph, "after", "the early close at 1 pm");
});

/* ---------- the Parameter line ---------- */
test("parseParam reads the Parameter line, forgivingly", () => {
  const p0 = W.parseParam(""); assert.equal(p0.what, "watch"); assert.equal(p0.show, "pct"); assert.equal(p0.tap, "mw"); assert.equal(p0.theme, "auto");
  const p1 = W.parseParam("alerts | show=price"); assert.equal(p1.what, "alerts"); assert.equal(p1.show, "price");
  const p2 = W.parseParam("aaa, bbb;rows=2"); assert.equal(p2.what, "tickers"); assert.deepEqual(p2.syms, ["AAA", "BBB"]); assert.equal(p2.rows, 2);
  const p3 = W.parseParam("market | theme=light | tap=none"); assert.equal(p3.what, "market"); assert.equal(p3.theme, "light"); assert.equal(p3.tap, "none");
  assert.deepEqual(W.parseParam("watch | bogus=1 hmm").unknown, ["bogus=1", "hmm"]);
  const many = "AAA BBB CCC DDD EEE FFF GGG HHH III JJJ KKK LLL MMM";
  assert.deepEqual(W.parseParam(many).syms, many.split(" ").slice(0, 12), "13 tickers keep the first 12");
  assert.equal(W.parseParam("HOLDINGS | SHOW=CHG").show, "chg", "case doesn't matter");
  assert.equal(W.parseParam("market | title=My market").title, "My market", "a title keeps its spaces");
  assert.deepEqual(W.parseParam("watch | rows=0 | show=big").unknown, ["rows=0", "show=big"], "a bad value is listed, never an error");
});

/* ---------- layout row budgets ---------- */
test("each size has its row budget, and rows= can only lower it", () => {
  assert.deepEqual([W.rowsFor("small"), W.rowsFor("medium"), W.rowsFor("large"), W.rowsFor("accessoryRectangular"), W.rowsFor("accessoryCircular")], [3, 4, 12, 3, 1]);
  assert.equal(W.rowsFor("medium", W.parseParam("watch | rows=2")), 2);
  assert.equal(W.rowsFor("small", W.parseParam("watch | rows=9")), 3);
});

const SETUP = {v:1, k:"test-key", b:"SMH", w:["AAA","BBB","CCC","DDD","EEE","FFF"].map(s => ({s})).concat([{s:"GGG", a:[50], r:3}, {s:"HHH", a:[90, 80]}]), h:["AAA", "ZZZ"]};
const cacheOf = o => ({q:Object.fromEntries(Object.entries(o).map(([s, q]) => [s, Object.assign({c:100, dp:0, d:0, at:OPEN}, q)])), calls:[], pauseUntil:0});

test("pickSyms: each kind in order, cut to the size, an alerting row never cut", () => {
  const c = cacheOf({GGG:{c:49}, HHH:{c:100}});
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam(""), "large", c), ["AAA","BBB","CCC","DDD","EEE","FFF","GGG","HHH"]);
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam("holdings"), "medium", c), ["AAA", "ZZZ"]);
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam("market"), "large", c), ["SPY", "QQQ", "DIA", "IWM", "SMH"]);
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam("alerts"), "large", c), ["GGG", "HHH"], "at its alert first, then the nearest");
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam("CCC aaa"), "large", c), ["CCC", "AAA"]);
  // medium shows 4: GGG (at its alert) replaces the last row that isn't alerting, and the order is kept
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam(""), "medium", c), ["AAA", "BBB", "CCC", "GGG"]);
  const red = cacheOf({GGG:{c:60, dp:-3.5}});
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam("watch | rows=2"), "medium", red), ["AAA", "GGG"], "a red day counts too");
  assert.deepEqual(W.pickSyms(SETUP, W.parseParam(""), "accessoryCircular", cacheOf({})), ["AAA"]);
});

/* ---------- the setup code ---------- */
const CFG = {
  holdings:[{sym:"AAA", shares:12, cost:1234.5, acct:"Roth", note:"made-up note"}, {sym:"bbb", shares:3, acct:"Taxable"}, {sym:"AAA", shares:1, acct:"Taxable"}],
  fixed:[{name:"Cash", value:500}],
  watch:[{sym:"AAA", levels:[200], split:{date:"2026-06-01", ratio:2}, dayDrop:3, note:"watch note", ma:[200]},
         {sym:"BBB", levels:[90], lvUntil:"2026-11-30", dayDrop:4, redOn:false},
         {sym:"CCC", levels:[50], levelsOn:false},
         {sym:"DDD", levels:[70], lvUntil:"2026-12-31"},
         {sym:"EEE", levels:[10], on:false}]};
const SETTINGS = {key:"test-key", tdKey:"td-test", alpKey:"PKTEST", alpSec:"sec-test", ntfy:"topic-test", hcUrl:"https://hc-ping.com/test-check", sentryDsn:"https://test@o1.ingest.sentry.io/1", cvd:true, bench:"SMH"};
const O = {today:"2026-12-10", url:"https://example.com/market-widget/lab/", now:Date.parse("2026-12-10T15:42:00Z")};
const decode = code => JSON.parse(Buffer.from(code.slice(5).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));

test("E.widgetCode: least privilege", () => {
  const r = E.widgetCode(CFG, SETTINGS, O), s = decode(r.code), json = JSON.stringify(s);
  assert.match(r.code, /^MWW1\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(Object.keys(s), ["v", "made", "u", "k", "cvd", "b", "w", "h"]);
  for (const v of ["td-test", "PKTEST", "sec-test", "topic-test", "hc-ping", "sentry", "shares", "cost", "acct", "note", "1234", "Roth", "Cash"]) assert.ok(!json.includes(v), v);
  assert.equal(s.k, "test-key"); assert.equal(s.cvd, 1); assert.equal(s.b, "SMH"); assert.equal(s.u, O.url);
  assert.deepEqual(s.h, ["AAA", "BBB"], "holdings: tickers only, once each");
  const by = Object.fromEntries(s.w.map(x => [x.s, x]));
  assert.deepEqual(by.AAA.a, [100], "a split halves the alert after its date");
  assert.equal(by.AAA.r, 3);
  assert.equal(by.BBB.a, undefined, "a past end date: no alerts"); assert.equal(by.BBB.r, undefined, "red day off: no r");
  assert.equal(by.CCC.a, undefined, "alerts switched off");
  assert.deepEqual(by.DDD, {s:"DDD", a:[70], u:"2026-12-31"}, "the end date rides along");
  assert.equal(by.EEE, undefined, "a ticker that is off stays out");
  assert.equal(r.sum, E.hash8(JSON.stringify(s)));
});

test("decodeSetup reads MW's code back, also from a pasted line", () => {
  const r = E.widgetCode(CFG, SETTINGS, O), d = W.decodeSetup(r.code);
  assert.equal(d.ok, true); assert.deepEqual(d.s, decode(r.code)); assert.equal(d.sum, r.sum);
  const d2 = W.decodeSetup("Setup: " + r.code + "\n"); assert.equal(d2.ok, true); assert.equal(d2.code, r.code);
  const cut = W.decodeSetup(r.code.slice(0, r.code.length - 9)); assert.equal(cut.ok, false); assert.match(cut.why, /cut short/);
  assert.equal(W.decodeSetup("hello").ok, false);
  assert.match(W.decodeSetup("MWW1." + E.b64url(JSON.stringify({v:2, k:"x", w:[]}))).why, /newer MW/);
  assert.match(W.decodeSetup("MWW1." + E.b64url(JSON.stringify({v:1, w:[]}))).why, /Finnhub key/);
  assert.equal(W.hash8("abc"), E.hash8("abc"));
  // UTF-8 survives the trip (a title or note never goes in, but MW's address could carry any character)
  const u = W.decodeSetup(E.widgetCode({watch:[], holdings:[]}, {key:"k"}, {today:"2026-12-10", url:"https://example.com/é/", now:1}).code);
  assert.equal(u.s.u, "https://example.com/é/");
  assert.match(W.setupSummary(d, "en-US"), /^code [0-9a-f]{8}, made Dec 10, \d{1,2}:42 [AP]M, 4 tickers$/);
});

/* ---------- alerts, in MW's words ---------- */
test("alertLine speaks MW's compact words", () => {
  assert.equal(W.alertLine({c:127.4, dp:-1}, {s:"AAA", a:[121, 110]}), "5.0% → $121");
  assert.equal(W.alertLine({c:120, dp:-1}, {s:"AAA", a:[121, 110]}), "at $121");
  assert.match(W.alertLine({c:50, dp:-3.5}, {s:"AAA", r:3}), /red day/);
  assert.equal(W.alertLine({c:50, dp:-2}, {s:"AAA", r:3}), "");
  assert.equal(W.alertLine({c:120.5, dp:0}, {s:"AAA", a:[118.25]}), "1.9% → $118.25");
  assert.equal(W.alertLine({c:100, dp:0}, {s:"AAA", a:[90], u:"2026-11-01"}, "2026-12-10"), "", "past its end date");
});

/* ---------- the data plan on the shared key ---------- */
test("plan keeps to the shared key's budget", () => {
  const syms = Array.from({length:20}, (_, i) => "T" + String.fromCharCode(65 + i));
  assert.equal(W.plan({q:{}, calls:[]}, syms, OPEN).length, 8, "at most 8 a run");
  assert.equal(W.plan({q:{}, calls:[OPEN - 50e3, OPEN - 40e3, OPEN - 30e3, OPEN - 20e3, OPEN - 10e3, OPEN - 90e3]}, syms, OPEN).length, 5, "10 a minute, all widgets together");
  assert.equal(W.plan({q:{}, calls:[], pauseUntil:OPEN + 60e3}, syms, OPEN).length, 0, "none during a 429 pause");
  assert.deepEqual(W.plan(cacheOf({AAA:{at:OPEN - 2 * 60e3}}), ["AAA"], OPEN), [], "a 2-minute-old quote is reused while open");
  assert.deepEqual(W.plan(cacheOf({AAA:{at:OPEN - 5 * 60e3}}), ["AAA"], OPEN), ["AAA"], "a 5-minute-old one is not");
  const sat = at("2026-11-07", 12), friClose = at("2026-11-06", 16);
  assert.deepEqual(W.plan(cacheOf({AAA:{at:friClose + 60e3}}), ["AAA"], sat), [], "closed: a quote taken after the close is final");
  assert.deepEqual(W.plan(cacheOf({AAA:{at:friClose - 60e3}}), ["AAA"], sat), ["AAA"], "closed: one taken before it is fetched once");
  assert.deepEqual(W.plan(cacheOf({AAA:{at:OPEN - 60e3}, BBB:{at:OPEN - 9 * 60e3}, CCC:{at:OPEN - 6 * 60e3}}), ["AAA", "BBB", "CCC", "DDD"], OPEN), ["DDD", "BBB", "CCC"], "missing first, then the oldest");
});

/* ---------- market-hours refresh ---------- */
test("nextRefresh follows the market clock", () => {
  assert.equal(W.nextRefresh(OPEN), at("2026-11-05", 10, 5), "open: every 5 minutes");
  assert.equal(W.nextRefresh(at("2026-11-05", 15, 59)), at("2026-11-05", 16, 2), "not past the close + 2 minutes");
  assert.equal(W.nextRefresh(at("2026-11-07", 12)), at("2026-11-09", 9, 31), "Saturday noon: Monday 9:31 ET");
  assert.equal(W.nextRefresh(at("2026-11-25", 21)), at("2026-11-27", 9, 31), "over Thanksgiving");
  assert.equal(W.nextRefresh(at("2026-11-05", 7)), at("2026-11-05", 7, 30), "pre-market: every 30 minutes");
  assert.equal(W.nextRefresh(at("2026-11-05", 9, 15)), at("2026-11-05", 9, 31), "the last one before the bell lands at 9:31");
  assert.equal(W.nextRefresh(at("2026-11-05", 17)), at("2026-11-05", 17, 30), "after hours: every 30 minutes");
});

test("isStale: more than 20 minutes old while the market is open", () => {
  assert.equal(W.isStale({c:1, at:OPEN - 21 * 60e3}, OPEN), true);
  assert.equal(W.isStale({c:1, at:OPEN - 19 * 60e3}, OPEN), false);
  assert.equal(W.isStale({c:1, at:OPEN - 3 * 3600e3}, at("2026-11-07", 12)), false, "never while closed");
});

/* ---------- the rows ---------- */
test("rowText: the Lock Screen never shows a price ($), arrows carry the direction, inline fits 28 characters", () => {
  const q = {c:120, dp:-3.62, d:-4.5, at:OPEN}, w = {s:"AAA", a:[121], r:3};
  for (const fam of ["accessoryRectangular", "accessoryInline", "accessoryCircular"]) for (const show of ["pct", "chg", "price"]){
    const r = W.rowText("AAA", q, w, fam, show);
    assert.ok(!JSON.stringify(r).includes("$"), fam + " " + show);
  }
  assert.equal(W.rowText("AAA", q, w, "accessoryRectangular", "pct").text, "AAA ▼3.6% at alert");
  assert.deepEqual([W.rowText("AAA", q, w, "accessoryCircular", "pct").sym, W.rowText("AAA", q, w, "accessoryCircular", "pct").main], ["AAA", "▼3.6"]);
  assert.equal(W.rowText("BBB", {c:10, dp:0.41, d:0.04}, {}, "accessoryInline", "pct").text, "BBB ▲0.4%");
  const long = W.rowText("ABCDEFGHIJ", {c:1234.5, dp:-123.45}, {}, "accessoryInline", "pct").text;
  assert.ok(long.length <= 28, long);
  const line = W.inlineLine(["AAA ▼3.6%", "BBB ▲0.4%", "CCC ▲10.2%", "DDD ▼0.1%"]);
  assert.equal(line, "AAA ▼3.6% BBB ▲0.4%"); assert.ok(line.length <= 28);
  const m = W.rowText("AAA", {c:1234.5, dp:1.2, d:14.6}, {s:"AAA", a:[1100]}, "medium", "pct");
  assert.deepEqual([m.price, m.pct, m.chg, m.alert, m.dir], ["$1,234.50", "▲1.2%", "▲$14.60", "10.9% → $1,100", 1]);
  assert.equal(W.rowText("AAA", null, {}, "medium", "pct").price, "—");
});

test("the footer is honest about the time", () => {
  const f = W.footText([{at:OPEN - 60e3}, {at:OPEN - 5 * 60e3}], OPEN, "en-US");
  assert.match(f, /^as of \d{1,2}:55$/, "the oldest price shown");
  assert.match(W.footText([{at:OPEN}], at("2026-11-07", 12), "en-US"), / · Closed$/);
  assert.match(W.footText([], at("2026-11-05", 7), "en-US"), /no prices yet · Pre-market/);
});

/* ---------- public repo ---------- */
test("the script holds nothing personal", () => {
  assert.ok(!/token=/i.test(src), "no token= in any address");
  assert.ok(!/\b(PK|AK)[A-Z0-9]{10,}\b/.test(src), "no Alpaca key pattern");
  assert.ok(!/https?:\/\/[^"'\s]*github\.io/.test(src), "no address: it comes from the setup code");
  const code = src.split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const caps = [...new Set([...code.matchAll(/"([A-Z]{2,5})"/g)].map(m => m[1]))].filter(w => w !== "OK").sort();   // "OK" is a button
  assert.deepEqual(caps, ["DIA", "IWM", "QQQ", "SPY"], "its only ticker list is the market kind's");
  const comments = src.split("\n").filter(l => /\/\/|\/\*|^\s*\*/.test(l)).join("\n");
  const tickers = [...new Set([...comments.matchAll(/\b([A-Z])\1\1\b/g)].map(m => m[0]))].sort();
  assert.deepEqual(tickers.filter(t => !["AAA", "BBB", "CCC", "QQQ"].includes(t)), [], "examples use AAA, BBB and CCC");
});

test("promote copies lab/widgets/ as it is", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mw-promote-"));
  execFileSync(process.execPath, [new URL("../promote.mjs", import.meta.url).pathname, out], {stdio:"ignore"});
  assert.ok(fs.readFileSync(path.join(out, "widgets/mw-widget.js")).equals(fs.readFileSync(FILE)), "byte-identical");
  assert.ok(fs.existsSync(path.join(out, "widgets/README.md")), "with its install guide");
  fs.rmSync(out, {recursive:true, force:true});
});
