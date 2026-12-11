// What this device remembers about medications looked up (searches and drug info), and forgetting
// it on sign-out. Kept apart from drugLookup.ts so signing out doesn't need the lookup code, which
// is only loaded with the add/edit form.

/** localStorage keys of cached drug info start with this. */
export const INFO_KEY_PREFIX = 'medtracker.druginfo.';

/** Caches held in memory by code that's loaded (drugLookup's search results). */
const inMemory = new Set<() => void>();

/** Register a cache to empty along with the stored drug info. */
export function onClearDrugInfo(clear: () => void): void {
  inMemory.add(clear);
}

/** Signing out: forget which medications were looked up on this device (searches and drug info). */
export function clearDrugInfoCache(): void {
  inMemory.forEach((clear) => clear());
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(INFO_KEY_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {
    /* storage unavailable */
  }
}
