# MW 6.5.0: economic release results, and Settings → Notifications

## Results after every scheduled release
- When a release on the published schedule passes (jobs report, CPI, PPI, PCE inflation, GDP, retail sales, FOMC
  decision), the calendar strip in **Markets** switches from the countdown to the numbers:
  `Jobs report  Payrolls −6K vs +50K est. (prior +144K) · Unemployment 4.0% vs 4.0% est. · …  BLS ↗`.
  It stays for the rest of the day, unless the next release is under 45 minutes away (its countdown wins).
- Click the strip (or press **E**, or Ctrl+K → "Economic results") for the full card of the last week's releases:
  actual, forecast, prior, and ▲ above / ▼ below / = in line against the forecast, plus **Official release ↗**.
  ▲/▼ only says higher or lower than expected, never good or bad.
- Game plan's cards and calendar show the headline result on released events; the status pop-up shows the last one.
- One Windows pop-up when the numbers arrive (fresh releases only, within 3 hours), on by default, per release type.

## Where the numbers come from (all free, no keys)
1. The publisher's own page, read by the desktop app the moment it posts: BLS (`empsit.nr0.htm`, `cpi.nr0.htm`,
   `ppi.nr0.htm`), the Fed's statement (`pressreleases/monetaryYYYYMMDDa.htm`), BEA's GDP page. The page must name
   the same release date (BLS embargo line, BEA "Current release", Fed date), so last month's page is never read as
   today's. Readers: `E.econParsePage` (tested on the publishers' wording).
2. FRED (St. Louis Fed) keyless CSV `fred.stlouisfed.org/graph/fredgraph.csv` for anything still missing, and as the
   only source for PCE and retail sales: PAYEMS, UNRATE, CES0500000003, CPIAUCSL, CPILFESL, PPIFIS, PCEPI, PCEPILFE,
   RSAFS, RSFSXMV, A191RL1Q225SBEA (GDP first estimate only). FRED usually posts within the hour.
3. Forecasts (consensus) and earlier priors: the free ForexFactory weekly calendar JSON
   (`nfs.faireconomy.media/ff_calendar_thisweek.json`), read at most every 4 hours, once more within the hour
   before a release; kept 3 weeks on this PC.
- Polling: every 15 s for 5 minutes after the release time, every minute to 2 hours, every 10 minutes to a day.
- Browsers can't read these sites (no CORS), so the numbers need the desktop app; a browser shows the link only.
- FRED, the Census Bureau and ForexFactory need **desktop app 1.4.0** (new hosts in the feed reader's allowlist).
  App 1.3 still reads BLS, the Fed and BEA.

## Settings → Notifications (new tab)
- Sound on/off (moved from General), volume (low / medium / high), "Play the alert sound".
- Price alerts: Windows pop-up on/off, at most one pop-up and sound every 1/2/5/10/15 minutes (new price alerts
  always get through), pop-up permission, "Send a test alert" (moved from General).
- News (moved from Settings → News): who it pops up for, one pop-up per ticker every 1–60 minutes, soft beep, and a
  "never pop up news for" ticker list.
- Economic releases: pop-up when numbers are out, per release type, heads-up 5/15/30 minutes before, beep.
- Quiet hours: a daily window in MW's time zone (can cross midnight); news and economic pop-ups go quiet, and price
  alerts too if ticked. The window itself keeps updating.
- MR K's rule is unchanged: news and economic pop-ups only 4:00 AM ET to the close on trading days.
- Muted tickers (from the alert banner) with one-click unmute; phone alerts (ntfy, moved from General).
- Recent pop-ups: the last 15 pop-ups, including the ones kept quiet.

## Small things
- E opens the economic results; the calendar strip works with Enter/Space; shortcut list updated.
