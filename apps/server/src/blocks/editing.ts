/**
 * Which sections are open in an editor right now.
 *
 * The editor saves whole sections, built from the copy it opened with. Anything
 * written to a section behind its back — a suggestion from a conversation — is
 * gone at its next save. So the editor holds a claim while it is open, and
 * writers that are not the editor stay out until it lets go.
 *
 * Kept in memory: Brigid is one process, and a claim that does not survive a
 * restart is the right claim — the editor renews it within seconds.
 */

/** Long enough to ride out a background tab's throttled timers once or twice. */
const HOLD_MS = 90_000;

const holds = new Map<string, Map<string, number>>();

function live(blockId: string, now = Date.now()): Map<string, number> | null {
  const byHolder = holds.get(blockId);
  if (!byHolder) return null;
  for (const [holder, until] of byHolder) if (until <= now) byHolder.delete(holder);
  if (byHolder.size === 0) {
    holds.delete(blockId);
    return null;
  }
  return byHolder;
}

/**
 * Take or renew a claim. Answers whether this holder's claim ran unbroken —
 * if it lapsed, someone else may have written in the gap.
 */
export function holdEditing(blockId: string, holder: string): boolean {
  const now = Date.now();
  const byHolder = live(blockId, now) ?? new Map<string, number>();
  const unbroken = byHolder.has(holder);
  byHolder.set(holder, now + HOLD_MS);
  holds.set(blockId, byHolder);
  return unbroken;
}

export function releaseEditing(blockId: string, holder: string): void {
  const byHolder = holds.get(blockId);
  if (!byHolder) return;
  byHolder.delete(holder);
  if (byHolder.size === 0) holds.delete(blockId);
}

export function isBeingEdited(blockId: string): boolean {
  return live(blockId) !== null;
}
