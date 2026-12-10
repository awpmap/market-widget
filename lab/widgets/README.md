# MW on your iPhone's Home Screen and Lock Screen

MW can't put widgets on an iPhone by itself: a web app isn't allowed to. A free app called **Scriptable** can, and `mw-widget.js` in this folder is the script it runs. The script is the same for everyone and holds nothing personal. Your Finnhub key and your tickers reach it through a private **setup code** that MW makes on your iPhone.

It takes about 5 minutes, once.

## What you need

- An iPhone with MW on its Home Screen (or MW open in Safari).
- Your free Finnhub key saved in MW (Settings → General). The widgets use the same key.

## Step 1: Install Scriptable

Open the App Store, search for **Scriptable** (by Simon B. Støvring) and install it. It's free and has no account to make.

## Step 2: Add the script

1. In MW, open **Settings → iPhone widget**. (This tab shows only on an iPhone or iPad.)
2. Tap **Copy the widget script**.
3. Open Scriptable and tap **+** at the top right.
4. Tap the empty page, then **Paste**.
5. Tap the title at the top and name it **MW Widget**. Tap **Done**.

## Step 3: Give it your setup code

1. Back in MW, on the same tab, tap **Copy my setup code**.
2. Tap **Open Scriptable**. It runs MW Widget and shows a small menu.
3. Choose **Paste setup code**.

It answers with something like "Setup saved: code 3f9a1c07, made Dec 10, 10:42 AM, 14 tickers". The same 8-character code shows in MW under "Made from your setup now", so you can tell whether the widget has your latest setup. After you change your watchlist or alerts in MW, copy the code and paste it again.

Scriptable keeps the code in the iPhone's keychain and clears it from the clipboard. Treat it like a password: it holds your Finnhub key.

**What the setup code holds:** your Finnhub key, the tickers you watch and hold, your price alerts and red-day %, MW's address, and the color-blind setting.

**What it never holds:** share counts, costs, amounts, accounts, notes, the Twelve Data or Alpaca keys, the ntfy topic, or the Healthchecks address. Moving-average alerts (like 200d) stay in MW, because they move every day.

## Step 4: Add a widget

**Home Screen:**

1. Touch and hold an empty spot on the Home Screen until the apps jiggle.
2. Tap **Edit** (or **+**) at the top left, find **Scriptable**, pick a size (small, medium or large) and tap **Add Widget**.
3. Tap the new widget (still jiggling) to edit it:
   - **Script:** MW Widget
   - **When Interacting:** Run Script (MW opens the ticker you tap anyway; see `tap=` below)
   - **Parameter:** what to show (see below). Leave it empty for your watchlist.
4. Tap outside the box, then **Done**.

**Lock Screen:**

1. Touch and hold the Lock Screen, tap **Customize**, then **Lock Screen**.
2. Tap the widget area, choose **Scriptable**, and pick a size: rectangular (3 tickers), circular (1 ticker) or the line above the clock.
3. Tap the new widget, choose **MW Widget**, and type a Parameter if you like.

You can add as many widgets as you want, each with its own Parameter. They share one store of prices, so two widgets that show the same ticker cost one call.

## The Parameter line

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

Examples (the tickers are made up):

| Parameter | What the widget shows |
|---|---|
| *(empty)* | your watchlist, in MW's order |
| `alerts \| show=price` | the tickers with a price alert, nearest first, with their prices |
| `AAA, BBB \| rows=2 \| theme=dark` | just AAA and BBB, on a dark background |
| `market \| title=Market` | the market funds and your benchmark, under the heading "Market" |
| `holdings \| show=chg` | what you hold, with each one's change in dollars per share |
| `CCC` | one ticker as a big card (small size) |

Anything the widget doesn't understand is listed at its bottom, after a "?", so a typo never blanks it.

## What the widgets show

| Size | Rows | Each row |
|---|---|---|
| Small | 3 | ticker and % (or the `show=` figure). With one ticker: a card with the price, the move, the alert line and "as of" |
| Medium | 4 | ticker, price, change % and the alert line. Each row opens its own chart |
| Large | 12 | as medium, with a heading and the market's state on top |
| Lock Screen rectangular | 3 | `AAA ▼3.6%` |
| Lock Screen inline | as many as fit in one line | `AAA ▼3.6% BBB ▲0.4%` |
| Lock Screen circular | 1 | `AAA` over `▼3.6` |

- **The alert line** speaks MW's words: "4.9% → $121" is how far the price must fall to reach your price alert, "at $121" (in red) means it is there, and "red day" means the day's fall has passed your red-day %. A row that is alerting is never left out, even when the list is longer than the widget.
- **"as of 10:42"** at the bottom is the time of the oldest price shown. While the market is open, prices more than 20 minutes old turn the time amber and dim the figures. Outside market hours it adds "Closed", "Pre-market" or "After hours".
- **Up and down** always carry an arrow (▲ ▼) as well as a color. On the Lock Screen iOS draws everything in one tint, so the arrows carry it there, and your alert prices never show.
- **Tapping** a row (medium and large), a one-ticker widget or a Lock Screen widget opens that ticker's chart in MW. iOS opens these links in **Safari**, not in the Home Screen app. If Safari's copy of MW isn't set up, it says so; set it up once (Settings → Backup → Paste), or use `tap=none`, and a tap then opens Scriptable.

## How often it updates

iOS decides when a widget refreshes, usually every 5 to 15 minutes, sometimes less often. The widget asks for every 5 minutes while the market is open, every 30 minutes before and after it, and not at all when the market is closed (its next run is 9:31 AM New York time on the next trading day).

The widgets use your free Finnhub key, which MW on your PC uses too. To leave room for it, all widgets together make at most 10 calls a minute and 8 a run, and reuse a price for 4 minutes while the market is open. After Finnhub says "too many calls" they wait 2 minutes.

## The menu inside Scriptable

Run **MW Widget** in Scriptable (tap it in the list) for its menu:

- **Paste setup code:** saves a new code from the clipboard and clears the clipboard.
- **Preview:** type a Parameter and see it small, medium or large.
- **Check data:** asks Finnhub for one price (SPY) and shows the answer, how long it took, the age of the stored prices and the calls in the last minute.
- **Remove everything:** deletes the setup code and the stored prices from this iPhone.

## If something is wrong

- **"Run MW Widget in Scriptable to paste your setup code":** step 3 isn't done yet, or the code was removed.
- **"Not saved: the setup code is cut short or damaged":** copy it again in MW and paste it straight away.
- **The time stays amber:** iOS hasn't refreshed the widget lately, or Finnhub didn't answer. Run Check data in the menu.
- **MW on your PC shows "Free data limit reached":** too many MWs share the key at once. The widgets already keep to 10 calls a minute; MW on the PC and on the phone slow down on their own for a few minutes.
