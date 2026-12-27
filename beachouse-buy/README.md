# Beachouse buy app

Sells a single entry at the front desk to people without their phone: Buy now, name and email, photo, pay, "Welcome to Beachouse. You may enter." Separate from the face check-in app (`beachouse-checkin`), with its own server. **Not live. Not run against the real Mindbody or a real card yet.**

- `worker.js` the server (planned Cloudflare worker `beachouse-buy`). The top of the file lists its settings and addresses.
- `www/` the screens. `words.js` holds the terms and privacy wording, still to be filled in. The app doesn't sell until `ready` is true.
- `demo/` a pretend Mindbody and a pretend card reader. `node build-demo.mjs` puts everything into `demo/index.html`.
- `test/` `node --test test/server.test.mjs`, and `JSDOM_DIR=/folder/with/jsdom node --test test/screens.test.mjs`.

## Still to do
1. The card. `PAY` in `worker.js` has no real reader yet. Tap to Pay on iPhone needs a native app and Apple's Tap to Pay entitlement (organization account, asked for by the Account Holder), and TestFlight and the App Store both need the distribution kind. A Stripe S700 or S710 reader beside an iPad works from this web app with no native code.
2. In Mindbody: the payment type that desk card sales are recorded under, and which details a new profile needs.
3. The shape of the real waiver answer, and that Add Arrival uses up the single entry.
4. The real terms and privacy wording.
5. A real test sale and refund on a test customer.

## Undo
Nothing is live.
