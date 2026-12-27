# Beachouse buy app

Sells a single entry at the front desk to people without their phone: Buy now, name and email, photo, pay, "Welcome to Beachouse. You may enter." Separate from the face check-in app (`beachouse-checkin`), with its own server. **Not live. Not run against the real Mindbody or a real card yet.**

- `worker.js` the server (planned Cloudflare worker `beachouse-buy`). The top of the file lists its settings and addresses.
- `www/` the screens. `words.js` holds the terms and privacy wording, still to be filled in. The app doesn't sell until `ready` is true.
- `demo/` a pretend Mindbody and a pretend card reader. `node build-demo.mjs` puts everything into `demo/index.html`.
- `test/` `node --test test/server.test.mjs`, and `JSDOM_DIR=/folder/with/jsdom node --test test/screens.test.mjs`.

## Taking the card
`READER` picks one of two ways. Both are tested with pretend readers only.
- `mindbody` (default): the desk's own Mindbody reader. Only Mindbody's Point of Sale can start it, so reception rings up the single entry there. This server checks the person's profile every 5 seconds, for up to 5 minutes, and says welcome once the new entry appears. About 12 to 60 Mindbody requests a sale.
- `stripe`: a separate Stripe S700 or S710 that this server starts by itself (Stripe Terminal, server-driven). One payment for each order, used again after a decline.

## Still to do
1. In Mindbody: which details a new profile needs (`check` lists them).
2. The shape of the real waiver answer, and that Add Arrival uses up the single entry.
3. The real terms and privacy wording.
4. A D1 database `beachouse-buy` with `schema.sql`, the worker, and its keys.
5. A real test sale and refund on a test customer.

## Undo
Nothing is live.
