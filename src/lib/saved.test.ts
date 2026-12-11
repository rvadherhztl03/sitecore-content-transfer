// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { SAVED_PATH, deleteSaved, loadSaved, saveTransfer, type SavedTransfer } from '@/lib/saved';
import { fakeClient } from '@/test/fakeClient';
import { historyReply, historyStore } from '@/test/fakeHistory';

const DEV = { id: 'd', name: 'Dev', contextId: 'ctx-dev' };
const GQL = 'xmc.authoring.graphql';
const HOME = { itemPath: '/sitecore/content/Home', scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' } as const;

const saved = (over: Partial<SavedTransfer> = {}): SavedTransfer => ({
  id: 'a1b2c3d4',
  name: 'Weekly news',
  at: '2026-12-01T10:00:00.000Z',
  sourceId: 'd',
  sourceName: 'Dev',
  targetIds: ['q'],
  targetNames: ['QA'],
  trees: [HOME],
  ...over,
});

describe('saved transfers', () => {
  it('saves under Content Transfer/Saved on the source, lists newest first, and deletes', async () => {
    const store = historyStore('ctx-dev');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    await saveTransfer(client, DEV, saved({ id: 'old111', name: 'Old' }));
    await saveTransfer(client, DEV, saved({ id: 'new111', name: 'New', at: '2026-12-02T10:00:00.000Z' }));
    expect(Object.keys(store['ctx-dev']).filter((p) => p.startsWith(`${SAVED_PATH}/`))).toHaveLength(2);
    // Junk next to them is skipped.
    store['ctx-dev'][`${SAVED_PATH}/junk`] = { id: 'x', name: 'junk', value: '{"name":"no list"}' };
    const list = await loadSaved(client, DEV);
    expect(list.map((t) => t.name)).toEqual(['New', 'Old']);
    expect(list[0]).toEqual({ ...saved({ id: 'new111', name: 'New', at: '2026-12-02T10:00:00.000Z' }), itemId: expect.any(String) });
    await deleteSaved(client, DEV, list[0].itemId);
    expect((await loadSaved(client, DEV)).map((t) => t.name)).toEqual(['Old']);
  });

  it('drops malformed rows', async () => {
    const store = historyStore('ctx-dev');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    await saveTransfer(client, DEV, saved({ trees: [HOME, { itemPath: 3 } as never, null as never] }));
    expect((await loadSaved(client, DEV))[0].trees).toEqual([HOME]);
  });

  it('has none before the first save', async () => {
    const { client } = fakeClient({ [GQL]: historyReply(historyStore('ctx-dev')) });
    expect(await loadSaved(client, DEV)).toEqual([]);
  });
});
