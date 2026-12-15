import { describe, expect, it, vi } from 'vitest';
import { readDraft, readUrlState, saveDraft, saveUrlState } from '@/lib/urlState';
import { fakeClient } from '@/test/fakeClient';

const HOME = { itemPath: '/sitecore/content/Home', scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' } as const;

describe('readUrlState', () => {
  it('reads the saved screen, step and route, keeping the step out of a run', async () => {
    const { client } = fakeClient({ 'application.urlState': () => ({ data: { state: { screen: 'transfer', step: 3, sourceId: 'd', targetIds: ['q', 7] } } }) });
    expect(await readUrlState(client)).toEqual({ screen: 'transfer', step: 2, sourceId: 'd', targetIds: ['q'], envId: undefined });
  });

  it('is null with no state, a state that isn\'t ours, or a host that rejects', async () => {
    for (const handler of [() => ({ data: { state: null } }), () => ({ data: { state: { screen: 'install' } } })]) {
      expect(await readUrlState(fakeClient({ 'application.urlState': handler }).client)).toBeNull();
    }
    // fakeClient has no handler: it rejects, as a host without URL state does.
    expect(await readUrlState(fakeClient({}).client)).toBeNull();
  });
});

describe('saveUrlState', () => {
  it('sends the state, or null to clear it, and ignores a host that rejects', async () => {
    const { client, calls } = fakeClient({ 'application.urlState': () => ({ data: { ok: true } }) });
    saveUrlState(client, { screen: 'history', envId: 'q' });
    saveUrlState(client, null);
    expect(calls.map((c) => [c.kind, c.params])).toEqual([
      ['mutate', { state: { screen: 'history', envId: 'q' } }],
      ['mutate', { state: null }],
    ]);
    expect(() => saveUrlState(fakeClient({}).client, null)).not.toThrow();
    expect(() => saveUrlState({ query: vi.fn(), mutate: () => { throw new Error('no'); } }, null)).not.toThrow();
  });
});

describe('drafts', () => {
  it('keeps the list per source, and an empty list removes it', () => {
    saveDraft('d', [HOME]);
    expect(readDraft('d')).toEqual([HOME]);
    expect(readDraft('q')).toEqual([]);
    saveDraft('d', []);
    expect(readDraft('d')).toEqual([]);
    expect(readDraft(undefined)).toEqual([]);
  });

  it('reads junk as none, and survives storage that throws', () => {
    localStorage.setItem('content-transfer:draft:d', '{oops');
    expect(readDraft('d')).toEqual([]);
    localStorage.setItem('content-transfer:draft:d', JSON.stringify([HOME, { itemPath: 1 }]));
    expect(readDraft('d')).toEqual([HOME]);
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(readDraft('d')).toEqual([]);
    expect(() => saveDraft('d', [HOME])).not.toThrow();
    spy.mockRestore();
    set.mockRestore();
  });
});
