// MW 7.0 phone checks on the source files (no browser). Run: cd labdev && npm test
// The browser side (an iPhone context) is the phone section at the end of harness/browser.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = f => fs.readFileSync(path.join(ROOT, "lab", f), "utf8");
const HTML = read("index.html");
const CSS = HTML.slice(HTML.indexOf("<style>") + 7, HTML.indexOf("</style>"));

/* the stylesheet as a list of style rules, each with the @-blocks around it ("@media (hover:hover)", ...) */
function cssRules(css){
  css = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out = [], stack = []; let buf = "";
  for (const ch of css){
    if (ch === "{"){ stack.push(buf.trim()); buf = ""; }
    else if (ch === "}"){ const head = stack.pop(); if (head && !head.startsWith("@") && !/^(from|to|\d+%)/.test(head)) out.push({sel: head, decl: buf.trim(), at: stack.filter(s => s.startsWith("@"))}); buf = ""; }
    else buf += ch;
  }
  return out;
}
const RULES = cssRules(CSS);

test("J2: the iPhone Home Screen tags are in index.html", () => {
  assert.match(HTML, /<meta name="apple-mobile-web-app-capable" content="yes">/);
  assert.match(HTML, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">/);
  assert.match(HTML, /<meta name="apple-mobile-web-app-title" content="MW Beta">/);
  assert.match(HTML, /<link rel="apple-touch-icon" sizes="180x180" href="icons\/apple-touch-icon.png">/);
  assert.doesNotMatch(HTML, /maximum-scale/, "pinch-zoom stays");
});

test("J2: the touch icon is a 180 x 180 PNG with no transparency, kept offline", () => {
  const b = fs.readFileSync(path.join(ROOT, "lab/icons/apple-touch-icon.png"));
  assert.equal(b.toString("ascii", 1, 4), "PNG");
  assert.equal(b.readUInt32BE(16), 180); assert.equal(b.readUInt32BE(20), 180);
  assert.equal(b[25], 2, "colour type 2: RGB, no alpha channel");
  const sw = read("sw.js");
  assert.match(sw, /"\.\/icons\/apple-touch-icon\.png"/, "the service worker keeps the icon offline");
  assert.match(sw, /"\.\/vendor\/lightweight-charts-4\.2\.3\.js"/, "and the chart library");
});

test("J1: boot.js sets the phone class only without the desktop app and with a touch-only screen", () => {
  const boot = read("boot.js");
  const line = boot.split("\n").find(l => l.includes('classList.add("phone")'));
  assert.ok(line, "the phone line");
  assert.ok(line.includes("!window.__TAURI__"), "never in the desktop app");
  assert.ok(line.includes('matchMedia("(hover:none) and (pointer:coarse)")'), "the exact media query");
  assert.ok(boot.indexOf('classList.add("phone")') < boot.indexOf("var L = localStorage"), "before anything reads storage");
  assert.match(boot, /dataset\.theme = st\.theme \|\| "auto"/, "the theme from the first frame");
});

test("J5: every :hover rule sits inside @media (hover:hover)", () => {
  const bad = RULES.filter(r => r.sel.includes(":hover") && !r.at.includes("@media (hover:hover)")).map(r => r.sel);
  assert.deepEqual(bad, []);
  assert.ok(RULES.filter(r => r.sel.includes(":hover")).length >= 40, "the hover rules are still there");
  for (const f of ["pulse.js", "radar.js"]) for (const l of read(f).split("\n").filter(l => l.includes(":hover")))
    assert.ok(/@media \(hover:hover\)\{ [^{}]*:hover/.test(l), f + ": " + l.slice(0, 60));
});

test("J5: every user-select has its -webkit- twin in the same rule", () => {
  const plain = RULES.filter(r => /(^|[^-\w])user-select\s*:/.test(r.decl));
  assert.ok(plain.length >= 10);
  for (const r of plain) assert.match(r.decl, /-webkit-user-select\s*:/, r.sel);
  assert.ok(RULES.some(r => r.sel === "html" && /touch-action:manipulation/.test(r.decl)), "no double-tap zoom");
});

test("J6: the bottom bar has five pages: Home, Portfolio, Watchlist, Markets and News", () => {
  const nav = HTML.match(/<nav id="tabbar"[\s\S]*?<\/nav>/);
  assert.ok(nav, "#tabbar");
  const tabs = [...nav[0].matchAll(/<button data-view="(\w+)"[\s\S]*?<span>([^<]+)<\/span>/g)].map(m => m[1] + ":" + m[2]);
  assert.deepEqual(tabs, ["home:Home", "portfolio:Portfolio", "watch:Watchlist", "markets:Markets", "news:News"]);
  assert.match(nav[0], /id="tbW" hidden/); assert.match(nav[0], /class="tb-dot" id="tbN" hidden/);
  assert.ok(RULES.some(r => r.sel === "#tabbar,#subnav" && /display:none/.test(r.decl)), "no bar without html.phone");
});

test("phone-only rules are written under html.phone or html.ios (the desktop keeps its look)", () => {
  const block = CSS.slice(CSS.indexOf("/* ============ phone (7.0)"));
  assert.ok(block.length > 1000, "the phone block");
  // these few apply to elements that only exist or only show on the phone, or hide them everywhere else
  const ALLOWED = ["#bFind", "#tabbar,#subnav", ".ph-all", "#strip .ph-all", "#tabbar button", "#tabbar button svg", '#tabbar button[aria-current="page"]', "#tabbar .tb-n", "#tabbar .tb-dot",
    "#subnav button", '#subnav button[aria-current="true"]', "#whatsnew.fold ul,#whatsnew.fold [data-wn=all]", "#whatsnew:not(.fold) [data-wn=list]", ".rl-tip"];
  const loose = cssRules(block).filter(r => !/^html\.(phone|ios)/.test(r.sel.split(",")[0].trim()) && !ALLOWED.includes(r.sel)).map(r => r.sel);
  assert.deepEqual(loose, []);
});

test("J2, J20: promote turns the iPhone title into MW and copies the widget script", async () => {
  const os = await import("node:os"), { execFileSync } = await import("node:child_process");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mw-promote-"));
  execFileSync(process.execPath, [path.join(ROOT, "labdev/promote.mjs"), out], {stdio:"ignore"});
  const html = fs.readFileSync(path.join(out, "index.html"), "utf8");
  assert.match(html, /<meta name="apple-mobile-web-app-title" content="MW">/);
  assert.doesNotMatch(html, /MW Beta/, "the widget note and the cards say MW");
  assert.ok(fs.readFileSync(path.join(out, "widgets/mw-widget.js")).equals(fs.readFileSync(path.join(ROOT, "lab/widgets/mw-widget.js"))));
  fs.rmSync(out, {recursive:true, force:true});
});

test("J19: the iPhone widget tab is in Settings, hidden without html.ios", () => {
  assert.match(HTML, /<button data-tab="backup">Backup<\/button>\s*<button data-tab="widget">iPhone widget<\/button>/);
  assert.ok(RULES.some(r => r.sel === 'html:not(.ios) #tabs [data-tab="widget"]' && /display:none/.test(r.decl)));
});
