import { scanLanguages, scanLocks, scanWorkflow, type LockedItem, type MissingLanguage, type UnapprovedItem } from '@/lib/checks';
import { findDrift, type Drift } from '@/lib/drift';
import { runPreflight, type ItemCheck } from '@/lib/preflight';
import { scanDefinitions, scanRelated, type Definition, type RelatedItem } from '@/lib/related';
import type { Env, SdkClient } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';
import { useEffect, useRef, useState } from 'react';

export type Preflight =
  | { status: 'checking' }
  /**
   * Each side scan's result is left out when it failed, and its `...Error` then says why: `related` (related-content
   * scan), `definitions` (template and rendering check), `languages` (languages the target lacks), `locked` (items
   * locked on the target) and `unapproved` (items not in a final workflow state on the source).
   */
  | {
      status: 'done';
      checks: Map<string, ItemCheck>;
      related?: RelatedItem[];
      relatedError?: string;
      definitions?: Definition[];
      definitionsError?: string;
      languages?: MissingLanguage[];
      languagesError?: string;
      locked?: LockedItem[];
      lockedError?: string;
      unapproved?: UnapprovedItem[];
      unapprovedError?: string;
      /** Checks this target again, keeping this result on show until the new one is ready; resolves then. */
      recheck?(): Promise<void>;
    }
  | { status: 'failed'; error: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// A side scan's result, or why it failed: its failure is reported rather than failing the check.
const settle = <T>(scan: Promise<T>): Promise<{ value?: T; error?: string }> => scan.then((value) => ({ value }), (e) => ({ error: message(e) }));

// One target's check: the pre-flight check itself, with the side scans alongside it. The related-content scan reads
// the items in `language` (a one-language copy), or in their default language.
async function check(client: SdkClient, source: Env, target: Env, trees: DataTree[], language?: string): Promise<Preflight> {
  try {
    const [checks, related, defs, languages, locked, workflow] = await Promise.all([
      runPreflight(client, source, target, trees),
      settle(scanRelated(client, source, target, trees, language)),
      settle(scanDefinitions(client, source, target, trees)),
      settle(scanLanguages(client, source, target)),
      settle(scanLocks(client, target, trees)),
      settle(scanWorkflow(client, source, trees)),
    ]);
    return {
      status: 'done',
      checks,
      related: related.value,
      relatedError: related.error,
      definitions: defs.value,
      definitionsError: defs.error,
      languages: languages.value,
      languagesError: languages.error,
      locked: locked.value,
      lockedError: locked.error,
      unapproved: workflow.value,
      unapprovedError: workflow.error,
    };
  } catch (e) {
    return { status: 'failed', error: message(e) };
  }
}

/**
 * Checks each target for the route and list, in parallel, again whenever any of them changes; each target's result
 * shows as soon as it's ready (keyed by target id). A finished check can be run again on its own (`recheck`). Without a
 * source, targets or items it doesn't run and returns undefined; a result for an older route or list is never returned.
 * `language`: the one language a copy writes, which the related-content scan reads the items in.
 */
export function usePreflights(
  client: SdkClient | null,
  source: Env | undefined,
  targets: Env[],
  trees: DataTree[],
  language?: string,
): Record<string, Preflight> | undefined {
  const key = client && source && targets.length && trees.length ? JSON.stringify([source.id, targets.map((t) => t.id), trees, language]) : null;
  const [result, setResult] = useState<{ key: string; values: Record<string, Preflight> }>();
  // The key whose results are still wanted, so a check that finishes for an older route or list is dropped.
  const live = useRef<string | null>(null);

  const run = (target: Env): Promise<void> =>
    check(client!, source!, target, trees, language).then((value) => {
      if (live.current !== key) return;
      const next = value.status === 'done' ? { ...value, recheck: () => run(target) } : value;
      setResult((r) => ({ key: key!, values: { ...(r?.key === key ? r.values : {}), [target.id]: next } }));
    });

  useEffect(() => {
    if (!key) return;
    live.current = key;
    for (const target of targets) void run(target);
    return () => {
      live.current = null;
      // The results go with the key: the same route and list coming back (Try again) are checked afresh, so the drift
      // check at Start compares with what the target holds now.
      setResult(undefined);
    };
    // The key stands for the source, targets, list and language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!key) return undefined;
  const values = result?.key === key ? result.values : {};
  return Object.fromEntries(targets.map((t) => [t.id, values[t.id] ?? { status: 'checking' }]));
}

/**
 * The drift check at Start: `pass` reads the picked items on each target again and resolves false when any changed since
 * that target's finished pre-flight check (a target whose check didn't finish is skipped). `found(preflights)` gives
 * what changed, per target id, while the check it compared with is still the one on show: re-running a target's check
 * (or changing the list) clears its list. A target that can't be read again counts as unchanged.
 */
export function useDrift(client: SdkClient | null) {
  const [checking, setChecking] = useState(false);
  const [seen, setSeen] = useState<Record<string, { against: Preflight; drift: Drift[] }>>({});

  const pass = async (preflights: Record<string, Preflight> | undefined, targets: Env[]): Promise<boolean> => {
    const done = targets.flatMap((t) => {
      const p = preflights?.[t.id];
      return p?.status === 'done' ? [{ t, p }] : [];
    });
    if (!client || !done.length) return true;
    setChecking(true);
    try {
      // ponytail: a failed re-read doesn't block Start, as a failed pre-flight check doesn't.
      const drifts = await Promise.all(done.map(({ t, p }) => findDrift(client, t, p.checks).catch((): Drift[] => [])));
      setSeen(Object.fromEntries(done.map(({ t, p }, i) => [t.id, { against: p, drift: drifts[i] }])));
      return drifts.every((d) => !d.length);
    } finally {
      setChecking(false);
    }
  };

  const found = (preflights: Record<string, Preflight> | undefined): Record<string, Drift[]> =>
    Object.fromEntries(Object.entries(seen).filter(([id, s]) => s.drift.length && preflights?.[id] === s.against).map(([id, s]) => [id, s.drift]));

  return { checking, pass, found };
}

/** usePreflights for one target. */
export function usePreflight(client: SdkClient | null, source: Env | undefined, target: Env | undefined, trees: DataTree[]): Preflight | undefined {
  return usePreflights(client, source, target ? [target] : [], trees)?.[target!.id];
}
