// Notification wording and grouping rules shared by the app, the service worker's servers
// (server/index.ts, worker/) and their tests. Reminder text is always discreet: it never names a
// medication, its dose or its instructions.

/** Doses due within this long after the earliest one share a single notification. */
export const GROUP_WINDOW_MS = 10 * 60_000;
/** A group holds at most this many doses (bounds the push payload); more start another group. */
export const MAX_GROUP_DOSES = 20;

/**
 * Splits `sorted` (ascending by `atOf`) into notification windows: a window starts at the earliest
 * item not yet placed and takes every item due up to GROUP_WINDOW_MS after it (anchored, not
 * chained), at most MAX_GROUP_DOSES. Each window is one notification.
 */
export function splitIntoWindows<T>(sorted: readonly T[], atOf: (item: T) => number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < sorted.length; ) {
    const anchorAt = atOf(sorted[i]);
    let j = i + 1;
    while (j < sorted.length && j - i < MAX_GROUP_DOSES && atOf(sorted[j]) - anchorAt <= GROUP_WINDOW_MS) j++;
    out.push(sorted.slice(i, j));
    i = j;
  }
  return out;
}

/** The id of one scheduled dose (also a single-dose reminder's id). */
export const doseId = (medId: string, at: number): string => `${medId}@${at}`;

/** Discreet notification text for `count` doses. */
export function reminderText(count: number): { title: string; body: string } {
  if (count <= 1) return { title: 'Time for your medication', body: 'Open Dosely to review your dose.' };
  return { title: 'Time for your medications', body: `${count} medications are due. Open Dosely to review them.` };
}
