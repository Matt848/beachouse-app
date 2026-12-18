# Beachouse Check-in (front-desk iPad)

Members look at the iPad. If their face matches a member set up on this iPad, the app asks Mindbody
about that member and shows:

- **Green tick + chime**: active membership and nothing owing.
- **Red cross + loud "wah wah"**: no active membership, or money owing (negative Mindbody account balance). Screen says "Please see reception".
- Faces it doesn't know get a quiet "Please check in at reception". Nothing is logged in Mindbody (display only).

## Privacy (face data stays on the iPad)
- Opt-in only: the member reads the consent screen and taps "I agree" themselves before anything is saved.
- No photos are kept. The iPad keeps a short list of numbers made from the face, linked to the Mindbody client ID, in the app's own storage.
- The server only ever receives a Mindbody client ID. No face data goes to Mindbody, Cloudflare or anyone else.
- Members not seen for 12 months are removed automatically. Staff can delete anyone, or everyone, from Staff menu > Members.
- Turn off iCloud Backup on the check-in iPad so the face data isn't copied into a backup.
- Face data is "sensitive information" under the Australian Privacy Act: add face check-in to the Beachouse privacy policy.

## Staff use
- Staff menu: hold the BEACHOUSE logo (top left) for 2 seconds, then enter the staff PIN. It closes itself after 2 minutes.
- Add a member: search Mindbody by name or email, choose them, hand the iPad over for the consent screen, then they look at the camera.
  The app compares the scan with their Mindbody profile photo and warns staff if it doesn't match (check ID then).

## Server (Cloudflare Worker `checkin-worker.js`)
Deployed as its own Worker, `beachouse-checkin`, at https://beachouse-checkin.matty-462.workers.dev (Matty@beachousebondi.com Cloudflare account).
- Secrets: `MB_API_KEY`, `MB_STAFF_USERNAME`, `MB_STAFF_PASSWORD` (a Mindbody staff login that can view clients), `KIOSK_KEY` (long random text, also typed into the iPad once).
- Apple's App Review uses the kiosk key `app-review-demo`, which shows two made-up demo members and never touches Mindbody. After approval you can add the variable `REVIEW_DEMO` = `off`.
- Privacy policy for the App Store listing: https://beachouse-checkin.matty-462.workers.dev/api/kiosk/privacy (served by the worker, no key needed).
- Variable: `MB_SITE_ID` = `5737058`. KV namespace binding: `KIOSK_KV`.

## iPad setup
1. Install from TestFlight (internal testing), open it, allow the camera.
2. Setup screen: server `https://beachouse-checkin.matty-462.workers.dev`, the kiosk key, and a staff PIN.
3. Settings > Accessibility > Guided Access on (locks the iPad to this app and stops it sleeping). Volume up.

## Build
Codemagic workflow `checkin-ios` (repo root `codemagic.yaml`) builds the iPad-only app and uploads it to App Store Connect for TestFlight.
TestFlight builds last 90 days, so run the workflow again before then.

Face engine: [@vladmandic/face-api](https://github.com/vladmandic/face-api) (MIT), copied into `www/` by `npm run models` after `npm install` (not stored in the repo).
