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
    expect(parseSettings('{"role":"prod","blockAsTarget":true,"x":1}')).toEqual({ role: 'prod', blockAsTarget: true });
    expect(parseSettings('{"role":"dev","blockAsTarget":false}')).toEqual({ role: 'dev' });
  });
  it('is null for anything else', () => {
    for (const v of [undefined, null, '', 'nope', '{"role":"live"}', '[]']) expect(parseSettings(v)).toBeNull();
  });
});

describe('loadSettings / saveSettings', () => {
  it('has none until saved, then creates the Content Transfer folder and the Settings item once', async () => {
    const store: Record<string, { id: string; value?: string }> = { [MODULES]: { id: 'mod' } };
    const { client, calls } = fakeClient({ [GQL]: settingsReply(store) });
    expect(await loadSettings(client, QA)).toBeNull();
    await saveSettings(client, QA, { role: 'prod' });
    expect(Object.keys(store)).toEqual([MODULES, '/sitecore/system/Modules/Content Transfer', SETTINGS_PATH]);
    expect(await loadSettings(client, QA)).toEqual({ role: 'prod' });
    // A second save updates the item instead of creating another.
    await saveSettings(client, QA, { role: 'test', blockAsTarget: true });
    expect(await loadSettings(client, QA)).toEqual({ role: 'test', blockAsTarget: true });
    const mutations = calls.map((c) => c.params.body.query as string).filter((q) => q.startsWith('mutation'));
    expect(mutations.map((q) => q.split(' ')[1])).toEqual(['CreateSettingsItem', 'CreateSettingsItem', 'UpdateSettingsItem']);
    expect(calls.every((c) => c.params.query.sitecoreContextId === 'ctx-qa')).toBe(true);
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
