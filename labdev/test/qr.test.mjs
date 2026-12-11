// MW 7.0: moving the setup from the PC to the phone by QR code (engine side). Run: cd labdev && npm test
// The drawing and the camera are checked in harness/browser.mjs. Every ticker and key here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const E = require("../../lab/engine.js");

const FAKE = {holdings:[{sym:"AAA", shares:10, acct:"Taxable"}, {sym:"BBB", shares:20.5, acct:"Roth"}], fixed:[{name:"Cash (Roth)", value:500}],
  watch:[{sym:"AAA", note:"made-up note — ünïcödé ✓", dayDrop:3, levels:[90, 80]}, {sym:"BBB", levels:[]}],
  _keys:{key:"test-finnhub-0000", tdKey:"test-td-0000", alpKey:"PKTEST", alpSec:"test-secret"}, _settings:{tz:"America/Denver", cvd:true}};
const BIG = JSON.stringify(Object.assign({}, FAKE, {watch:Array.from({length:120}, (_, i) => ({sym:"T" + i.toString(36).toUpperCase(), note:"note " + (i * 7919 % 10007).toString(36) + " " + (i * 104729 % 99991).toString(36), dayDrop:2 + i % 5, levels:[i + 10, i + 5]}))}));
const shuffle = (a, seed) => { a = a.slice(); let s = seed || 1; for (let i = a.length - 1; i > 0; i--){ s = (s * 16807) % 2147483647; const j = s % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const collect = frames => { const st = {}; let last; for (const f of frames) last = E.qrAdd(st, f); return {st, last}; };

test("CRC-32 is the standard one", () => {
  assert.equal(E.crc32("123456789"), "cbf43926");
  assert.equal(E.crc32(""), "00000000");
});

test("pack and unpack give back the same text, compressed and plain", async () => {
  const t = JSON.stringify(FAKE);
  assert.equal(typeof CompressionStream, "function", "Node has CompressionStream");
  const z = await E.qrPack(t), b = await E.qrPack(t, {plain:true});
  assert.equal(z[0], "Z"); assert.equal(b[0], "B");
  assert.match(z, /^[A-Za-z0-9_-]+$/); assert.match(b, /^[A-Za-z0-9_-]+$/);
  assert.equal(await E.qrUnpack(z), t); assert.equal(await E.qrUnpack(b), t);
  const zb = await E.qrPack(BIG);
  assert.ok(zb.length < BIG.length * 0.6, `a big backup packs well smaller (${zb.length} of ${BIG.length})`);
  assert.equal(await E.qrUnpack(zb), BIG);
  await assert.rejects(E.qrUnpack("Xabc"), /not an MW code/);
});

test("frames: near-equal parts, at most QR_MAX characters of data each, and only MW text, never a link", async () => {
  const p = await E.qrPack(BIG), fr = E.qrFrames(p);
  assert.equal(fr.length, Math.ceil(p.length / E.QR_MAX));
  assert.ok(fr.length > 1, "a big backup needs several codes");
  const parsed = fr.map(E.qrParse);
  parsed.forEach((f, k) => { assert.equal(f.i, k + 1); assert.equal(f.n, fr.length); assert.equal(f.id, E.crc32(p)); assert.ok(f.chunk.length <= E.QR_MAX); });
  const lens = parsed.map(f => f.chunk.length); assert.ok(Math.max(...lens) - Math.min(...lens) <= 1, "parts are near-equal");
  fr.forEach(f => { assert.match(f, /^MWQR1:\d+\/\d+:[0-9a-f]{8}:/); assert.doesNotMatch(f, /:\/\/|^https?:/i); assert.ok(f.length <= E.QR_MAX + 22); });
  assert.deepEqual(E.qrFrames("Zabc").map(E.qrParse), [{i:1, n:1, id:E.crc32("Zabc"), chunk:"Zabc"}], "a small backup is one code");
  assert.equal(E.qrFrames("").length, 1);
});

test("the parts join in any order, duplicates are ignored, and the text comes back", async () => {
  const p = await E.qrPack(BIG), fr = E.qrFrames(p, 300);
  const st = {}, seen = [];
  for (const f of shuffle([...fr, fr[0], fr[2]], 7)) seen.push(E.qrAdd(st, f));
  assert.equal(seen.filter(x => x === "dup").length, 2);
  assert.equal(seen.filter(x => x === "done").length, 1);
  assert.equal(E.qrGot(st), fr.length);
  assert.equal(await E.qrUnpack(E.qrJoin(st)), BIG);
});

test("property: any text, any part size, any order joins back", () => {
  fc.assert(fc.property(fc.string({maxLength:3000, unit:fc.constantFrom(..."ABCabc019-_")}), fc.integer({min:16, max:900}), fc.integer({min:1, max:1e6}), (s, max, seed) => {
    const fr = E.qrFrames(s, max), {st, last} = collect(shuffle(fr, seed));
    return last === "done" && E.qrJoin(st) === s && fr.every(f => E.qrParse(f).chunk.length <= max);
  }), {numRuns:300});
});

test("a frame from another backup starts over; links and junk are not MW frames; a damaged part is caught", async () => {
  const a = E.qrFrames(await E.qrPack(BIG), 400), b = E.qrFrames(await E.qrPack(JSON.stringify(FAKE)), 100);
  const st = {};
  assert.equal(E.qrAdd(st, a[0]), "new"); assert.equal(E.qrAdd(st, a[1]), "new");
  assert.equal(E.qrAdd(st, b[0]), "reset"); assert.equal(E.qrGot(st), 1); assert.equal(st.n, b.length);
  for (const t of ["https://example.com/#setup=abc", "MWQR1:0/2:00000000:abc", "MWQR1:3/2:00000000:abc", "MWQR1:1/2:XYZ:abc", "MWQR1:1/1:00000000:a b", "", null, "hello"])
    assert.equal(E.qrAdd(st, t), "bad", String(t));
  assert.equal(E.qrJoin(st), null, "not every part is in");
  const bad = {}; a.forEach((f, k) => E.qrAdd(bad, k === 1 ? f.slice(0, -1) + (f.endsWith("A") ? "B" : "A") : f));
  assert.equal(E.qrGot(bad), a.length); assert.equal(E.qrJoin(bad), null, "the CRC catches a changed character");
});

test("the QR libraries are vendored with their licenses, kept offline, loaded only on use, and never from a CDN", async () => {
  const fs = await import("node:fs"), path = await import("node:path"), { fileURLToPath } = await import("node:url");
  const LAB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../lab"), read = f => fs.readFileSync(path.join(LAB, f), "utf8");
  for (const f of ["vendor/qrcode-generator-2.0.4.js", "vendor/jsQR-1.4.0.js"]){
    assert.ok(fs.statSync(path.join(LAB, f)).size > 10000, f);
    assert.match(read("sw.js"), new RegExp('"\\./' + f.replace(/[.]/g, "\\.") + '"'), "the service worker keeps " + f);
    assert.ok(read("app.js").includes('"' + f + '"'), "app.js loads " + f);
    assert.ok(!read("index.html").includes(f), f + " is not loaded with the page");
  }
  assert.match(read("vendor/LICENSE-qrcode-generator.txt"), /MIT License[\s\S]*Kazuhiko Arase/);
  assert.match(read("vendor/LICENSE-jsQR.txt"), /Apache License[\s\S]*Version 2\.0/);
  assert.doesNotMatch(read("app.js"), /https?:\/\/[^"'\s]*(jsqr|qrcode|unpkg|jsdelivr|cdnjs)/i);
  assert.match(read("index.html"), /script-src 'self' https:\/\/browser\.sentry-cdn\.com;/, "the page's script policy is unchanged");
});
