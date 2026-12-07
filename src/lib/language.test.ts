// @vitest-environment node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  LANGUAGE_LIMIT,
  fieldsToWrite,
  languageSteps,
  missingSupport,
  planTarget,
  probeLanguageApi,
  readLanguage,
  runLanguageCopy,
  sourceItems,
  type FieldInfo,
  type FieldWrite,
  type LanguageApi,
  type LanguageResult,
  type LanguageRow,
  type SourceItem,
} from '@/lib/language';
import { TIMING, type DataTree, type LogType, type RunCallbacks, type StepStatus } from '@/lib/transfer';
import { fakeClient, type FakeReply } from '@/test/fakeClient';

const UAT = { id: 'u', name: 'UAT', contextId: 'ctx-uat' };
const PROD = { id: 'p', name: 'PROD', contextId: 'ctx-prod' };
const GQL = 'xmc.authoring.graphql';
const ZH = 'zh-CN';
const R = '/sitecore/content/Acme';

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

/** One language version of a fake item: its number, field values, and the fields holding their standard value. */
type Version = { version: number; fields?: Record<string, string>; std?: string[] };
/**
 * An item in one environment, with its latest version in each language it has one in. A template item also has its base
 * templates, its standard values item and its field definitions (`shared`, `type`).
 */
type Fake = {
  id: string;
  path: string;
  template?: string;
  langs?: Record<string, Version>;
  base?: string[];
  sv?: string;
  defs?: Record<string, { shared?: boolean; type?: string }>;
};
type World = Record<string, Fake[]>;

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')).toLowerCase();
const normId = (id: string) => id.replace(/[{}-]/g, '').toLowerCase();
// Each environment's items by path and by ID, and its children by parent path (indexed once per list).
const indexes = new WeakMap<Fake[], { byKey: Map<string, Fake>; kids: Map<string, Fake[]> }>();
const indexOf = (items: Fake[]) => {
  if (!indexes.has(items)) {
    const byKey = new Map<string, Fake>();
    const kids = new Map<string, Fake[]>();
    for (const i of items) {
      byKey.set(`path ${i.path.toLowerCase()}`, i).set(`itemId ${normId(i.id)}`, i);
      kids.set(parentOf(i.path), [...(kids.get(parentOf(i.path)) ?? []), i]);
    }
    indexes.set(items, { byKey, kids });
  }
  return indexes.get(items)!;
};
const find = (items: Fake[], by: string, value: string) => indexOf(items).byKey.get(by === 'path' ? `path ${value.toLowerCase()}` : `itemId ${normId(value)}`);

// A template item as the field read sees it: its base templates and standard values item, and one section of field definitions.
const templateNode = (t: Fake) => ({
  itemId: t.id,
  b: { value: (t.base ?? []).map((b) => `{${b.toUpperCase()}}`).join('|') },
  sv: { value: t.sv ? `{${t.sv.toUpperCase()}}` : '' },
  children: {
    nodes: [
      { children: { nodes: Object.entries(t.defs ?? {}).map(([name, d]) => ({ name, shared: { value: d.shared ? '1' : '' }, type: { value: d.type ?? 'Single-Line Text' } })) } },
      { children: { nodes: [] } }, // __Standard Values
    ],
  },
});

/**
 * Answers the language copy's reads from per-environment item lists (keyed by context ID), by alias: `r…` an item by path,
 * `c…` its children (the compare walk), `p…` whether a path holds an item, `v…` an item's version in the language (0, or
 * null with `noVersion: null`, when it has none), `f…` its fields in the language (with `containsStandardValue` when
 * asked), `t…` a template, `s…` a standard values item's fields in the language. Anything else is left to `other`.
 */
function languageWorld(world: World, opts: { noVersion?: 0 | null; other?: (p: any) => FakeReply | null } = {}) {
  return (p: any): FakeReply => {
    const q: string = p.body.query;
    const answer = opts.other?.(p);
    if (answer) return answer;
    const items = world[p.query.sitecoreContextId] ?? [];
    const data: Record<string, unknown> = {};
    for (const [, alias, by, literal, lang] of q.matchAll(/(\w+): item\(where: \{ (path|itemId): ("[^"]*")(?:, language: ("[^"]*"))?, database: "master" \}\)/g)) {
      const it = find(items, by, JSON.parse(literal));
      const language: string | undefined = lang && JSON.parse(lang);
      const v = it && language ? it.langs?.[language] : undefined;
      const fields = () => ({
        nodes: Object.entries(v?.fields ?? {}).map(([name, value]) => ({
          name,
          value,
          ...(q.includes('containsStandardValue') && { containsStandardValue: !!v?.std?.includes(name) }),
        })),
      });
      data[alias] = !it
        ? null
        : alias.startsWith('c')
          ? { children: { nodes: (indexOf(items).kids.get(it.path.toLowerCase()) ?? []).map((k) => ({ itemId: k.id, name: k.path.split('/').pop(), path: k.path })) } }
          : alias.startsWith('v') || alias.startsWith('f')
            ? v || opts.noVersion !== null
              ? { itemId: it.id, version: v?.version ?? 0, template: { templateId: it.template }, fields: fields() }
              : null
            : alias.startsWith('t')
              ? templateNode(it)
              : alias.startsWith('s')
                ? { fields: fields() }
                : { itemId: it.id, path: it.path };
    }
    return { data: { data } };
  };
}

const versions = (...langs: string[]) => Object.fromEntries(langs.map((l) => [l, { version: 1 }]));
const SOURCE: Fake[] = [
  { id: 'home', path: `${R}/Home`, langs: versions('en', ZH) },
  { id: 'about', path: `${R}/Home/About`, langs: versions('en', ZH) },
  { id: 'team', path: `${R}/Home/About/Team`, langs: versions('en', ZH) },
  { id: 'news', path: `${R}/Home/News`, langs: versions('en') },
  { id: 'footer', path: `${R}/Footer`, langs: versions('en', ZH) },
];
const row = (itemPath: string, scope: DataTree['scope']): DataTree => ({ itemPath, scope, mergeStrategy: 'OverrideExistingItem' });
const brief = (items: SourceItem[]) => items.map((i) => `${i.path.slice(R.length)}${i.hasVersion ? '' : ' (none)'}`);

describe('sourceItems', () => {
  const walk = async (trees: DataTree[], source = SOURCE, opts = {}) => {
    const { client, calls } = fakeClient({ [GQL]: languageWorld({ 'ctx-uat': source }, opts) });
    return { ...(await sourceItems(client, UAT, trees, ZH)), calls };
  };

  it('gives each row by its scope, and says which items have a version in the language', async () => {
    expect(brief((await walk([row(`${R}/Home`, 'SingleItem')])).items)).toEqual(['/Home']);
    expect(brief((await walk([row(`${R}/Home`, 'ItemAndChildren')])).items)).toEqual(['/Home', '/Home/About', '/Home/News (none)']);
    const { items, truncated } = await walk([row(`${R}/Home`, 'ItemAndDescendants'), row(`${R}/Footer`, 'SingleItem')]);
    expect(brief(items)).toEqual(['/Home', '/Footer', '/Home/About', '/Home/News (none)', '/Home/About/Team']);
    expect(items[0]).toEqual({ itemId: 'home', path: `${R}/Home`, hasVersion: true });
    expect(truncated).toBe(false);
  });

  it('counts version 0 or no answer as no version', async () => {
    for (const noVersion of [0, null] as const) {
      expect(brief((await walk([row(`${R}/Home`, 'ItemAndChildren')], SOURCE, { noVersion })).items)).toEqual(['/Home', '/Home/About', '/Home/News (none)']);
    }
  });

  it('gives each item once, and still walks below an item another row brought first', async () => {
    const { items } = await walk([row(`${R}/Home/About`, 'SingleItem'), row(`${R}/Home`, 'ItemAndDescendants'), row(`${R}/Home`, 'ItemAndChildren')]);
    expect(brief(items)).toEqual(['/Home/About', '/Home', '/Home/News (none)', '/Home/About/Team']);
  });

  it('leaves out a row the source does not have', async () => {
    expect(brief((await walk([row(`${R}/Gone`, 'ItemAndDescendants'), row(`${R}/Footer`, 'SingleItem')])).items)).toEqual(['/Footer']);
  });

  it(`stops at ${LANGUAGE_LIMIT} items`, async () => {
    const many: Fake[] = [{ id: 'root', path: R, langs: versions(ZH) }];
    for (let i = 0; i < LANGUAGE_LIMIT; i++) many.push({ id: `i${i}`, path: `${R}/I${i}`, langs: versions(ZH) });
    const { items, truncated } = await walk([row(R, 'ItemAndDescendants')], many);
    expect(items).toHaveLength(LANGUAGE_LIMIT);
    expect(truncated).toBe(true);
    expect(await walk([row(R, 'ItemAndDescendants')], many.slice(0, -1))).toMatchObject({ truncated: false });
  });

  it('reads master, and only the version check in the language', async () => {
    const { calls } = await walk([row(`${R}/Home`, 'ItemAndDescendants')]);
    for (const c of calls as any[]) {
      expect(c.params.query.sitecoreContextId).toBe('ctx-uat');
      expect(c.params.body.query).toContain('database: "master"');
    }
    const inLanguage = (calls as any[]).filter((c) => c.params.body.query.includes('language:'));
    expect(inLanguage).toHaveLength(1);
    expect([...inLanguage[0].params.body.query.matchAll(/language: "([^"]+)"/g)].map((m) => m[1])).toEqual([ZH, ZH, ZH, ZH]);
  });
});

describe('planTarget', () => {
  const ITEMS: SourceItem[] = [
    { itemId: 'home', path: `${R}/Home`, hasVersion: true },
    { itemId: 'about', path: `${R}/Home/About`, hasVersion: true },
    { itemId: 'team', path: `${R}/Home/About/Team`, hasVersion: true },
    { itemId: 'news', path: `${R}/Home/News`, hasVersion: false },
    { itemId: 'footer', path: `${R}/Footer`, hasVersion: true },
  ];
  const TARGET: Fake[] = [
    { id: '{HOME}', path: `${R}/Home`, langs: versions('en') },
    { id: 'about', path: `${R}/Home/About`, langs: versions('en', ZH) },
    { id: 'news', path: `${R}/Home/News`, langs: versions('en', ZH) },
    { id: 'another-footer', path: `${R}/Footer`, langs: versions('en', ZH) },
  ];

  it('adds, updates or skips each item, matched by ID', async () => {
    const { client, calls } = fakeClient({ [GQL]: languageWorld({ 'ctx-prod': TARGET }) });
    expect(await planTarget(client, PROD, ITEMS, ZH)).toEqual<LanguageRow[]>([
      { itemId: 'home', path: `${R}/Home`, action: 'add' },
      { itemId: 'about', path: `${R}/Home/About`, action: 'update' },
      { itemId: 'team', path: `${R}/Home/About/Team`, action: 'skip', reason: 'notOnTarget' },
      { itemId: 'news', path: `${R}/Home/News`, action: 'skip', reason: 'noSourceVersion' },
      { itemId: 'footer', path: `${R}/Footer`, action: 'skip', reason: 'otherItem' },
    ]);
    // Only the target is read, and never for an item the source has no version of.
    expect(calls.every((c: any) => c.params.query.sitecoreContextId === 'ctx-prod')).toBe(true);
    expect((calls as any[]).map((c) => c.params.body.query).join('\n')).not.toContain('/Home/News"');
  });

  it('adds a version when the target answers no item for the language', async () => {
    const { client } = fakeClient({ [GQL]: languageWorld({ 'ctx-prod': TARGET }, { noVersion: null }) });
    expect((await planTarget(client, PROD, ITEMS.slice(0, 1), ZH))[0].action).toBe('add');
  });
});

const info = (name: string, o: Partial<FieldInfo> = {}): FieldInfo => ({ name, value: `${name} value`, shared: false, blob: false, standard: false, ...o });

describe('fieldsToWrite', () => {
  it('writes the language\'s versioned and unversioned fields', () => {
    expect(fieldsToWrite([info('Title'), info('__Display name'), info('__Final Renderings')])).toEqual<FieldWrite[]>([
      { name: 'Title', value: 'Title value' },
      { name: '__Display name', value: '__Display name value' },
      { name: '__Final Renderings', value: '__Final Renderings value' },
    ]);
  });

  it('never writes shared or blob fields, or the ones Sitecore maintains', () => {
    const never = ['__Revision', '__Updated', '__Updated by', '__Created', '__Created by', '__Lock', '__updated BY'];
    expect(fieldsToWrite([info('Brand', { shared: true }), info('Blob', { blob: true }), ...never.map((n) => info(n))])).toEqual([]);
  });

  it('resets a field holding its standard value, so it keeps inheriting', () => {
    expect(fieldsToWrite([info('Text', { standard: true, value: 'Default text' })])).toEqual<FieldWrite[]>([{ name: 'Text', reset: true }]);
  });
});

describe('readLanguage', () => {
  // Page inherits Base, which inherits Standard; Page's standard values set Text in Chinese.
  const TEMPLATES: Fake[] = [
    { id: 'tpl-page', path: '/sitecore/templates/Page', base: ['tpl-base'], sv: 'sv-page', defs: { Title: {}, Text: {}, Brand: { shared: true } } },
    { id: 'tpl-base', path: '/sitecore/templates/Base', base: ['tpl-std'], defs: { Blob: { type: 'Attachment' }, Summary: {} } },
    { id: 'tpl-std', path: '/sitecore/templates/Standard', defs: { '__Display name': {}, __Revision: {}, __Renderings: { shared: true }, '__Final Renderings': {} } },
    { id: 'tpl-news', path: '/sitecore/templates/News', base: ['tpl-base', 'tpl-std'], defs: { Title: {} } },
    { id: 'sv-page', path: '/sitecore/templates/Page/__Standard Values', langs: { [ZH]: { version: 1, fields: { Title: '', Text: 'Default text' } } } },
  ];
  const zh = { version: 2, fields: { Title: '首页', Text: 'Default text', Brand: 'Acme', Blob: 'bytes', '__Display name': '首页', __Revision: 'r1', __Renderings: '<r/>', '__Final Renderings': '<f/>', Unknown: 'x' }, std: ['Text'] };
  const ITEMS: Fake[] = [
    ...TEMPLATES,
    { id: 'home', path: `${R}/Home`, template: 'tpl-page', langs: { en: { version: 1, fields: { Title: 'Home' } }, [ZH]: zh } },
    { id: 'about', path: `${R}/About`, template: 'tpl-page', langs: { [ZH]: { version: 1, fields: { Title: '关于', Text: 'Own text' } } } },
    { id: 'news', path: `${R}/News`, template: 'tpl-news', langs: { [ZH]: { version: 1, fields: { Title: '新闻', Summary: '' } } } },
    { id: 'gone', path: `${R}/Gone`, template: 'tpl-page', langs: { en: { version: 1 } } },
  ];
  const WITH_FLAG = { itemLanguageArg: true, itemVersionField: true, addVersion: null, updateInputs: [], itemFieldFields: ['name', 'value', 'containsStandardValue'] };
  const read = async (api: LanguageApi, ids = ['home', 'about', 'news', 'gone', 'missing']) => {
    const { client, calls } = fakeClient({ [GQL]: languageWorld({ 'ctx-uat': ITEMS }) });
    return { fields: await readLanguage(client, UAT, ids, ZH, api), calls };
  };
  const flags = (fields: FieldInfo[] = []) => fields.map((f) => `${f.name}${f.shared ? ' shared' : ''}${f.blob ? ' blob' : ''}${f.standard ? ' standard' : ''}`);

  it('marks each field shared, blob or standard, from the template definitions and the API\'s standard-value flag', async () => {
    const { fields } = await read(WITH_FLAG);
    expect([...fields.keys()]).toEqual(['home', 'about', 'news']);
    expect(flags(fields.get('home'))).toEqual([
      'Title',
      'Text standard',
      'Brand shared',
      'Blob blob',
      '__Display name',
      '__Revision',
      '__Renderings shared',
      '__Final Renderings',
      // No definition found: treated as shared, so it's never written.
      'Unknown shared',
    ]);
    expect(fields.get('home')![0]).toEqual(info('Title', { value: '首页' }));
    expect(flags(fields.get('about'))).toEqual(['Title', 'Text']);
    expect(flags(fields.get('news'))).toEqual(['Title', 'Summary']);
  });

  it('without the flag, compares with the template\'s standard values in the language', async () => {
    const { fields, calls } = await read({ ...WITH_FLAG, itemFieldFields: ['name', 'value'] });
    expect(flags(fields.get('home')).filter((f) => f.endsWith('standard'))).toEqual(['Text standard']);
    expect(flags(fields.get('about'))).toEqual(['Title', 'Text']);
    // News's template has no standard values item: nothing counts as standard.
    expect(flags(fields.get('news'))).toEqual(['Title', 'Summary']);
    const sv = (calls as any[]).filter((c) => c.params.body.query.includes('item(where: { itemId: "{svpage----}", language: "zh-CN"'));
    expect(sv).toHaveLength(1);
  });

  it('reads each template once, through its base templates, and every item in the language', async () => {
    const { calls } = await read({ ...WITH_FLAG, itemFieldFields: ['name', 'value'] });
    const queries = (calls as any[]).map((c) => c.params.body.query as string);
    const templates = queries.flatMap((q) => [...q.matchAll(/t\d+: item\(where: \{ itemId: "\{(\w+)-*\}"/g)].map((m) => m[1]));
    expect(templates.sort()).toEqual(['tplbase', 'tplnews', 'tplpage', 'tplstd']);
    for (const q of queries) {
      expect(q).toContain('database: "master"');
      for (const m of q.matchAll(/language: "([^"]+)"/g)) expect(m[1]).toBe(ZH);
    }
    expect(queries[0]).toContain('fields(excludeStandardFields: false)');
    expect(calls.every((c: any) => c.params.query.sitecoreContextId === 'ctx-uat')).toBe(true);
  });

  it('probes the API itself when not given its findings', async () => {
    const { client, calls } = fakeClient({ [GQL]: languageWorld({ 'ctx-uat': ITEMS }, { other: probeReply(SCHEMA) }) });
    const fields = await readLanguage(client, UAT, ['home'], ZH);
    expect(flags(fields.get('home'))).toContain('Text standard');
    expect((calls[0] as any).params.body.query).toMatch(/^query ProbeLanguageApi/);
  });
});

describe('languageSteps', () => {
  it('backs up first, reads the source once, then writes (and publishes) each target', () => {
    const QA = { id: 'q', name: 'QA', contextId: 'ctx-qa' };
    expect(languageSteps(UAT, [QA, PROD], 'Chinese (zh-CN)', true, [PROD])).toEqual({
      labels: [
        'Back up PROD',
        'Read Chinese (zh-CN) from UAT',
        'Write Chinese (zh-CN) to QA',
        'Publish Chinese (zh-CN) to Experience Edge on QA',
        'Write Chinese (zh-CN) to PROD',
        'Publish Chinese (zh-CN) to Experience Edge on PROD',
      ],
      writeAt: [2, 4],
    });
    expect(languageSteps(UAT, [QA, PROD], ZH, false, [])).toEqual({ labels: [`Read ${ZH} from UAT`, `Write ${ZH} to QA`, `Write ${ZH} to PROD`], writeAt: [1, 2] });
  });
});

describe('runLanguageCopy', () => {
  const QA = { id: 'q', name: 'QA', contextId: 'ctx-qa' };
  const AGENT = 'xmc.agent.contentUpdateContent';
  const LABEL = 'Chinese (zh-CN)';
  const TEMPLATES: Fake[] = [
    { id: 'tpl-page', path: '/sitecore/templates/Page', base: ['tpl-std'], defs: { Title: {}, Text: {}, Brand: { shared: true }, Blob: { type: 'Attachment' } } },
    { id: 'tpl-std', path: '/sitecore/templates/Standard', defs: { '__Display name': {}, __Revision: {}, __Renderings: { shared: true } } },
  ];
  const page = (id: string, path: string, langs: Record<string, Version>): Fake => ({ id, path: `${R}${path}`, template: 'tpl-page', langs });
  const en = (Title: string, version = 1): Version => ({ version, fields: { Title, Brand: 'Acme' } });
  const zh = (Title: string, version = 1): Version => ({ version, fields: { Title } });
  const HOME_ZH: Version = { version: 2, fields: { Title: '首页', Text: 'Default', Brand: 'Acme', Blob: 'bytes', '__Display name': '首页', __Revision: 'r1', __Renderings: '<r/>' }, std: ['Text'] };
  // Home gets a Chinese version on PROD, About an update; Footer is another item there, News has no Chinese on UAT and
  // Team isn't on PROD.
  const uat = (): Fake[] => [
    ...TEMPLATES,
    page('home', '/Home', { en: en('Home'), [ZH]: HOME_ZH }),
    page('about', '/Home/About', { en: en('About'), [ZH]: zh('关于') }),
    page('news', '/Home/News', { en: en('News') }),
    page('team', '/Home/About/Team', { [ZH]: zh('团队') }),
    page('footer', '/Footer', { [ZH]: zh('页脚') }),
  ];
  const prod = (): Fake[] => [
    page('home', '/Home', { en: en('Home on PROD', 4) }),
    page('about', '/Home/About', { en: en('About on PROD'), [ZH]: zh('旧', 3) }),
    page('news', '/Home/News', { en: en('News'), [ZH]: zh('新闻') }),
    page('another-footer', '/Footer', { [ZH]: zh('页脚') }),
  ];
  const TREES = [row(`${R}/Home`, 'ItemAndDescendants'), row(`${R}/Footer`, 'SingleItem')];

  type Write = { ctx: string; op: string; itemId: string; language: string; version?: number; fields: FieldWrite[] };
  const FIELD = /\{ name: ("(?:[^"\\]|\\.)*"), (?:value: ("(?:[^"\\]|\\.)*")|reset: true) \}/g;

  // Applies the copy's mutations to `world`, after `fail` (when it answers) and records each in `writes`.
  const writeReply = (world: World, writes: Write[], fail?: (w: Write) => FakeReply | undefined) => (p: any): FakeReply | null => {
    const q: string = p.body.query;
    const op = q.match(/^mutation (LanguageWrite|LanguageAddVersion)/)?.[1];
    if (!op) return null;
    const w: Write = {
      ctx: p.query.sitecoreContextId,
      op,
      itemId: JSON.parse(q.match(/itemId: ("[^"]*")/)![1]),
      language: JSON.parse(q.match(/language: ("[^"]*")/)![1]),
      version: Number(q.match(/version: (\d+)/)?.[1]) || undefined,
      fields: [...q.matchAll(FIELD)].map(([, name, value]) => (value ? { name: JSON.parse(name), value: JSON.parse(value) } : { name: JSON.parse(name), reset: true as const })),
    };
    writes.push(w);
    const failed = fail?.(w);
    if (failed) return failed;
    const langs = (find(world[w.ctx], 'itemId', w.itemId)!.langs ??= {});
    if (op === 'LanguageAddVersion') {
      langs[w.language] = { version: (langs[w.language]?.version ?? 0) + 1, fields: {} };
      return { data: { data: { addItemVersion: { __typename: 'AddItemVersionPayload' } } } };
    }
    const v = langs[w.language];
    if (!v || (w.version && w.version !== v.version)) return { data: { errors: [{ message: 'No such version.' }] } };
    for (const f of w.fields) {
      v.std = (v.std ?? []).filter((n) => n !== f.name);
      if ('value' in f) (v.fields ??= {})[f.name] = f.value;
      else {
        delete v.fields?.[f.name];
        v.std.push(f.name);
      }
    }
    return { data: { data: { updateItem: { item: { itemId: w.itemId } } } } };
  };
  const publishReply = (p: any): FakeReply | null => {
    const q: string = p.body.query;
    if (q.startsWith('mutation {') && q.includes('publishItem')) return { data: { data: { publishItem: { operationId: 'op-1' } } } };
    if (q.includes('publishingStatus')) return { data: { data: { publishingStatus: { state: 'COMPLETED', isDone: true, isFailed: false, processed: 1 } } } };
    return null;
  };

  function setup(o: { schema?: Schema; fail?: (w: Write) => FakeReply | undefined; handlers?: Record<string, (p: any) => FakeReply> } = {}) {
    const world: World = { 'ctx-uat': uat(), 'ctx-prod': prod(), 'ctx-qa': prod() };
    const writes: Write[] = [];
    const agent: any[] = [];
    const other = (p: any) => probeReply(o.schema ?? SCHEMA)(p) ?? writeReply(world, writes, o.fail)(p) ?? publishReply(p);
    const { client, calls } = fakeClient({
      [GQL]: languageWorld(world, { other }),
      [AGENT]: (p) => {
        agent.push(p);
        const langs = (find(world[p.query.sitecoreContextId], 'itemId', p.path.itemId)!.langs ??= {});
        langs[p.body.language] = { version: 1, fields: { ...p.body.fields } };
        return { data: { itemId: p.path.itemId, name: 'x', path: 'x', updatedFields: p.body.fields } };
      },
      ...o.handlers,
    });
    const logs: [string, LogType][] = [];
    const steps: [number, StepStatus][] = [];
    const progress: number[] = [];
    const cb: RunCallbacks = { onLog: (m, t) => logs.push([m, t]), onProgress: (n) => progress.push(n), onStepChange: (i, s) => steps.push([i, s]) };
    return { client, calls, world, writes, agent, logs, steps, progress, cb };
  }
  const copy = (s: ReturnType<typeof setup>, opts: Partial<Parameters<typeof runLanguageCopy>[1]> = {}, signal?: AbortSignal) =>
    runLanguageCopy(s.client, { source: UAT, targets: [{ env: PROD }], trees: TREES, language: ZH, languageLabel: LABEL, ...opts }, s.cb, signal);
  const brief = (writes: Write[]) => writes.map((w) => `${w.ctx.slice(4)} ${w.op === 'LanguageAddVersion' ? 'add' : 'write'} ${normId(w.itemId)}${w.version ? ` v${w.version}` : ''}`).sort();
  const HOME_WRITES: FieldWrite[] = [
    { name: 'Title', value: '首页' },
    { name: 'Text', reset: true },
    { name: '__Display name', value: '首页' },
  ];

  beforeEach(() => {
    Object.assign(TIMING, { pollMs: 0, publishTimeoutMs: 50, retryMs: [0, 0], edgeTimeoutMs: 50, statusTimeoutMs: 50 });
  });

  it('adds a version where the target has none, updates the latest one elsewhere, and skips the rest', async () => {
    const s = setup();
    const { ok, results } = await copy(s);
    expect(ok).toBe(true);
    expect(brief(s.writes)).toEqual(['prod add home', 'prod write about v3', 'prod write home']);
    expect(s.writes.find((w) => w.op === 'LanguageWrite' && normId(w.itemId) === 'home')!.fields).toEqual(HOME_WRITES);
    expect(s.writes.find((w) => normId(w.itemId) === 'about')!.fields).toEqual([{ name: 'Title', value: '关于' }]);
    expect(results).toEqual<LanguageResult[]>([
      {
        target: PROD,
        added: [`${R}/Home`],
        updated: [`${R}/Home/About`],
        skipped: [
          { itemId: 'footer', path: `${R}/Footer`, action: 'skip', reason: 'otherItem' },
          { itemId: 'news', path: `${R}/Home/News`, action: 'skip', reason: 'noSourceVersion' },
          { itemId: 'team', path: `${R}/Home/About/Team`, action: 'skip', reason: 'notOnTarget' },
        ],
        failed: [],
      },
    ]);
    expect(s.logs.at(-1)).toEqual([`Copied ${LABEL} to PROD: 1 added, 1 updated, 3 skipped.`, 'success']);
    expect(s.steps).toEqual([
      [0, 'running'],
      [0, 'done'],
      [1, 'running'],
      [1, 'done'],
    ]);
    expect(s.progress.at(-1)).toBe(100);
    expect(s.progress).toEqual([...s.progress].sort((a, b) => a - b));
  });

  it('never names another language, and leaves the target\'s other languages as they were', async () => {
    const s = setup();
    await copy(s);
    const named = (s.calls as any[]).flatMap((c) => [...JSON.stringify(c.params).matchAll(/language: \\"([^"\\]+)\\"/g)].map((m) => m[1]));
    expect(named.length).toBeGreaterThan(5);
    expect(new Set(named)).toEqual(new Set([ZH]));
    expect(s.world['ctx-prod'].map((i) => i.langs?.en)).toEqual(prod().map((i) => i.langs?.en));
    expect(s.world['ctx-prod'][0].langs![ZH]).toEqual({ version: 1, fields: { Title: '首页', '__Display name': '首页' }, std: ['Text'] });
  });

  it('adds a version through the Agent API when there is no add-version mutation, then resets the standard fields', async () => {
    const s = setup({ schema: { ...SCHEMA, add: undefined } });
    expect((await copy(s)).ok).toBe(true);
    expect(s.agent).toHaveLength(1);
    expect(s.agent[0]).toEqual({
      path: { itemId: 'home----' },
      body: { language: ZH, createNewVersion: true, fields: { Title: '首页', '__Display name': '首页' } },
      query: { sitecoreContextId: 'ctx-prod' },
    });
    expect(brief(s.writes)).toEqual(['prod write about v3', 'prod write home']);
    expect(s.writes.find((w) => normId(w.itemId) === 'home')!.fields).toEqual([{ name: 'Text', reset: true }]);
  });

  it('never tries adding a version again, but writes fields again after a brief failure', async () => {
    let busy = 0;
    const s = setup({
      fail: (w) => (w.op === 'LanguageAddVersion' || (normId(w.itemId) === 'about' && busy++ === 0) ? { status: 503 } : undefined),
    });
    const { ok, results } = await copy(s);
    expect(ok).toBe(false);
    expect(brief(s.writes)).toEqual(['prod add home', 'prod write about v3', 'prod write about v3']);
    expect(results[0]).toMatchObject({ added: [], updated: [`${R}/Home/About`], failed: [{ itemId: 'home', path: `${R}/Home`, error: 'HTTP 503' }] });
    expect(s.logs).toContainEqual(['PROD answered HTTP 503. Trying again in 0 s.', 'warning']);
    expect(s.logs).toContainEqual([`Couldn't write ${LABEL} to ${R}/Home on PROD: HTTP 503`, 'error']);
    expect(s.steps).toContainEqual([1, 'fail']);
    expect(s.logs.slice(-2)).toEqual([
      [`Copied ${LABEL} to PROD: 0 added, 1 updated, 3 skipped.`, 'warning'],
      [`1 item not written to PROD: ${R}/Home. Try again writes only those.`, 'error'],
    ]);
  });

  it('reads the source once for every target, and a failure on one target leaves the other whole', async () => {
    const s = setup({ fail: (w) => (w.ctx === 'ctx-prod' && normId(w.itemId) === 'about' ? { data: { errors: [{ message: 'Locked.' }] } } : undefined) });
    const { ok, results } = await copy(s, { targets: [{ env: QA }, { env: PROD }] });
    expect(ok).toBe(false);
    const reads = (s.calls as any[]).filter((c) => c.params.body?.query?.startsWith('query LanguageFields'));
    expect(reads.map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-uat']);
    expect(results.map((r) => [r.target.name, r.added, r.updated, r.failed])).toEqual([
      ['QA', [`${R}/Home`], [`${R}/Home/About`], []],
      ['PROD', [`${R}/Home`], [], [{ itemId: 'about', path: `${R}/Home/About`, error: 'Locked.' }]],
    ]);
    expect(s.steps).toContainEqual([1, 'done']);
    expect(s.steps).toContainEqual([2, 'fail']);
    expect(s.logs.slice(-3).map(([m]) => m)).toEqual([
      `Copied ${LABEL} to QA: 1 added, 1 updated, 3 skipped.`,
      `Copied ${LABEL} to PROD: 1 added, 0 updated, 3 skipped.`,
      `1 item not written to PROD: ${R}/Home/About. Try again writes only those.`,
    ]);
  });

  it('with only, writes just those items', async () => {
    const s = setup();
    const { ok, results } = await copy(s, { targets: [{ env: PROD, only: ['{ABOUT}'] }] });
    expect(ok).toBe(true);
    expect(brief(s.writes)).toEqual(['prod write about v3']);
    expect(results[0]).toMatchObject({ added: [], updated: [`${R}/Home/About`], skipped: [] });
    const reads = (s.calls as any[]).filter((c) => c.params.body?.query?.startsWith('query LanguageFields'));
    expect(reads[0].params.body.query).not.toContain('home');
  });

  it('fails a target its authoring API can\'t copy to, with every item it would write', async () => {
    const s = setup({ schema: { ...SCHEMA, add: undefined, update: ['itemId', 'language', 'fields'] } });
    const { ok, results } = await copy(s, { targets: [{ env: PROD }] });
    expect(ok).toBe(false);
    expect(s.writes).toEqual([]);
    const error = "PROD's authoring API can't add a version in a language.";
    expect(results[0].failed.map((f) => [f.path, f.error])).toEqual(
      [`${R}/Home`, `${R}/Footer`, `${R}/Home/About`, `${R}/Home/About/Team`].map((p) => [p, error]),
    );
    expect(s.logs).toContainEqual([`Couldn't write ${LABEL} to PROD: ${error}`, 'error']);
  });

  it('stops before writing when the source can\'t be read in a language', async () => {
    const s = setup({ schema: { ...SCHEMA, where: ['itemId', 'path', 'database'] } });
    expect(await copy(s)).toEqual({ ok: false, results: [] });
    expect(s.writes).toEqual([]);
    expect(s.logs.at(-1)).toEqual(["UAT's authoring API can't read an item in a given language, so nothing was copied.", 'error']);
  });

  it('cancelled midway, starts no more writes and says what was written', async () => {
    // Twenty items to update under a parent with no Chinese version; the first write cancels the run.
    const kids = () => Array.from({ length: 20 }, (_, i) => page(`i${i}`, `/Many/I${i}`, { [ZH]: zh(`${i}`) }));
    const world: World = { 'ctx-uat': [...TEMPLATES, page('many', '/Many', {}), ...kids()], 'ctx-prod': [page('many', '/Many', {}), ...kids()] };
    const s = setup();
    const controller = new AbortController();
    const writer = writeReply(world, s.writes, () => (controller.abort(), undefined));
    const { client } = fakeClient({ [GQL]: languageWorld(world, { other: (p) => probeReply(SCHEMA)(p) ?? writer(p) }) });
    const { ok, results } = await runLanguageCopy(
      client,
      { source: UAT, targets: [{ env: PROD }], trees: [row(`${R}/Many`, 'ItemAndChildren')], language: ZH },
      s.cb,
      controller.signal,
    );
    expect(ok).toBe(false);
    expect(s.writes).toHaveLength(1);
    expect(results[0].updated).toEqual([`${R}/Many/I0`]);
    expect(s.logs).toContainEqual([`Updated ${ZH} on ${R}/Many/I0.`, 'info']);
    expect(s.steps).toContainEqual([1, 'fail']);
    // The rest are listed as not written, for Try again.
    expect(results[0].failed.map((f) => f.itemId)).toEqual(Array.from({ length: 19 }, (_, i) => `i${i + 1}`));
    expect(results[0].failed[0].error).toBe('Cancelled before it was written.');
    expect(s.logs.slice(-3)).toEqual([
      ['Cancelled.', 'warning'],
      [`Copied ${ZH} to PROD: 0 added, 1 updated, 1 skipped.`, 'warning'],
      [`19 items not written to PROD: ${[1, 2, 3, 4, 5].map((i) => `${R}/Many/I${i}`).join(', ')} and 14 more. Try again writes only those.`, 'error'],
    ]);
  });

  it('publishes only what it wrote, in the language only', async () => {
    const s = setup({ handlers: { 'xmc.sites.listLanguages': () => ({ data: [{ name: 'en' }, { name: ZH }] }) } });
    expect((await copy(s, { publish: true })).ok).toBe(true);
    const publishes = (s.calls as any[]).filter((c) => c.params.body?.query?.includes('publishItem'));
    expect(publishes).toHaveLength(1);
    const q: string = publishes[0].params.body.query;
    expect(q).toContain(`rootItemPaths: ${JSON.stringify([`${R}/Home`, `${R}/Home/About`])}`);
    expect(q).toContain('languages: ["zh-CN"]');
    expect(q).toContain('publishSubItems: false');
    expect(s.calls.some((c) => c.key === 'xmc.sites.listLanguages')).toBe(false);
    expect(s.steps).toContainEqual([2, 'done']);
  });

  it('publishes nothing on a target that got nothing', async () => {
    const s = setup();
    expect((await copy(s, { publish: true, targets: [{ env: PROD, only: ['news'] }] })).ok).toBe(true);
    expect((s.calls as any[]).some((c) => c.params.body?.query?.includes('publishItem'))).toBe(false);
    expect(s.logs).toContainEqual(['Nothing was written to PROD, so there is nothing to publish.', 'info']);
    expect(s.steps).toContainEqual([2, 'done']);
  });

  describe('backup first', () => {
    const CT = 'xmc.contentTransfer.';
    const backupHandlers = (state: string) => ({
      [CT + 'createContentTransfer']: () => ({}),
      [CT + 'getContentTransferStatus']: () => ({ data: { State: state, ChunkSetsMetadata: [{ ChunkSetId: 'b1', ChunkCount: 1 }] } }),
      [CT + 'getChunk']: () => ({ data: new Blob(['chunk']), headers: { 'content-disposition': 'attachment; IsMedia=false' } }),
      [CT + 'deleteContentTransfer']: () => ({}),
    });
    const BACKUP: DataTree[] = [{ itemPath: `${R}/Home/About`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' }];

    it('backs up each target before anything is written, and hands over the zip', async () => {
      const s = setup({ handlers: backupHandlers('Completed') });
      const zips: [Blob, string][] = [];
      s.cb.onBackup = (zip, env) => zips.push([zip, env.name]);
      expect((await copy(s, { targets: [{ env: PROD, backup: BACKUP }] })).ok).toBe(true);
      const keys = s.calls.map((c) => c.key);
      expect(keys.indexOf(CT + 'deleteContentTransfer')).toBeLessThan(s.calls.findIndex((c: any) => c.params.body?.query?.startsWith('mutation')));
      expect((s.calls.find((c) => c.key === CT + 'createContentTransfer') as any).params.body.configuration.dataTrees).toEqual(BACKUP);
      expect(zips.map(([, name]) => name)).toEqual(['PROD']);
      expect(s.logs).toContainEqual(['Backed up PROD.', 'success']);
      expect(s.steps.slice(0, 2)).toEqual([
        [0, 'running'],
        [0, 'done'],
      ]);
    });

    it('stops before anything is written when a backup fails', async () => {
      const s = setup({ handlers: backupHandlers('Failed') });
      expect(await copy(s, { targets: [{ env: PROD, backup: BACKUP }] })).toEqual({ ok: false, results: [] });
      expect(s.writes).toEqual([]);
      expect(s.logs.at(-1)).toEqual([
        'Backup of PROD failed: The source environment reported the transfer as Failed. Nothing was written to PROD; to copy without a backup, untick it on Review.',
        'error',
      ]);
    });
  });
});
