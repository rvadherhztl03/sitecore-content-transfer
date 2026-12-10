import { useEnvSettings } from '@/components/transfer/useEnvSettings';
import type { Env } from '@/lib/sdk';
import { SETTINGS_PATH } from '@/lib/settings';
import { fakeClient } from '@/test/fakeClient';
import { settingsReply } from '@/test/fakeSettings';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

const QA: Env = { id: 'q', name: 'Acme QA', contextId: 'ctx-qa' };
const LIVE: Env = { id: 'l', name: 'Acme Live', contextId: 'ctx-live' };
const MODULES = '/sitecore/system/Modules';

describe('useEnvSettings', () => {
  it("applies each environment's own settings, keeps the name guess where it has none or can't be read, and saves", async () => {
    const stores: Record<string, Record<string, { id: string; value?: string }>> = {
      'ctx-qa': { [MODULES]: { id: 'm' }, [SETTINGS_PATH]: { id: 's', value: '{"role":"prod","blockAsTarget":true}' } },
    };
    const { client } = fakeClient({
      'xmc.authoring.graphql': (p) => {
        const store = stores[p.query.sitecoreContextId];
        if (!store) return { status: 500 };
        return settingsReply(store)(p);
      },
    });
    const envs = [QA, LIVE];
    const { result } = renderHook(() => useEnvSettings(client, envs));
    await waitFor(() => expect(result.current.envs[0]).toEqual({ ...QA, role: 'prod', blockAsTarget: true }));
    expect(result.current.envs[1]).toBe(LIVE);

    await act(() => result.current.save!(result.current.envs[0], { role: 'test' }));
    expect(result.current.envs[0]).toEqual({ ...QA, role: 'test', blockAsTarget: undefined });
    expect(JSON.parse(stores['ctx-qa'][SETTINGS_PATH].value!)).toEqual({ role: 'test' });
  });

  it('reads and saves nothing without a client', () => {
    const { result } = renderHook(() => useEnvSettings(null, [QA]));
    expect(result.current.envs).toEqual([QA]);
    expect(result.current.save).toBeUndefined();
  });
});
