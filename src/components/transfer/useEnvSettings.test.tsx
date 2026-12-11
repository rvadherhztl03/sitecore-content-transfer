import { settingsStop, useEnvSettings } from '@/components/transfer/useEnvSettings';
import type { Env } from '@/lib/sdk';
import { SETTINGS_PATH } from '@/lib/settings';
import { fakeClient, type FakeReply } from '@/test/fakeClient';
import { settingsReply } from '@/test/fakeSettings';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

const QA: Env = { id: 'q', name: 'Acme QA', contextId: 'ctx-qa' };
const LIVE: Env = { id: 'l', name: 'Acme Live', contextId: 'ctx-live' };
const MODULES = '/sitecore/system/Modules';

type Store = Record<string, { id: string; value?: string }>;
// Each environment's items by context ID; one without a store fails to answer.
function client(stores: Record<string, Store>) {
  return fakeClient({
    'xmc.authoring.graphql': (p): FakeReply => {
      const store = stores[p.query.sitecoreContextId];
      return store ? settingsReply(store)(p) : { data: { errors: [{ message: 'No access' }] } };
    },
  }).client;
}

describe('useEnvSettings', () => {
  it("applies each environment's own settings, marks one it can't read as failed, and saves only the change", async () => {
    const stores: Record<string, Store> = {
      'ctx-qa': { [MODULES]: { id: 'm' }, [SETTINGS_PATH]: { id: 's', value: '{"role":"prod","blockAsTarget":true}' } },
    };
    const envs = [QA, LIVE];
    const c = client(stores);
    const { result } = renderHook(() => useEnvSettings(c, envs));
    expect(result.current.envs.map((e) => e.settings)).toEqual(['loading', 'loading']);
    await waitFor(() => expect(result.current.envs[0]).toEqual({ ...QA, role: 'prod', blockAsTarget: true, settings: 'done' }));
    await waitFor(() => expect(result.current.envs[1]).toEqual({ ...LIVE, settings: 'failed' }));
    expect(result.current.failed).toEqual([{ env: result.current.envs[1], error: expect.any(String) }]);

    await act(() => result.current.save!(result.current.envs[0], { role: 'test' }));
    expect(result.current.envs[0]).toEqual({ ...QA, role: 'test', blockAsTarget: true, settings: 'done' });
    expect(JSON.parse(stores['ctx-qa'][SETTINGS_PATH].value!)).toEqual({ role: 'test', blockAsTarget: true, id: 'q' });
  });

  it('Retry reads the failed ones again', async () => {
    const stores: Record<string, Store> = {};
    const envs = [QA];
    const c = client(stores);
    const { result } = renderHook(() => useEnvSettings(c, envs));
    await waitFor(() => expect(result.current.failed).toHaveLength(1));
    stores['ctx-qa'] = { [SETTINGS_PATH]: { id: 's', value: '{"role":"dev"}' } };
    act(() => result.current.retry());
    expect(result.current.envs[0].settings).toBe('loading');
    await waitFor(() => expect(result.current.envs[0]).toEqual({ ...QA, role: 'dev', settings: 'done' }));
    expect(result.current.failed).toEqual([]);
  });

  it('reload reads them again and resolves to them as they are now; a failed read keeps what was read before', async () => {
    const stores: Record<string, Store> = { 'ctx-qa': { [SETTINGS_PATH]: { id: 's', value: '{"role":"dev","blockAsTarget":true}' } } };
    const envs = [QA];
    const c = client(stores);
    const { result } = renderHook(() => useEnvSettings(c, envs));
    await waitFor(() => expect(result.current.envs[0].settings).toBe('done'));
    stores['ctx-qa'][SETTINGS_PATH].value = '{"role":"prod"}';
    let fresh: Env[] = [];
    await act(async () => {
      fresh = await result.current.reload!(result.current.envs);
    });
    expect(fresh).toEqual([{ ...QA, role: 'prod', settings: 'done' }]);
    expect(result.current.envs[0]).toEqual(fresh[0]);
    delete stores['ctx-qa'];
    await act(async () => {
      fresh = await result.current.reload!(result.current.envs);
    });
    expect(fresh).toEqual([{ ...QA, role: 'prod', settings: 'failed' }]);
  });

  it('reads and saves nothing without a client', () => {
    const { result } = renderHook(() => useEnvSettings(null, [QA]));
    expect(result.current.envs).toEqual([QA]);
    expect(result.current.save).toBeUndefined();
    expect(result.current.reload).toBeUndefined();
  });
});

describe('settingsStop', () => {
  const HERO = { itemPath: '/sitecore/content/Hero', scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' } as const;

  it('stops for a target now blocked, or now needing its name typed and not given it', () => {
    expect(settingsStop([{ ...QA, blockAsTarget: true }], ['q'], [HERO])).toMatch(/^Acme QA has just been blocked as a target/);
    expect(settingsStop([{ ...QA, role: 'prod' }], [], [HERO])).toMatch(/^It has just been marked as production, so nothing was sent to Acme QA/);
    expect(settingsStop([{ ...QA, settings: 'failed' }], [], [HERO])).toMatch(/^Its settings couldn't be read again/);
  });

  it('goes ahead otherwise', () => {
    expect(settingsStop([{ ...QA, role: 'prod' }], ['q'], [HERO])).toBeNull();
    expect(settingsStop([{ ...QA, role: 'test' }], [], [HERO])).toBeNull();
  });
});
