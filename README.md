# TapLine

Tap the live odds line. One-tap trading on Gemini prediction markets for live games.

Built for the University Blockchain Conference 2026 hackathon.

## What it does

Trading a live game on a prediction market means finding the contract, typing a price and a size, and repeating that every time the game swings. TapLine replaces it with one screen:

- A game's live odds run across a grid as a line, streamed from Gemini in real time.
- Each box is a price level and a deadline. Tap a box above the line if you think the odds will rise to it in time, or below if you think they'll fall.
- A hit sells automatically at the box and pays the move. A miss exits at the market price when the deadline passes, so a miss is not a total loss.

Every tap is built from ordinary Gemini orders, so all volume lands on Gemini's own markets.

## How a tap becomes orders

Gemini contracts settle at the end of the game, not in 30 seconds, so a box is a bracket of orders (see `src/server/engine.ts`):

| You tap | Orders |
|---|---|
| A box above the line | Buy YES now, sell at the box's near edge. Hit when the YES bid reaches it |
| A box below the line | Buy NO now, sell where YES falls to the box's near edge. Hit when the YES ask falls to it |
| The deadline passes | Sell at the market |

The amount you pick ($1, $5, $10, $25 or a custom amount) can mean one of two things, switched with the Win / Size / 1.0x toggle:

- **Win** (default): the amount is what a hit pays. The move from entry to a square is only a few cents per contract, so the order is sized to pay it: contracts = amount / (target price - entry price). Each empty square shows what that position costs. A square one cent away needs a large position; a far square needs a small one.
- **Size**: the amount is what you put in: contracts = amount / entry price. Each empty square shows what it would win.
- **1.0x** (multiplier): sized like Size, but each empty square shows what a hit multiplies your amount by (for example 1.04x). This is the original format.

**Max per square** (default $250) is your own cap on what one square may cost. A square that would cost more is dimmed and can't be tapped, so a small win never ties up a large amount by accident. A miss exits at the market price, so the loss depends on how far the price moved against you.

The chart draws the bid/ask band, not just the middle line, because hits are judged on the band's edges: when the spread is wide, the middle line can cross a box that nobody would actually buy from you at. A miss says how close it got ("Missed by 2¢").

## Run it

```bash
npm install
```

```bash
npm start
```

Open http://localhost:8787. No API key is needed: market data is public and orders are paper-filled.

To place real orders, see [Real orders](#real-orders).

### Hosted version (no server)

`public/` also runs on its own as a static site, which is how it's hosted on Vercel (`vercel.json`). With no TapLine server to talk to, the page connects to Gemini's public market data directly from the browser and runs the paper engine itself (`public/local.js`), keeping the paper account in that browser's storage. Real orders need the server, because an API secret can't live in a browser.

```bash
npm test
```

## Screens

- **Lobby**: the start screen. Pick a live game and press Join. Cards are tagged LIVE, CLOSING (priced but all but decided) or NO PRICE (can't be joined).
- **Game**: the grid. "Change" in the header goes back to the lobby; open positions keep running.
- **Summary**: balance, net profit, hit rate, won on hits, lost on misses, best streak, badges and recent results, from your most recent 200 squares.
- **Leaderboard**: everyone in the same game right now, ranked by profit or by hit rate (at least 5 squares). Scores travel over the game's chat room, so there is no database. Each one is reported by that player's own browser, so it is a friendly board and not proof of anything. Only paper results are shared, and "Show me here" turns yours off.
- **Chat**: a live chat room for each game, opened from the Chat button. It runs on Supabase Realtime broadcast (`public/chat.js`) with no database: messages go browser to browser, and someone already in the room sends recent messages to a newcomer. It shows how many people are in the room, can post your hits automatically ("Post my hits here"), and shows other people's hits as a small toast while the chat is closed. Names are random (e.g. QuickOtter55) and can be changed. Messages are plain text, at most 200 characters, one per 1.2 s. Only the publishable browser key is in the code.
  - **Rules** (`public/moderate.js`): links, emails, phone numbers and slurs are refused, swearing is starred out, and each person is limited to 5 messages per 10 seconds. With no chat server, every browser checks what it sends and again what it receives, so a modified page can't get around them for anyone else. Click a name to hide that person. There is no way to report or ban someone.

## Status

| Piece | State |
|---|---|
| Live games, markets and contracts from Gemini | Working, live production data |
| Real-time prices over Gemini's WebSocket | Working |
| Grid, tap to trade, positions, timeouts | Working, checked in a browser at desktop and phone sizes |
| Tile animations, win and miss effects, sounds, vibration | Working. Sounds are synthesized in the browser and can be muted. Vibration works on Android; iPhones don't support it in the browser |
| Live moves from the rest of the game | Working: every 1¢ move in the game's main markets shows as a pill you can tap to jump to |
| Tap engine (entry, target, deadline, limits) | Working, covered by `npm test` |
| Leaderboard and chat rules | Working, covered by `npm test` |
| Order fills | Paper by default: filled at the live best bid/ask, starting balance $10,000 |
| Real Gemini orders | Built, off by default. Tested against a stand-in for Gemini's API, **not yet against Gemini itself** |
| Sign in with Gemini (OAuth) | Built, tested the same way. Needs an OAuth app registered with Gemini |

Paper fills ignore order-book depth and fees, so real results will be somewhat worse than paper results.

## Real orders

Off unless you turn them on. Copy `.env.example` to `.env`, fill it in, then:

```bash
npm run start:env
```

| `TAPLINE_ORDERS` | What happens |
|---|---|
| `paper` (default) | Pretend money. Keys in the environment are ignored |
| `sandbox` | Real orders on Gemini's sandbox, with test funds. Start here |
| `live` | Real money. Also needs `TAPLINE_LIVE_CONFIRMATION=I_ACCEPT_REAL_LOSSES` |

There are two ways to connect an account:

- **Your own API key** (Trader role). There is no sign-in, so the server only listens on this computer.
- **An OAuth app**, so each visitor signs in to their own Gemini account. Anyone not signed in stays on paper. Tokens are kept in the server's memory only.

You have to accept Gemini's Prediction Markets terms on Gemini yourself. TapLine checks, and won't trade until you have.

How orders behave (`src/server/broker.ts`):

- Every order is an immediate-or-cancel limit at the price you saw. Nothing is left resting on Gemini, so nothing can fill after TapLine stops.
- **That also means TapLine has to be running to sell.** If the server stops, open squares stay open on Gemini. They are saved in `.data/` and picked up at the next start (or the next sign-in from the same browser), and you can always close them on Gemini.
- An order is sent once. If the reply is lost, TapLine looks for the order in your history instead of sending it again. If it can't tell whether a buy went through, it stops taking taps and says so.
- Part fills are handled: the rest of the position stays open until it is sold.

Real accounts have tighter limits: $25 per tap, $100 per square, $250 in open squares (`LIVE_LIMITS`). Profit shown per square leaves out Gemini's fees; the balance comes from Gemini and includes them.

## Safety limits

Enforced for every tap (`DEFAULT_LIMITS` in `engine.ts`, mirrored in `public/local.js`): the amount is $0.50 to $500, one square can cost at most your max per square and never more than $2,500, at most $5,000 can sit in open positions, a position can't cost more than the balance, and the price is always taken from the engine's own quote, never from what the page drew. The paper account starts at $10,000.

## Look

The palette and type follow Gemini (near-black, the orange of their Developer Platform mark, their green and red). Type is Barlow, a sign-lettering grotesque, and the line takes each team's colour the way Gemini's charts do. TapLine uses its own name and mark, not Gemini's logo.

Ambient motion (drifting motes, the light running along the line, the sweep across upcoming columns) is decoration. Everything that carries information is real data: the line and band are Gemini's bid and ask, the green/red bar by the line is the size resting at the best bid and ask, sparks on the band's edges fire when those orders change, and the pills are real price moves elsewhere in the game. When the market gaps or goes one-sided the grid says so and offers no squares.

## Layout

- `src/server/gemini.ts`: game discovery (REST) and the live quote feed (WebSocket)
- `src/server/engine.ts`: the tap engine and paper broker
- `src/server/broker.ts`: real orders on Gemini
- `src/server/oauth.ts`: sign in with Gemini
- `src/server/accounts.ts`: which account a browser trades with, and saving real positions
- `src/server/config.ts`: settings from the environment, and the checks on them
- `src/server/app.ts`: HTTP API and the per-browser event stream; `index.ts` starts it
- `public/`: the grid UI (plain JavaScript on a canvas, no build step)
- `public/local.js`: the browser-only backend used when there is no server
- `public/scores.js`, `public/moderate.js`: leaderboard maths and chat rules
- `test/`: tests, with `fake-gemini.ts` standing in for Gemini's private API

## Demo video

`demo/` holds what built the one-minute demo: `record.cjs` captures real footage of the app on a live game (it taps real squares and logs the real outcomes; nothing is simulated), `cards.cjs` renders the title cards and captions, `sfx.py` recreates the app's sound cues at the real event times (screen capture has no audio), and `build.sh` cuts it together with the voiceover. The voiceover was generated with Higgsfield.
