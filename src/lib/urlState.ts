import type { SdkClient } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';

/** Where the app is, kept in the host's URL so a reload or a shared link reopens it. Small: 1 KB encoded at most.
 * `envId`: the environment Transfer history shows. */
export type UrlState = { screen: 'transfer' | 'export' | 'history'; step?: number; sourceId?: string; targetIds?: string[]; envId?: string };

const SCREENS = ['transfer', 'export', 'history'];

/** The saved state, or null when there's none, it isn't ours, or the host doesn't support URL state. */
export async function readUrlState(client: SdkClient): Promise<UrlState | null> {
  try {
    const res = await client.query('application.urlState');
    const s = res?.data?.state;
    if (!s || !SCREENS.includes(s.screen)) return null;
    return {
      screen: s.screen,
      // Never back into a run: Review at most.
      step: Number.isInteger(s.step) ? Math.min(Math.max(s.step, 0), 2) : undefined,
      sourceId: typeof s.sourceId === 'string' ? s.sourceId : undefined,
      envId: typeof s.envId === 'string' ? s.envId : undefined,
      targetIds: Array.isArray(s.targetIds) ? s.targetIds.filter((id: unknown): id is string => typeof id === 'string') : undefined,
    };
  } catch {
    return null;
  }
}

/** Saves the state (null clears it). Hosts without URL state reject; that's ignored. */
export function saveUrlState(client: SdkClient, state: UrlState | null): void {
  try {
    void Promise.resolve(client.mutate('application.urlState', { params: { state } })).catch(() => {});
  } catch {
    // A host that throws synchronously: same as rejecting.
  }
}

// The list being built isn't URL state (too big): it's kept in this browser, per source environment.
const draftKey = (sourceId: string) => `content-transfer:draft:${sourceId}`;

/** The unsent list for this source, or none. Storage can be blocked or hold anything: both read as none. */
export function readDraft(sourceId: string | undefined): DataTree[] {
  if (!sourceId) return [];
  try {
    const v = JSON.parse(localStorage.getItem(draftKey(sourceId)) ?? '[]');
    return Array.isArray(v) ? v.filter((t) => typeof t?.itemPath === 'string' && typeof t.scope === 'string' && typeof t.mergeStrategy === 'string') : [];
  } catch {
    return [];
  }
}

/** Keeps `trees` as this source's draft; an empty list removes it. */
export function saveDraft(sourceId: string | undefined, trees: DataTree[]): void {
  if (!sourceId) return;
  try {
    if (trees.length) localStorage.setItem(draftKey(sourceId), JSON.stringify(trees));
    else localStorage.removeItem(draftKey(sourceId));
  } catch {
    // Full or blocked storage: the draft just isn't kept.
  }
}
