# Fair Poker

No-limit Texas hold'em for private tables of friends, where nobody (not the host, not the server, not the site's operator) can see a hidden card, choose the order of the deck, or change what happened. Every card is dealt by mental poker: the players shuffle the deck together, each with a zero-knowledge proof, and a card opens only when every player has supplied their share of its key.

Play at **https://poker.askim.app**: create a table, send the link, play in the browser. No accounts or installs.

## Contents

- [Guarantees](#guarantees)
- [Architecture](#architecture)
- [Cryptography](#cryptography)
- [Dealing a hand](#dealing-a-hand)
- [Records and the chain](#records-and-the-chain)
- [Time and timeouts](#time-and-timeouts)
- [Faults and settlement](#faults-and-settlement)
- [Running a table](#running-a-table)
- [Messages](#messages)
- [The relay](#the-relay)
- [Verifying a game](#verifying-a-game)
- [Releases and deployment](#releases-and-deployment)
- [Voice commands](#voice-commands)
- [Development](#development)

## Guarantees

The game is safe against any single cheating party, including the server, as long as at least one player at the table runs an honest client.

| Party | Cannot | Can |
|---|---|---|
| The relay (the server) | See any card; choose or change the deck; make, change or drop a move without being caught; show two players different histories without being caught; set time backwards; run its clock fast or hold back a move to time a player out ([below](#time-and-timeouts)) | Refuse service; delay a player's messages by up to a few seconds (indistinguishable from a slow network) |
| A cheating player | Bias the deck while one other player shuffles honestly; see another player's cards; get a false shuffle or a false card share accepted; time another player out; profit by stalling once cards are dealt | Leave mid-hand (and pay the penalty below) |
| Everyone | — | Collude outside the game (share cards by phone): no protocol prevents that |

Anything the relay does wrong that can be proven (a forged or altered move, a broken link, time going backwards, two versions of one record) stops the table at once, voids the hand in progress, and gives every player a downloadable proof. A relay whose time runs ahead of real time, or that holds back a move past its deadline, stops the table the same way in each browser that sees it against its own clock ([below](#time-and-timeouts)).

## Architecture

Two parts: a static web app that runs the whole game and all the cryptography in each player's browser, and a relay that only orders, timestamps and forwards messages. Each browser trusts only itself.

```
 Player browsers (one per player)                         Relay (Cloudflare Worker,
  game rules, mental poker, keys,   ◀── signed moves ──▶   one Durable Object per table)
  every check, the full history     ── relay-signed  ──    orders, timestamps, countersigns,
                                       records             stores; no game logic
```

| Package | What it is |
|---|---|
| `packages/core` | The game: betting engine, side pots, hand evaluator, the table protocol (a deterministic reducer over records), record chain and signatures, session verification. No DOM, no network. |
| `packages/shuffle-wasm` | The mental poker primitives: ziffle (Rust) compiled to WebAssembly, with a TypeScript API. |
| `packages/client` | The React app. Each table runs a `NetTable`, which connects to the relay, checks and applies every record, and does this player's cryptographic duties in a Web Worker. |
| `packages/relay` | The relay Worker. Its logic (`src/core.ts`) has no Cloudflare dependency and is tested in Node. |
| `packages/verify-cli` | Offline checks: an exported session, a halt proof, the test vectors, a deployed site. |
| `test-vectors` | Fixed-seed vectors for the shuffle primitives, checked identically in Node and every browser. |

## Cryptography

| Use | Primitive |
|---|---|
| A player's identity (seat key) | Ed25519 through Web Crypto, generated in the browser as non-extractable and kept in IndexedDB |
| The relay's countersignature | Ed25519, one key per table |
| Hashes | SHA-256 of RFC 8785 canonical JSON, base64url |
| Cards | ElGamal over secp256k1 (ziffle) |
| Shuffles | Bayer–Groth (2012) zero-knowledge shuffle proofs: the new deck is a permutation and re-encryption of the old one |
| Opening a card | Reveal tokens with DLEQ proofs that each token comes from its player's hand key |
| Owning a hand key | A proof of knowledge of its secret |

Every proof is bound to its table and hand (the context `fairpoker/v2/<table>/<hand>`), so it can't be replayed elsewhere. Every input must be the one canonical encoding of its value: the shuffle module re-encodes and compares, so no two byte strings can verify as the same deck, key, proof or token. Cards are indices 0–51 in the order 2♣ 2♦ 2♥ 2♠ 3♣ … A♠.

The primitives are [ziffle](https://crates.io/crates/ziffle) 0.1.0, the official crates.io release, unmodified. It is pinned to that exact version, and `Cargo.lock` records its checksum (`ba79285194a16b02512566a9a64d885567646045b144bb0efeef662001cd83a5`). Every party checks proofs with the same WebAssembly build of it: every browser, and `verify-cli` in Node.

## Dealing a hand

1. **Keys.** Each player dealt in sends a fresh hand key with its proof.
2. **Shuffle.** Starting left of the button, each player in turn shuffles and re-encrypts the deck and sends it with its shuffle proof. Every browser verifies every pass before the next. The deck is uniformly random if any one player shuffled honestly.

   **Built while the last result is shown.** Keys and passes for the next hand start as soon as a hand ends, for the players who would be dealt in next, with no deadline (nothing is owed yet). The result stays up 3 seconds (the earliest the next hand can be dealt is 3 s after the last one ends), then the felt plays its 2-second shuffle while the deck, already built, waits. One player deals it, with a single `DEAL`: the first in the next hand's order who is online (every browser works out the same one), once its screen has played the shuffle, and the hand is dealt from that deck at once. It's never that player's hand key again, which could be the very message it sent for the deck and so be ignored as a duplicate. It's sent again only if the table refused it as stamped a moment before the start time (the relay's clock can lag under load). If the hand isn't dealt 6 s after the start time (the dealer is gone, or its screen stuck), the next online player in order deals, then the next 3 s later, and so on. If anyone sits out, leaves, joins, rebuys or comes back first, the deck is thrown away and built again for the new players: each sends the same hand key again for the new deck, naming the new deck's start as its base, so it isn't two answers to one decision. Whatever isn't in at the start time (a player who dropped, or a slow phone) is owed after the deal, with the usual 30 s deadlines. A bad proof between hands sits that player out. Nothing about the deck depends on the hand before (which seat gets which card is decided only at the deal), so building it early gives nobody anything. Tables made before rules 6 deal as before: the first hand key at or after the start time opens the hand.
3. **Blinds and hole cards.** Once every pass is in, the blinds are posted. For each player's two hole cards, every *other* player sends a reveal token with its proof. The owner opens their cards privately with their own token, which they never send. No hole card ever appears in the shared state.
4. **Betting** works as in any no-limit hold'em game.
5. **The board.** For each street, every player still at the table sends their tokens for the next cards, and the cards open for everyone. A player who folds sends their tokens for every board card still to come at once (`FOLD_SHARES`), so they owe nothing more that hand and can close the app. This gives nothing away: a card still opens only when every player's token for it is in.
6. **Showdown.** In turn (the last to bet or raise first), each player still in shows, by sending their own tokens for their hole cards, or mucks. Each gets **Show** and **Muck** for 3 seconds, with a blue ring around their name for everyone to see; if they don't tap, the hand is shown. As each hand comes up (or is mucked), that player's name line says **Shows** (or **Mucks**) for a moment and their plate glows. Hiding it takes a tap on **Muck**, and mucking a hand that could still win or split a pot (a better hand shown by a short all-in decides only the pots that player is in) asks first. A hand that isn't shown can't win. The winner is declared only once every hand is shown or mucked, half a second after the last. In an all-in runout, every hand still in is turned face up before the rest of the board is dealt.
7. **Won without a showdown.** When everyone else folds, the winner may show their cards anyway (`SHOW_CARDS`, their own tokens with proofs, before the next hand starts). They're hidden unless the winner taps **Show cards** within 3 seconds. No chips move.

Hand keys are kept in the browser's localStorage for the last few hands, so a reload mid-hand can carry on. Closing the tab while still owing tokens asks first: leaving forfeits the hand. After folding, once the board tokens are sent, it doesn't ask.

A message this browser owes (its hand key, shuffle pass, tokens or muck) counts as sent only once it has gone out, and after a dropped connection it is sent again, exactly as signed, if the table is still waiting for it: a pass sent into a dying connection (a phone switching networks or apps) would otherwise never arrive, and the 30 s deadline would void the hand.

**Checkpoints.** After each hand, the browser saves the records it has checked and its state between hands in IndexedDB (`client/src/game/checkpointStore.ts`). A reload picks up from there and asks the relay only for newer records, instead of replaying the whole night (several seconds by hand 100 on a laptop; longer on a tablet). It's saved as a hand ends, before any key for the next hand's deck is in (that deck's verified state isn't saved). The checkpoint is only that browser's own view: the other players check everything themselves, and **Verify session** re-checks every record from scratch. It's refused (and the browser replays from the start) if its records don't hash-link, belong to another table, rules or app build, or if the relay's next record doesn't link onto it.

## Records and the chain

Players sign **envelopes**: `{ v, table, hand, base, seat key, type, body }` plus an Ed25519 signature over the canonical encoding of the rest. The relay gives each envelope the next sequence number and its own timestamp, links it to the previous record by hash, and countersigns it, producing a **record**. Records form one hash chain per table.

`base` names the record the envelope answers: for a move, the record that made it the player's turn; for keys and shares, the record that opened that phase. Every browser classifies every record the same way:

1. **Equivocation:** a second, different envelope from the same player for the same decision is a fault. An exact repeat is ignored.
2. **Stale or out of turn:** a move that doesn't answer the open decision, comes from someone else, or is illegal is ignored (kept in the log, never applied).
3. **Invalid proof:** a key, shuffle or token whose proof fails is a fault by its sender.
4. Otherwise the record is applied.

A browser halts the table if a record has a bad relay signature, doesn't link to the one before, has a timestamp earlier than the last or ahead of real time ([above](#time-and-timeouts)), carries an envelope whose player signature fails, or builds on a record it never received that the relay can't produce (or produces in a conflicting version). The halt proof is the relay-signed evidence. A halt voids the hand in progress and gives everyone their bets back. The halt banner's **Results so far** shows the results and payments up to the halt: what was played before it stands, so settle it.

When a hand ends, every browser computes the same **hand record**: its result, outcome, final stacks and the hash of the previous hand record. Players sign it as a receipt. Receipts never change a result.

## Time and timeouts

All deadlines are measured in the relay's time (record timestamps): no browser's clock decides a result, and the relay can't set time backwards.

- **Turn:** 15–60 s (chosen at creation). When a browser sees a deadline pass (plus 1 s), it asks the relay for a tick record. If the tick's time is past the deadline, the player checks if possible and otherwise folds. Three timeouts in a row sit the player out.
- **Cryptographic duties** (keys, shuffle passes, tokens): 30 s. Missing a key or a pass voids the hand; missing tokens after the deal forfeits it (below). A showdown without the player's tokens is a muck.
- No player can time out another: only relay time against the deadline does. The relay makes at most one tick every 2 s.
- **The relay is held to real time.** Every browser checks relay time against its own clock while it plays:
  - Each message a browser sends comes back stamped by the relay. Its send time and that stamp give an upper limit on the relay's clock, and the relay can't raise that limit: its own signed stamps set it.
  - A record stamped more than 5 s past that limit means the relay's clock ran ahead, for example a tick stamped early to time a player out. The table halts.
  - The table also halts if a browser sent its answer to a wait more than 5 s before the deadline, but the relay stamped the deadline as passed first: the relay held the answer back.
  - Slow delivery of records never trips either check: it only makes records look late, never early. A halt voids the hand in progress, so an early timeout never stands.
  - A clock running ahead is seen by every browser at the table. A held-back move is seen only by the browser that sent it, so that player's table stops and the others carry on without them.
  - These checks rest on each browser's own clock, so the halt proof shows the records but can't prove the clocks to someone else. Within the 5 s tolerance, the relay can still shift timing as a slow network would.

## Faults and settlement

A fault (an invalid proof, equivocation, or a missed cryptographic deadline) sits the faulting player out, and:

- **Before the hole cards are dealt:** the hand is **void**. Everyone's chips are restored.
- **After:** the hand is **forfeit**. A faulting player still in the hand pays a penalty of the most anyone still in has put in (at least the big blind, at most their stack at the start of the hand): what it would have cost to see the hand through. A faulting player who had already folded, for example one whose turn timed out after they dropped, loses only what they put in, like any fold. The penalties and folded players' chips are split among the players still in, whose own bets are returned. If nobody is still in, the hand is void.
  A folded player who stalls gains nothing, but the forfeit returns the bets of the players still in. So two players working together could use it to save one of them from losing an all-in, at the cost of the other's fold. Players working together can't be stopped in any online poker (they can also share their cards over the phone); the faulting player is named in the hand's record.
- **Leaving during a hand:** the player is folded, and their seat is freed when the hand ends. They cash out with what they have after the hand, penalty included.

## Running a table

- **Create** (lobby): name, seats (2–9), blinds, buy-in, turn timer, and between hands either *deal automatically* or *wait for everyone ready*. The table link is the only access control. **Invite** shows the link and a QR code.
- **Join:** open the link, enter a name, **Sit here**. The host presses **Start game**. A reload or reconnect returns your seat (it belongs to your browser's seat key). Each name belongs to one player for the whole game, even after they leave, since results and payments are by name.
- **Computer players:** choose up to five in the lobby (**Computer players**), or, as the host, **Add a computer player** from the table menu at any table (and **Remove** one: it leaves after the hand it's in). Each is a full player running in its own Web Worker in the host's browser (`client/src/game/computer.worker.ts`): the same table code as a person, its own seat key (kept in IndexedDB, so after a reload it takes its seat again) and hand keys (in the worker's memory), its own copy of the shuffle module and its own connection to the relay. It shuffles, sends tokens and signs receipts like anyone, and its proofs are checked like anyone's. The worker's memory is its own, so it never sees your keys or cards, and you see its cards only if it shows them (though its keys are in your browser, so someone determined could read them: a game against computers is for fun, and is archived under `bots/`). It decides from its own two cards, the board and the bets: its chance of winning, simulated against the hands still in (`computerBrain.ts`), against the price of calling, in one of three styles (tight, balanced, loose), with a little bluffing. Its seat shows **CPU**. The computers live as long as the host's page.
- **How is this fair?** (table menu; on a computer also at the table's bottom right until you've opened it): nine short animated chapters on how the players deal to each other with no dealer: everyone's keys and the locked deck, shuffling and repainting, tokens, hole cards, the board, what stays locked, the showdown, and checking the game. Each chapter plays its animation once (↺ to replay; it shows the end state with reduced motion), and the ones with maths behind them have it under **For the curious**.
- **Chips:** casino colours by value. Point at a stack (or tap it on a tablet) to see what a chip is worth and what the stack adds up to.
- **Shared screen and phones:** a laptop, a TV or a tablet that opens the link can **Show the table for phones**: it becomes the table everyone in the room looks at, with no seat and no controls, a **Scan to join** QR code while seats are open, and `/show` in its address so a reload keeps it (**Play here instead** in its menu undoes it). It holds no keys, so it can only ever show cards that are revealed to everyone. A phone (a touch screen whose short side is under 600px) is always a controller. **Cards**: a band with whose turn it is (gold, **Your turn**, when it's yours), the seconds left on a draining bar and the last move (between hands, the result); your two cards, large and fanned (face down unless you hold them, so whoever's beside you can't see them; **Tap to show cards** in the menu turns them over with a tap instead), your hand's name, then the pot and your stack (between hands: what you won or lost that hand, and tonight). The buttons are big and never three in a row: **Call** (or **Check**) across the width, **Fold** and **Raise** under it; **Raise** opens a sheet with the amount, the size shortcuts, a slider and **Raise to …**. Before your turn, the pre-select moves take the same shape. **Board** shows the board cards, the pot, and every seat as a list (stack, bet, dealer and blinds, their last move, the timer, cards shown), and is where you join: your name, then **Sit here**. Laptops and tablets play on the full table as before, so a table can mix all three: someone alone on a laptop, a couple sharing a screen with their phones, a room round a TV.
- **New device:** a player back on another device or browser (without their seat key) taps **Already playing on another device?**, then their own name. The host is asked, and only the host can **Allow** it, since anyone with the link could tap a name. The seat, its chips and its buy-ins then belong to the new device's key, and the old key is no longer seated. A seat in the hand in progress moves only after that hand, because the old device holds that hand's keys. The host's own seat can't move.
- **Ready check** (if chosen): after each hand, every player who'd be dealt in presses **I'm ready**; pressing it again (**Ready ✓**) takes it back, until the hand is dealt. Once two are ready, the host can **deal without** the rest (beside the buttons, or **Deal now** in the table menu); they're sat out until they sit back in. Between hands, a badge on each player's avatar shows who is ready (✓) and who isn't yet (…). **Auto ready** (beside the button, and in the table menu) says ready by itself after every hand, once that player's screen has shown the result for at least 3 seconds; it's kept per table in that browser, and can be turned off at any time.
- **During the game:** sit out and back in, rebuy up to the buy-in when below it, or leave (at the end of the hand). What each other player does (bets, raises, calls, checks, folds, all-in) pops up at their seat for a moment, with the amount. Bets are tossed from the player straight out onto their bet (yours straight up); when a round ends, each bet slides into the middle as the same chips, and the pot keeps them as they were bet.
- **Blinds** (host): **Change blinds** in the table menu sets new blinds (with a **×2** shortcut) as the night goes on. They apply from the next hand dealt; a hand in progress keeps its own. Until then the host can change them again, or **Keep** the current ones. The menu's table line shows what's coming (*Blinds 10¢/25¢ → 20¢/50¢ next hand*).
- **Practice first**: chosen in the lobby (**Practice first: Yes, start with practice**), so one link both teaches new players and plays the game. Practice hands play exactly like real ones but aren't counted or archived. When everyone's ready, the host picks **Start game** in the table menu (asked first: there's no going back): the same players stay seated, everyone goes back to the buy-in, results and the hand history count from the next hand, and the game is archived. Picked mid-hand, it starts once that hand is played out. Everyone is told and, until then, sees a **Practice** label, and at a practice table a short tour (nine cards: practice, your cards, your turn, bet sizes, voice, the showdown, fair dealing, settings, between hands) shows the first time; **Skip** or **Done** puts it away on that device, and **Show tutorial** in the menu brings it back.
- **Everyone is told** when someone joins, rebuys, will leave after the hand, leaves (and with how much), moves to a new device, or the blinds change (when they're set, and again when they apply): a notice for a few seconds (once that screen has shown everything before it, so it never gives away a hand's result while the cards are still being dealt; notices close together are shown together), and a line between hands in the hand history. Every browser works these out from the same records (`core/src/notices.ts`). The history also keeps the hands that finished while the page was closed, and rebuilds itself after a reload.
- **End game** (host): a hand in progress is played out, then no more are dealt. Every player sees the results (bought in, ended with, net), the fewest payments that settle everyone up, and their own browser's verification of the whole game.
- **Continue elsewhere:** **Export session** saves the full history. **Resume from a session file** starts a new table from its last hand record: players who sit down with the same browser get their stacks back. Those stacks count as their buy-in at the new table, so its results cover only what's played there. Settle the first table's results (at its end, or **Results so far** at a halt) as well.
- **Versions:** each table records the rules it's played under (`RULES_VERSION` in `core/src/protocol.ts`, raised whenever what a record means for the chips changes). A page with other rules won't play at that table: an older page is told to reload, and a table made by an older version can be watched but not played.

## Messages

| Type | From | Body |
|---|---|---|
| `CREATE` | host | name, config, relay key, `cards: 'mental'` (required), optional resume record, ready check |
| `JOIN` | anyone | name, seat |
| `START` | host | — |
| `HAND_KEY` | each player dealt in | public key, ownership proof (between hands: for the next hand's deck) |
| `SHUFFLE` | each player in turn | re-encrypted deck, Bayer–Groth proof (between hands: for the next hand's deck) |
| `DEAL` | a player dealt in | — (deal the next hand from the deck built for it, at or after its start time) |
| `PRACTICE` | host | rules 7: `on: false` once, at a table made as practice (`CREATE`'s `practice`): the real game starts (after the hand in progress); stacks back to the buy-in, the ledger anew. Older tables: a switch, on or off (the relay doesn't archive a practice game) |
| `SHARE` | players owing tokens | positions, tokens, DLEQ proofs |
| `MUCK` | player at showdown | — |
| `FOLD_SHARES` | player who has folded | tokens and DLEQ proofs for every board card still to come |
| `SHOW_CARDS` | winner of a hand everyone else folded to | their own tokens and DLEQ proofs for their hole cards |
| `ACT` | player to act | fold, check, call, bet, raise or all-in, with amount |
| `SIT_OUT`, `BACK`, `REBUY`, `LEAVE` | seated player | — |
| `READY` | seated player | the hand number it's ready for |
| `UNREADY` | seated player | the hand number it's no longer ready for |
| `DEAL_NOW` | host | — |
| `SET_BLINDS` | host | small blind, big blind (from the next hand; the current ones call a change off) |
| `END` | host | — |
| `MOVE_SEAT` | not seated | the seat that is theirs, on this new device |
| `ANSWER_MOVE` | host | the asking key, allow or refuse |
| `SIGN_HAND` | player in the hand | hand number, hand record hash |

## The relay

`GET /tables/:id/ws` opens a WebSocket into the table's Durable Object:

| Direction | Frame | Purpose |
|---|---|---|
| browser → relay | `hello { pub, since, pages }` | identify, and receive every record after `since` (in pages of about 1 MiB if `pages`, each `backlog` saying whether `more` follow) |
| browser → relay | `env { env }` | submit an envelope |
| browser → relay | `tick` | ask for a tick record |
| browser → relay | `get { hash }` | fetch a record by hash (fork checks) |
| relay → browser | `welcome`, `backlog`, `rec`, `got`, `reject`, `presence` | relay key and time, catch-up, new records, answers, who's online |

The relay checks only structure: valid JSON under 64 KB, the player's signature, the table and hand, and that `base` names one of the table's records. It never judges game rules (that would let it censor), and every accepted envelope becomes the next record. It accepts at most 20 envelopes a second per connection, stores each table's records until the table has been idle for 30 days, and accepts connections only from the site's origin (and localhost). Records live in the Durable Object's storage, each with its hash; in memory the relay keeps only the hashes and the last record, so a long night doesn't grow it, and catching up is read from storage a page at a time.

**Archive.** With an R2 bucket bound (`ARCHIVE`; `wrangler r2 bucket create fairpoker-prod`; `fairpoker-archive`, the bucket before 1.2.0, is kept for soft-deleted sessions), every table is kept as `sessions/<date>/<table name>.json` (`-2`, `-3`… for another table of that name that day), the same file as **Export session**. A table that has had a computer player is kept under `bots/` instead (if one joins a table already archived under `sessions/`, its files move there). While it plays, new records go in small part files beside it each minute; once it has been quiet for 10 minutes (and before an idle table is forgotten), the whole file is built from storage and the parts are removed. Nobody reads it back: it's the owner's copy in the Cloudflare dashboard. A practice game isn't archived; once the host starts the real game, the whole session is (practice hands included, so the file still verifies from its first record; results count from the real game). So a stranger can't run up the bill, a table archives at most 64 MiB (a real night of about 100 hands is 7 MB): past that the file keeps the session's beginning, still verifiable, and its `limited` metadata says how much. And each visitor (by IP) can create only 5 tables a minute (`TABLE_LIMIT`; not on this machine, so local tests aren't limited). `GET /stt-token` hands out single-use voice transcription tokens ([below](#voice-commands)).

## Verifying a game

- **In the app:** **Verify session** (table menu) and the end-of-game results re-check the whole history in this browser:
  - every relay signature, chain link and player signature;
  - every key, shuffle and token proof, counted per hand;
  - every pot, recomputed from the moves;
  - every receipt;
  - that the chips add up: everything bought in is cashed out, in front of a player, or in the pot, and the ledger agrees with the table. If not, the game doesn't verify, and the results aren't shown as checked.

  The **game fingerprint** is the hash of the last record, and every honest screen shows the same one. Two sections, closed to begin with, show what was checked (counted, hand by hand) and the keys and the maths: the relay's and every player's public keys, each hand's public keys (the secret keys never leave each player's device), and how cards are locked, shuffled and opened.
- **Offline:** `verify-cli session.json` does the same checks on an exported session, with the shuffle module in Node, then recomputes the results (bought in, ended with, net) and who pays whom from the records alone. The game fails if the chips don't add up. If the records end mid-hand, that hand's bets count as returned, as if void. A session that proves the relay broke the rules fails, but still prints the results up to the halt. A game played under other rules is refused: check it with verify-cli from the release it was played on. `verify-cli proof.json` checks a halt proof. `verify-cli vectors` checks this machine's shuffle build against the test vectors.
- **Test vectors** (`test-vectors/shuffle-v1.json`): from fixed seeds (`SHA-256("fairpoker/test-vectors/v1/" + label)`), three players' keys, three shuffle passes, every reveal token for all 52 positions and the cards they open, plus 17 bad cases that must each be rejected for a stated reason. Node and each browser's crypto worker (Chrome, Firefox and Safari's engine are tested) must reproduce every byte.

## Releases and deployment

- **Release build:** `node scripts/release.mjs --relay wss://<relay> [--release-url URL] [--wasm] [--out DIR]` builds the site with the commit and relay baked in, and writes `manifest.json`: the SHA-256 of every file. The **release hash** is the SHA-256 of the manifest. `--wasm` first rebuilds the shuffle module from Rust and fails if it differs from the committed one. A build with uncommitted changes is marked `-dirty`.
- **Content Security Policy** (a meta tag; GitHub Pages sends no headers):

  ```
  default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self';
  img-src 'self' data:; connect-src 'self' <relay> wss://api.elevenlabs.io; manifest-src 'self';
  base-uri 'none'; form-action 'none'
  ```

  Scripts, styles, workers and WebAssembly load only from the site itself. Connections go only to the site, the relay and the transcription service.
- **Build badge:** the lobby and table menu show the version (e.g. *Fair Poker 1.1.0*, from the repository's `package.json`), the commit, the release hash, and when the site was deployed (the server's `Last-Modified` for `manifest.json`, read at run time so the build stays reproducible). The page reports these about itself, so the badge is informational. The real check is below.
- **Checking a deployment:** `verify-cli check-deploy <site> --manifest <manifest.json or URL>` downloads every file the site serves and compares each with the release manifest. It also flags anything the page loads that the manifest doesn't list.
- **Hosting:** the site is served by GitHub Pages at `https://sunho207.github.io/fair-poker/`. `https://poker.askim.app` is a Vercel project (`deploy/vercel`) that passes every request on to it, so each release appears at both. It drops cookies on the way: the other askim.app sites share a sign-in cookie, which GitHub must not receive. (The address before 1.2.3, `https://poker.myboredgames.com`, is retired and redirects there.) Redeploy that project only when its `vercel.json` changes: `vercel deploy --prod` in that folder. A browser keeps its seats and settings per address, so a game should be finished at the address it was started on. The relay is a Cloudflare Worker (`wrangler deploy` in `packages/relay`; allowed origins in `wrangler.toml`).
- **Releasing** (`.github/workflows/release.yml`): bump the version in a PR, then push an annotated tag on main (`git tag -a v1.2.3 -m "Fair Poker 1.2.3" -m "- what changed"`). The workflow checks that the tag matches every `package.json` and that CI passed on that commit, builds the release, and waits for the owner's approval (the `production` environment, which only `v*` tags may deploy to). Then it deploys the relay, publishes the site to `gh-pages`, runs `check-deploy` until both addresses serve exactly that release, and creates a GitHub release with the notes, the release hash and `manifest.json`.

## Voice commands

Turn on the 🎤 beside the bet amount, or hold **Space** on your turn (push-to-talk). Say "fold", "check", "call", "all in", or "raise"/"bet" with an amount ("raise two dollars", "raise three big blinds", "raise pot"). A recognised command waits for the confirm delay set in the menu (0–3 s, or until you say "OK"), so you can cancel it.

The browser asks for the microphone only when you turn the mic on or hold Space. Speech is transcribed by ElevenLabs: the relay holds the API key as a secret and hands out single-use tokens to the site's origin, at most 6 a minute per visitor. Without a token, the browser's own speech recognition is used.

Keyboard: **F** fold, **C** check/call, **R** bet/raise, **↑/↓** size, **Enter** confirm, **H** history, **S** sit out / back in, **M** mic. While waiting for your turn, **F**, **C** and **A** pre-select fold, check/call and call any. A pre-selected **Call** is for the bet shown when you chose it: if someone raises first, it's cleared and you decide again.

## Development

```sh
npm install
npm run dev        # relay (wrangler, 127.0.0.1:8787) and the app at https://localhost:5199,
                   # also on your network (self-signed certificate: accept the warning once).
                   # Local games are archived to the fairpoker-development R2 bucket, never the real
                   # archive (needs `npx wrangler login` once)
npm run dev:local -w @fairpoker/relay   # the relay with a local archive instead, no login (the browser tests use it)
npm test           # unit and property tests: core, relay, client, shuffle (Node), verify-cli
npm run test:rust -w @fairpoker/shuffle-wasm   # the Rust side: a full 6-player hand, all 52 cards, every byte of keys, passes and tokens tampered with and rejected
npm run e2e        # real browsers against the local relay (`npx playwright install` once)
npm run sim        # 100k random engine hands: chip conservation and determinism
npm run typecheck
```

The local relay sends catch-up in small pages (20 KB) and builds the archive file after 20 quiet seconds (in the development bucket, or a local one with `dev:local`), so `npm run e2e` exercises both; deployed, it's 1 MiB and 10 minutes.

For voice in development, put `ELEVENLABS_API_KEY` in `packages/client/.env.local` (never committed). The dev server exchanges it for single-use tokens at `/api/stt-token`.

The shuffle module's build (`packages/shuffle-wasm/pkg`) is committed, so Rust is needed only to rebuild it: `npm run build -w @fairpoker/shuffle-wasm` (toolchain in `rust-toolchain.toml`, plus `cargo install wasm-bindgen-cli --version 0.2.130`). The build remaps source paths, so the binary carries no machine-specific paths. The committed build is made on x86_64 Linux (CI's `wasm.yml` checks it byte for byte): Cargo mixes the build machine's platform into crate hashes, so a build on a Mac has the same code laid out differently. To update `pkg` after changing the Rust, take the `wasm-build` file from the failed check's run. `npm run vectors -w @fairpoker/shuffle-wasm` regenerates the test vectors; doing so makes builds before and after incompatible.

`/crypto-check.html` on the dev server checks the test vectors in the browser's crypto worker, and `/bench.html` times the full shuffle flow on any device.

### Continuous integration

GitHub Actions (`.github/workflows`) runs on every pull request; nothing in CI deploys.

- **CI** (`ci.yml`): typecheck and unit tests, and alongside them every browser test (the crypto worker in Chrome, Firefox and WebKit, and the games against the local relay), in four groups of about the same length on separate machines (a new test file must be added to a group in `ci.yml`; CI checks). It can also be run by hand from the Actions tab.
- **Shuffle WASM** (`wasm.yml`): when `packages/shuffle-wasm` changes, the Rust tests, then a rebuild on x86_64 Linux that must match the committed `pkg` byte for byte.
