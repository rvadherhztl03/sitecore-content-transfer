// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { missingSupport, probeLanguageApi, type LanguageApi } from '@/lib/language';
import { fakeClient, type FakeReply } from '@/test/fakeClient';

const UAT = { id: 'u', name: 'UAT', contextId: 'ctx-uat' };
const GQL = 'xmc.authoring.graphql';

// What the authoring schema offers, as the probe's introspection sees it.
type Schema = { where: string[]; update: string[]; add?: { name: string; inputs: string[]; arg?: string }; item: string[]; itemField: string[] };
const SCHEMA: Schema = {
  where: ['itemId', 'path', 'language', 'version', 'database'],
  update: ['itemId', 'path', 'language', 'version', 'database', 'fields'],
  add: { name: 'addItemVersion', inputs: ['itemId', 'path', 'language', 'database'] },
  item: ['itemId', 'name', 'path', 'version', 'field', 'fields', 'template'],
  itemField: ['name', 'value', 'containsStandardValue'],
};
const nonNull = (name: string, kind = 'INPUT_OBJECT') => ({ kind: 'NON_NULL', name: null, ofType: { kind, name, ofType: null } });

/** Answers the probe's two introspection queries from `s`; null for anything else. */
const probeReply = (s: Schema) => (p: any): FakeReply | null => {
  const q: string = p.body.query;
  if (q.startsWith('query ProbeLanguageApi')) {
    const input = (name: string, type: string) => ({ name, args: [{ name: 'input', type: nonNull(type) }] });
    return {
      data: {
        data: {
          __schema: {
            queryType: {
              fields: [
                { name: 'sites', type: { kind: 'LIST', name: null, ofType: { kind: 'OBJECT', name: 'Site' } }, args: [] },
                { name: 'item', type: { kind: 'INTERFACE', name: 'Item', ofType: null }, args: [{ name: 'where', type: nonNull('ItemQueryInput') }] },
              ],
            },
            mutationType: {
              fields: [
                input('deleteItem', 'DeleteItemInput'),
                input('updateItem', 'UpdateItemInput'),
                ...(s.add ? [s.add.arg === undefined ? input(s.add.name, 'AddVersionInput') : { name: s.add.name, args: [{ name: s.add.arg, type: nonNull('String', 'SCALAR') }] }] : []),
              ],
            },
          },
        },
      },
    };
  }
  if (q.startsWith('query ProbeLanguageTypes')) {
    const names = (list: string[]) => list.map((name) => ({ name }));
    const types: Record<string, unknown> = {
      ItemQueryInput: { inputFields: names(s.where), fields: null },
      UpdateItemInput: { inputFields: names(s.update), fields: null },
      AddVersionInput: { inputFields: names(s.add?.inputs ?? []), fields: null },
      Item: {
        inputFields: null,
        fields: s.item.map((name) =>
          name === 'field'
            ? { name, type: { name: null, fields: null, ofType: { name: 'ItemField', fields: names(s.itemField) } } }
            : { name, type: { name: 'String', fields: null, ofType: null } },
        ),
      },
    };
    const data: Record<string, unknown> = {};
    for (const [, alias, name] of q.matchAll(/(\w+): __type\(name: "([^"]+)"\)/g)) data[alias] = types[name] ?? null;
    return { data: { data } };
  }
  return null;
};

const probe = async (s: Schema) => {
  const { client, calls } = fakeClient({ [GQL]: (p) => probeReply(s)(p)! });
  return { api: await probeLanguageApi(client, UAT), calls };
};

describe('probeLanguageApi', () => {
  it('reads what the authoring API offers for one language, read-only', async () => {
    const { api, calls } = await probe(SCHEMA);
    expect(api).toEqual<LanguageApi>({
      itemLanguageArg: true,
      itemVersionField: true,
      addVersion: { name: 'addItemVersion', inputs: ['itemId', 'path', 'language', 'database'] },
      updateInputs: SCHEMA.update,
      itemFieldFields: ['name', 'value', 'containsStandardValue'],
    });
    expect(calls.map((c) => [c.key, c.params.query.sitecoreContextId])).toEqual([
      [GQL, 'ctx-uat'],
      [GQL, 'ctx-uat'],
    ]);
    for (const c of calls) expect(c.params.body.query).toMatch(/^query /);
    // Each type is asked for by the name the first query found.
    expect(calls[1].params.body.query).toContain('__type(name: "ItemQueryInput")');
    expect(calls[1].params.body.query).toContain('__type(name: "AddVersionInput")');
  });

  it('finds no add-version mutation when there is none, or none that takes an input', async () => {
    expect((await probe({ ...SCHEMA, add: undefined })).api.addVersion).toBeNull();
    expect((await probe({ ...SCHEMA, add: { name: 'addVersion', inputs: [], arg: 'path' } })).api.addVersion).toBeNull();
    // One that can't name the item or the language can't be used either.
    expect((await probe({ ...SCHEMA, add: { name: 'addItemVersion', inputs: ['itemId'] } })).api.addVersion).toBeNull();
    expect((await probe({ ...SCHEMA, add: { name: 'addVersionToItem', inputs: ['path', 'language'] } })).api.addVersion).toEqual({
      name: 'addVersionToItem',
      inputs: ['path', 'language'],
    });
  });

  it('says when an item cannot be read in a language or has no version number', async () => {
    const { api } = await probe({ ...SCHEMA, where: ['itemId', 'path', 'database'], item: ['itemId', 'name', 'path'] });
    expect(api.itemLanguageArg).toBe(false);
    expect(api.itemVersionField).toBe(false);
    expect(api.itemFieldFields).toEqual([]);
  });
});

describe('missingSupport', () => {
  const FULL: LanguageApi = {
    itemLanguageArg: true,
    itemVersionField: true,
    addVersion: { name: 'addItemVersion', inputs: ['itemId', 'language'] },
    updateInputs: ['itemId', 'language', 'version', 'fields'],
    itemFieldFields: ['name', 'value'],
  };

  it('is empty when everything a copy needs is there', () => {
    expect(missingSupport(FULL)).toEqual([]);
    // Without an add-version mutation the Agent API adds versions, as long as updateItem can name one.
    expect(missingSupport({ ...FULL, addVersion: null })).toEqual([]);
  });

  it('names each gap in plain words', () => {
    expect(missingSupport({ ...FULL, itemLanguageArg: false })).toEqual(['read an item in a given language']);
    expect(missingSupport({ ...FULL, itemVersionField: false })).toEqual(['tell whether an item has a version in a language']);
    expect(missingSupport({ ...FULL, updateInputs: ['itemId', 'fields'] })).toEqual(['write fields in a given language']);
    expect(missingSupport({ ...FULL, addVersion: null, updateInputs: ['itemId', 'language', 'fields'] })).toEqual(['add a version in a language']);
  });
});
