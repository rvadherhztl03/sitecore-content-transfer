// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from 'vitest';
import { HISTORY_PATH, addEntry, deleteJsonItem, historyName, lastTransferFrom, listJsonItems, loadHistory, withHistory, type HistoryEntry } from '@/lib/history';
import type { RunCallbacks } from '@/lib/transfer';
import { fakeClient } from '@/test/fakeClient';
import { entriesIn, historyReply, historyStore } from '@/test/fakeHistory';

const DEV = { id: 'd', name: 'Dev', contextId: 'ctx-dev' };
const QA = { id: 'q', name: 'QA', contextId: 'ctx-qa' };
const PROD = { id: 'p', name: 'Prod', contextId: 'ctx-prod' };
const GQL = 'xmc.authoring.graphql';
const HOME = { itemPath: '/sitecore/content/Home', scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' } as const;
const USER = { id: 'u1', name: 'Jane Doe', email: 'jane@acme.com' };

const entry = (over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: 'a1b2c3d4',
  kind: 'transfer',
  at: '2026-11-19T14:32:00.000Z',
  source: 'Dev',
  target: 'QA',
  items: [HOME],
  result: 'success',
  ...over,
});

const callbacks = () => {
  const logs: [string, string][] = [];
  const cb: RunCallbacks = { onLog: (t, type) => logs.push([t, type]), onProgress: vi.fn(), onStepChange: vi.fn(), onInfo: vi.fn() };
  return { cb, logs };
};

describe('historyName', () => {
  it('names the item from the local date and time and a short id, with only characters Sitecore allows', () => {
    const name = historyName(new Date(2026, 10, 9, 8, 5), 'a1b2c3d4e5');
    expect(name).toBe('2026-11-09 0805 a1b2c3');
    // Sitecore's default ItemNameValidation.
    expect(name).toMatch(/^[\w*$][\w\s\-$]*(\(\d{1,}\))?$/);
  });
});

describe('addEntry', () => {
  it('creates the Content Transfer and History folders the first time, with the Folder template, then the entry', async () => {
    const store = historyStore('ctx-qa');
    const { client, calls } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, entry());
    const creates = calls.filter((c) => c.params.body.query.startsWith('mutation')).map((c) => c.params.body.query as string);
    expect(creates).toHaveLength(3);
    for (const q of creates) expect(q).toContain('templateId: "{A87A00B1-E6DB-45AB-8B54-636FEC3B5523}"');
    expect(creates[0]).toContain('name: "Content Transfer", templateId: "{A87A00B1-E6DB-45AB-8B54-636FEC3B5523}", parent: "ctx-qa-modules"');
    expect(Object.keys(store['ctx-qa'])).toContain(HISTORY_PATH);
    expect(entriesIn(store, 'ctx-qa')).toEqual([entry()]);
    expect(creates[2]).toContain('fields: [{ name: "__Long description", value: ');
  });

  it('gives each entry a sort order that counts down in minutes, so the newest run lists first', async () => {
    const store = historyStore('ctx-qa');
    const { client, calls } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, entry());
    const created = calls.map((c) => c.params.body.query as string).filter((q) => q.startsWith('mutation')).pop()!;
    const minutes = Math.floor(new Date(entry().at).getTime() / 60_000);
    expect(created).toContain(`{ name: "__Sortorder", value: "-${minutes}" }`);
  });

  it('adds to an existing History folder without creating folders', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, entry({ id: 'first1' }));
    const { client: again, calls } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(again, QA, entry({ id: 'second' }));
    expect(calls.filter((c) => c.params.body.query.startsWith('mutation'))).toHaveLength(1);
    expect(entriesIn(store, 'ctx-qa').map((e) => e.id)).toEqual(['first1', 'second']);
  });

  it('keeps quotes, backslashes and new lines in the entry intact', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    const odd = entry({ by: 'O"Brien \\ x\ny', items: [{ ...HOME, itemPath: '/sitecore/content/"Quoted"' }] });
    await addEntry(client, QA, odd);
    expect(entriesIn(store, 'ctx-qa')).toEqual([odd]);
  });

  it('fails when the target has no /sitecore/system/Modules', async () => {
    const { client } = fakeClient({ [GQL]: historyReply({}) });
    await expect(addEntry(client, QA, entry())).rejects.toThrow("/sitecore/system/Modules wasn't found.");
  });
});

describe('loadHistory', () => {
  it('lists the entries newest first and skips unreadable ones', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, entry({ id: 'older1', at: '2026-11-18T09:00:00.000Z' }));
    await addEntry(client, QA, entry({ id: 'newer1', at: '2026-11-19T09:00:00.000Z' }));
    store['ctx-qa'][`${HISTORY_PATH}/junk`] = { id: 'x', name: 'junk', value: 'not json' };
    store['ctx-qa'][`${HISTORY_PATH}/empty`] = { id: 'y', name: 'empty' };
    expect((await loadHistory(client, QA)).map((e) => e.id)).toEqual(['newer1', 'older1']);
  });

  it("drops an entry's malformed rows", async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, entry({ items: [HOME, { itemPath: '/x' } as never] }));
    expect((await loadHistory(client, QA))[0].items).toEqual([HOME]);
  });

  it('has no runs when the History folder does not exist yet', async () => {
    const { client } = fakeClient({ [GQL]: historyReply(historyStore('ctx-qa')) });
    expect(await loadHistory(client, QA)).toEqual([]);
  });

  it('fails with the API error', async () => {
    const { client } = fakeClient({ [GQL]: () => ({ data: { errors: [{ message: 'Access denied' }] } }) });
    await expect(loadHistory(client, QA)).rejects.toThrow('Access denied');
  });
});

describe('listJsonItems and deleteJsonItem', () => {
  it('lists each item with its ID, and deletes one by ID', async () => {
    const store = historyStore('ctx-qa');
    const { client, calls } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, entry({ id: 'one111' }));
    const [item] = await listJsonItems<HistoryEntry>(client, QA, HISTORY_PATH, () => true);
    expect(item).toEqual({ ...entry({ id: 'one111' }), itemId: expect.any(String) });
    await deleteJsonItem(client, QA, item.itemId);
    expect(calls.at(-1)!.params.body.query).toContain(`deleteItem(input: { itemId: "${item.itemId}", permanently: false })`);
    expect(await loadHistory(client, QA)).toEqual([]);
  });

  it('fails when the item wasn\'t deleted', async () => {
    const { client } = fakeClient({ [GQL]: historyReply(historyStore('ctx-qa')) });
    await expect(deleteJsonItem(client, QA, 'nope')).rejects.toThrow("The item wasn't deleted.");
  });
});

describe('lastTransferFrom', () => {
  it('finds the newest successful full transfer from the source, by id or, for older entries, by name', () => {
    const list = [
      entry({ id: 'lang', kind: 'language', sourceId: 'd' }),
      entry({ id: 'fail', result: 'fail', sourceId: 'd' }),
      entry({ id: 'other', sourceId: 'x', source: 'Dev' }),
      entry({ id: 'ok', sourceId: 'd' }),
      entry({ id: 'older' }),
    ];
    expect(lastTransferFrom(list, DEV)?.id).toBe('ok');
    expect(lastTransferFrom(list.slice(4), DEV)?.id).toBe('older');
    expect(lastTransferFrom(list, PROD)).toBeUndefined();
  });
});

describe('withHistory', () => {
  // A transfer to QA then Prod: QA imports at step 2, Prod at step 5. `upTo` is the last step that starts.
  const fakeRun = (upTo: number, ok = upTo >= 5) => async (cb: RunCallbacks) => {
    for (let i = 0; i <= upTo; i++) cb.onStepChange(i, 'running');
    cb.onInfo?.({ chunkCount: 2, itemCount: 7 });
    return ok;
  };
  const record = { kind: 'transfer', source: DEV, targets: [QA, PROD], importAt: [2, 5], items: [HOME] } as const;

  it('records the run on every target whose import started, with who ran it and the package count', async () => {
    const store = historyStore('ctx-qa', 'ctx-prod');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    const { cb } = callbacks();
    expect(await withHistory(client, record, fakeRun(6))(cb, new AbortController().signal)).toBe(true);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-prod')).toHaveLength(1));
    const [qa] = entriesIn(store, 'ctx-qa');
    expect(qa).toEqual({ ...qa, kind: 'transfer', by: 'Jane Doe', source: 'Dev', sourceId: 'd', target: 'QA', items: [HOME], result: 'success', itemCount: 7 });
    expect(qa.tookMs).toBeGreaterThanOrEqual(0);
    expect(entriesIn(store, 'ctx-prod')[0]).toEqual({ ...qa, target: 'Prod' });
    // The callbacks still reach the run.
    expect(cb.onStepChange).toHaveBeenCalledWith(6, 'running');
    expect(cb.onInfo).toHaveBeenCalledWith({ chunkCount: 2, itemCount: 7 });
  });

  it('records a failed run only on the targets it got as far as the import on', async () => {
    const store = historyStore('ctx-qa', 'ctx-prod');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    expect(await withHistory(client, record, fakeRun(4))(callbacks().cb, new AbortController().signal)).toBe(false);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-qa')).toHaveLength(1));
    expect(entriesIn(store, 'ctx-qa')[0].result).toBe('fail');
    expect(entriesIn(store, 'ctx-prod')).toEqual([]);
  });

  it('in a run that stopped on a later target, records the earlier one, verified, as a success', async () => {
    const store = historyStore('ctx-qa', 'ctx-prod');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    const stopsOnProd = async (cb: RunCallbacks) => {
      for (let i = 0; i <= 4; i++) cb.onStepChange(i, 'running'), cb.onStepChange(i, 'done');
      cb.onStepChange(5, 'running');
      cb.onStepChange(5, 'fail');
      return false;
    };
    expect(await withHistory(client, record, stopsOnProd)(callbacks().cb, new AbortController().signal)).toBe(false);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-prod')).toHaveLength(1));
    expect(entriesIn(store, 'ctx-qa')[0].result).toBe('success');
    expect(entriesIn(store, 'ctx-prod')[0].result).toBe('fail');
  });

  it('records nothing when no import started', async () => {
    const { client, calls } = fakeClient({ [GQL]: historyReply({}) });
    await withHistory(client, record, fakeRun(1))(callbacks().cb, new AbortController().signal);
    await new Promise((r) => setTimeout(r));
    expect(calls).toEqual([]);
  });

  it('uses the email when the host gives no name, and leaves `by` out when it gives nothing', async () => {
    const store = historyStore('ctx-qa');
    const one = { ...record, targets: [QA], importAt: [2] };
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: { ...USER, name: '' } }) });
    await withHistory(client, one, fakeRun(2, true))(callbacks().cb, new AbortController().signal);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-qa')).toHaveLength(1));
    const { client: anon } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => Promise.reject(new Error('no user')) });
    await withHistory(anon, one, fakeRun(2, true))(callbacks().cb, new AbortController().signal);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-qa')).toHaveLength(2));
    expect(entriesIn(store, 'ctx-qa').map((e) => e.by)).toEqual(['jane@acme.com', undefined]);
  });

  it("doesn't wait for the history: the run ends while recording is still going", async () => {
    const { client } = fakeClient({ [GQL]: () => new Promise(() => {}), 'host.user': () => ({ data: USER }) });
    expect(await withHistory(client, record, fakeRun(6))(callbacks().cb, new AbortController().signal)).toBe(true);
  });

  it('logs each target it saved the run on, and one warning per target it could not, and the run still succeeds', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    const { cb, logs } = callbacks();
    expect(await withHistory(client, record, fakeRun(6))(cb, new AbortController().signal)).toBe(true);
    await vi.waitFor(() => expect(logs).toHaveLength(2));
    expect(logs).toEqual(
      expect.arrayContaining([
        ["Saved this run to QA's history.", 'info'],
        ["Couldn't record this run in Prod's history: /sitecore/system/Modules wasn't found.", 'warning'],
      ]),
    );
    expect(entriesIn(store, 'ctx-qa')).toHaveLength(1);
  });

  it('records a run whose exec throws as failed, and passes the throw on', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    const boom = async (cb: RunCallbacks) => {
      cb.onStepChange(2, 'running');
      throw new Error('boom');
    };
    await expect(withHistory(client, { ...record, targets: [QA], importAt: [2] }, boom)(callbacks().cb, new AbortController().signal)).rejects.toThrow('boom');
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-qa')).toHaveLength(1));
    expect(entriesIn(store, 'ctx-qa')[0].result).toBe('fail');
  });

  it('records a language run with its language, each target by its write step', async () => {
    const store = historyStore('ctx-qa', 'ctx-prod');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    // Read at 0, write QA at 1, write Prod at 2: QA wrote everything, Prod had a failure.
    const copy = async (cb: RunCallbacks) => {
      cb.onStepChange(0, 'done');
      cb.onStepChange(1, 'running'), cb.onStepChange(1, 'done');
      cb.onStepChange(2, 'running'), cb.onStepChange(2, 'fail');
      return false;
    };
    const language = { kind: 'language', language: 'zh-CN', source: DEV, targets: [QA, PROD], importAt: [1, 2], items: [HOME] } as const;
    await withHistory(client, language, copy)(callbacks().cb, new AbortController().signal);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-prod')).toHaveLength(1));
    expect(entriesIn(store, 'ctx-qa')[0]).toMatchObject({ kind: 'language', language: 'zh-CN', target: 'QA', result: 'success' });
    expect(entriesIn(store, 'ctx-prod')[0]).toMatchObject({ kind: 'language', language: 'zh-CN', result: 'fail' });
  });

  it('keeps an install count given up front', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    const install = { kind: 'install', targets: [QA], importAt: [2], items: [HOME], itemCount: 2 } as const;
    await withHistory(client, install, async (cb) => (cb.onStepChange(2, 'running'), true))(callbacks().cb, new AbortController().signal);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-qa')).toHaveLength(1));
    const [e] = entriesIn(store, 'ctx-qa');
    expect(e).toEqual({ ...e, kind: 'install', target: 'QA', itemCount: 2 });
    expect(e).not.toHaveProperty('source');
  });

  it("records each target's backup by name and SHA-256, also in a failed run, and leaves it out with no backup", async () => {
    const store = historyStore('ctx-qa', 'ctx-prod');
    const { client } = fakeClient({ [GQL]: historyReply(store), 'host.user': () => ({ data: USER }) });
    const { cb } = callbacks();
    cb.onBackup = vi.fn();
    const zip = new Blob(['aa']);
    // QA is backed up and imports; Prod isn't backed up, then imports and fails.
    const run = async (c: RunCallbacks) => {
      c.onBackup?.(zip, QA);
      for (let i = 0; i <= 5; i++) c.onStepChange(i, 'running');
      return false;
    };
    expect(await withHistory(client, record, run)(cb, new AbortController().signal)).toBe(false);
    await vi.waitFor(() => expect(entriesIn(store, 'ctx-prod')).toHaveLength(1));
    // The run's own onBackup still gets the zip.
    expect(cb.onBackup).toHaveBeenCalledWith(zip, QA);
    const [qa] = entriesIn(store, 'ctx-qa');
    expect(qa.result).toBe('fail');
    expect(qa.backup).toEqual({ name: expect.stringMatching(/^backup-QA-\d{4}-\d\d-\d\d-\d{4}\.zip$/), sha256: '961b6dd3ede3cb8ecbaacbd68de040cd78eb2ed5889130cceb4c49268ea4d506' });
    expect(entriesIn(store, 'ctx-prod')[0]).not.toHaveProperty('backup');
  });
});
