import type { CopyLanguage } from '@/components/transfer/LanguagePlan';
import type { Preflight } from '@/components/transfer/usePreflight';
import { codeOf, languageLabel, languagesIn } from '@/lib/checks';
import { missingSupport, planTarget, probeLanguageApi, sourceItems, type LanguageApi, type LanguageRow } from '@/lib/language';
import type { Env, SdkClient } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';
import { useEffect, useState } from 'react';

/** What an environment's authoring API can do for a language copy; `gaps` is empty when it can do it all. */
export type ProbeState = { status: 'checking' } | { status: 'done'; api: LanguageApi; gaps: string[] } | { status: 'failed'; error: string };
/**
 * What one target gets: each item's add, update or skip. `truncated`: items were left out, past LANGUAGE_LIMIT or, with
 * `wide`, below a folder with more children than one read gives (sourceItems).
 */
export type TargetPlan = { status: 'checking' } | { status: 'done'; rows: LanguageRow[]; truncated: boolean; wide?: boolean } | { status: 'failed'; error: string };
/** Review's language plan: each environment's probe (source and targets) and each target's plan, by environment id. */
export type LanguagePlan = { probes: Record<string, ProbeState>; targets: Record<string, TargetPlan> };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const CHECKING = { status: 'checking' } as const;

/**
 * Plans a one-language copy for Review: probes the authoring API on the source and each target, reads the source's
 * items once and plans each target from them, all in parallel; each result shows as soon as it's ready. Runs again
 * whenever the route, list or language changes, and a result for an older one is never returned. Without a source,
 * targets, items or language it doesn't run and returns undefined.
 */
export function useLanguagePlan(client: SdkClient, source: Env | undefined, targets: Env[], trees: DataTree[], language: string | undefined): LanguagePlan | undefined {
  const key = source && targets.length && trees.length && language ? JSON.stringify([source.id, targets.map((t) => t.id), trees, language]) : null;
  const [result, setResult] = useState<{ key: string } & LanguagePlan>();

  useEffect(() => {
    if (!key) return;
    const ctrl = new AbortController();
    const set = (part: 'probes' | 'targets', id: string, value: ProbeState | TargetPlan) =>
      !ctrl.signal.aborted &&
      setResult((r) => {
        const base = r?.key === key ? r : { key, probes: {}, targets: {} };
        return { ...base, [part]: { ...base[part], [id]: value } };
      });
    for (const env of [source!, ...targets]) {
      probeLanguageApi(client, env).then(
        (api) => set('probes', env.id, { status: 'done', api, gaps: missingSupport(api) }),
        (e) => set('probes', env.id, { status: 'failed', error: message(e) }),
      );
    }
    // One read of the source serves every target.
    sourceItems(client, source!, trees, language!, ctrl.signal).then(
      ({ items, truncated, wide }) => {
        for (const t of targets) {
          planTarget(client, t, items, language!).then(
            (rows) => set('targets', t.id, { status: 'done', rows, truncated, wide }),
            (e) => set('targets', t.id, { status: 'failed', error: message(e) }),
          );
        }
      },
      (e) => targets.forEach((t) => set('targets', t.id, { status: 'failed', error: message(e) })),
    );
    return () => ctrl.abort();
    // The key stands for the source, targets, list and language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!key) return undefined;
  const values: LanguagePlan = result?.key === key ? result : { probes: {}, targets: {} };
  return {
    probes: Object.fromEntries([source!, ...targets].map((e) => [e.id, values.probes[e.id] ?? CHECKING])),
    targets: Object.fromEntries(targets.map((t) => [t.id, values.targets[t.id] ?? CHECKING])),
  };
}

/** Whether `languages` (a target's missing languages, from the pre-flight check) names `code`. */
export const lacks = (p: Preflight | undefined, code: string) =>
  p?.status === 'done' && !!p.languages?.some((l) => l.code.toLowerCase() === code.toLowerCase());

/**
 * Whether a one-language copy can start: every environment's probe found what the copy needs, every target is planned,
 * and every target's check has finished and found the language there. A check that failed, or a language check that
 * couldn't run, keeps it off: the copy can't write a language the target doesn't have.
 */
export function canCopy(plan: LanguagePlan | undefined, preflights: Record<string, Preflight> | undefined, targets: Env[], code: string): boolean {
  if (!plan) return false;
  const probed = Object.values(plan.probes).every((p) => p.status === 'done' && !p.gaps.length);
  const planned = Object.values(plan.targets).every((t) => t.status === 'done');
  const languages = targets.every((t) => {
    const p = preflights?.[t.id];
    return p?.status === 'done' && !!p.languages && !lacks(p, code);
  });
  return probed && planned && languages;
}

/** An environment's languages, for the language select: loading, the list, or why it couldn't be read. */
export type Languages = { status: 'loading' } | { status: 'done'; list: CopyLanguage[] } | { status: 'failed'; error: string };

/** `env`'s languages (Sites API `listLanguages`), read once per environment; undefined without one. */
export function useLanguages(client: SdkClient, env: Env | undefined): Languages | undefined {
  const [result, setResult] = useState<{ id: string; value: Languages }>();
  useEffect(() => {
    if (!env) return;
    let live = true;
    languagesIn(client, env).then(
      (list) => live && setResult({ id: env.id, value: { status: 'done', list: list.map((l) => ({ code: codeOf(l), label: languageLabel(l) })) } }),
      (e) => live && setResult({ id: env.id, value: { status: 'failed', error: message(e) } }),
    );
    return () => {
      live = false;
    };
  }, [client, env]);
  if (!env) return undefined;
  return result?.id === env.id ? result.value : { status: 'loading' };
}

/** What a language copy backs up on a target: the items it adds or updates there, each on its own. */
export const languageBackup = (t: TargetPlan | undefined): DataTree[] =>
  t?.status === 'done'
    ? t.rows.filter((r) => r.action !== 'skip').map((r): DataTree => ({ itemPath: r.path, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' }))
    : [];
