# How MW Beta makes its numbers

MW Beta is the beta version of Market Widget: turn it on in MW under Settings → General → Beta, and switch back from the same place in the beta. Each time you turn it on, it starts from a copy of your MW setup and keeps its own from there; MW's setup is only read, never changed. This page says, for every number it shows, where the data comes from and how it is worked out. All code is in `lab/engine.js` (pure functions, tested in `labdev/test/`). MW Beta is information only: it never trades and never connects to a brokerage.

## Data sources

| What | Source | Notes |
|---|---|---|
| Live prices | Finnhub `/quote` (free key) | Price, day change, high, low, previous close, last trade time. |
| Fast and extended-hours prices (optional) | Alpaca `/v2/stocks/snapshots`, free IEX feed (needs a free paper-account key in Settings → General) | Every ticker in one call: every 5 seconds in market hours, and in pre-market (from 4 AM ET) and after hours (to 8 PM ET) while MW is on screen; every 10 minutes when the market is closed. |
| Backup prices | Twelve Data `/quote` (free key) | Only for holdings and watchlist tickers, only when Finnhub has failed. Rows show "backup" in their tooltip. |
| Daily history | Twelve Data `/time_series`, up to about 5 years | Loaded once a day before the open; failed loads retry after 5, 15 and 45 minutes. Kept in the browser (IndexedDB), never uploaded. |
| Earnings dates | Finnhub calendar | |
| Mutual fund prices | Twelve Data `/quote` (free key); Finnhub is asked once a day in case it has the fund | One price a day (the NAV). The free feed posts it overnight, so the latest price is often one session behind. See "Mutual funds" below. |
| Headlines | Finnhub `/company-news` for your tickers (up to 24) and `/news?category=general` | Every 15 minutes, low priority. Kept on this PC. See "News" below. |
| Live wire (6.2) | Press-wire RSS (GlobeNewswire, PR Newswire, Business Wire, Newsfile), SEC EDGAR Atom (8-K and your tickers), Fed/BLS/SEC press RSS via the desktop app; Alpaca `/v1beta1/news`; Finnhub general news | 15 s to 2 min per source, with ETag/If-Modified-Since; backs off on errors (up to 32x). See "Live wire" below. |
| Fund holdings (look-through) | Pasted by you from the fund issuer's site | Twelve Data's fund composition is a paid feature, so MW Beta doesn't fetch it. |

Every price row has a tooltip naming its source and how old the last trade is.

**The price shown is the latest known trade.** In market hours that is the regular price. Before and after them, with an Alpaca key, it is the latest pre-market or after-hours trade, marked "Pre" or "AH". Friday's last after-hours trade stays the price over the weekend, and the first pre-market trade replaces it. IEX is one exchange, so these prices are a close guide with thin trading. The day's change, alerts and the portfolio's value stay on the regular session; the "Pre"/"AH" chip and the portfolio's after-hours line show the move against the close.

## The day's change, for one share and for your position

Wherever MW Beta shows a day's percent, it shows the same change in dollars for one share, in one box with the dollars first: `+$5.27 +2.59%` (`chgOf` and `dchg` in `lab/app.js`).

- **For one share:** the price now minus the previous close. The percent is that change against the previous close. A price under $1 shows four decimals, and so does its change. A change of zero is grey, not green, and a figure that rounds to zero carries no plus or minus sign.
- **On your position:** the change for one share × your shares. An account's change and the portfolio's change are the sums of these.
- **Other time frames in Markets (5D, 1M, …):** the percent is the price now against the close on the day the time frame starts, from daily history. The dollars are the price now minus that close, for one share. Before history has loaded, the percent is Finnhub's figure and the dollars are worked back from it.
- **Mutual funds:** the official change for one share is the newest price (NAV) minus the one before it. An estimate's dollars are the estimated price minus the last official price. See "Mutual funds" below.
- **Alert messages** give the move the same way, for example "ABCD is down $6.20 a share (3.2%) today at $187.42" (`E.evaluate`).

## When a price may raise an alert

A price can trigger an alert only when **all** of these hold:

- the market is open, by MW Beta's NYSE calendar (holidays and 1 pm early closes through 2028, checked against the `exchange_calendars` XNYS calendar in CI);
- the quote was fetched in the last 15 minutes;
- the last trade is from today and at most 20 minutes old (trade time, not fetch time);
- the quote passes the bad-print screen below.

After 2028 the calendar reports "unknown" and alerts stop, instead of guessing.

**Bad-print screen.** A quote is rejected if the price is missing or zero, if its % change disagrees with price ÷ previous close by more than 0.5 points, or if the day high is below the day low. A jump bigger than the *jump limit* since the last refresh (or 1.5× that limit from yesterday's close for the first price of the day) is held, not used, until the next refresh agrees within 2%. Jump limit = the larger of 6 normal days' moves and 8% for a stock (4% for a broad ETF).

**Price-alert check.** A price alert more than 3× above the price, or under a third of it, gets a "check alerts" chip (a split or a typo).

## Volatility ("a normal day")

From daily closes, simple returns:

- **σ (the one alerts use):** exponentially weighted (RiskMetrics, λ = 0.94) over the last 250 days, seeded with the first 20 days. Falls back to the plain 60-day standard deviation when there is too little history.
- **Robust check:** 1.4826 × median absolute deviation over 250 days (ignores a few huge days).
- **Tail quantiles:** the 2nd and 5th percentile daily return over 250 days (shown when there are at least 100 days).
- **ATR:** Wilder's 14-day average true range, shown as "Daily range (ATR)" on the Trend tab of an open row, for tickers on your watchlist.

## Alert rules

One registry (`E.RULES`) defines every rule.

| Rule | Fires when |
|---|---|
| Price alert | Price at or under one of your price alerts. The deepest one reached is named. |
| Fast drop | Down N% from the highest price of the last M minutes. Re-arms after the price bounces half the drop off its low. Needs the window mostly covered by refreshes. |
| Red day | Down at least N% on the day. |
| Unusual drop | Day change ÷ σ is at or under −N. |
| Off today's high | N% under today's high. |
| Off 52-week high | Just crossed N% under the 52-week high (once per crossing). |
| VWAP reclaim | Off unless you turn it on. Flushed at least max(2%, σ) under the anchored VWAP, then climbed back over it. |
| Near a price alert | Heads-up only: within N% above the next price alert. Never loud. |

**Bundling.** At most one loud alert per ticker per 15 minutes, unless a new price alert is reached or the price drops another leg (the fast-drop % doubled each leg, three legs at most). Other rules that fired at the same moment are listed as "also …".


## Phone alerts (ntfy)

By default a phone alert says only "MW Beta has a new alert. Open MW Beta for details." under the title "MW Beta alert". Tickers and prices are sent only if you switch on "Full details on the phone", because ntfy topics are public to anyone who guesses the name.

## Health

- **Coverage:** of the watchlist tickers that are switched on, how many got a new price within max(3 minutes, 2.5 refreshes).
- **Blind:** coverage under 50% for 5 minutes in market hours. MW Beta shows a red banner, beeps, and sends a phone notice; it says so again when prices come back.
- **Outside check (optional):** with a free Healthchecks.io URL, MW Beta pings it every 4.5 minutes while open and pings `/fail` while blind. Suggested schedule `*/10 10-15 * * 1-5`, America/New_York, 20-minute grace, so you hear about it when MW Beta isn't running at all.
- **Finnhub breaker:** after 3 failures in a row, Finnhub calls pause for 1, 2, 4 … up to 15 minutes; one success resets it.

## Twelve Data budget

The free plan allows 800 credits a day. MW Beta gives each feature its own share so one can't starve the others: history 280, VWAP 160, backup prices 120, fund prices 80, intraday 60, chart window 40, cross-checks 40, other 20. A call is refused once its share is used or the day is within 10 of 800. The status panel shows today's use and an end-of-day projection (history counted once, the rest scaled by how much of the session has passed). Credits are counted per app: if MW and MW Beta both run with the same key, they share the same 800.

## Mutual funds

A mutual fund has one price a day, the NAV, set after the 4 PM ET close. Twelve Data's free plan posts it overnight, so during the day and through the evening the newest official price is the session before. MW Beta handles that in four ways:

- **Which day.** Every fund row and the group header say which day the price is from ("priced Mon 1/5", or "as of 1/2" while a newer one is due). The official change is shown in a solid box only when it belongs to the session the rest of the screen is about; an older day's change is shown faded.
- **In the total.** A fund's official change is added to the portfolio's day change when its price is for that same session (`E.lastSessionDate`). Before 9:30 AM ET the screen shows the last session, so last night's fund prices count there.
- **Catching up.** Once a new price is due (`E.navDueDate`), MW Beta asks again every 45 to 60 minutes until it has it, and rests for 6 hours once it is up to date (`E.navWait`). When two sources answer, the newest date wins (`E.pickNav`); a second source more than 15% away from the first is ignored as a different security.
- **Estimate between prices.** Each fund's daily changes over the last 120 sessions are regressed on each index ETF MW Beta tracks (the market tiles plus IWF, IWD, EFV, EFG, MDY, AGG and VXUS). The ETF with the highest R² is the fund's stand-in (`E.proxyFit`). The estimate is beta × the ETF's move since its close on the day of the fund's last official price (`E.navEstimate`). It is shown only when R² is at least 0.60, always in a dashed box marked "est.", and it is **never added to the total**. It disappears when the official price arrives. Example: fund ABCDX has beta 0.90 to its ETF with R² 0.88; the ETF is up 2.0% since the fund's last price, so the estimate is +1.8%. Turn it off in Settings → Holdings.

A five-letter ticker ending in X in the Holdings table is treated as a mutual fund and priced the same way.

## News

One list for every headline: Finnhub company news for your holdings and watchlist (the last 3 days, up to 8 per ticker) plus general market news (the newest 20). The same story reported under several of your tickers is one line listing them (`E.newsMerge`, matched on the headline's words); the list holds up to 80 headlines from the last 4 days, newest first. A headline is "new" until you open it, for 24 hours. Read marks are kept on this PC. The ticker tags on a headline show that ticker's change for the day.

## Live wire (6.2)

Feeds are read with a small regex reader (`E.feedParse`: RSS `<item>` or Atom `<entry>`, title, link or `href`,
pubDate/updated, description/summary, categories) so it also runs in the tests. Tickers come from GlobeNewswire's
`rss/stock` categories ("Nasdaq:XXXX") and from "(NASDAQ: XXXX)" / "(NYSE: XXX)" in the title and summary
(`E.wireTickers`, US venues only, so "TSX: ABC" doesn't collide with a US symbol). SEC lines map the filer's CIK to a
ticker with sec.gov's `company_tickers.json` (refreshed weekly) and 8-K items to plain words (`E.SEC_ITEMS`).
`E.wireMerge` keeps one line per story (same link host+path, or same headline words), the earliest publish time, the
first time MW saw it, and the union of tickers; up to 300 lines from the last 2 days. A source's lag is the median of
(first seen - published) over its last 30 new lines, skipping the first read after start (`E.wireLag`).

## Portfolio

- **Total:** stocks, ETFs and mutual funds at their latest regular-session prices, plus cash. A holding with no price is left out and named under the total.
- **Per share and Position:** each row shows the price over the day's change for one share, and your value over that change × your shares.
- **Today in dollars (the bar under the summary boxes):** one piece per holding, as wide as its dollar change today is of all gains plus all losses. Gains fill from the left, losses from the right. The same ticker in two accounts is one piece. A fund counts when its official price is for the session on screen; estimates never count. The bar shows when at least two holdings moved and the moves add up to $1 or more.
- **Day line (next to the total):** one point a minute in market hours, the portfolio's change on the day so far. A point is kept only when every holding has a price from a trade made today, so the line never starts from a half-loaded total. It is kept on this PC, starts again each session, and needs MW Beta to be open during the day.
- **Hide amounts** (the eye next to the total, or H): masks the total, position values and their dollar changes, share counts, cost, gain in dollars, cash and the risk figures in dollars. Prices, per-share changes, percents and weights stay. The tray tooltip, the window title and "Copy market brief" follow it. It only changes what is on screen: your setup is stored on this PC exactly as before.

## Open rows

A holding and a watchlist ticker open the same tabs. Where each figure comes from:

- **Today in σ:** the day's percent ÷ σ (see "Volatility").
- **vs your benchmark:** the day's percent minus the benchmark's (Settings → General, "Compare watchlist moves against").
- **VWAP today:** the volume-weighted average price from today's 5-minute bars (Twelve Data), refreshed about every 10 minutes for tickers on your watchlist. **VWAP since a date:** the same from daily bars, starting at the last gap (usually earnings) or the recent high.
- **50-day and 200-day average:** the average of the last 50 and 200 daily closes.
- **From 52-week high, beta, market cap, P/E, sales growth, gross margin:** Finnhub's figures.
- **Gain and gain a share (holdings):** the price now against your average cost from Settings → Holdings.

## Portfolio risk

For holdings with at least 60 days of history, aligned on common dates:

- **Normal day:** σ of the current mix's daily return over the last 252 days × your total, in $.
- **Bad day (VaR 95%):** the 5th percentile of the current mix's daily return over 252 days, in $. **Average bad day (ES 95%):** the mean of the days at or below it.
- **Worst drawdown:** the largest peak-to-trough fall of *today's mix* replayed over all common history (a "what if I had held this mix", not your actual past).
- **Share of risk:** each holding's weight × its covariance with the mix ÷ the mix's variance. **Effective bets:** 1 ÷ the sum of squared risk shares.
- **Beta** to SPY and SMH: regression of the mix's daily return on each.

## Fund look-through

Each fund's dollars are split into its holdings using the weights you pasted; direct holdings add on top. The table shows each company's total, how many places it comes from, and how much of each fund was not listed.




## Cross-asset tone

A heuristic, not a signal. Each input is scaled by its own normal daily move (capped at ±3) and weighted: stocks today (SPY, QQQ) 1.0, stocks over 5 days 0.5, volatility (VIXY, inverted) 0.7, credit vs Treasuries (HYG − IEF) 0.7, chips vs S&P (SMH − SPY) 0.4, dollar (UUP, inverted) 0.3, breadth (RSP − SPY) 0.3. The label switches to risk-on or risk-off past ±1.5 and back to mixed inside ±0.75, so it doesn't flip back and forth.

## Settings history

Every saved change keeps a copy (the last 30; edits of the same kind within 10 minutes replace the newest copy). Restore any of them from Settings → Backup. A setup link always shows what it would change and asks first.

## Market map (6.1)
- Universe: `E.MAP_SRC` in engine.js, one line per fund: ticker, rough size in $ billions (rounded, approximate,
  mid-2026, for tile area only), name, and a leverage tag ("3x", "-1x") read from the name.
- Layout: panels in a CSS grid (big panels span two rows, and two columns from 1180 px; rows stretch or shrink so
  the map fits one screen where they can). Inside a panel, groups and then funds are laid out with a squarified
  treemap (`E.squarify`). Tile weight = sqrt(size) (or sqrt(dollar volume), or 1), floored at 4% of the largest in its
  group; group weight = (sum of tile weights)^0.55 (or n^0.8 for Equal), so small groups stay readable.
- Prices: `E.mapSnap` turns an Alpaca snapshot into the regular price (live in market hours, else the daily bar's
  close, which excludes extended hours), the previous close, and any later pre-market or after-hours trade. A fund
  with no IEX trade yet in today's session shows no change (quiet), not yesterday's move.
- Time frames: `E.mapRefs`, the same rules as the Markets panel (5D = the close 5 sessions before the session shown, see below; months
  = the last close on or before that date; YTD = last year's final close), from split-adjusted IEX daily bars.
- Colors: intensity = (|change| / cap)^0.8, caps 3% (1D), 6% (5D), 10% (1M), 15% (3M), 25% (YTD), 35% (1Y), 2% (Since close).
- Averages (`E.mapStats`): 1x funds only, weighted like the tiles.

## Translation and world press (6.4)

See CHANGES-6.4.0.md. `E.looksEnglish` (other scripts, foreign vs English function words), `E.gtxParse` (Google
Translate web answer), `E.gdeltParse` (GDELT artlist JSON, non-English only, `seendate` YYYYMMDDTHHMMSSZ),
`E.searchName` (company name without Inc/Corp/Ltd). Translation queue: one ask at a time, 1.2 s apart; on-device
first, then the web translator; three failures in a row pause it 2 minutes.

## 5D and flat days (6.6)

"5D" compares with the close 5 sessions before the session whose price is shown (`E.ref5`). On a weekend, a
holiday or before the open, the price shown is the last completed session's close, so that session doesn't count
as one of the five: on a Saturday, 5D runs from the close five sessions before Friday. Crypto trades every day and
keeps calendar days. A change that rounds to 0.00% is flat: a grey tile, counted as flat, never as up.

## Which news lines pop up (6.6)

`E.newsTier` sorts each matched headline into important or routine. Routine: insider and ownership forms (3, 4,
4/A, 144), proxies, 6-K, 10-Q, 10-K, 11-K, SD; 8-Ks whose only items are 5.07, 7.01, 8.01 or 9.01; and lines about
conferences, webcasts, results dates, regular dividends and annual meetings. Everything else is important. Only
important lines pop up by default (Settings → Notifications → "Which headlines pop up"); every line still shows in the list.

## One key, several MWs (7.0)

Finnhub's free key allows 60 calls a minute, shared by every MW that uses it: MW on the PC, MW on the iPhone and
the iPhone widgets. One MW alone never reaches the limit, because `pump()` holds it to 55 calls a minute (40 for
background jobs such as news and daily data). Two together can, so the phone asks for less and both back off after
a "too many calls" answer (429).

- **The phone asks Finnhub for 10 symbols a refresh** while the market is open and Alpaca's fast prices are
  healthy (`tickSyms()`). Alpaca prices every ticker in one call every 5 s; Finnhub keeps the consolidated close,
  high and low current, 10 at a time, oldest Finnhub quote first, so with 40 symbols each gets one about every 4
  minutes. Without Alpaca the phone asks for your own tickers, your benchmark and SPY, QQQ, DIA and IWM, and for
  everything on the Markets page, on the first refresh and on every 4th. Off the phone, and outside market hours,
  every refresh asks for everything as before.
- **The share factor** (`share.k`) is 1 until Finnhub answers 429. Each 429 multiplies it by 1.5, up to 3 (two
  answers within 5 s count once). The refresh interval in market hours is multiplied by it, and `pump()`'s limits
  are divided by it (55/k and 40/k a minute; within 10 of the limit calls go one at a time). It falls by 10% for
  every clean minute (no 429 in the last minute), back to 1 in about 10 minutes. The clock pill's pop-up says "Another
  MW is using this key: refreshing every N s" while it is above 1.
- **Twelve Data on the phone** gets 35% of each feature's daily share (`PHONE_CAPS`, for example history 98 of 280)
  and 3 calls a minute instead of 7. The phone then spends at most about 280 of the 800 credits a day and leaves the
  rest to the PC. The widgets never call Twelve Data.

Finnhub calls a minute while the market is open, with about 40 symbols and the 60 s refresh:

| Who | Alone on the key | With the phone open | With the phone and widgets |
|---|---|---|---|
| PC | about 45 (55 at most) | about 45 | about 45; slower for a few minutes after a 429 |
| Phone, with Alpaca | about 45 | about 10 | about 10 |
| Phone, without Alpaca | about 45 | your tickers + 5 a refresh; all on every 4th | the same |
| Widgets | about 3 on average | n/a | 10 at most in any minute, then a 2-minute pause after a 429 |
| **Total (PC + phone with Alpaca)** | | **about 55** | **about 58 at the widgets' peak** |

## Widget data plan (7.0)

The iPhone widgets (`lab/widgets/mw-widget.js`, run by Scriptable) ask Finnhub themselves, with the key from the
setup code. All widgets on the iPhone share one store of prices and one count of recent calls, kept in Scriptable's
local files.

- **Which tickers:** the ones the widget's Parameter names, oldest price first. A row that is alerting (at a price
  alert or past the red-day %) takes the place of a quiet one when the list is longer than the widget.
- **When a price is reused:** for 4 minutes while the market is open, and 25 minutes in pre-market and after hours.
  While the market is closed, only prices taken before the last close are asked for again.
- **How many calls:** at most 8 a run, and at most 10 in any rolling minute for all widgets together. After a 429,
  no calls for 2 minutes; the widget shows the prices it has with their "as of" time.
- **When it asks to run again** (iOS decides, usually every 5 to 15 minutes): every 5 minutes while the market is
  open (but not past the close + 2 minutes), every 30 minutes in pre-market and after hours, and at 9:31 AM ET on
  the next trading day while it is closed. Before the open the 30 minutes stop at 9:31.
- **Old prices:** while the market is open, a widget whose oldest price is more than 20 minutes old shows its "as
  of" time in amber and its figures dimmed.
- **The calendar** (holidays and early closes, 2026 to 2028) is a copy of `engine.js`'s; a test checks they match.
  Past 2028 the widget says "Calendar ended" rather than guess, reuses prices for 25 minutes and asks to run hourly.
