// Tiny localStorage helper tracking whether a Google account was last seen with E2EE enabled.
// Kept separate from sync.ts so startup and guest sessions don't need to parse the sync engine.

const e2eeKey = (uid: string) => `medtracker.e2ee.${uid}`;

/**
 * Whether this account was last seen to use encrypted sync ('on'), not to ('off'), or hasn't been
 * seen here yet (null). Used on launch before Firestore answers (including offline): only 'off'
 * opens without waiting.
 */
export function encryptionMarker(uid: string): 'on' | 'off' | null {
  try {
    const v = localStorage.getItem(e2eeKey(uid));
    return v === '1' ? 'on' : v === '0' ? 'off' : null;
  } catch {
    return null;
  }
}
