/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FakeReply } from '@/test/fakeClient';

/**
 * Whether a GraphQL call is one of the environment settings' own query or update (src/lib/settings.ts). Creating the
 * items goes through history.ts's createFolder, which historyReply answers too.
 */
export const isSettings = (p: any) => typeof p?.body?.query === 'string' && /^(query Settings|mutation UpdateSettingsItem)/.test(p.body.query);

const literal = (query: string, key: string) => JSON.parse(query.match(new RegExp(`${key}: ("(?:[^"\\\\]|\\\\.)*")`))![1]);

/** Answers the settings queries and mutations from `store` (items by path, `value` their `__Long description`). */
export const settingsReply = (store: Record<string, { id: string; value?: string }>) => (p: any): FakeReply => {
  const query: string = p.body.query;
  if (query.startsWith('mutation UpdateSettingsItem')) {
    const it = Object.values(store).find((i) => i.id === literal(query, 'itemId'))!;
    it.value = literal(query, 'value');
    return { data: { data: { updateItem: { item: { itemId: it.id } } } } };
  }
  if (query.startsWith('mutation Create')) {
    const parent = Object.keys(store).find((k) => store[k].id === literal(query, 'parent'))!;
    const id = `id-${Object.keys(store).length}`;
    store[`${parent}/${literal(query, 'name')}`] = { id, value: query.includes('fields:') ? literal(query, 'value') : undefined };
    return { data: { data: { createItem: { item: { itemId: id } } } } };
  }
  const vars = p.body.variables as Record<string, string>;
  const at = (path: string) => store[path];
  return {
    data: {
      data: {
        m: at(vars.m) ? { itemId: at(vars.m).id } : null,
        c: at(vars.c) ? { itemId: at(vars.c).id } : null,
        s: at(vars.s) ? { itemId: at(vars.s).id, d: { value: at(vars.s).value } } : null,
      },
    },
  };
};
