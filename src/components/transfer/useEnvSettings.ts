import { needsTypedConfirm } from '@/components/transfer/ReviewStep';
import type { Env, SdkClient } from '@/lib/sdk';
import { loadSettings, saveSettings, type EnvSettings } from '@/lib/settings';
import type { DataTree } from '@/lib/transfer';
import { useEffect, useMemo, useRef, useState } from 'react';

// One environment's read: its settings (null: it has none) and, when the last read failed, why. A failed read keeps
// the settings an earlier read found.
type Entry = { status: 'loading' | 'done' | 'failed'; settings?: EnvSettings | null; error?: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const withEntry = (env: Env, entry: Entry | undefined): Env => {
  const s = entry?.settings;
  return { ...env, ...(s && { role: s.role, blockAsTarget: s.blockAsTarget }), settings: entry?.status ?? 'loading' };
};

/**
 * Reads each environment's own settings once (again when the list changes) and returns the environments with their
 * configured `role` and `blockAsTarget`, and `settings`: still loading, done (none read keeps the guess from the name)
 * or failed. `failed` lists the environments whose read failed, with why, and `retry` reads those again. `reload` reads
 * the given environments again (Start does, just before writing) and resolves to them as read now. `save` writes a
 * change to an environment's settings, then applies what it holds now.
 */
export function useEnvSettings(client: SdkClient | null, envs: Env[]) {
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const read = (env: Env): Promise<Entry> =>
    loadSettings(client!, env).then(
      (settings): Entry => ({ status: 'done', settings }),
      (e): Entry => ({ status: 'failed', error: message(e) }),
    );
  const apply = (id: string, entry: Entry) => {
    if (mounted.current) setEntries((m) => ({ ...m, [id]: entry.status === 'failed' ? { settings: m[id]?.settings, ...entry } : entry }));
  };

  const ids = envs.map((e) => `${e.id}:${e.contextId}`).join('|');
  useEffect(() => {
    if (!client) return;
    for (const env of envs) void read(env).then((entry) => apply(env.id, entry));
    // `ids` stands for the environments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ids]);

  const withSettings = useMemo(() => (client ? envs.map((e) => withEntry(e, entries[e.id])) : envs), [client, envs, entries]);

  const failed = withSettings.flatMap((e) => (e.settings === 'failed' ? [{ env: e, error: entries[e.id]?.error ?? '' }] : []));

  const retry = () => {
    for (const { env } of failed) {
      setEntries((m) => ({ ...m, [env.id]: { ...m[env.id], status: 'loading' } }));
      void read(env).then((entry) => apply(env.id, entry));
    }
  };

  const reload = (list: Env[]): Promise<Env[]> =>
    Promise.all(
      list.map(async (env) => {
        const entry = await read(env);
        apply(env.id, entry);
        const base = envs.find((e) => e.id === env.id) ?? env;
        return withEntry(base, entry.status === 'failed' ? { settings: entries[env.id]?.settings, ...entry } : entry);
      }),
    );

  const save = async (env: Env, change: Partial<EnvSettings>) => {
    apply(env.id, { status: 'done', settings: await saveSettings(client!, env, change) });
  };

  return { envs: withSettings, failed, retry, reload: client ? reload : undefined, save: client ? save : undefined };
}

/**
 * Why Start has to stop, given its `targets` as just read again (see reload): one is now blocked as a target, or now
 * needs its name typed (marked as production, or its settings can't be read) and it wasn't. `confirmed`: the ids of
 * the targets whose name was typed; `trees`: the rows as they write (none for a one-language copy). Null: go ahead.
 */
export function settingsStop(targets: Env[], confirmed: string[], trees: DataTree[]): string | null {
  const blocked = targets.find((t) => t.blockAsTarget);
  if (blocked) return `${blocked.name} has just been blocked as a target in its settings, so nothing was sent. Pick another target.`;
  const unconfirmed = targets.find((t) => needsTypedConfirm(t, trees) && !confirmed.includes(t.id));
  if (!unconfirmed) return null;
  const why = unconfirmed.settings === 'failed' ? "Its settings couldn't be read again" : 'It has just been marked as production';
  return `${why}, so nothing was sent to ${unconfirmed.name}. Type its name to confirm, then start again.`;
}
