# Dosely: developer notes

Technical details that used to live in the README: running, deploying, and how sync, encryption and reminders work. The overview for people who use the app is in the [README](../README.md), and the working rules for this repo are in [AGENTS.md](../AGENTS.md).

## Running it

Requires Node.js 24.12 or newer (the Firebase packages need it; production builds with Node 24).

```bash
npm install
npm run dev               # web app on http://localhost:5173, push server on :8787
```

Other scripts: `npm test` (Vitest), `npm run typecheck`, `npm run build` (outputs `dist/`), and `npm start` (one server on `$PORT` that serves `dist/` and the `/api` push endpoints). The build fails when the startup download passes its size limit (`startupSizeLimit` in [`vite.config.ts`](../vite.config.ts)): load code the first screen does not need with `import()`, and raise the limit only on purpose. It also fails when a script preloads a file that isn't in the build ([`scripts/missingAssets.ts`](../scripts/missingAssets.ts)), because the app would reload itself.

### Deployment (Cloudflare Pages)

Dosely is served by **Cloudflare Pages** at **https://dosely-meds.pages.dev/** (Git-connected project `dosely-meds`, production branch `main`, root `/`). Every push to `main` deploys it. Project settings:
- Build command `npm ci && npm test && npm run build` (the build typechecks first), output directory `dist`.
- Environment variables (Production, and `NODE_VERSION` for Preview too, or preview builds use Cloudflare's default Node): `NODE_VERSION=24`, `VITE_API_BASE=https://dosely-push.dosely-push-worker.workers.dev/api`, `VITE_FIREBASE_SELF_HOSTED_AUTH=true`. The sign-in screen's "Build <sha>" comes from Cloudflare's `CF_PAGES_COMMIT_SHA`.
- Leave Cloudflare Web Analytics off (it injects a script the CSP would block), or add its origin to the CSP first.

Pushing to `main` deploys only the site. Whenever `worker/` changes, deploy the reminder server too (`cd worker && npx wrangler deploy`).

What the site serves besides the build:
- **Response headers** come from [`public/_headers`](../public/_headers), a template: the build fills in the Content-Security-Policy hashes of `index.html`'s inline boot scripts and the reminder server's origin, and writes `dist/_headers` ([`scripts/cloudflareHeaders.ts`](../scripts/cloudflareHeaders.ts)). Hashed `/assets/*` are cached for a year (`immutable`); `index.html`, `sw.js` and the manifest are revalidated on every load. **A new browser-side origin (API, image host, script) must be added to the CSP there**, or the browser blocks it.
- **`/__/auth/*`** runs a Pages Function ([`functions/__/auth/[[path]].ts`](../functions/__/auth/%5B%5Bpath%5D%5D.ts)) that proxies Firebase's sign-in helpers (see *iPhone/iPad Home Screen app* below). Everything else is static.
- **[`public/404.html`](../public/404.html)** makes missing paths real 404s. Without it Cloudflare Pages answers them with `index.html` and a 200, which the service worker could cache in place of a missing script.

Cloudflare Pages preview deployments (`<hash>.dosely-meds.pages.dev`) work for looking around, but Google sign-in and the reminder server only accept the production address.

**The old address.** Dosely used to be published to GitHub Pages (https://undeadcommander.github.io/Medication-Tracker/). That address is retired: Pages is turned off, and it no longer has access to Google sign-in or the reminder server. Browsers keep storage, service workers and Home Screen apps per site, so a device still holding the old app has to move by hand: export a backup there (or let it sync), then open the new address and sign in.

All paths (service worker, manifest, icons, API) are relative to the site's base path, so the same code also runs under a subpath (`vite build --base=/<path>/`).

### Google sign-in (Firebase project `sign-in-for-med`)

The public Firebase web config is committed in [`src/firebase-config.json`](../src/firebase-config.json), like Haven. These values are identifiers, not secrets: access is controlled by Firebase's authorized domains. Optional `VITE_FIREBASE_*` variables in `.env` override them (see `.env.example`).

Already configured in the Firebase console:
- **Sign-in method:** Google is enabled.
- **Authorized domains:** `localhost`, `dosely-meds.pages.dev`, plus Firebase's defaults. A new domain (a custom domain, say) must be added under **Authentication → Settings → Authorized domains**, otherwise sign-in fails with `auth/unauthorized-domain`.

Before inviting other people, publish the OAuth consent screen. In [Google Cloud Console → APIs & Services → OAuth consent screen](https://console.cloud.google.com/apis/credentials/consent?project=sign-in-for-med), add the app name, logo and privacy-policy link, then publish. Until then Google may show an "unverified app" warning.

How it works: sign-in uses a Google popup everywhere, including iPhone/iPad Home Screen apps, where a redirect loses its result. A full-page redirect is only the fallback when the popup is blocked. The Firebase SDK loads only when someone signs in, so guests never download it. The only details read from the Google account are the name, email and profile picture, and the picture becomes the account icon.

**iPhone/iPad Home Screen app (self-hosted sign-in helpers).** Safari blocks the third-party storage that redirect sign-in relies on when the sign-in pages live on another domain (`sign-in-for-med.firebaseapp.com`). Without a fix, the Home Screen app bounces back to the sign-in screen. So the site serves Firebase's sign-in helper pages from its own origin. The production builds set `VITE_FIREBASE_SELF_HOSTED_AUTH=true`, which makes `authDomain` the site itself (e.g. `dosely-meds.pages.dev`), so sign-in never leaves the app's own origin. Local development (plain `http://`) keeps using `firebaseapp.com`.
- **Cloudflare Pages: a proxy.** [`functions/__/auth/[[path]].ts`](../functions/__/auth/%5B%5Bpath%5D%5D.ts) forwards `/__/auth/*` to `https://sign-in-for-med.firebaseapp.com/__/auth/*` ([`shared/authProxy.ts`](../shared/authProxy.ts)). This is Option 3 of Firebase's ["Best practices for using signInWithRedirect"](https://firebase.google.com/docs/auth/web/redirect-best-practices), the one Firebase recommends: the helpers are always Google's current ones. It runs only for `/__/auth/*` (sign-in), within the free Workers allowance. The Node server (`npm start`) runs the same proxy for `/__/auth/*`.
- The Google OAuth client ("Web client (auto created by Google Service)" in [Google Cloud → Credentials](https://console.cloud.google.com/apis/credentials?project=sign-in-for-med)) lists `https://dosely-meds.pages.dev/__/auth/handler` as an authorized redirect URI. A new host or path needs its own entry.

### Push notifications

- **Desktop** (Chrome, Edge, Firefox, Safari): open the account menu, choose **Notification settings**, then **Turn on notifications**.
- **iPhone/iPad** (iOS/iPadOS 16.4+): Apple only allows web push for sites that are installed to the Home Screen. In Safari, tap **Share → Add to Home Screen**, open Dosely from the Home Screen, then turn on notifications. The settings screen walks you through it.
- Push needs **HTTPS** everywhere except `localhost`.

**Reminder server.** For reminders to arrive while Dosely is *closed*, the push server has to run somewhere with HTTPS (a static site can't run it). Without a server (`VITE_API_BASE=none`), reminders appear only while the app is open on screen (iPhone pauses it when you switch away). Reopening within 2 hours of a missed dose shows its reminder then.

The recommended host is **Cloudflare Workers** (free plan), using the Worker in [`worker/`](../worker/) (one SQLite-backed Durable Object stores devices and reminders, an alarm fires at the next due reminder, and a 1-minute cron acts as a watchdog). To deploy it (step 1 enters `worker/`, and steps 2–5 run from there):
1. `cd worker && npm ci`
2. `npx wrangler login` (opens a browser; a free Cloudflare account is enough).
3. Generate VAPID keys: `npm run gen-vapid` (prints `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`; writes nothing to disk).
4. `npx wrangler deploy` — creates the Worker, its Durable Object and the cron, and prints the URL `https://dosely-push.<your-subdomain>.workers.dev` (the first deploy asks you to pick a `workers.dev` subdomain). `ALLOWED_ORIGINS` is already set in [`worker/wrangler.jsonc`](../worker/wrangler.jsonc) to `https://dosely-meds.pages.dev` (edit `vars` there for another front-end origin; comma-separated exact origins, no wildcards).
5. Set the three secrets (all three are required; each takes effect right away with no redeploy needed):
   - `npx wrangler secret put VAPID_PUBLIC_KEY`
   - `npx wrangler secret put VAPID_PRIVATE_KEY`
   - `npx wrangler secret put VAPID_SUBJECT` — required, with no fallback. Must be a `mailto:` address or an `https:` URL on a real dotted domain (no `localhost` or IP address). Recommended value: the site's address, `https://dosely-meds.pages.dev/` (an `https:` contact URL avoids putting a personal email address into every push request).
   If any of the three is missing or invalid, or the two keys aren't one pair, push is treated as misconfigured: `/api/push/public-key` returns `503`, `/api/health` returns HTTP `503` (`{"ok":false,"devices":N,"push":"misconfigured","problem":"…","time":"…"}`, where `problem` names the setting at fault, never its value), nothing is sent, and no device is removed. Changing a secret restarts the Durable Object and re-checks them. If the VAPID keys ever change, every device has to turn notifications on again.
6. Check: `curl https://dosely-push.<your-subdomain>.workers.dev/api/health` → `{"ok":true,"devices":N,"push":"ready","time":"…"}` (when healthy; `503` with `"push":"misconfigured"` if not), and `/api/push/public-key` returns your public key (`503` when misconfigured).
7. Point the site at it: set `VITE_API_BASE` = `https://dosely-push.<your-subdomain>.workers.dev/api` (with the `/api` suffix, no trailing slash) in the Cloudflare Pages project's environment variables, or `none` to build without a server, and redeploy. The build adds that origin to the CSP automatically. Then on each device turn notifications on again (**Notification settings**).

**Local development.** In `worker/`, `npm run dev` runs `wrangler dev --local`; secrets for local dev go in `worker/.dev.vars` (gitignored, `KEY=value` lines). `EXTRA_PUSH_ORIGINS` in [`worker/wrangler.jsonc`](../worker/wrangler.jsonc) is dev/test only (extra origins accepted as push endpoints, e.g. a mock push service); leave it empty in production. `npm test` runs the crypto tests (Node, checked against `http_ece` and `jose`) and the Durable Object tests (Miniflare).

**Delivery and limits.** The Cloudflare Workers free plan gives 100,000 requests/day, which this app uses a tiny fraction of (the cron alone is 1,440/day). No new bindings, vars or secrets are needed beyond `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`; the Workers Rate Limiting binding is not used (its docs don't state free-plan availability and it is per-location), so all limits are enforced inside the Durable Object:
- **Delivery and retries.** Up to 6 devices are pushed in parallel (one push at a time per device), 10 pushes per alarm run (leftovers re-arm immediately), with a 6-second timeout each, and redirects are never followed. Production endpoints are restricted to `web.push.apple.com`, `fcm.googleapis.com`, `*.push.services.mozilla.com`, and `*.notify.windows.com`. Only `404` or `410` (or unusable subscription keys) remove a device; `401`/`403` (for example Apple's `BadJwtToken` from a bad contact) and other errors are logged with the status and the start of the push service's response, and retried with backoff (20 seconds, doubling, up to 5 minutes) until the reminder is 15 minutes late, when it is dropped.
- **Abuse limits** (the API is unauthenticated). Per client IP (IPv6 per `/64`) per 10 minutes: 10 subscribes, 6 test pushes, and 120 other writes (`429` `"slow down"`). Test pushes also have a 5-second per-device cooldown and a shared bucket of 10 (refilling by 1 per minute). At most 200 devices: a new device evicts one that has never received a push (least recently seen first), else one inactive for 7 days; devices that receive pushes and keep syncing are never evicted (if all 200 are such, new devices get `503`). Per device per UTC day: at most 120 reminder push attempts (20 until its first successful push; test pushes are limited separately); beyond that its due reminders are dropped. With a backlog, devices take turns within each alarm run, so one cannot starve the others.
- **Daily database budget** (constants at the top of [`worker/src/store.ts`](../worker/src/store.ts)). The free plan allows 100,000 rows written and 5 million read per UTC day; past that the Durable Object can't start until midnight UTC and **every** device's reminders stop. So work is counted in units (1 row written, or 50 read), and requests over budget get `429` `"daily limit reached"`:
  - 15,000 units per device, and 15,000 for all new devices behind one IP. A full 3,000-reminder sync is about 12,000; an ordinary one is under 100.
  - 30,000 for all new devices together, and a separate 30,000 for established ones (a delivered push, and registered at least 3 days ago).
  - Changes of at most 250 units (logging a dose, a snooze) can go a little over: 1,000 per device or IP, 3,000 per pool. Clearing a device's queue (locking, signing out) and unsubscribing always work.
  - New devices together store at most 10,000 reminders, because deleting them costs writes too. Over that, never-delivered devices are dropped, largest queue first; they register again on their next sync. If more than that is already stored (from before this limit), new devices can't add any until it shrinks.
  - Deliveries count too. New devices' deliveries stop when their pool reaches 40,000; established devices' never stop.

  A refused sync leaves the stored queue as it was, and the app uses its own reminders while it's open (Notification settings then says "while open") until a later sync succeeds. So an edited schedule can still get a push at its old time until then. The pool totals are saved in `meta`; per-device and per-IP counts are in memory. If you add an index or more writes per reminder, update `REMINDER_UNITS`. Not covered: a flood of plain requests (100,000 requests/day), and someone who registers many devices, waits 3 days and has each receive at least one real push. A device stays established when its subscription changes, and established devices' deliveries aren't limited beyond 120 a day each.

The old Node server (`server/index.ts`, `npm start`) still works for self-hosting on any Node host with a persistent disk and also accepts grouped reminders: set `ALLOWED_ORIGINS` and `VAPID_SUBJECT`, and keep `server/data/` on persistent storage so `vapid.json` doesn't change.

How it works: whenever your medications or dose log change, the client works out the next 30 days of dose times (doses due within 10 minutes of the earliest share one push, up to 20 per group) and sends that list — along with `dismissed` recent dose ids and `activeMedIds` (medications with reminders enabled) — to the push server, keyed by a random per-device secret. The server stores reminder times, medication ids and device subscriptions only; it discards any title/body text clients send (checked only for compatibility) and uses its own discreet wording (`"Time for your medication"` / `"N medications are due. Open Dosely to review them."`). A dose already delivered is remembered for 1 hour so it is not pushed again even if the group is recomputed; unsent due/retrying reminders and pending snoozes for active medications are preserved across syncs within the 15-minute retry window unless dismissed or their medication's reminders are turned off. Opening the app refreshes the list. If the server can't be reached, the app shows reminders itself while it's open.

## Privacy

- **Guests:** medications and dose history are stored only in this browser (IndexedDB).
- **Google accounts:** data is also stored in Cloud Firestore in the `sign-in-for-med` Firebase project, under `users/{uid}/`, **end-to-end encrypted**: it's encrypted on the device before upload, so Google and the project's owners see only ciphertext. The security rules in [`firebase/firestore.rules`](../firebase/firestore.rules) also let each signed-in account read and write only its own documents. Signing out removes the account's data from the device (see [Signing out](#signing-out)).
- The push server stores only the push subscription and upcoming reminder times (and medication ids) for each device; notification text is generic.
- Name lookups send the text you type to the public NLM (`clinicaltables.nlm.nih.gov`, `rxnav.nlm.nih.gov`) and openFDA (`api.fda.gov`) APIs. These are free, keyless public services. openFDA allows about 1,000 requests a day per IP without a key, and results are cached locally for 30 days.
- Exports are encrypted end to end. If you lose the passphrase, the file can't be recovered.

### Signing out

Account menu → **Sign out** first brings the cloud copy up to date: it uploads every change still queued on the device (including other tabs' changes and doses marked as taken from a notification) and waits until the server has confirmed them, not just until they're in Firestore's offline cache. Then the account's other open tabs stop editing, saving and syncing (they show the sign-in screen), anything they added at the last moment is uploaded the same way, and only then is the device's copy of the account removed (the same things as account deletion, step 2 below) and the app signed out of Google. If that last upload fails, nothing is removed and the other tabs come back.

If the cloud can't be brought up to date (offline, sync locked or not set up on the device, the cloud refused a change, or it doesn't confirm in time), nothing is removed. The app lists what isn't in the cloud and offers to stay signed in, try again, unlock, export a backup, or sign out anyway, which needs a second confirmation because it permanently deletes those changes. When nothing is waiting, signing out works offline too. Guests keep their data on the device when they go to the sign-in screen.

### Deleting an account

Account menu → **Delete account** (type `DELETE`, then confirm your Google account in a pop-up). It removes, in this order:

1. **The cloud copy:** every `meds` and `logs` document. First, `meta/crypto` is overwritten with a `{ v: 1, deleted: true, phase: 'deleting' }` marker: other devices pause, and the security rules refuse new data from then on. When everything is deleted, the marker becomes permanent (`done: true`; the rules don't let it be changed or removed). If the deletion fails partway, the encryption settings are put back; if the device doing it disappears, the next device that sees the marker after 15 minutes finishes the job.
2. **This device's copy:** local medications and dose history, queued uploads, the device's sync key, Firestore's offline cache, the session, scheduled reminders (and the push server's record for this device), notifications on screen, and the drug-information cache (it names the medications looked up).
3. **The sign-in account** in Firebase Authentication. Your Google account itself isn't affected. Signing in again later starts a fresh, empty account.

Other devices remove their copies and sign out when they next see the marker, including ones that were offline or closed at the time (the marker stays for good). If the sign-in account couldn't be removed, the next sign-in to it sees the marker and removes it. Other tabs in the same browser just pause while one tab deletes, and are cleared by it. For guests, **Delete all data** removes the guest data and reminders from this device.

### Cloud sync (Firestore)

- **Data layout:** `users/{uid}/meds/{medId}` holds one document per medication (`{ v, iv, ct, k }`, ciphertext only; `k` names the key it's encrypted with), or `{ v: 1, deleted: true }` once it's deleted (permanent, so a device that was offline can't bring it back). `users/{uid}/logs/{YYYY-MM}~{shard}` holds dose history, split by month and into up to 32 shards by medication (`{ logs: { [logId]: { v, iv, ct, k } }, w }`, where `w` lists the entries the last write changed so the rules can check each one). Each log is encrypted on its own, so a dose record is a small write. Monthly documents `logs/{YYYY-MM}` from older versions are moved into the shards automatically. `users/{uid}/meta/crypto` holds the wrapped data key.
- **How it works:** the device's local copy (IndexedDB, shared live between its tabs) is what the UI shows. Each edit queues the items it changed (`src/lib/syncOps.ts`) in `localStorage`, shared by the device's tabs, until the server acknowledges the upload; the upload encrypts the item's current local version (`src/lib/syncCrypto.ts`) and writes it through Firestore's IndexedDB offline cache. Cloud snapshots are decrypted (cached across launches) and combined with the local copy: medications merge field by field (the newer change of each field wins, so edits of different fields on two devices both survive), dose logs follow the cloud unless an upload of them is still queued, and the same dose logged on two devices keeps the newer action. Supply on hand is worked out from the last count and the doses taken since, so doses logged on two devices at once both count. The first time an account syncs on a device, local and cloud data are merged. Dose history is kept for a year.
- **Capacity:** with a year of history at two doses a day, the cloud allows about 1,100 medications (each log shard document stays under Firestore's 1 MiB limit) and the device's storage is limited only by the browser's IndexedDB quota. Tested with 500 medications and 365,000 dose records: loads in under a second and a tap takes about 90 ms on a laptop (phones are slower).

### End-to-end encryption

- **Keys.** Each account has one random AES-256-GCM data key. It's stored in `meta/crypto` only *wrapped* (encrypted) twice: with a key derived from your **sync passphrase** (PBKDF2-SHA-256, 600,000 iterations, random salt) and with a key derived from a random 128-bit **recovery key** (HKDF-SHA-256), shown once as 7 groups of 4 characters with a built-in typo check. Each wrapping has a key-check value, so a wrong passphrase is reported as such and not as damaged data. The recovery key is also kept in `meta/crypto` encrypted with the data key, so an unlocked device can show it again.
- **Passphrase strength.** A new passphrase (sync or export) is rated with [zxcvbn](https://github.com/zxcvbn-ts/zxcvbn), plus checks for what it misses: one word with counters or endings (`dog1 dog2 dog3`), words in alphabetical order, keyboard walks, interleaved runs (`a1b2c3`), leetspeak words (`P@ssw0rd`) and short strings. Only zxcvbn's top score (over 10^10 guesses) is accepted, shown as "Strong"; score 3 shows as "Almost there" and anything lower as "Too easy to guess", with advice. (With a copy of the data, one fast graphics card tries about 18,000 passphrases a second at 600,000 rounds, so score 3 lasts days at most.) This applies only when a passphrase is set: existing ones still unlock and import. The screen offers a generated passphrase (six random words) before typing one. The checker and its dictionaries (about 1.7 MB, 850 kB compressed) are a separate file fetched when you start typing or generate a passphrase, so without a connection a new passphrase can't be set (Retry shows). Unlocking and importing are never held up by it.
- **Documents.** Every medication and dose log is AES-GCM encrypted with a fresh IV. The ciphertext is bound (as additional authenticated data) to your uid, the collection, and the document ID (medications) or log document ID and log ID (dose logs), so ciphertext can't be swapped between documents or accounts. Medications are gzip-compressed and padded to 512-byte steps; every dose log pads to the same size, so its status doesn't show in its length. The old plaintext `updatedAt` field is gone: the timestamp is inside the ciphertext.
- **On each device.** After Google sign-in you set up encryption (first device) or unlock (other devices) once. The unwrapped key is kept only as a non-extractable `CryptoKey` in IndexedDB (`medtracker-keys`): the app can use it, but its bytes can't be read out. Nothing is read from or written to `meds`/`logs` before that.
- **Locked devices.** Once an account uses encryption, its medications and dose history open on a device only after it's unlocked there. Until then the app shows only the unlock screen (and sign-out): it doesn't load the data, show it, accept edits, export it, or schedule reminders from it. While the app checks whether a signed-in account uses encryption it shows nothing either. The device remembers the answer (`medtracker.e2ee.<uid>`), so an unencrypted account still opens offline and an encrypted one never opens unlocked just because the cloud can't be reached. A device with a stored key unlocks by itself, offline too. Forgetting the key, or the Google session ending outside the app (expired or revoked), locks the device: reminders stop (here and on the push server), notifications on screen close, cached drug lookups are dropped, and the device's copy is encrypted with the account key and the readable copy removed. Edits not uploaded yet are kept in that encrypted copy and still upload after unlocking, and "Mark as taken" taps from notifications wait until then too. A locked device with a readable copy and no key to encrypt it with (e.g. locked before this was added) removes that copy if the cloud has all of it, and otherwise keeps it unshown until unlocked. When the account key is reset on another device, this device keeps its copy unshown until it's unlocked with the new key, so it can be merged into the new cloud copy.
- **Settings** (account menu → **Cloud encryption**): change the passphrase (re-wraps the key only; other unlocked devices stay unlocked), show or replace the recovery key, forget the key on this device, or, when locked, start over (deletes the cloud copy and re-uploads this device's data with new keys).
- **Migration.** Data synced before encryption is re-uploaded encrypted, overwriting the plaintext in place, on the first unlock. It's resumable: anything still plaintext in a later snapshot is picked up again. Once none is left, plaintext in the cloud can only have been put there by someone else, so it's refused (skipped and counted like a damaged item, never deleted). That's decided by the key's ID: IDs starting with `eo.` belong to accounts set up or reset with nothing unencrypted in the cloud, and the wrapped keys are bound to the ID, so it can't be changed. For other accounts each device remembers it (`medtracker.encryptedonly.<uid>`) after seeing the server's copy without any. A device that still accepts plaintext (not marked yet, or running a version from before this check) re-uploads it encrypted, and then every device trusts it. Cloud items that can't be read safely (tampered, damaged or refused) are skipped, counted in the account menu, and never delete this device's copy.
- **Limits.**
  - If you lose **both** the passphrase and the recovery key, the cloud copy can't be decrypted by anyone. Data on your devices is kept, and you can start over from one of them.
  - Firestore still sees metadata: how many medication documents and log documents exist, random medication and log IDs, month names and shard numbers, which medications are deleted, write times, and approximate sizes (rounded up by padding).
  - The app code served from Cloudflare Pages is trusted. Whoever controls this repo or its deployments could ship code that reads your key or data on your device.
  - iPhone: Safari and the Home Screen app have separate storage, so each needs unlocking once. If Safari clears the site's data, you'll be asked to unlock again.
  - An outdated copy of the app from before encryption can't sync any more: the rules reject plaintext medications and dose logs (old monthly documents may only shrink), and up-to-date devices refuse them too.
- **Rules:** they allow `meds`, `logs` and `meta` for the owner only; accept medications only encrypted (or as a final deletion marker); check every dose log written to a shard document is encrypted; refuse new data once an account is being deleted; and keep a finished deletion marker for good. They were tested in the Firestore emulator. Publish them before deploying a version of the app that writes shard documents. To change them, edit [`firebase/firestore.rules`](../firebase/firestore.rules) and publish it in **Firebase console → Firestore → Rules** (or with `npx firebase-tools deploy --only firestore:rules --project sign-in-for-med`).
- **Cost:** it stays within the free Spark plan for personal use (50k reads and 20k writes a day).

## Interface

- **Layout:** from 1040px wide, Today stays on the left and the medications (or whatever is open) are on the right. Narrower screens show one at a time, chosen from the bar at the bottom.
- **Panes, not pop-ups:** a medication, the add/edit form, notifications, encryption and backups open in the page (`Pane`). Only signing out and deleting use a pop-up (`Modal`). Switching tabs keeps an unfinished form (`drafts` in `App.tsx`, in memory only and cleared when the account locks). Closing a form that has changes asks before discarding them.
- **Missed doses:** a dose from before its medication was added (`createdAt`) never counts as missed. It shows only in the medication's Doses tab, where it can still be marked taken.
- **Motion:** what animates in animates out, the same way backwards and at the same speed (`--open`). Give it `ref={animatesOut}` (`src/lib/leave.ts`): the view closes at once and a copy plays its entrance backwards. A pane opened from another slides in over it, and slides off it again when it closes (`name` and `from` in `Pane`). Up to 760px wide it's a solid tile that slides in from beyond the edge of the screen (`--tile`), over a copy of the page it opened from, which fades meanwhile (`src/lib/paneMotion.ts`, which loads with the first pane). Look up open views with `openElements`, which leaves those copies out.
- **Today:** doses that share a reminder are one group, and groups never change places. A finished group folds to one line where it is, once you pause after logging its last dose. The groups ignore taps while they move, so a tap can't land on another medication.
- **After midnight:** last night's doses that aren't logged stay in Today until they count as missed (`lateDoses`). Logged after midnight, they stay as long, so they can be undone.
- **Scrolling:** the browser's page scroll bar is hidden, because it takes width from the page and shifts it. `src/lib/scrollbar.ts` draws one over the side padding, between the header and the bottom bar. During iOS pull-down it clips the part above the moving header. The page itself still scrolls natively.
- **Back:** the browser's Back closes the open view, one level at a time (`useBackButton`), by sending it Escape. A view that must ask first, or can't close yet, only has to handle Escape.
- **Text size:** font sizes and line heights are in `rem`, so the browser's text size setting works. Check 200% on a 360px screen.
- **Styles:** use the variables in `src/styles/tokens.css`, which also hold the dark colors. The sign-in and first-paint styles must stay in the startup CSS, because `index.html` paints the same markup before the app loads: change both together. Styles for panes load with them.
- **Icons:** no emojis. `Icon` holds the interface icons. `MedIcon` picks a medication's drawing from its form, or shows its first letter when the form isn't known.
- **Pickers:** computers get the app's own time and date pickers; touch screens get the device's.
- **App icon:** `public/icons/icon.svg` is the source. The PNGs are the same drawing without the rounded corners, because phones cut their own.

## Project layout

```
shared/        types + schedule engine (used by client and server)
src/lib/       store, auth (Google), push client, drug lookup, vault (encryption), dose helpers
src/components UI: tiles, detail, form, schedule editor, notifications, export/import
src/styles/    design tokens (tokens.css) and the styles built on them
server/        Express + web-push reminder server
worker/        Cloudflare Worker port of the reminder server (Durable Object + Web Push)
public/        service worker, manifest, icons, Cloudflare _headers template, 404 page
functions/     Cloudflare Pages Function: /__/auth/* sign-in helper proxy
scripts/       build helpers (Cloudflare _headers / CSP)
```

> Drug information comes from public NLM and FDA data. It's a reference, not medical advice.
