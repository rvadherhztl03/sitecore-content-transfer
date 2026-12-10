import type { Env, SdkClient } from '@/lib/sdk';
import { loadSettings, saveSettings, type EnvSettings } from '@/lib/settings';
import { useEffect, useMemo, useState } from 'react';

/**
 * Reads each environment's own settings once (again when the list changes) and returns the environments with their
 * configured `role` and `blockAsTarget`. An environment whose settings can't be read, or has none, keeps the guess from
 * its name. `save` writes an environment's settings to it, then applies them here.
 */
export function useEnvSettings(client: SdkClient | null, envs: Env[]) {
  const [settings, setSettings] = useState<Record<string, EnvSettings | null>>({});
  const ids = envs.map((e) => `${e.id}:${e.contextId}`).join('|');
  useEffect(() => {
    if (!client) return;
    let live = true;
    for (const env of envs) {
      loadSettings(client, env).then(
        (s) => live && setSettings((m) => ({ ...m, [env.id]: s })),
        () => {},
      );
    }
    return () => {
      live = false;
    };
    // `ids` stands for the environments.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ids]);

  const withSettings = useMemo(
    () =>
      envs.map((e) => {
        const s = settings[e.id];
        return s ? { ...e, role: s.role, blockAsTarget: s.blockAsTarget } : e;
      }),
    [envs, settings],
  );

  const save = async (env: Env, next: EnvSettings) => {
    await saveSettings(client!, env, next);
    setSettings((m) => ({ ...m, [env.id]: next }));
  };

  return { envs: withSettings, save: client ? save : undefined };
}
