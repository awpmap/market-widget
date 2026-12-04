/* 6.5 economic release results: the page readers, FRED, the forecast match, formatting. Made-up release text in the publishers' wording. */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const E = require("../../lab/engine.js");

const JOBS = `<pre>Transmission of material in this news release is embargoed until 8:30 a.m. (ET) Friday, December 4, 2026
Total nonfarm payroll employment was essentially unchanged in November (-6,000), and the unemployment rate changed little
at 4.0 percent, the U.S. Bureau of Labor Statistics reported today. In November, average hourly earnings for all employees on private nonfarm payrolls increased by 8 cents, or 0.2 percent,
to $38.10. The change in total nonfarm payroll employment for September was revised down by 57,000, from +60,000 to +3,000, and the change for October was revised down by 21,000, from +165,000 to +144,000.</pre>`;

test("jobs report: payrolls in parentheses, unemployment, wages, revised prior", () => {
  const r = E.econParsePage("jobs", JOBS);
  assert.equal(r.date, "2026-12-04");
  assert.deepEqual(r.v, {nfp:-6, ur:4, ahe:0.2});
  assert.equal(r.p.nfp, 144);
});
test("jobs report: 'rose by 165,000' style", () => {
  const r = E.econParsePage("jobs", "embargoed until 8:30 a.m. (ET) Friday, November 6, 2026 Total nonfarm payroll employment rose by 165,000 in October, and the unemployment rate changed little at 4.1 percent");
  assert.equal(r.v.nfp, 165); assert.equal(r.v.ur, 4.1); assert.equal(r.date, "2026-11-06");
  const d = E.econParsePage("jobs", "embargoed until 8:30 a.m. (ET) Friday, November 6, 2026 Total nonfarm payroll employment declined by 32,000 in October, and the unemployment rate rose to 4.3 percent");
  assert.equal(d.v.nfp, -32); assert.equal(d.v.ur, 4.3);
});
test("CPI: headline, prior, 12-month, core", () => {
  const r = E.econParsePage("cpi", "embargoed until 8:30 a.m. (ET) Tuesday, November 10, 2026 The Consumer Price Index for All Urban Consumers (CPI-U) increased 0.4 percent on a seasonally adjusted basis in October, after rising 0.6 percent in September, the U.S. Bureau of Labor Statistics reported today. Over the last 12 months, the all items index increased 3.0 percent before seasonal adjustment. The index for all items less food and energy rose 0.3 percent in October. The all items less food and energy index rose 3.1 percent over the last 12 months.");
  assert.equal(r.date, "2026-11-10");
  assert.deepEqual(r.v, {m:0.4, y:3, cm:0.3, cy:3.1}); assert.equal(r.p.m, 0.6);
  const u = E.econParsePage("cpi", "(CPI-U) was unchanged on a seasonally adjusted basis in May, after falling 0.1 percent in April");
  assert.equal(u.v.m, 0); assert.equal(u.p.m, -0.1);
});
test("PPI: decline, prior, 12-month", () => {
  const r = E.econParsePage("ppi", "embargoed until 8:30 a.m. (ET) Tuesday, December 15, 2026 The Producer Price Index for final demand declined 0.1 percent in November, seasonally adjusted. Final demand prices advanced 0.3 percent in October. On an unadjusted basis, the index for final demand rose 2.7 percent for the 12 months ended in November.");
  assert.equal(r.v.m, -0.1); assert.equal(r.p.m, 0.3); assert.equal(r.v.y, 2.7);
});
test("FOMC: cut, hold, hike with fractions", () => {
  const c = E.econParsePage("fomc", "December 9, 2026 the Committee decided to lower the target range for the federal funds rate by 1/4 percentage point to 3-1/2 to 3-3/4 percent.");
  assert.deepEqual([c.date, c.v.lo, c.v.rate, c.v.move, c.p.rate], ["2026-12-09", 3.5, 3.75, -25, 4]);
  const h = E.econParsePage("fomc", "the Committee decided to maintain the target range for the federal funds rate at 3-3/4 to 4 percent.");
  assert.deepEqual([h.v.lo, h.v.rate, h.v.move], [3.75, 4, 0]);
  const u = E.econParsePage("fomc", "the Committee decided to raise the target range for the federal funds rate by 1/2 percentage point to 4-1/4 to 4-1/2 percent.");
  assert.deepEqual([u.v.rate, u.v.move], [4.5, 50]);
  assert.equal(E.econLine(E.econRows("fomc", c, {rate:{f:"3.75%"}})), "cut 25 bp to 3.5–3.75% (expected 3.75%)");
});
test("GDP from BEA's page, release date from 'Current release'", () => {
  const r = E.econParsePage("gdp", "<li><b>Current release:</b> November 25, 2026</li> Real gross domestic product (GDP) increased at an annual rate of 4.3 percent in the third quarter");
  assert.equal(r.date, "2026-11-25"); assert.equal(r.v.q, 4.3);
});
test("a page for another release date is not this release", () => {
  assert.notEqual(E.econParsePage("jobs", JOBS).date, "2027-01-08");
});
test("reference month and quarter from the published schedule", () => {
  assert.equal(E.econRef("jobs", "2026-12-04"), "2026-11");
  assert.equal(E.econRef("cpi", "2027-01-13"), "2026-12");
  assert.equal(E.econRef("gdp", "2027-01-28"), "2026-10");
  assert.equal(E.econRef("gdp", "2026-12-23"), "2026-07");
});
test("FRED: change, month-over-month, year-over-year, missing month", () => {
  const rows = E.fredParse("observation_date,X\n2025-11-01,100\n" + Array.from({length:11}, (_, i) => `2026-${String(i + 1).padStart(2, "0")}-01,${101 + i}`).join("\n") + "\n2026-12-01,.\n");
  assert.deepEqual(E.fredField(rows, "diff", "2026-11"), {v:1, p:1});
  assert.equal(E.fredField(rows, "yoy", "2026-11").v, 11);
  assert.equal(E.fredField(rows, "mom", "2026-11").v, 0.9);
  assert.equal(E.fredField(rows, "lvl", "2026-12"), null);
});
test("forecasts: matched by ET date and title; rows and the strip line", () => {
  const ff = E.ffParse([{title:"Non-Farm Employment Change", country:"USD", date:"2026-12-04T08:30:00-05:00", forecast:"50K", previous:"119K"},
    {title:"Unemployment Rate", country:"USD", date:"2026-12-04T08:30:00-05:00", forecast:"4.0%", previous:"4.1%"},
    {title:"Non-Farm Employment Change", country:"CAD", date:"2026-12-04T08:30:00-05:00", forecast:"9K"},
    {title:"Unemployment Rate", country:"USD", date:"2026-11-06T08:30:00-05:00", forecast:"4.2%"}]);
  const m = E.ffMatch(ff, "jobs", "2026-12-04");
  assert.equal(m.nfp.f, "50K"); assert.equal(m.ur.f, "4.0%");
  const rows = E.econRows("jobs", E.econParsePage("jobs", JOBS), m);
  assert.equal(rows[0].vs, "below"); assert.equal(rows[1].vs, "in line"); assert.equal(rows[0].ps, "+144K");
  assert.equal(E.econLine(rows, 2), "Payrolls −6K vs +50K est. (prior +144K) · Unemployment 4.0% vs 4.0% est.");
});
test("release events come from the published schedule; poll pace", () => {
  const t = E.etMs("2026-12-04", 510), L = E.econEvents(t - 1, t + 1);
  assert.deepEqual(L.map(x => x.id), ["jobs|2026-12-04"]);
  assert.equal(E.econPollMs(60e3), 15e3); assert.equal(E.econPollMs(30*60e3), 60e3); assert.equal(E.econPollMs(5*3600e3), 600e3);
});
