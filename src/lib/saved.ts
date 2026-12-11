import { APP, addJsonItem, deleteJsonItem, listJsonItems } from '@/lib/history';
import { isTree } from '@/lib/queue';
import type { Env, SdkClient } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';

/**
 * A named transfer, kept on its source environment so anyone on the team can open it again. Environments are
 * recorded by id, with their names for display.
 */
export type SavedTransfer = {
  id: string;
  name: string;
  /** When it was saved, as an ISO date. */
  at: string;
  sourceId: string;
  sourceName: string;
  targetIds: string[];
  targetNames: string[];
  trees: DataTree[];
  /** The one language a language copy copies; left out for a full transfer. */
  language?: string;
};

/** Where each source keeps its saved transfers: one item per transfer, as JSON in its `__Long description`. */
export const SAVED_PATH = `${APP}/Saved`;

/** Saves `t` on its source, `env`. */
export const saveTransfer = (client: SdkClient, env: Env, t: SavedTransfer) => addJsonItem(client, env, 'Saved', t.id, t.at, t);

/** `env`'s saved transfers, newest first, each with the ID of the item that holds it (for Delete). Malformed rows are dropped. */
export async function loadSaved(client: SdkClient, env: Env) {
  const list = await listJsonItems<SavedTransfer>(
    client,
    env,
    SAVED_PATH,
    (v) => typeof v?.name === 'string' && typeof v.sourceId === 'string' && Array.isArray(v.trees) && Array.isArray(v.targetIds),
  );
  return list.map((t) => ({ ...t, trees: t.trees.filter(isTree) })).sort((a, b) => b.at.localeCompare(a.at));
}

export const deleteSaved = (client: SdkClient, env: Env, itemId: string) => deleteJsonItem(client, env, itemId);
