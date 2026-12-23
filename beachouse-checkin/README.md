# Beachouse Check-in (front-desk iPad)

A member taps the iPad and looks at it. No phone needed. The iPad compares their face with the Mindbody photos of
members who agreed, then says if they can come in.

| What Mindbody says | Screen | Sound |
|---|---|---|
| Gym plan running | Welcome, Ana. Has a membership | Ding |
| Membership paused | Ana, your membership is suspended | Buzz |
| Had a gym plan, it's over | Ana does not have a membership | Buzz |
| Never had a gym plan (or 38° only) | Ana is not currently a member | Buzz |
| Owes money, or the weekly payment failed | Ana, your account needs attention | Buzz |
| Plan starts later | Ana, your membership starts on (date) | Buzz |
| Face not matched, two look-alikes, not set up | We couldn't match your face | None |
| No internet, or Mindbody is down | Please check in at reception | None |

An unmatched face is never called "not a member": it may be a member who hasn't agreed to face check-in.
It only shows an answer. It does not record the visit in Mindbody and does not open a door.

## Files
- `www/index.html` the screens, `www/app.js` camera, sounds and buttons, `www/core.js` matching rules, wording and demo people.
- `checkin-worker.js` the server (Cloudflare Worker `beachouse-checkin`). "THE ANSWER" near the top decides who is active.
- `test/` run `npm test`. Uses made-up people and a pretend Mindbody.

**To change...** the wording: `verdict()` in `core.js`. How strict matching is: `MATCH` in `core.js`. Which plans count for the gym: `GYM` and `NOT_GYM` in `checkin-worker.js`.

## Privacy
- Opt in only, on its own screen, separate from the membership terms. 18 and over. Reception is always the other way in.
- The camera is off until someone taps, and only the nearest face is read.
- No pictures or face numbers are saved. Numbers made from Mindbody photos sit in the iPad's working memory while the app is open and are redone daily. Numbers from the camera are dropped after each check.
- The server stores a member number, the date they agreed and which wording they saw. Opting out works straight away.
- Under the Australian Privacy Act this still counts as collecting sensitive information, even for a moment, so the opt-in, the notice and the privacy policy matter.
- If you change the "I agree" words, change `CONSENT_VERSION` in the worker too.

## Staff
- Hold the BEACHOUSE logo for 2 seconds and enter the PIN. The menu closes itself after 2 minutes.
- **Set up a member:** find them, hand them the iPad to read and agree, then they look at the camera once to test it against their Mindbody photo.
- **Members:** see who agreed, whose photo needs replacing, and remove anyone who asks.

## iPad setup
1. Install from TestFlight or the App Store and allow the camera.
2. Setup screen: the server is filled in. Type the kiosk key and choose a staff PIN.
3. Settings > Accessibility > Guided Access keeps the iPad in this app. Turn the volume up.

**Demo mode:** kiosk key `app-review-demo`. Six made-up members, one for each answer, no server and no Mindbody. Apple's reviewers use it, and it lets staff try every answer with their own face.

## Server settings (Cloudflare > Workers > beachouse-checkin)
Secrets `MB_API_KEY`, `MB_STAFF_USERNAME`, `MB_STAFF_PASSWORD`, `KIOSK_KEY`, and optional `OPTIN_KEY` so the members' app can send opt-ins later. Variable `MB_SITE_ID` = `5737058`. KV binding `KIOSK_KV`.
Version 1.1 of the app needs the 1.1 server. Version 1.0 of the app only works in demo mode with it.

## Build
Codemagic workflow `checkin-ios` builds the iPad app and uploads it for TestFlight. Those builds last 90 days.
Face engine: [@vladmandic/face-api](https://github.com/vladmandic/face-api) (MIT), copied into `www/` by `npm run models`.
