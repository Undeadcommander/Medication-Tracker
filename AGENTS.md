# Dosely (Medication-Tracker) — Project Agent Guide

Medication tracker and reminder web app: Vite + React + TypeScript, installable on iPhone, with optional Google sign-in and end-to-end encrypted sync through Firestore. Live at https://dosely-meds.pages.dev/. **People rely on it for real medication schedules, so lost data or a missed reminder is the worst bug you can ship.**

Architecture, hosting settings, encryption and sync are explained in [docs/development.md](docs/development.md). Read the matching section before changing any of them, and update it when behavior changes. Before changing encryption, sign-in, sync, notifications, server access or dependencies, read [SECURITY.md](SECURITY.md).

## Commands & Verification
- `npm run dev` — web app on `5173` and push server on `8787`. Worktrees share these ports: for the web app alone on a free port, use `npx vite --port <port> --strictPort`.
- `npm run typecheck` and `npm test` (Vitest) — the fast checks. `npm run build` typechecks, then fails if the startup download passes its size limit: load code the first screen doesn't need with `import()`, and raise the limit only on purpose.
- `worker/` (the reminder server) has its own packages and tests, which the root commands skip. After changing it, or the `shared/` code it imports (`reminderText.ts`, `types.ts`): `cd worker && npm ci && npm run typecheck && npm test`.
- UI changes: check in a browser as a guest, so no Google account is needed. Say what was mocked (Firebase, push) and what was tested live.

## Deploying
- Pushing to `main` deploys the **site only** (Cloudflare Pages, which runs `npm ci && npm test && npm run build`). There is no GitHub Actions workflow, and GitHub Pages is retired.
- The **reminder server doesn't deploy on push.** After a pushed change under `worker/` or to `shared/` code it imports, it also needs `cd worker && npx wrangler deploy`. Ask first, and say so if it's still pending.
- `firebase/firestore.rules` is published separately, and before an app version that depends on it.

## Never break
- **Stored data:** medications, dose history and adherence must survive every update, schedule edit, sign-in and sign-out. Keep reading data saved by older versions, and add a test for any change to storage, merging or sync.
- **Encryption:** never upload readable medication or dose data, log it, or show it while a device is locked. Never weaken the passphrase or key handling to fix a sign-in problem.
- **Sign-out and deletion:** nothing is removed from a device until the server confirms the upload, or the user explicitly accepts losing it.
- **Reminders:** never change the VAPID keys; every device would have to turn notifications on again. Notification text stays generic and never names a medication.
- **Offline use is a real feature here:** guests and unlocked devices must still open the app and log doses without a connection.

## Project Gotchas
- **Content-Security-Policy:** `public/_headers` is a template that the build fills in. A new browser-side origin must be added there or the browser blocks it.
- **Service worker:** `public/sw.js` must keep its `PRECACHE_VERSION` and `PRECACHE_ASSETS` markers. Installed apps can show the previous version until they're reopened, so rule that out before treating "I don't see the change" as a bug.
- **iPhone black screen:** the 2–5 s black screen after hours in the background is iOS restarting the app. Launch images and faster JavaScript don't remove it (tested on a device on 2026-12-17), so don't promise they will.
- **iPhone sign-in:** Google sign-in uses a popup everywhere, including the iPhone Home Screen app, where a redirect loses its result; redirect is only the fallback for a blocked popup (`signInWithGoogle` in `src/lib/auth.ts`). Don't add an `await` before the popup opens, or Safari blocks it. Its helper pages come from this site's own `/__/auth/*` proxy. Desktop browser tests don't cover any of this.
