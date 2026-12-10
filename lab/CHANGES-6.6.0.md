## 6.6.1: alerts read price first

Every dip and price alert (pop-ups, Today's alerts, the alert banner) now leads with the ticker and price, then
the move in percent with its dollars in brackets, so the dollar figure no longer reads like a price:
- before: "AAA is $4.10 a share (4.1%) below today's high of $100.00, now $95.90"
- after: "AAA $95.90, down 4.1% ($4.10) from today's high of $100.00"

The same pattern for red day ("down 5.0% ($5.00) today"), unusual drop ("… today, 2.3× a normal day (±2.0%)"),
fast drop, 52-week high, price alert reached and heads-up.

# MW 6.6.0: fewer false alarms, quicker recovery, and a detail pass

Chosen by a 10-member review panel (day trading, long-term investing, data accuracy, speed, accessibility, visual
design, settings, alerts and news, reliability, desktop app) and a judge who picked 20 of 78 ideas. Web page only:
desktop app 1.4.0 is unchanged.

## Right numbers
- **No false alerts at the open.** "Same day" is now decided by the session a quote describes, not when it was
  fetched (`E.sameSession`). A pre-market Finnhub quote no longer lends yesterday's close, high and low to the first
  9:30 trade, so a flat open can't fire "red day" or "off today's high" (and use up the real one).
- **5D means 5 trading days** on weekends, holidays and before the open (`E.ref5`), in Markets, the market map,
  Market pulse and the cross-asset tone. See METHODS.md.
- **0.00% is flat:** a grey tile, counted as flat. The Markets header reads "N of 11 up"; the footer reads
  "N up · N down · N flat".

## Recovers by itself
- **After sleep or a Wi-Fi drop** MW refreshes as soon as the network is back (`online` event, wake, clock jump).
  One failed burst counts as one breaker trip, not six, and a 429 waits for Retry-After instead of escalating.
- **Updates that GitHub is slow to publish** retry every 5 minutes after the third try, with a "Try again" link. If
  the new files can't be downloaded, the offline copy is kept and the update waits.
- **Browser storage full:** alerts fire once (not every few seconds), edits are kept in memory, old caches are
  cleared to make room, and a red line says so. Diagnostics shows the storage used.
- **Honest status:** never "Data is live" while Finnhub is paused; pre-market and after-hours prices that stop turn
  the pill amber, and an old extended-hours trade shows its time ("Pre 3:12").

## Alerts and news
- **Mute keeps your price alerts.** "Snooze/Mute dip alerts" silences red-day, off-high and further-drop alerts only.
  Your own price alerts and the news still come through.
- **News pops up only for important lines** (`E.newsTier`). Insider forms, proxies, routine 8-K items, conference and
  webcast notices stay in the list. Settings → Notifications → "Which headlines pop up: Important ones only / Every headline".
- **Phone alerts follow quiet hours, the pause and the pop-up gap** (price alerts always go through) and say what kind
  of alert it was: "MW: 1 price alert, 2 dip alerts". Still no tickers or prices on the phone.
- **Alert distance shows the fall needed**, measured from today's price: "31.8% below" instead of "46.7% away". The
  heads-up rule uses the same base.

## Settings and backup
- **Backups carry all settings** (notifications, time zone, news sources, colours…), restore from a file, and save as
  `mw-backup-<date>.json`. Restore stays off until the box differs from the current setup.
- Wording left over from the 6.5 move to Settings → Notifications fixed; the ⋯ menu shows the right shortcuts; the
  shortcut list covers all sections, M and the chart's 1–6.
- Ctrl+K → "What's new in this version" shows this card again.

## Look and feel
- **The clock names the session:** "Pre-market · opens in 1h 12m", "After hours · to 7:00 PM", "Weekend · opens Mon".
- **One countdown style** everywhere ("2d 4h", "45m"); Market pulse columns all use one decimal.
- **"Match Windows" theme** now gets the light news badges; better contrast for green and red.
- **Readable sector tiles:** strong moves no longer wash out the text in dark mode.
- **Keyboard:** visible focus on every control; Backspace no longer removes a watchlist ticker (Delete still does);
  messages stay long enough to read.
- **Faster:** date and number formatters are built once (redraws about 3× cheaper), live prices start within a
  second of launch, and the market map stops scanning while MW is hidden.

## Not in this release (next in line)
Fund distributions counted as day losses in December (6.6.1), split detection, chart reference lines and an
extended-hours 1D chart, tray hide and window position fixes (desktop app 1.4.1, after a check on the PC).
