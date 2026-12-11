# MW 7.0.0: MW on your iPhone

MW becomes a real iPhone app and stays a web app. The phone gets its own shell with five tabs, prices that are fresh
the moment you open it, a fair share of the Finnhub key, and free Home Screen and Lock Screen widgets through
Scriptable. Beta (`/lab/`) first: it goes live only after the phone checklist passes on an iPhone. Desktop app
1.4.0 is unchanged.

Everything phone-only sits behind one switch, `html.phone` (CSS) and `PHONE` (JS). boot.js sets it before the first
paint on a touch-only screen (`(hover:none) and (pointer:coarse)`), never in the desktop app. iPhone-only text and
the iPhone widget tab also need `html.ios`. The few changes that reach the desktop are real bugs and are listed at
the end.

## Lane A: one phone switch and the iOS basics (J1-J5)
- **One switch, before the first paint** (`html.phone`, plus `ios`, `ios-app` or `ios-safari`), and the saved theme
  from the first frame, so a dark phone never flashes white.
- **iPhone Home Screen tags and icon:** full screen, a dark status bar, the title "MW Beta" under the icon, and an
  opaque 180 px icon with the beta's violet underline.
- **A phone app bar** under the status bar with 44 px buttons. Find takes the place of Refresh and the bell;
  Refresh now moves into the clock pill's pop-up.
- **Fields don't zoom the page** (16 px text) and bring up the right keyboard (numbers for prices, capitals for
  tickers).
- **iOS touch basics:** no stray text selection, no double-tap zoom, and no hover that sticks after a tap.

## Lane B: the phone shell (J6-J10)
- **Five tabs in a bottom bar:** Home, Portfolio, Watchlist, Markets and News (a left rail when the phone is
  sideways). Markets has its own switcher (Overview, Pulse, Radar, Game plan). Each page remembers where it was scrolled.
  The Watchlist tab shows the number of unseen alerts and News a dot for new lines.
- **Home is the day on one screen,** with a link to the full list wherever it shows only the top rows.
- **Alerts first on every page.** Sections that are off the page stop fetching.
- **Compact and Arrange headers** sit inside their cards (fixed everywhere, see Desktop).
- **A swipe never moves a section or a row** on the phone; rearranging uses the move buttons.

## Lane C: phone polish (J11-J13)
- **Settings as a phone sheet:** one row of tabs that swipes sideways, readable labels, and each Watchlist rule's
  explanation under it.
- **The chart and a fund's details open as sheets from the bottom.** Sideways, the chart fills the screen. Lifting
  the finger lets the crosshair go. The map's header clears the status bar.
- **Readable figures and thumb-sized targets:** a phone type scale, row actions on their own row, and tap areas that
  never overlap a neighbour's.

## Lane D: the iPhone's own life (J14-J18)
- **Fresh on return (J14).** One `phoneResume()` runs when MW comes back to the screen: fast prices from Alpaca first
  (when its keys are saved), then one Finnhub refresh. Until the new prices arrive, the figures are dimmed and a
  line says "Updating… prices are from 10:42"; then it shows what changed since you last looked. An alert MW only noticed on return beeps once, is marked "noticed on
  return" in Today's alerts, and doesn't pop up as if it were new. After 10 minutes away MW checks for an update and
  installs a waiting one then, not while you read. The first tap unlocks sound on iOS.
- **The phone never sends (J15).** No ntfy posts and no Healthchecks pings from the phone, so it doesn't buzz itself;
  the PC keeps sending. Settings → Notifications says what an iPhone can do: notifications need MW on the Home
  Screen and arrive only while it is open, the ring/silent switch silences the beep, and phone alerts and the
  outside check come from MW on the PC.
- **One Finnhub key, two MWs (J16).** While the market is open and Alpaca prices every symbol, the phone asks
  Finnhub for only the 10 symbols with the oldest Finnhub quote, so each still gets the consolidated close, high
  and low every few minutes. Without Alpaca it asks for your own tickers and the market funds, and for everything on
  the Markets page or every 4th refresh. On the phone, Twelve Data gets 35% of each daily share and 3 calls a minute.
  If two MWs reach Finnhub's limit anyway, both refresh 1.5× slower (up to 3×) and ease back over about 10 minutes.
  The clock pill's pop-up has a Finnhub row that says which of these is happening. See METHODS.md.
- **Install, storage and moving the setup (J17).**
  - In Safari, a one-line card: "Put MW Beta on your Home Screen", with How (three steps) and Not now.
  - The Settings subtitle says where things are saved: in this Home Screen app, in Safari on this iPhone, on this
    phone or on this PC.
  - The phone's wording says "this iPhone", "Match system" and "Tap".
  - A setup link opened on the iPhone (which opens Safari) offers "Copy the setup code" for Backup → Paste in the
    Home Screen app, or "Use it here in Safari".
  - Backup has a Paste button, and in the Home Screen app it starts with a warning that deleting the icon deletes
    everything saved in it.
  - Diagnostics starts with the device ("iPhone · Home Screen app · iOS 18.6") and has "Restart MW Beta".
  - A setup link no longer stores data keys inside the saved setup (see Desktop).
- **A `#t=SYM` link opens that ticker's chart (J18),** in any browser. The widgets use it.

## Lane E: iPhone widgets through Scriptable (J19-J20)
- **Settings → iPhone widget (J19),** shown only on an iPhone or iPad. It copies the widget script, makes a private
  setup code and opens Scriptable. It lists what the code holds (the Finnhub key, the tickers you watch and hold,
  your price alerts and red-day %, MW's address, the colour-blind setting) and what it never holds (share counts,
  costs, amounts, accounts, notes, the other keys, the ntfy topic, the Healthchecks address). An 8-character code
  ("Made from your setup now: code 3f9a1c07") tells you whether a widget has your latest setup.
- **`lab/widgets/mw-widget.js` v1 (J20):** one generic Scriptable script, with nothing personal in it. Small, medium
  and large Home Screen widgets and the three Lock Screen sizes. Each shows MW's colours, an arrow with every move,
  the alert line in MW's words ("4.9% → $121", "at $121", "red day") and an honest "as of" time that turns amber
  when prices are more than 20 minutes old in market hours. The Lock Screen never shows your alert prices.
  `labdev/promote.mjs` copies `lab/widgets/` as it is.

### Widget steps
The full step-by-step guide is `lab/widgets/README.md`.
1. Install **Scriptable** (free) from the App Store.
2. In MW, Settings → iPhone widget → **Copy the widget script**. In Scriptable tap **+**, paste, name it
   **MW Widget**.
3. Back in MW, **Copy my setup code**, then **Open Scriptable** and choose **Paste setup code**.
4. Add a Scriptable widget to the Home Screen or Lock Screen, choose **MW Widget** as its script and type a
   Parameter if you like.

### Parameter cheat sheet
```
<what> [| option=value] ...          | or ; separates the parts; case doesn't matter
what      (empty) or watch    your watchlist, in MW's order
          holdings            the stocks and ETFs you hold (tickers only)
          alerts              tickers with a price alert, nearest first
          market              SPY QQQ DIA IWM and your benchmark
          AAA BBB CCC         up to 12 tickers, spaces or commas
show=     pct (default) | chg | price      the main figure on each row
rows=     N                   fewer rows than the size's default
theme=    auto (default) | dark | light
title=    text                a heading on medium and large
tap=      mw (default) | none
```
Examples, with made-up tickers: `alerts | show=price`, `AAA, BBB | rows=2 | theme=dark`, `market | title=Market`.
Anything the widget doesn't understand is listed in its footer after a "?", never an error.

## Release (J21)
- Version 7.0.0 (`E.VERSION`, `version.json`, the service worker's cache name). What's new: "New in MW Beta 7.0: MW
  on your iPhone", folded on the phone.
- METHODS.md: "One key, several MWs" and "Widget data plan".
- Tests: `labdev/test/phone.test.mjs` and `labdev/test/widget.test.mjs` (Node), a desktop block for Lanes D and E
  and a phone section in `harness/browser.mjs` (Safari and the Home Screen app at 390×844, 360×740 and sideways),
  and `harness/phone-shots.mjs` for screenshots to look at by eye.
- At promote time (not in the beta): the root manifest's `short_name` becomes "MW" and the root iPhone icon is
  added.

## Desktop
Changes that reach the desktop on purpose. Each is a real bug fix, or has no effect without touch:
- **Compact and Arrange headers** no longer sit 10 px too high (J9).
- **Two checkbox alignment bugs** in Settings are fixed: a checkbox lines up with the first line of its label, and
  rule checkboxes keep their size (J11).
- **Digits line up** again (the `font` shorthand had dropped tabular digits); **a flat day's breadth bar is grey**,
  not all red; **long messages wrap** instead of running off a narrow window (J13).
- **After a Finnhub 429** the refresh also slows down (×1.5, easing back over about 10 minutes) instead of returning
  at full speed after the pause. A desktop alone on the key never gets a 429 (J16).
- **A setup link no longer stores data keys inside the saved setup,** and keys already stored there are removed at
  start-up (J17).
- **A `#t=AAA` link opens that ticker's chart** (J18).
- `-webkit-user-select` twins and `touch-action:manipulation` (no effect with a mouse); hover rules wrapped in
  `@media (hover:hover)` (always true on a desktop) (J5).

Not in 7.0 (owner decisions): alerts while MW is closed and the PC is off (Web Push from a revived GitHub checker or
Cloudflare), a native iPhone or Android app, and Alpaca prices or sparklines in the widget.
