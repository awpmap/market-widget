// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: deep-blue; icon-glyph: chart-line;

// MW Widget for Scriptable: iPhone Home Screen and Lock Screen widgets for MW (Market Widget). Version 1.0.
// Generic: holds no key and no tickers. Your private setup comes from MW → Settings → iPhone widget.
// How to install it: widgets/README.md. Each widget's Parameter says what it shows, for example (made-up tickers):
//   (empty)                  your watchlist, in MW's order
//   alerts | show=price      tickers with a price alert, nearest first, with their prices
//   AAA, BBB | rows=2        just these two
//   market | title=Market    SPY QQQ DIA IWM and your benchmark, with a heading
// Calls on the shared Finnhub key: at most 8 a run and 10 in any minute for all widgets together; quotes are reused for
// 4 minutes while the market is open. The key goes in a request header, never in a web address.
const MWW_VERSION = "1.0";

const MWW = (() => {
  // ---------- the pure part: no Scriptable API, so labdev/test/widget.test.mjs can run it in Node ----------
  // The NYSE calendar, copied from MW's engine.js; a test keeps the two equal.
  const HOLIDAYS = new Set([
    "2026-01-01","2026-01-19","2026-02-16","2026-04-03","2026-05-25","2026-06-19","2026-07-03","2026-09-07","2026-11-26","2026-12-25",
    "2027-01-01","2027-01-18","2027-02-15","2027-03-26","2027-05-31","2027-06-18","2027-07-05","2027-09-06","2027-11-25","2027-12-24",
    "2028-01-17","2028-02-21","2028-04-14","2028-05-29","2028-06-19","2028-07-04","2028-09-04","2028-11-23","2028-12-25"]);
  const EARLY_CLOSE = {"2026-11-27":780, "2026-12-24":780, "2027-11-26":780, "2028-07-03":780, "2028-11-24":780};
  const CAL_VALID_FROM = "2026-01-01", CAL_VALID_TO = "2028-12-31";
  const MIN = 60e3;

  /* ---------- the market clock (New York time), as MW's engine.js has it ---------- */
  const ET = new Intl.DateTimeFormat("en-US", {timeZone:"America/New_York", hour12:false, weekday:"short", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit"});
  const WD = {Sun:0, Mon:1, Tue:2, Wed:3, Thu:4, Fri:5, Sat:6};
  function etParts(ms){   // {date:"2026-11-05", mins: minutes after midnight, wd: 0 Sunday … 6 Saturday}
    const o = {}; ET.formatToParts(new Date(ms)).forEach(x => { o[x.type] = x.value; });
    return {date:`${o.year}-${o.month}-${o.day}`, mins:((+o.hour) % 24) * 60 + (+o.minute), wd:WD[o.weekday]};
  }
  function etMs(date, mins){   // New York wall-clock time on a date → epoch ms (daylight saving included)
    const [y, mo, d] = date.split("-").map(Number), want = Date.UTC(y, mo - 1, d, Math.floor(mins / 60), mins % 60);
    let g = want + 5 * 3600e3;
    for (let i = 0; i < 3; i++){ const p = etParts(g), [py, pm, pd] = p.date.split("-").map(Number), wall = Date.UTC(py, pm - 1, pd, Math.floor(p.mins / 60), p.mins % 60); if (wall === want) break; g += want - wall; }
    return g;
  }
  const addDays = (date, n) => { const [y, mo, d] = date.split("-").map(Number); return new Date(Date.UTC(y, mo - 1, d + n, 12)).toISOString().slice(0, 10); };
  const isTradingDay = date => { const wd = new Date(date + "T12:00:00Z").getUTCDay(); return wd !== 0 && wd !== 6 && !HOLIDAYS.has(date); };
  const closeMins = date => EARLY_CLOSE[date] || 960;
  const nextTradingDay = date => { let d = addDays(date, 1); for (let i = 0; i < 15 && !isTradingDay(d); i++) d = addDays(d, 1); return d; };
  const prevTradingDay = date => { let d = addDays(date, -1); for (let i = 0; i < 15 && !isTradingDay(d); i++) d = addDays(d, -1); return d; };
  /* ph: pre (from 4:00), open (9:30 to the close), after (to 20:00, or the close + 4 h on an early-close day), closed, or
     unknown past the calendar. nextOpen and closeAt are instants; lastClose is the most recent close before now. */
  function clock(ms){
    const t = etParts(ms), d = t.date, m = t.mins;
    if (d < CAL_VALID_FROM || d > CAL_VALID_TO) return {ph:"unknown", label:"Calendar ended", nextOpen:null, closeAt:null, lastClose:null};
    const trading = isTradingDay(d), close = closeMins(d), after = close === 960 ? 1200 : close + 240;
    const nextOpen = etMs(trading && m < 570 ? d : nextTradingDay(d), 570), closeAt = trading ? etMs(d, close) : null;
    const lastClose = trading && m >= close ? closeAt : (pd => etMs(pd, closeMins(pd)))(prevTradingDay(d));
    const base = {nextOpen, closeAt, lastClose};
    if (trading && m >= 570 && m < close) return Object.assign(base, {ph:"open", label:"Open"});
    if (trading && m >= 240 && m < 570) return Object.assign(base, {ph:"pre", label:"Pre-market"});
    if (trading && m >= close && m < after) return Object.assign(base, {ph:"after", label:"After hours"});
    return Object.assign(base, {ph:"closed", label:"Closed"});
  }

  /* ---------- the widget's Parameter line ----------
     <what> [| option=value] ...   | or ; separates the parts; case doesn't matter
     what: (empty) or watch, holdings, alerts, market, or up to 12 tickers (spaces or commas)
     show=pct|chg|price · rows=N · theme=auto|dark|light · title=text · tap=mw|none */
  const KINDS = ["watch", "holdings", "alerts", "market"], MAX_TICKERS = 12;
  const TICKER = /^[A-Z][A-Z0-9.\-]{0,9}$/;
  const OPTS = {show:["pct", "chg", "price"], theme:["auto", "dark", "light"], tap:["mw", "none"]};
  function parseParam(text){
    const p = {what:"watch", syms:[], show:"pct", rows:0, theme:"auto", title:"", tap:"mw", unknown:[]};
    String(text || "").split(/[|;]/).map(x => x.trim()).filter(Boolean).forEach((part, i) => {
      const tm = part.match(/^title\s*=\s*(.*)$/i);   // a title may have spaces: it takes the whole part
      if (tm){ p.title = tm[1].trim().slice(0, 30); return; }
      part.split(/[\s,]+/).filter(Boolean).forEach(tok => {
        const kv = tok.match(/^([a-z]+)\s*=\s*(.*)$/i);
        if (kv){
          const k = kv[1].toLowerCase(), v = kv[2].toLowerCase();
          if (OPTS[k] && OPTS[k].includes(v)) p[k] = v;
          else if (k === "rows" && /^\d{1,2}$/.test(v) && +v >= 1) p.rows = +v;
          else p.unknown.push(tok);
          return;
        }
        const up = tok.toUpperCase();
        if (i === 0 && KINDS.includes(tok.toLowerCase()) && !p.syms.length) p.what = tok.toLowerCase();
        else if (i === 0 && TICKER.test(up)){ if (!p.syms.includes(up) && p.syms.length < MAX_TICKERS) p.syms.push(up); }
        else p.unknown.push(tok);
      });
    });
    if (p.syms.length) p.what = "tickers";
    return p;
  }

  /* ---------- the private setup code: "MWW1." + base64url(JSON), made by MW → Settings → iPhone widget ---------- */
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  function b64urlToText(s){   // base64url → UTF-8 text, in plain JavaScript (no atob in Scriptable's widget runtime)
    if (s.length % 4 === 1) throw new Error("cut short");
    let bits = 0, n = 0, hex = "";
    for (const ch of s){ const v = B64.indexOf(ch); if (v < 0) throw new Error("bad character");
      bits = (bits << 6) | v; n += 6; if (n >= 8){ n -= 8; hex += "%" + ((bits >> n) & 255).toString(16).padStart(2, "0"); } }
    return decodeURIComponent(hex);   // throws on broken UTF-8, which a cut-short code often is
  }
  const hash8 = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, "0"); };   // FNV-1a, as MW's E.hash8
  function decodeSetup(text){
    const m = String(text || "").match(/MWW1\.([A-Za-z0-9_-]+)/);
    if (!m) return {ok:false, why:"No MW setup code found. In MW on this iPhone: Settings → iPhone widget → Copy my setup code."};
    let json, s;
    try{ json = b64urlToText(m[1]); s = JSON.parse(json); }catch(e){ return {ok:false, why:"The setup code is cut short or damaged. Copy it again in MW."}; }
    if (!s || typeof s !== "object") return {ok:false, why:"That isn't an MW setup code."};
    if (s.v !== 1) return {ok:false, why:s.v > 1 ? "This setup code is from a newer MW. Get the newest MW Widget script from MW → Settings → iPhone widget." : "That isn't an MW setup code."};
    if (!s.k || !Array.isArray(s.w)) return {ok:false, why:"The setup code has no Finnhub key or no watchlist. Add the key in MW → Settings → General, then copy the code again."};
    if (!Array.isArray(s.h)) s.h = [];
    return {ok:true, s, sum:hash8(json), code:m[0]};
  }
  const tickerCount = s => new Set([...(s.w || []).map(x => x.s), ...(s.h || [])]).size;
  function setupSummary(d, locale){   // "code 3f9a1c07, made Dec 10, 10:42 AM, 14 tickers"
    const made = d.s.made ? new Date(d.s.made).toLocaleString(locale || "en-US", {month:"short", day:"numeric", hour:"numeric", minute:"2-digit"}) : "";
    const n = tickerCount(d.s);
    return `code ${d.sum}${made ? ", made " + made : ""}, ${n} ticker${n === 1 ? "" : "s"}`;
  }

  /* ---------- what each size shows (01-L8's row budget) ---------- */
  const ROWS = {small:3, medium:4, large:12, extraLarge:12, accessoryRectangular:3, accessoryInline:4, accessoryCircular:1};
  const LOCK = ["accessoryRectangular", "accessoryInline", "accessoryCircular"];
  const isLock = family => LOCK.includes(family);
  const rowsFor = (family, p) => { const def = ROWS[family] || ROWS.small; return p && p.rows ? Math.min(def, p.rows) : def; };   // rows= can only lower it
  const INLINE_MAX = 28;

  /* ---------- alerts, in MW's words ---------- */
  const alertsOf = (w, today) => w && w.a && w.a.length && !(w.u && today && today > w.u) ? w.a : [];   // u: the alerts' end date in MW
  const commas = s => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const money = L => "$" + (Number.isInteger(L) ? commas(String(L)) : (([i, f]) => commas(i) + "." + f)(L.toFixed(2).split(".")));
  /* "at $121" once the price is there; "red day" on a red day; otherwise "4.9% → $121", the fall to the nearest alert */
  function alertLine(q, w, today){
    if (!q || !(q.c > 0) || !w) return "";
    const a = alertsOf(w, today);
    if (a.length && q.c <= Math.max(...a)) return "at " + money(Math.max(...a));
    if (w.r && q.dp != null && q.dp <= -w.r) return "red day";
    const below = a.filter(L => L < q.c);
    if (below.length){ const L = Math.max(...below); return ((q.c - L) / q.c * 100).toFixed(1) + "% → " + money(L); }
    return "";
  }
  const alerting = (q, w, today) => { const t = alertLine(q, w, today); return t.startsWith("at ") || t === "red day"; };
  const distance = (q, w, today) => { const a = alertsOf(w, today); if (!q || !(q.c > 0) || !a.length) return Infinity; const below = a.filter(L => L < q.c); return q.c <= Math.max(...a) ? -1 : below.length ? (q.c - Math.max(...below)) / q.c : Infinity; };

  /* ---------- which tickers a widget shows, in order ----------
     A row that is alerting (at or under a price alert, or a red day, by the cached quote) is never cut: it replaces the
     last row that isn't, and the order is kept. */
  function candidates(setup, p, cache, today){
    const w = setup.w || [], q = (cache && cache.q) || {};
    if (p.what === "tickers") return p.syms.slice();
    if (p.what === "holdings") return (setup.h || []).slice();
    if (p.what === "market") return [...new Set(["SPY", "QQQ", "DIA", "IWM", setup.b].filter(Boolean))];
    if (p.what === "alerts") return w.filter(x => alertsOf(x, today).length).map((x, i) => ({s:x.s, i, d:distance(q[x.s], x, today)})).sort((a, b) => a.d - b.d || a.i - b.i).map(x => x.s);
    return w.map(x => x.s);
  }
  function pickSyms(setup, p, family, cache, today){
    const list = candidates(setup, p, cache, today), max = rowsFor(family, p);
    if (list.length <= max) return list;
    const by = {}; (setup.w || []).forEach(x => { by[x.s] = x; });
    const q = (cache && cache.q) || {}, hot = s => alerting(q[s], by[s], today);
    const keep = new Set(list.slice(0, max));
    list.slice(max).filter(hot).forEach(s => {
      const out = [...keep].reverse().find(k => !hot(k)); if (!out) return;
      keep.delete(out); keep.add(s);
    });
    return list.filter(s => keep.has(s));
  }

  /* ---------- the data plan on the shared key ----------
     A quote is stale after 4 minutes while open and 25 minutes in pre-market or after hours. While closed, only quotes
     taken before the last close are fetched. At most 8 a run and 10 in any rolling minute (cache.calls), none during the
     2-minute pause after a 429. Oldest quotes first. */
  function plan(cache, syms, now){
    cache = cache || {}; const q = cache.q || {}, c = clock(now);
    if ((cache.pauseUntil || 0) > now) return [];
    const ttl = c.ph === "open" ? 4 * MIN : c.ph === "pre" || c.ph === "after" || c.ph === "unknown" ? 25 * MIN : null;
    const need = [...new Set(syms)].filter(s => { const x = q[s]; if (!x || !x.at) return true; return ttl ? now - x.at > ttl : x.at < c.lastClose; });
    need.sort((a, b) => ((q[a] && q[a].at) || 0) - ((q[b] && q[b].at) || 0));
    const recent = (cache.calls || []).filter(t => now - t < MIN).length;
    return need.slice(0, Math.max(0, Math.min(8, 10 - recent)));
  }
  /* when iOS may refresh the widget again (a floor, not a promise): every 5 minutes while open (not past the close + 2
     minutes), every 30 in pre-market (not past the open + 1) and after hours, and 9:31 ET on the next trading day when closed */
  function nextRefresh(now){
    const c = clock(now);
    if (c.ph === "open") return Math.min(now + 5 * MIN, c.closeAt + 2 * MIN);
    if (c.ph === "pre") return Math.min(now + 30 * MIN, c.nextOpen + MIN);
    if (c.ph === "after") return now + 30 * MIN;
    if (c.ph === "closed") return c.nextOpen + MIN;
    return now + 60 * MIN;
  }
  const isStale = (q, now) => clock(now).ph === "open" && (!q || !q.at || now - q.at > 20 * MIN);

  /* ---------- the words and figures on a row ---------- */
  const arrow = v => v > 0 ? "▲" : v < 0 ? "▼" : "";
  const fmtPrice = c => c >= 10000 ? commas(c.toFixed(0)) : c >= 1 ? (([i, f]) => commas(i) + "." + f)(c.toFixed(2).split(".")) : c.toFixed(4);
  const fmtPct = dp => dp == null || !isFinite(dp) ? "—" : arrow(+dp.toFixed(1)) + Math.abs(dp).toFixed(1) + "%";
  const fmtChg = (d, cur) => d == null || !isFinite(d) ? "—" : arrow(+d.toFixed(2)) + (cur ? "$" : "") + Math.abs(d).toFixed(2);
  /* rowText: the strings a row draws. On the three Lock Screen sizes it never includes an alert price (no "$" at all):
     ▲ ▼ carry the direction there, because iOS draws Lock Screen widgets in one tint. */
  function rowText(sym, q, w, family, show, today){
    const has = !!(q && q.c > 0), dir = has && q.dp ? Math.sign(+q.dp.toFixed(1)) : 0;
    if (isLock(family)){
      const main = !has ? "—" : show === "price" ? fmtPrice(q.c) : show === "chg" ? fmtChg(q.d, false) : fmtPct(q.dp);
      const al = alertLine(q, w, today), flag = al.startsWith("at ") ? "at alert" : al === "red day" ? "red day" : "";
      if (family === "accessoryCircular") return {sym, main:has ? (show === "pct" || !show ? fmtPct(q.dp).replace("%", "") : main) : "—", dir};
      const text = `${sym} ${main}`;
      return {sym, main, dir, flag, text:family === "accessoryRectangular" && flag ? `${text} ${flag}` : text};
    }
    const price = has ? "$" + fmtPrice(q.c) : "—", pct = has ? fmtPct(q.dp) : "—", chg = has ? fmtChg(q.d, true) : "—";
    const al = alertLine(q, w, today);
    return {sym, price, pct, chg, main:show === "price" ? price : show === "chg" ? chg : pct, alert:al, hot:al.startsWith("at ") || al === "red day", dir};
  }
  function inlineLine(texts){   // as many as fit in one line of at most 28 characters
    let out = "";
    for (const t of texts){ const next = out ? out + " " + t : t; if (next.length > INLINE_MAX) break; out = next; }
    return out || (texts[0] || "").slice(0, INLINE_MAX);
  }
  const hhmm = (ms, locale) => new Date(ms).toLocaleTimeString(locale || "en-US", {hour:"numeric", minute:"2-digit"}).replace(/\s?[AP]M$/i, "");
  /* the footer: "as of 10:42" (the oldest quote shown), plus the market phase when it isn't open */
  function footText(quotes, now, locale){
    const at = quotes.filter(q => q && q.at).map(q => q.at), c = clock(now);
    const asOf = at.length ? "as of " + hhmm(Math.min(...at), locale) : "no prices yet";
    return c.ph === "open" ? asOf : asOf + " · " + c.label;
  }

  return {HOLIDAYS, EARLY_CLOSE, CAL_VALID_FROM, CAL_VALID_TO, ROWS, etParts, etMs, clock, parseParam, decodeSetup, hash8, setupSummary,
    rowsFor, isLock, candidates, pickSyms, plan, nextRefresh, alertLine, rowText, inlineLine, footText, isStale};
})();

if (typeof ListWidget === "function") await run(); else module.exports = MWW;   // Scriptable also has a global `module`, so test for ListWidget

// ---------- the Scriptable part: long-standing API only (ListWidget, stacks, Keychain, FileManager, Request, Pasteboard, Alert) ----------
async function run(){
  const W = MWW, KEY = "mw.widget.setup." + Script.name();   // by script name, so a beta copy and a live copy can sit side by side
  const fm = FileManager.local(), dir = fm.joinPath(fm.documentsDirectory(), "mw"), cacheFile = fm.joinPath(dir, "cache.json");
  const today = () => W.etParts(Date.now()).date;
  const loadSetup = () => { try{ if (!Keychain.contains(KEY)) return null; const d = W.decodeSetup(Keychain.get(KEY)); return d.ok ? d : null; }catch(e){ return null; } };
  const readCache = () => { try{ if (fm.fileExists(cacheFile)){ const c = JSON.parse(fm.readString(cacheFile)); if (c && c.q) return c; } }catch(e){} return {q:{}, calls:[], pauseUntil:0}; };
  const writeCache = c => { try{ if (!fm.fileExists(dir)) fm.createDirectory(dir, true); c.calls = (c.calls || []).filter(t => Date.now() - t < 120e3); fm.writeString(cacheFile, JSON.stringify(c)); }catch(e){} };
  async function quote(setup, sym, cache){   // one Finnhub quote; the key goes in a header, never in the address
    const r = new Request("https://finnhub.io/api/v1/quote?symbol=" + encodeURIComponent(sym));
    r.headers = {"X-Finnhub-Token": setup.s.k}; r.timeoutInterval = 6;
    cache.calls = cache.calls || []; cache.calls.push(Date.now());
    let j = null; try{ j = await r.loadJSON(); }catch(e){ cache.err = String(e && e.message || e); }
    const st = r.response && r.response.statusCode;
    if (st === 429){ cache.pauseUntil = Date.now() + 120e3; cache.err = "Finnhub's free limit (429)"; return st; }
    if (j && j.c > 0){ cache.q[sym] = {c:j.c, d:j.d, dp:j.dp, pc:j.pc, t:j.t, at:Date.now()}; cache.err = ""; }
    return st;
  }
  async function refresh(setup, syms, cache){
    const want = W.plan(cache, syms, Date.now());
    for (let i = 0; i < want.length; i += 4){
      if ((cache.pauseUntil || 0) > Date.now()) break;
      await Promise.all(want.slice(i, i + 4).map(s => quote(setup, s, cache)));
    }
  }

  /* ---------- colours: MW's own (index.html), with the colour-blind pair when MW has it on ---------- */
  const PAL = {
    dark: {bg:"#0e1116", surface:"#151922", fg:"#e9ecf1", muted:"#808a9b", up:"#22c55e", down:"#ff6b6b", warn:"#f5b43c", cvdUp:"#4da3ff", cvdDown:"#ff8c1a"},
    light:{bg:"#f4f6f9", surface:"#ffffff", fg:"#131722", muted:"#667085", up:"#0b7a43", down:"#d93025", warn:"#8a5200", cvdUp:"#0b62c4", cvdDown:"#b04a00"}};
  function colors(theme, cvd){
    const pick = (k, t) => new Color(PAL[t][cvd && (k === "up" || k === "down") ? (k === "up" ? "cvdUp" : "cvdDown") : k]);
    const C = {};
    for (const k of ["bg", "surface", "fg", "muted", "up", "down", "warn"]) C[k] = theme === "auto" ? Color.dynamic(pick(k, "light"), pick(k, "dark")) : pick(k, theme);
    return C;
  }
  const KIND_NAME = {watch:"Watchlist", holdings:"Holdings", alerts:"Alerts", market:"Market", tickers:"Tickers"};
  const link = (setup, sym) => setup.s.u + (sym ? "#t=" + encodeURIComponent(sym) : "");

  function addText(stack, text, font, color, opts){
    const t = stack.addText(String(text)); t.font = font; t.textColor = color; t.lineLimit = 1; t.minimumScaleFactor = (opts && opts.scale) || 0.75;
    if (opts && opts.right) t.rightAlignText();
    if (opts && opts.dim) t.textOpacity = 0.6;
    return t;
  }

  /* ---------- one widget, any size ---------- */
  async function build(family, paramText, setup, cache, fetch){
    const p = W.parseParam(paramText), now = Date.now(), day = today(), lock = W.isLock(family);
    const w = new ListWidget();
    if (!setup){
      const t = w.addText(lock ? "MW: run setup" : "Run MW Widget in Scriptable to paste your setup code");
      t.font = Font.mediumSystemFont(lock ? 12 : 13); if (!lock){ w.backgroundColor = new Color(PAL.dark.bg); t.textColor = new Color(PAL.dark.fg); }
      w.url = "scriptable:///run/" + encodeURIComponent(Script.name());
      return w;
    }
    const by = {}; (setup.s.w || []).forEach(x => { by[x.s] = x; });
    const all = W.candidates(setup.s, p, cache, day);
    let syms = W.pickSyms(setup.s, p, family, cache, day);
    if (fetch){ await refresh(setup, [...syms, ...all.filter(s => !syms.includes(s))], cache); syms = W.pickSyms(setup.s, p, family, cache, day); }
    const qs = syms.map(s => cache.q[s]), stale = qs.some(q => W.isStale(q, now));
    const C = colors(p.theme, !!setup.s.cvd), F = {
      b:n => Font.boldMonospacedSystemFont(n), r:n => Font.regularMonospacedSystemFont(n), s:n => Font.semiboldSystemFont(n), m:n => Font.mediumSystemFont(n)};
    const dirColor = d => d > 0 ? C.up : d < 0 ? C.down : C.muted;
    const foot = W.footText(qs, now) + (p.unknown.length ? " · ? " + p.unknown.join(" ") : "");
    w.refreshAfterDate = new Date(W.nextRefresh(now));
    if (p.tap === "mw" && (syms.length === 1 || lock)) w.url = link(setup, syms[0]);
    else if (p.tap === "mw" && family === "small") w.url = link(setup);

    if (lock){
      const rows = syms.map(s => W.rowText(s, cache.q[s], by[s], family, p.show, day));
      if (family === "accessoryInline"){ w.addText(W.inlineLine(rows.map(r => r.text)) || "MW: no prices yet"); return w; }
      if (family === "accessoryCircular"){
        w.addAccessoryWidgetBackground = true;
        const r = rows[0] || {sym:"—", main:""}, s = w.addStack(); s.layoutVertically(); s.centerAlignContent();
        const a = s.addText(r.sym); a.font = F.s(11); a.centerAlignText(); a.minimumScaleFactor = 0.6; a.lineLimit = 1;
        const b = s.addText(r.main); b.font = F.b(12); b.centerAlignText(); b.minimumScaleFactor = 0.6; b.lineLimit = 1;
        return w;
      }
      rows.forEach(r => { const t = w.addText(r.text); t.font = F.b(12); t.lineLimit = 1; t.minimumScaleFactor = 0.7; });
      const f = w.addText(foot); f.font = Font.systemFont(10); f.textOpacity = 0.75; f.lineLimit = 1;
      return w;
    }

    w.backgroundColor = C.bg;
    const big = family === "large" || family === "extraLarge";
    w.setPadding(12, 14, 10, 14);
    if (family === "small" && syms.length === 1){   // one ticker: a card with the price, the move, the alert line and "as of"
      const s = syms[0], r = W.rowText(s, cache.q[s], by[s], family, p.show, day);
      addText(w, s, F.s(15), C.fg); w.addSpacer(4);
      addText(w, r.price, F.b(24), C.fg, {dim:stale, scale:0.5});
      addText(w, r.pct + "  " + r.chg, F.b(14), dirColor(r.dir), {dim:stale, scale:0.6});
      if (r.alert){ w.addSpacer(4); addText(w, r.alert, F.m(12), r.hot ? C.down : C.muted, {scale:0.7}); }
      w.addSpacer();
      addText(w, foot, Font.systemFont(10), stale ? C.warn : C.muted, {scale:0.7});
      return w;
    }
    if (p.title || big){
      const h = w.addStack(); h.layoutHorizontally(); h.centerAlignContent();
      addText(h, p.title || KIND_NAME[p.what], F.s(big ? 14 : 12), C.fg); h.addSpacer();
      if (big) addText(h, W.clock(now).label, F.m(12), C.muted);
      w.addSpacer(big ? 8 : 4);
    }
    if (!syms.length) addText(w, p.what === "alerts" ? "No price alerts in your setup" : "No tickers here", F.m(12), C.muted);
    syms.forEach((s, i) => {
      const r = W.rowText(s, cache.q[s], by[s], family, p.show, day), row = w.addStack();
      row.layoutHorizontally(); row.centerAlignContent();
      if (p.tap === "mw" && family !== "small") row.url = link(setup, s);
      if (family === "small"){
        addText(row, s, F.s(14), C.fg); row.addSpacer();
        addText(row, r.main, F.b(14), p.show === "price" ? C.fg : dirColor(r.dir), {right:true, dim:stale});
      } else {   // medium and large: ticker · price · change % · alert line
        const c1 = row.addStack(); c1.size = new Size(58, 0); addText(c1, s, F.s(13), C.fg); c1.addSpacer();
        const c2 = row.addStack(); c2.size = new Size(80, 0); c2.addSpacer(); addText(c2, p.show === "chg" ? r.chg : r.price, F.r(13), C.fg, {dim:stale});
        const c3 = row.addStack(); c3.size = new Size(66, 0); c3.addSpacer(); addText(c3, r.pct, F.b(13), dirColor(r.dir), {dim:stale});
        row.addSpacer(8);
        addText(row, r.alert, F.m(11), r.hot ? C.down : C.muted, {scale:0.7}); row.addSpacer();
      }
      if (i < syms.length - 1) w.addSpacer(big ? 5 : family === "small" ? 6 : 4);
    });
    w.addSpacer();
    addText(w, foot, Font.systemFont(10), stale ? C.warn : C.muted, {scale:0.7});
    return w;
  }

  /* ---------- in a widget ---------- */
  if (config.runsInWidget){
    const setup = loadSetup(), cache = readCache();
    const w = await build(config.widgetFamily || "small", args.widgetParameter || "", setup, cache, !!setup);
    if (setup) writeCache(cache);   // once a run: every widget shares this one cache
    Script.setWidget(w); Script.complete(); return;
  }

  /* ---------- in the app: a small menu ---------- */
  const say = async (title, message) => { const a = new Alert(); a.title = title; a.message = message || ""; a.addAction("OK"); await a.presentAlert(); };
  const setup = loadSetup();
  const menu = new Alert();
  menu.title = "MW Widget " + MWW_VERSION;
  menu.message = setup ? "Setup: " + W.setupSummary(setup) + "." : "No setup yet. In MW on this iPhone: Settings → iPhone widget → Copy my setup code, then choose Paste setup code.";
  ["Paste setup code", "Preview", "Check data"].forEach(x => menu.addAction(x));
  menu.addDestructiveAction("Remove everything");
  menu.addCancelAction("Done");
  const pick = await menu.presentSheet();
  if (pick === 0){
    const d = W.decodeSetup(Pasteboard.paste() || "");
    if (!d.ok){ await say("Not saved", d.why); }
    else { Keychain.set(KEY, d.code); Pasteboard.copy("");   // the clipboard held the key
      await say("Setup saved", W.setupSummary(d) + ". The clipboard has been cleared."); }
  } else if (pick === 1){
    if (!setup){ await say("No setup yet", "Choose Paste setup code first."); Script.complete(); return; }
    const a = new Alert(); a.title = "Preview"; a.message = "Type a Parameter, as in the widget (empty: your watchlist). Example: alerts | show=price";
    a.addTextField("Parameter", ""); ["Small", "Medium", "Large"].forEach(x => a.addAction(x)); a.addCancelAction("Cancel");
    const size = await a.presentAlert(); if (size < 0){ Script.complete(); return; }
    const cache = readCache(), fam = ["small", "medium", "large"][size];
    const w = await build(fam, a.textFieldValue(0), setup, cache, true); writeCache(cache);
    if (fam === "small") await w.presentSmall(); else if (fam === "medium") await w.presentMedium(); else await w.presentLarge();
  } else if (pick === 2){
    if (!setup){ await say("No setup yet", "Choose Paste setup code first."); Script.complete(); return; }
    const cache = readCache(), t0 = Date.now(), st = await quote(setup, "SPY", cache), ms = Date.now() - t0; writeCache(cache);
    const ages = Object.values(cache.q).map(q => q.at).filter(Boolean), age = ages.length ? Math.round((Date.now() - Math.max(...ages)) / 60e3) : null;
    await say("Check data", `Finnhub answered ${st || "nothing"} in ${(ms / 1000).toFixed(1)} s${cache.err ? " (" + cache.err + ")" : ""}.\nNewest cached quote: ${age == null ? "none" : age + " min old"}.\nCalls in the last minute: ${(cache.calls || []).filter(t => Date.now() - t < 60e3).length} of 10.`);
  } else if (pick === 3){
    const a = new Alert(); a.title = "Remove everything?"; a.message = "This deletes the setup code from the keychain and the cached prices. Widgets show the setup message until you paste a code again.";
    a.addDestructiveAction("Remove"); a.addCancelAction("Cancel");
    if (await a.presentAlert() === 0){ if (Keychain.contains(KEY)) Keychain.remove(KEY); if (fm.fileExists(dir)) fm.remove(dir); await say("Removed", "MW Widget holds nothing now."); }
  }
  Script.complete();
}
