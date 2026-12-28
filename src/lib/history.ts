/* eslint-disable @typescript-eslint/no-explicit-any */
import { backupName } from '@/components/transfer/download';
import { sha256 } from '@/lib/package';
import { isTree } from '@/lib/queue';
import { graphql, type Env, type SdkClient } from '@/lib/sdk';
import type { DataTree, RunCallbacks, StepStatus } from '@/lib/transfer';

/**
 * One run as recorded on a target. `source` is left out for an install, `by` when the host doesn't say who ran it.
 * `language`: the code of the one language a `language` run copied.
 */
export type HistoryEntry = {
  id: string;
  /** The source environment's id, recorded since Run again; older entries only have its name. */
  sourceId?: string;
  kind: 'transfer' | 'install' | 'language';
  language?: string;
  /** When the run started, as an ISO date. */
  at: string;
  by?: string;
  source?: string;
  target: string;
  items: DataTree[];
  result: 'success' | 'fail';
  tookMs?: number;
  itemCount?: number;
  /** The backup taken of this target before the run: its file name and SHA-256, so Restore from backup can check the file. */
  backup?: { name: string; sha256: string };
};

const MODULES = '/sitecore/system/Modules';
export const APP = `${MODULES}/Content Transfer`;
/** Where each target keeps its history: one item per run, the entry as JSON in its `__Long description`. */
export const HISTORY_PATH = `${APP}/History`;
// Sitecore's built-in Folder template (/sitecore/templates/Common/Folder), for the folders and the entries alike.
const FOLDER = '{A87A00B1-E6DB-45AB-8B54-636FEC3B5523}';
const FIELD = '__Long description';

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pad = (n: number) => String(n).padStart(2, '0');

/**
 * The entry's item name, in local time: "2026-11-19 1432 a1b2c3". Digits, spaces and hyphens only, which Sitecore's
 * default item name rules allow (ItemNameValidation; none of the InvalidItemNameChars).
 */
export const historyName = (d: Date, id: string) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())} ${id.slice(0, 6)}`;

const FOLDERS_QUERY = `query HistoryFolder($m: String!, $c: String!, $h: String!) {
  m: item(where: { path: $m, database: "master" }) { itemId }
  c: item(where: { path: $c, database: "master" }) { itemId }
  h: item(where: { path: $h, database: "master" }) { itemId }
}`;

const LIST_QUERY = `query History($path: String!) {
  item(where: { path: $path, database: "master" }) {
    children(first: 1000) { nodes { itemId d: field(name: "${FIELD}") { value } } }
  }
}`;

/**
 * Creates a Folder-template item on `env`'s master under `parent` (an ID), with `value` as its `__Long description`;
 * resolves to its ID. The input goes in as literals, like the lookups in related.ts.
 */
export async function createFolder(client: SdkClient, env: Env, name: string, parent: string, value?: string, sortorder?: number): Promise<string> {
  const s = JSON.stringify;
  const list = [
    ...(value === undefined ? [] : [`{ name: ${s(FIELD)}, value: ${s(value)} }`]),
    ...(sortorder === undefined ? [] : [`{ name: "__Sortorder", value: ${s(String(sortorder))} }`]),
  ];
  const fields = list.length ? `, fields: [${list.join(', ')}]` : '';
  const data = await graphql(
    client,
    env,
    `mutation CreateHistoryItem {
  createItem(input: { name: ${s(name)}, templateId: ${s(FOLDER)}, parent: ${s(parent)}, language: "en"${fields} }) { item { itemId } }
}`,
    {},
  );
  const id: string | undefined = data?.createItem?.item?.itemId;
  if (!id) throw new Error(`${name} wasn't created.`);
  return id;
}

/**
 * Adds an item holding `json` under `${APP}/${folderName}` on `env`, creating the Content Transfer folder and that
 * folder the first time. `at` names the item and sorts it: newest first.
 */
export async function addJsonItem(client: SdkClient, env: Env, folderName: string, id: string, at: string, json: unknown): Promise<void> {
  const path = `${APP}/${folderName}`;
  const found = (await graphql(client, env, FOLDERS_QUERY, { m: MODULES, c: APP, h: path })) ?? {};
  let folder: string | undefined = found.h?.itemId;
  if (!folder) {
    if (!found.m?.itemId) throw new Error(`${MODULES} wasn't found.`);
    const app = found.c?.itemId ?? (await createFolder(client, env, 'Content Transfer', found.m.itemId));
    folder = await createFolder(client, env, folderName, app);
  }
  // Children sort by __Sortorder first: a count down in minutes puts the newest first, so the 1,000 that
  // listJsonItems reads are the latest.
  const sortorder = -Math.floor(new Date(at).getTime() / 60_000);
  await createFolder(client, env, historyName(new Date(at), id), folder, JSON.stringify(json), sortorder);
}

/** The JSON of each item under `path` that parses and passes `ok`, with its item ID; no folder yet is none. */
export async function listJsonItems<T>(client: SdkClient, env: Env, path: string, ok: (v: any) => boolean): Promise<(T & { itemId: string })[]> {
  const data = await graphql(client, env, LIST_QUERY, { path });
  // ponytail: the first 1,000 children only, newest first by __Sortorder (see addJsonItem); page with `after` past that.
  const nodes: { itemId: string; d?: { value?: string } | null }[] = data?.item?.children?.nodes ?? [];
  return nodes.flatMap((n) => {
    try {
      const v = JSON.parse(n.d?.value ?? '');
      return ok(v) ? [{ ...v, itemId: n.itemId }] : [];
    } catch {
      return [];
    }
  });
}

/** Deletes an item by ID (to the recycle bin). */
export async function deleteJsonItem(client: SdkClient, env: Env, itemId: string): Promise<void> {
  const data = await graphql(client, env, `mutation DeleteHistoryItem {
  deleteItem(input: { itemId: ${JSON.stringify(itemId)}, permanently: false }) { successful }
}`, {});
  if (!data?.deleteItem?.successful) throw new Error("The item wasn't deleted.");
}

/** Adds `entry` to `env`'s history, creating the Content Transfer and History folders the first time. */
export const addEntry = (client: SdkClient, env: Env, entry: HistoryEntry) => addJsonItem(client, env, 'History', entry.id, entry.at, entry);

/** `env`'s history, newest first. Entries that aren't readable are skipped, and so are malformed rows; no History folder yet is no runs. */
export async function loadHistory(client: SdkClient, env: Env): Promise<HistoryEntry[]> {
  const entries = await listJsonItems<HistoryEntry>(client, env, HISTORY_PATH, (e) => typeof e?.at === 'string' && typeof e.target === 'string' && Array.isArray(e.items));
  return entries.map((e) => ({ ...e, items: e.items.filter(isTree) })).sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * The newest successful transfer from `source` in `entries` (newest first). Entries recorded before the source id was
 * kept are matched by its name.
 */
export const lastTransferFrom = (entries: HistoryEntry[], source: Env) =>
  entries.find((e) => e.kind === 'transfer' && e.result === 'success' && (e.sourceId ? e.sourceId === source.id : e.source === source.name));

// The signed-in user's name, or email, from the host; nothing when it doesn't say.
async function currentUser(client: SdkClient): Promise<string | undefined> {
  try {
    const res = await client.query('host.user');
    return res?.data?.name || res?.data?.email || undefined;
  } catch {
    return undefined;
  }
}

type Exec = (cb: RunCallbacks, signal: AbortSignal) => Promise<boolean>;

/** What withHistory records of a run. `importAt[k]` is the index of `targets[k]`'s import step (a language run's write step). */
export type RunRecord = {
  kind: HistoryEntry['kind'];
  language?: string;
  source?: Env;
  targets: Env[];
  importAt: number[];
  items: DataTree[];
  /** Known up front for an install; a transfer takes the package's count when it's ready. */
  itemCount?: number;
};

/**
 * Wraps a run's `exec` so that, once it ends, the run is recorded on each target whose import step started (before
 * that, nothing was written there). A target counts as a success when the run succeeded or its Verify step, right after
 * its import, finished (a language run: its write step): in a run that stopped on a later target it got the content. Recording runs in the background,
 * so it never delays or fails the run; a target it can't record on gets one warning in the run's log.
 */
export function withHistory(client: SdkClient, record: RunRecord, exec: Exec): Exec {
  return async (cb, signal) => {
    const at = new Date();
    const status = new Map<number, StepStatus>();
    let itemCount = record.itemCount;
    let ok = false;
    // Each target's backup, by env id, once hashed; a hash that fails just leaves the entry without one.
    const backups = new Map<string, Promise<HistoryEntry['backup']>>();
    try {
      ok = await exec(
        {
          ...cb,
          onStepChange: (i, s) => {
            status.set(i, s);
            cb.onStepChange(i, s);
          },
          onInfo: (info) => {
            itemCount = info.itemCount || undefined;
            cb.onInfo?.(info);
          },
          onBackup: (zip, env) => {
            // ponytail: named in the same tick as the caller's download, so the names match unless a minute turns in between.
            const name = backupName(env.name);
            backups.set(env.id, sha256(zip).then((hash) => ({ name, sha256: hash }), () => undefined));
            cb.onBackup?.(zip, env);
          },
        },
        signal,
      );
      return ok;
    } finally {
      const reached = record.targets.flatMap((env, k) => (status.has(record.importAt[k]) ? [{ env, importAt: record.importAt[k] }] : []));
      const entry = {
        id: crypto.randomUUID().replace(/-/g, ''),
        kind: record.kind,
        language: record.language,
        at: at.toISOString(),
        source: record.source?.name,
        sourceId: record.source?.id,
        items: record.items,
        tookMs: Date.now() - at.getTime(),
        itemCount,
      } as const;
      // A language run has no Verify step: its write step finishing is what counts.
      const doneAt = record.kind === 'language' ? 0 : 1;
      if (reached.length) {
        void currentUser(client).then((by) =>
          Promise.all(
            reached.map(async ({ env, importAt }) =>
              addEntry(client, env, { ...entry, by, backup: await backups.get(env.id), target: env.name, result: ok || status.get(importAt + doneAt) === 'done' ? 'success' : 'fail' }).then(
                () => cb.onLog(`Saved this run to ${env.name}'s history.`, 'info'),
                (e) => cb.onLog(`Couldn't record this run in ${env.name}'s history: ${message(e)}`, 'warning'),
              ),
            ),
          ),
        );
      }
    }
  };
}
