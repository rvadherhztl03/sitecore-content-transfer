// Spec-exact copy that more than one screen shows; keep each string here so they can't drift apart.

export const ONE_ENV = 'Grant this app access to another environment in Cloud Portal to transfer between environments.';

export const treeWarning = (count: number, target: string) =>
  count === 1 ? `1 item replaces everything below it on ${target}.` : `${count} items replace everything below them on ${target}.`;

export const cancelNote = (target: string) =>
  `Large trees can take a few minutes. You can cancel until the import into ${target} starts; after that the target finishes on its own.`;

/** "A", "A and B", "A, B and C". */
export const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Why a language copy skips an item on a target; `language` as `Chinese (zh-CN)`. */
export const skipReason = (reason: string | undefined, language: string, source: string, target: string) =>
  reason === 'noSourceVersion'
    ? `No ${language} version on ${source}`
    : reason === 'otherItem'
      ? `A different item on ${target}`
      : reason === 'nothingToWrite'
        ? `No ${language} fields to write on ${target}`
        : `Not on ${target}`;

/** A language copy's outcome on one target: "12 added, 3 updated, 4 skipped", and how many failed when some did. */
export const copyCounts = (r: { added: unknown[]; updated: unknown[]; skipped: unknown[]; failed: unknown[] }) =>
  `${r.added.length} added, ${r.updated.length} updated, ${r.skipped.length} skipped${r.failed.length ? `, ${r.failed.length} failed` : ''}`;

/**
 * Whether a language result's list of written items names this row. ponytail: the engine's `added`/`updated` may hold
 * item IDs or paths, so both are matched; keep one once the engine settles it.
 */
export const listed = (list: string[], row: { itemId: string; path: string }) => list.includes(row.itemId) || list.includes(row.path);
