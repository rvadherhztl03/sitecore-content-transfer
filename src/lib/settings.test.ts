// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { SETTINGS_PATH, loadSettings, parseSettings, saveSettings } from '@/lib/settings';
import { fakeClient } from '@/test/fakeClient';
import { settingsReply } from '@/test/fakeSettings';

const QA = { id: 'q', name: 'QA', contextId: 'ctx-qa' };
const GQL = 'xmc.authoring.graphql';
const MODULES = '/sitecore/system/Modules';

describe('parseSettings', () => {
  it('reads a role and the block flag, and nothing else', () => {
    expect(parseSettings('{"role":"prod","blockAsTarget":true,"x":1}', 'q')).toEqual({ role: 'prod', blockAsTarget: true });
    expect(parseSettings('{"role":"dev","blockAsTarget":false}', 'q')).toEqual({ role: 'dev' });
  });
  it('is null for anything else', () => {
    for (const v of [undefined, null, '', 'nope', '{"role":"live"}', '[]']) expect(parseSettings(v, 'q')).toBeNull();
  });
  it("ignores another environment's settings (copied over by a transfer), and accepts JSON without an id", () => {
    expect(parseSettings('{"role":"dev","id":"other"}', 'q')).toBeNull();
    expect(parseSettings('{"role":"dev","id":"q"}', 'q')).toEqual({ role: 'dev' });
    expect(parseSettings('{"role":"dev"}', 'q')).toEqual({ role: 'dev' });
  });
});

describe('loadSettings / saveSettings', () => {
  it('has none until saved, then creates the Content Transfer folder and the Settings item once', async () => {
    const store: Record<string, { id: string; value?: string }> = { [MODULES]: { id: 'mod' } };
    const { client, calls } = fakeClient({ [GQL]: settingsReply(store) });
    expect(await loadSettings(client, QA)).toBeNull();
    expect(await saveSettings(client, QA, { role: 'prod' })).toEqual({ role: 'prod' });
    expect(Object.keys(store)).toEqual([MODULES, '/sitecore/system/Modules/Content Transfer', SETTINGS_PATH]);
    expect(JSON.parse(store[SETTINGS_PATH].value!)).toEqual({ role: 'prod', id: 'q' });
    expect(await loadSettings(client, QA)).toEqual({ role: 'prod' });
    // A second save updates the item instead of creating another.
    await saveSettings(client, QA, { role: 'test', blockAsTarget: true });
    expect(await loadSettings(client, QA)).toEqual({ role: 'test', blockAsTarget: true });
    const mutations = calls.map((c) => c.params.body.query as string).filter((q) => q.startsWith('mutation'));
    expect(mutations.map((q) => q.split(' ')[1])).toEqual(['CreateHistoryItem', 'CreateHistoryItem', 'UpdateSettingsItem']);
    expect(calls.every((c) => c.params.query.sitecoreContextId === 'ctx-qa')).toBe(true);
  });

  it('changes only the field being set, keeping what else is stored', async () => {
    const store = { [SETTINGS_PATH]: { id: 's', value: '{"role":"prod","note":"kept"}' } };
    const { client } = fakeClient({ [GQL]: settingsReply(store) });
    expect(await saveSettings(client, QA, { blockAsTarget: true })).toEqual({ role: 'prod', blockAsTarget: true });
    expect(JSON.parse(store[SETTINGS_PATH].value)).toEqual({ role: 'prod', note: 'kept', blockAsTarget: true, id: 'q' });
  });

  it("starts over from another environment's settings", async () => {
    const store = { [SETTINGS_PATH]: { id: 's', value: '{"role":"prod","blockAsTarget":true,"id":"other"}' } };
    const { client } = fakeClient({ [GQL]: settingsReply(store) });
    expect(await loadSettings(client, QA)).toBeNull();
    expect(await saveSettings(client, QA, { role: 'dev' })).toEqual({ role: 'dev' });
    expect(JSON.parse(store[SETTINGS_PATH].value)).toEqual({ role: 'dev', id: 'q' });
  });

  it('reuses an existing Content Transfer folder', async () => {
    const store: Record<string, { id: string; value?: string }> = { [MODULES]: { id: 'mod' }, [`${MODULES}/Content Transfer`]: { id: 'app' } };
    const { client } = fakeClient({ [GQL]: settingsReply(store) });
    await saveSettings(client, QA, { role: 'dev' });
    expect(Object.keys(store)).toHaveLength(3);
  });

  it("fails when the environment has no Modules folder", async () => {
    const { client } = fakeClient({ [GQL]: settingsReply({}) });
    await expect(saveSettings(client, QA, { role: 'dev' })).rejects.toThrow(`${MODULES} wasn't found.`);
  });
});
