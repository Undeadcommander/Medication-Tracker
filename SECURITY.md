# Security

Dosely holds people's medication schedules. That data must stay private, and it must not get lost.
This page covers how to report a problem, what Dosely protects, what it can't protect, and the rules
every change has to follow. The full design is in [docs/development.md](docs/development.md#end-to-end-encryption).

## Report a vulnerability

**Don't open a public issue.** [Report it privately on GitHub](https://github.com/Undeadcommander/Medication-Tracker/security/advisories/new)
with:
- what an attacker could do, and what they need first
- steps to reproduce it, with the browser and device
- the build number from the sign-in screen, if you can see it

Never include real medication data, a passphrase, a recovery key or a backup file. Test only with
your own account and devices, and don't flood the reminder server: people rely on it for their doses.

Only the current version at https://dosely-meds.pages.dev/ gets fixes. If you have Dosely installed,
close and reopen it to get the latest version.

## What Dosely protects

| Risk | Protection |
| --- | --- |
| Someone reads the cloud copy | Medications and dose history are encrypted on the device with AES-256-GCM before upload. The key is stored in the cloud only in encrypted form, locked by the passphrase (PBKDF2-SHA-256, 600,000 rounds) and by a random 128-bit recovery key. |
| Encrypted data is altered or swapped | Each item is tied to its account and its place in the database. Altered, moved or unencrypted items are skipped, and the device keeps its own copy. |
| Another user opens your data | [Firestore rules](firebase/firestore.rules) limit each account to its own documents and refuse new medications and doses that aren't encrypted. |
| Someone gets a backup file | Backups are encrypted with their own passphrase. Only passphrases rated Strong are accepted for new ones. |
| Someone sees a notification | The text is generic and never names a medication. |
| The reminder server is breached | It stores push subscriptions, reminder times and random medication IDs. It never receives names, doses or accounts. |
| The reminder server is abused | It sends only to known push services, and limits request size, requests per address, pushes per device and daily database use. New devices have a separate, smaller share, which makes it much harder to stop other people's reminders. |
| Malicious code runs in the page | The [Content-Security-Policy](public/_headers) allows scripts only from this site and Google's sign-in loader, and other sites can't embed Dosely in a frame. |

## What Dosely can't protect

- **An unlocked device.** For guests, and for accounts until they're locked or signed out, medications
  are stored readable in the browser, even while Dosely is closed. Anyone who can use that browser
  profile can see them. Use a screen lock, and sign out on shared devices.
- **A compromised device or browser extension.** Either can read whatever Dosely shows.
- **Bad code shipped as Dosely.** Whoever controls the GitHub repository, the Cloudflare account or a
  package Dosely uses could publish a version that reads your data.
- **A lost passphrase and recovery key.** Without either, nobody can decrypt the cloud copy.
- **A leaked passphrase.** Changing it doesn't replace the key that encrypts the data. Anyone who
  already got that key can still use it. Replacing the key means starting encryption over.
- **Whoever runs the database.** They can't read or forge encrypted entries, but they can delete them
  or restore older ones. They can also see how many items exist, their approximate sizes and when they
  changed. Unencrypted entries are refused, with two exceptions:
  - If an account was set up before this check was added (December 2026), or during setup the cloud
    already held some or couldn't be checked, each device accepts them until it has once seen the cloud
    copy without any. That lets old data still be upgraded.
  - A device still running a version from before this check accepts them.

  A device that accepts one uploads it again encrypted, so the account's other devices then trust it too.
- **Lookups.** The medication name you type goes to public NLM and FDA services, which also see your
  IP address.
- **A determined flood of the reminder server.** It runs on a free plan with daily limits. Enough traffic, or
  many devices registered days ahead, could still stop push reminders until midnight UTC. Dosely
  still shows reminders while it's open.
- **The self-hosted Node server** (`npm start`). It lacks the hosted reminder server's rate limits and
  push service allowlist, and doesn't send the Content-Security-Policy. Don't put it on the public
  internet as it is.

## Rules for every change

1. **No readable health data leaves the device.** Don't upload, log or put in a notification any
   medication name, dose or history. Name lookups are the only exception.
2. **Don't weaken encryption.** Keep Web Crypto, a fresh random IV for every encryption, the binding to
   account and document, the refusal of unencrypted cloud data, and device keys that can't be exported. Never lower the PBKDF2 rounds or the
   passphrase checks.
3. **A locked device shows nothing.** No medication data is displayed, exported or used for reminders
   until it's unlocked.
4. **Never lose data to a security fix.** Nothing is removed from a device until the server confirms the
   upload or the user accepts the loss. Older saved data must still open.
5. **Treat outside data as untrusted.** Validate imports, cloud data, links, push messages and drug
   lookups. Never insert any of it as raw HTML.
6. **Keep access narrow.** Add only the exact origin needed to the Content-Security-Policy,
   `ALLOWED_ORIGINS` or the push service list. No wildcards for convenience, and no `unsafe-inline` or
   `unsafe-eval` for scripts.
7. **Keep secrets out of the repository.** That means VAPID private keys, tokens, `.env` and
   `.dev.vars`. The Firebase web config is public by design.

## Before releasing

- [ ] `npm run typecheck`, `npm test` and `npm run build` pass, and so do the checks in `worker/` if it
      or the `shared/` code it uses changed.
- [ ] Changes to storage, sync, encryption, sign-in or deletion have a test for the failure case, such
      as a wrong key, damaged data, no connection or a second device.
- [ ] Firestore rule changes were tested in the emulator, and published before the app version that
      needs them.
- [ ] `npm audit` was run here and in `worker/`. For each finding, check whether the affected code
      reaches users, and fix the ones that do first.
- [ ] No new logging contains health data, keys, passphrases or full device IDs.
- [ ] This page still matches how the app works.

## If something goes wrong

1. **Stop the harm.** Roll back a bad site version in Cloudflare Pages. Devices that already have it
   keep it until Dosely is reopened.
2. **Replace leaked credentials** at the service that issued them. Deleting them from Git isn't enough.
   Replace the VAPID keys only if the private key leaked, because every device then has to turn
   notifications on again.
3. **Fix it privately** in a GitHub security advisory, with a test that fails without the fix.
4. **Tell people** what was exposed, who was affected and what to do, then publish the advisory.
