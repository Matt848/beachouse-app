# Beachouse buy app

Sells a single entry at the front desk to people without their phone: Buy now, name and email, photo, pay, "Welcome to Beachouse. You may enter." Separate from the face check-in app (`beachouse-checkin`), with its own server. **The server is on Cloudflare (`beachouse-buy`) with no keys, so it can't sell yet. Not run against the real Mindbody or a real card yet.**

- `worker.js` the server (planned Cloudflare worker `beachouse-buy`). The top of the file lists its settings and addresses.
- `www/` the screens. `words.js` holds the terms and privacy policy, copied from beachousebondi.com on 28 Dec 2026.
- `demo/` a pretend Mindbody and a pretend card reader. `node build-demo.mjs` puts everything into `demo/index.html`.
- `test/` `node --test test/server.test.mjs`, and `JSDOM_DIR=/folder/with/jsdom node --test test/screens.test.mjs`.

## Taking the card
`READER` picks one of three ways. All are tested with pretend ones only.
- `square`: Square's free Point of Sale app takes the tap, on an iPhone XS or newer by itself, or on an iPad in a Square Stand. This app opens it with a link (Square's Point of Sale API, version 1.3), and Square comes back to `BUY_URL` with its answer. The server never trusts that answer alone: it reads the payment from Square, checks amount, place, time and that no other order used it, then records the sale in Mindbody. Square can't cancel a link once it's open, so a second one is only given after Square says the first was cancelled, and unfinished orders are watched for an hour.
  Run it in Safari, not from the Home Screen: Square comes back to Safari. It needs the ordinary "Square Point of Sale" app, signed in to the same account. Guided Access can't be used, because it blocks moving between two apps. Square has no test mode for this, so the first real test is a real sale and refund.
- `mindbody` (in use since 28 Dec 2026): the desk's own Mindbody reader. Only Mindbody's Point of Sale can start it, so reception rings up the single entry there. This server checks the person's profile every 5 seconds, for up to 5 minutes, and says welcome once the new entry appears. About 12 to 60 Mindbody requests a sale.
- `stripe`: a separate Stripe S700 or S710 that this server starts by itself (Stripe Terminal, server-driven). One payment for each order, used again after a decline.

## Still to do
1. In Mindbody: which details a new profile needs (`check` lists them).
2. The shape of the real waiver answer, and that Add Arrival uses up the single entry.
3. The worker in Cloudflare: paste `dist/worker.js` (made by `node build-worker.mjs`) into its editor.
4. A Square account that can take cards: its location ID, an application ID with `BUY_URL` as its web callback, and a token that only reads payments, orders and locations. A Mindbody payment method for these sales.
5. A D1 database `beachouse-buy` with `schema.sql`, the worker, and its keys.
6. A real test sale and refund on a test customer.

## Undo
Nothing is live.
