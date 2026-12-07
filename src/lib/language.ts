import { childrenOf } from '@/lib/compare';
import { inParallel } from '@/lib/parallel';
import { sameId } from '@/lib/preflight';
import { item } from '@/lib/related';
import { call, graphql, type Env, type SdkClient } from '@/lib/sdk';
import { backUp, publishStep, retrying, runSteps, type DataTree, type RunCallbacks } from '@/lib/transfer';

/**
 * What an environment's authoring GraphQL offers for copying one language, read from its schema (introspection, read-only):
 * - `itemLanguageArg`: `item(where:)` takes a `language`, to read an item's latest version in it.
 * - `itemVersionField`: an item has a `version` number, 0 (or null) when it has none in the language read.
 * - `addVersion`: a mutation named like `add…Version` taking an `input` that names the item (`itemId` or `path`) and a
 *   `language`, with the input's field names; null when there's none, and the Agent API adds versions instead.
 * - `updateInputs`: `updateItem`'s input fields (`itemId`, `language`, `version`, `fields`, …).
 * - `itemFieldFields`: the fields of an item's field (`name`, `value` and, where offered, a standard-value flag such as
 *   `containsStandardValue`).
 */
export type LanguageApi = {
  itemLanguageArg: boolean;
  itemVersionField: boolean;
  addVersion: { name: string; inputs: string[] } | null;
  updateInputs: string[];
  itemFieldFields: string[];
};

type TypeRef = { name?: string | null; ofType?: TypeRef | null };
type SchemaField = { name: string; type?: TypeRef; args?: { name: string; type?: TypeRef }[] };
type Named = { name: string; type?: { fields?: { name: string }[] | null; ofType?: { fields?: { name: string }[] | null } | null } };

// A type's name under its NON_NULL and LIST wrappers.
const named = (t?: TypeRef | null): string | undefined => (t ? (t.name ?? named(t.ofType)) : undefined);
const argType = (f: SchemaField | undefined, arg: string) => named(f?.args?.find((a) => a.name === arg)?.type);

const REF = 'name ofType { name ofType { name ofType { name } } }';
const ROOTS = `query ProbeLanguageApi {
  __schema {
    queryType { fields { name type { ${REF} } args { name type { ${REF} } } } }
    mutationType { fields { name args { name type { ${REF} } } } }
  }
}`;
const INPUT = 'inputFields { name }';
// The item type's fields, each with its own type's fields (the item-field type, for `field`).
const OBJECT = 'fields { name type { name fields { name } ofType { name fields { name } } } }';

export async function probeLanguageApi(client: SdkClient, env: Env): Promise<LanguageApi> {
  const schema = (await graphql(client, env, ROOTS, {}))?.__schema;
  const queries: SchemaField[] = schema?.queryType?.fields ?? [];
  const mutations: SchemaField[] = schema?.mutationType?.fields ?? [];
  const item = queries.find((f) => f.name === 'item');
  const add = mutations.find((f) => /add\w*version/i.test(f.name) && argType(f, 'input'));
  // The second query asks for each type the first one named, by alias.
  const asked = (
    [
      ['w', argType(item, 'where'), INPUT],
      ['u', argType(mutations.find((f) => f.name === 'updateItem'), 'input'), INPUT],
      ['a', argType(add, 'input'), INPUT],
      ['i', named(item?.type), OBJECT],
    ] as const
  ).filter(([, name]) => name);
  const types = asked.length
    ? ((await graphql(client, env, `query ProbeLanguageTypes {\n${asked.map(([k, name, body]) => `  ${k}: __type(name: ${JSON.stringify(name)}) { ${body} }`).join('\n')}\n}`, {})) ?? {})
    : {};
  const inputs = (k: string): string[] => (types[k]?.inputFields ?? []).map((f: { name: string }) => f.name);
  const itemFields: Named[] = types.i?.fields ?? [];
  const field = itemFields.find((f) => f.name === 'field')?.type;
  const addInputs = inputs('a');
  return {
    itemLanguageArg: inputs('w').includes('language'),
    itemVersionField: itemFields.some((f) => f.name === 'version'),
    addVersion: add && addInputs.includes('language') && (addInputs.includes('itemId') || addInputs.includes('path')) ? { name: add.name, inputs: addInputs } : null,
    updateInputs: inputs('u'),
    itemFieldFields: (field?.fields ?? field?.ofType?.fields ?? []).map((f) => f.name),
  };
}

/** Plain-language gaps that stop a copy on this environment; [] when it can run. */
export function missingSupport(api: LanguageApi): string[] {
  const update = (name: string) => api.updateInputs.includes(name);
  return [
    !api.itemLanguageArg && 'read an item in a given language',
    !api.itemVersionField && 'tell whether an item has a version in a language',
    !(update('language') && update('fields')) && 'write fields in a given language',
    // ponytail: without an add-version mutation the Agent API adds the version; this only asks that updateItem can name
    // a version too. Unverified live: if the Agent API refuses, the item fails and the log says why.
    !api.addVersion && !update('version') && 'add a version in a language',
  ].filter((gap): gap is string => !!gap);
}

/** The most items one run copies; `truncated` says when there were more. */
export const LANGUAGE_LIMIT = 5000;
// Items per lookup query, PARALLEL queries at a time.
const BATCH = 100;

const key = (path: string) => path.replace(/\/+$/, '').toLowerCase();
/** An ID in the braced, dashed form lookups take (as related.ts sends them). */
const guid = (id: string) => {
  const n = id.replace(/[{}-]/g, '').toLowerCase();
  return `{${n.slice(0, 8)}-${n.slice(8, 12)}-${n.slice(12, 16)}-${n.slice(16, 20)}-${n.slice(20)}}`;
};
// item() from related.ts in a language: the item's latest version in it, with `version` 0 (or no item) when it has none.
const at = (alias: string, by: 'path' | 'itemId', value: string, language: string, body: string) =>
  `  ${alias}: item(where: { ${by}: ${JSON.stringify(value)}, language: ${JSON.stringify(language)}, database: "master" }) { ${body} }`;

/**
 * Reads `list` in aliased queries of `size` entries each, PARALLEL at a time. `ask(x, j)` is entry j's lines of its
 * query; `answer(data, j)` reads entry j's result from that query's data. Returns the answers in list order.
 */
async function readAll<T, R>(
  client: SdkClient,
  env: Env,
  name: string,
  list: T[],
  size: number,
  ask: (x: T, j: number) => string,
  answer: (data: any, j: number) => R, // eslint-disable-line @typescript-eslint/no-explicit-any
  signal?: AbortSignal,
): Promise<R[]> {
  const out: R[] = [];
  const batches = Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
  await inParallel(batches, async (batch, b) => {
    const data = (await graphql(client, env, `query ${name} {\n${batch.map(ask).join('\n')}\n}`, {})) ?? {};
    batch.forEach((_, j) => (out[b * size + j] = answer(data, j)));
  }, signal);
  return out;
}

export type SourceItem = { itemId: string; path: string; hasVersion: boolean };

/**
 * The items the rows bring on the source (each by its scope, walked a level at a time as Compare does), once each, and
 * whether each has a version in `language`. Stops at LANGUAGE_LIMIT items (`truncated`). A row the source lacks gives
 * nothing (the pre-flight check names it).
 */
export async function sourceItems(
  client: SdkClient,
  source: Env,
  trees: DataTree[],
  language: string,
  signal?: AbortSignal,
): Promise<{ items: SourceItem[]; truncated: boolean }> {
  const roots = await readAll(client, source, 'LanguageRoots', trees, BATCH, (t, j) => item(`r${j}`, 'path', t.itemPath, 'itemId path'), (d, j) => d[`r${j}`], signal);
  const found = new Map<string, { itemId: string; path: string }>();
  let truncated = false;
  const keep = (n: { itemId: string; path: string }) => {
    if (found.has(key(n.path))) return;
    if (found.size >= LANGUAGE_LIMIT) truncated = true;
    else found.set(key(n.path), { itemId: n.itemId, path: n.path });
  };
  // The parents whose children come next; a `deep` one's children are walked in turn. Each parent once each way, so an
  // item another row brought first is still walked below.
  const walked = new Set<string>();
  const walk = (path: string, deep: boolean, into: { path: string; deep: boolean }[]) => {
    const k = `${deep} ${key(path)}`;
    if (walked.has(k)) return;
    walked.add(k);
    into.push({ path, deep });
  };
  let level: { path: string; deep: boolean }[] = [];
  trees.forEach((t, i) => {
    if (!roots[i]) return;
    keep(roots[i]);
    if (t.scope !== 'SingleItem') walk(roots[i].path, t.scope === 'ItemAndDescendants', level);
  });
  while (level.length && !truncated) {
    const kids = await childrenOf(client, source, level.map((l) => l.path), signal);
    const next: typeof level = [];
    level.forEach((l, i) =>
      kids[i].forEach((c) => {
        keep(c);
        if (l.deep) walk(c.path, true, next);
      }),
    );
    level = next;
  }
  const list = [...found.values()];
  const has = await readAll(client, source, 'LanguageVersions', list, BATCH, (it, j) => at(`v${j}`, 'itemId', guid(it.itemId), language, 'version'), (d, j) => !!d[`v${j}`]?.version, signal);
  return { items: list.map((it, i) => ({ ...it, hasVersion: has[i] })), truncated };
}

export type LanguageRow = { itemId: string; path: string; action: 'add' | 'update' | 'skip'; reason?: 'noSourceVersion' | 'notOnTarget' | 'otherItem' };

// A row, and for an update the number of the target's latest version in the language.
type Planned = { row: LanguageRow; version?: number };

async function plan(client: SdkClient, target: Env, items: SourceItem[], language: string): Promise<Planned[]> {
  const asked = items.filter((i) => i.hasVersion);
  // By path, as the pre-flight check matches: what's there, and its version in the language.
  const there = await readAll(
    client,
    target,
    'LanguageTarget',
    asked,
    BATCH,
    (it, j) => `${item(`p${j}`, 'path', it.path, 'itemId')}\n${at(`v${j}`, 'path', it.path, language, 'version')}`,
    (d, j) => ({ id: d[`p${j}`]?.itemId as string | undefined, version: d[`v${j}`]?.version as number | null | undefined }),
  );
  let n = 0;
  return items.map((it): Planned => {
    const row = { itemId: it.itemId, path: it.path };
    if (!it.hasVersion) return { row: { ...row, action: 'skip', reason: 'noSourceVersion' } };
    const t = there[n++];
    if (!t.id) return { row: { ...row, action: 'skip', reason: 'notOnTarget' } };
    if (!sameId(t.id, it.itemId)) return { row: { ...row, action: 'skip', reason: 'otherItem' } };
    return t.version ? { row: { ...row, action: 'update' }, version: t.version } : { row: { ...row, action: 'add' } };
  });
}

/**
 * What `target` gets for each source item, matched by ID at the item's path: `add` a version in `language` where the
 * same item has none, `update` its latest one where it has, or `skip` (no version on the source, nothing at the path,
 * or a different item there). Reads the target only.
 */
export async function planTarget(client: SdkClient, target: Env, items: SourceItem[], language: string): Promise<LanguageRow[]> {
  return (await plan(client, target, items, language)).map((p) => p.row);
}

/** One field of an item's version: `shared` and `blob` (an Attachment field) from its definition; `standard` when its value is the standard value. */
export type FieldInfo = { name: string; value: string; shared: boolean; blob: boolean; standard: boolean };
export type FieldWrite = { name: string; value: string } | { name: string; reset: true };

// Fields Sitecore maintains itself (lower case: field names ignore case).
const NEVER_WRITE = new Set(['__revision', '__updated', '__updated by', '__created', '__created by', '__lock']);

/**
 * What a copy writes: every field but the shared ones, the blobs and those Sitecore maintains. A field holding its
 * standard value is reset, so it keeps inheriting on the target.
 */
export function fieldsToWrite(fields: FieldInfo[]): FieldWrite[] {
  return fields
    .filter((f) => !f.shared && !f.blob && !NEVER_WRITE.has(f.name.toLowerCase()))
    .map((f): FieldWrite => (f.standard ? { name: f.name, reset: true } : { name: f.name, value: f.value }));
}

// Items per field read: each brings every field's value.
const FIELD_BATCH = 20;
// An item field's standard-value flag, when the API offers one (e.g. containsStandardValue).
const STANDARD_FLAG = /^(contains|is|has)standardvalue$/i;
// Every field of the item, standard ones too, with `flag` when asked.
const fieldsOf = (flag?: string) => `fields(excludeStandardFields: false) { nodes { name value${flag ? ` ${flag}` : ''} } }`;
// A template's base templates, its standard values item, and the field definitions in its sections (Shared is a checkbox;
// Attachment is the blob type).
const TEMPLATE =
  'itemId b: field(name: "__Base template") { value } sv: field(name: "__Standard values") { value } ' +
  'children(first: 100) { nodes { children(first: 1000) { nodes { name shared: field(name: "Shared") { value } type: field(name: "Type") { value } } } } }';

type Def = { shared: boolean; blob: boolean };
type FieldNode = { name: string; value?: string | null } & Record<string, unknown>;

/**
 * Each template's field definitions by lower-case name, its own and then its base templates' (the nearest wins), and with
 * `language`, its standard values in that language. Reads each template once, a level of base templates at a time.
 */
async function templatesOf(client: SdkClient, env: Env, ids: string[], language?: string) {
  const own = new Map<string, { defs: Map<string, Def>; base: string[]; sv?: string }>();
  const wanted = [...new Set(ids.map(guid))];
  let next = wanted;
  while (next.length) {
    const got = await readAll(client, env, 'LanguageTemplates', next, BATCH, (id, j) => item(`t${j}`, 'itemId', id, TEMPLATE), (d, j) => d[`t${j}`]);
    next.forEach((id, i) => {
      const t = got[i];
      const defs = new Map<string, Def>();
      for (const s of t?.children?.nodes ?? [])
        for (const f of s.children?.nodes ?? []) defs.set(f.name.toLowerCase(), { shared: f.shared?.value === '1', blob: /^attachment$/i.test(f.type?.value ?? '') });
      const base = ((t?.b?.value as string | undefined) ?? '').split('|').map((b) => b.trim()).filter(Boolean).map(guid);
      own.set(id, { defs, base, sv: t?.sv?.value || undefined });
    });
    next = [...new Set([...own.values()].flatMap((t) => t.base))].filter((id) => !own.has(id));
  }
  const all = (id: string, seen: Set<string>): Map<string, Def> => {
    seen.add(id);
    const defs = new Map(own.get(id)?.defs);
    for (const b of own.get(id)?.base ?? []) if (!seen.has(b)) for (const [k, v] of all(b, seen)) if (!defs.has(k)) defs.set(k, v);
    return defs;
  };
  const withSv = language ? wanted.filter((id) => own.get(id)?.sv) : [];
  const svs = await readAll(client, env, 'LanguageStandardValues', withSv, FIELD_BATCH, (id, j) => at(`s${j}`, 'itemId', guid(own.get(id)!.sv!), language!, fieldsOf()), (d, j) =>
    new Map(((d[`s${j}`]?.fields?.nodes ?? []) as FieldNode[]).map((f) => [f.name.toLowerCase(), f.value ?? ''])),
  );
  return new Map(wanted.map((id) => [id, { defs: all(id, new Set()), standard: svs[withSv.indexOf(id)] }]));
}

/**
 * Each item's fields in its latest version in `language`, keyed by the IDs given; an item without a version there (or
 * not found) is left out. `standard` comes from the API's standard-value flag when `api` (probed here when not given)
 * found one, else from comparing with the item's template's standard values item in the language.
 */
export async function readLanguage(client: SdkClient, env: Env, itemIds: string[], language: string, api?: LanguageApi): Promise<Map<string, FieldInfo[]>> {
  const flag = (api ?? (await probeLanguageApi(client, env))).itemFieldFields.find((f) => STANDARD_FLAG.test(f));
  const body = `version template { templateId } ${fieldsOf(flag)}`;
  const read = await readAll(client, env, 'LanguageFields', itemIds, FIELD_BATCH, (id, j) => at(`f${j}`, 'itemId', guid(id), language, body), (d, j) =>
    d[`f${j}`] as { version?: number | null; template?: { templateId?: string } | null; fields?: { nodes?: FieldNode[] } } | null,
  );
  const ids = read.flatMap((r) => (r?.version && r.template?.templateId ? [r.template.templateId] : []));
  const templates = await templatesOf(client, env, ids, flag ? undefined : language);
  const out = new Map<string, FieldInfo[]>();
  itemIds.forEach((id, i) => {
    const r = read[i];
    if (!r?.version) return;
    const t = templates.get(guid(r.template?.templateId ?? ''));
    out.set(
      id,
      (r.fields?.nodes ?? []).map((f) => {
        const def = t?.defs.get(f.name.toLowerCase());
        const value = f.value ?? '';
        const standard = flag ? f[flag] === true : t?.standard?.get(f.name.toLowerCase()) === value;
        // ponytail: a field with no definition found counts as shared, so it's never written; matched by name, so two
        // fields of the same name on one template share the nearest definition.
        return { name: f.name, value, shared: def?.shared ?? true, blob: def?.blob ?? false, standard };
      }),
    );
  });
  return out;
}

/** Run step labels and, per target, the index of its "Write" step. */
export function languageSteps(source: Env, targets: Env[], language: string, publish: boolean, backups: Env[]): { labels: string[]; writeAt: number[] } {
  return {
    labels: [
      ...backups.map((b) => `Back up ${b.name}`),
      `Read ${language} from ${source.name}`,
      ...targets.flatMap((t) => [`Write ${language} to ${t.name}`, ...(publish ? [`Publish ${language} to Experience Edge on ${t.name}`] : [])]),
    ],
    writeAt: targets.map((_, k) => backups.length + 1 + k * (publish ? 2 : 1)),
  };
}

export type LanguageResult = { target: Env; added: string[]; updated: string[]; skipped: LanguageRow[]; failed: { itemId: string; path: string; error: string }[] };

const AGENT_UPDATE = 'xmc.agent.contentUpdateContent';
// The share of the progress bar the backups take, when there are any (as in a transfer), and the source read's share of the rest.
const BACKUP_SHARE = 20;
const READ_SHARE = 0.1;
const num = (n: number) => n.toLocaleString('en-US');
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const span = (a: number, b: number) => (p: number) => Math.round(a + ((b - a) * p) / 100);

// Values go in as GraphQL literals, as publishItem's do (transfer.ts), so no input type names are needed.
const fieldList = (writes: FieldWrite[]) =>
  `[${writes.map((w) => `{ name: ${JSON.stringify(w.name)}, ${'reset' in w ? 'reset: true' : `value: ${JSON.stringify(w.value)}`} }`).join(', ')}]`;

// Without `version`, updateItem writes the latest version in the language.
function updateMutation(api: LanguageApi, itemId: string, language: string, version: number | undefined, writes: FieldWrite[]) {
  const has = (input: string) => api.updateInputs.includes(input);
  const input = [
    `itemId: ${JSON.stringify(guid(itemId))}`,
    `language: ${JSON.stringify(language)}`,
    ...(version && has('version') ? [`version: ${version}`] : []),
    ...(has('database') ? ['database: "master"'] : []),
    `fields: ${fieldList(writes)}`,
  ];
  return `mutation LanguageWrite {\n  updateItem(input: { ${input.join(', ')} }) { item { itemId } }\n}`;
}

// The payload's own fields aren't probed, so it asks for __typename only.
function addMutation({ name, inputs }: { name: string; inputs: string[] }, row: LanguageRow, language: string) {
  const input = [
    inputs.includes('itemId') ? `itemId: ${JSON.stringify(guid(row.itemId))}` : `path: ${JSON.stringify(row.path)}`,
    `language: ${JSON.stringify(language)}`,
    ...(inputs.includes('database') ? ['database: "master"'] : []),
  ];
  return `mutation LanguageAddVersion {\n  ${name}(input: { ${input.join(', ')} }) { __typename }\n}`;
}

/**
 * Writes one planned item: for `update`, its fields into the target's latest version in the language; for `add`, a new
 * version first, then its fields. Field writes are retried on brief failures; adding a version never is, since a repeat
 * could add a second one.
 */
async function writeItem(client: SdkClient, env: Env, api: LanguageApi, { row, version }: Planned, writes: FieldWrite[], language: string, cb: RunCallbacks, signal?: AbortSignal) {
  const update = async (list: FieldWrite[], v?: number) => {
    if (list.length) await retrying(env, cb, signal, () => graphql(client, env, updateMutation(api, row.itemId, language, v, list), {}));
  };
  if (row.action === 'update') return update(writes, version);
  if (api.addVersion) {
    await graphql(client, env, addMutation(api.addVersion, row, language), {});
    return update(writes);
  }
  // The Agent API adds the version and writes its values in one call, but can't reset a field: the resets follow.
  // ponytail: unverified live; it takes the item ID without braces and the fields by name.
  const values = Object.fromEntries(writes.flatMap((w) => ('value' in w ? [[w.name, w.value]] : [])));
  await call(client, env, 'mutate', AGENT_UPDATE, { path: { itemId: guid(row.itemId).slice(1, -1) }, body: { language, createNewVersion: true, fields: values } });
  return update(writes.filter((w) => 'reset' in w));
}

/**
 * Copies one language from `source` to each target: every backup first (so nothing is written anywhere if one fails),
 * then one read of the source for all targets, then each target in turn: its plan, its writes PARALLEL at a time, and
 * with `publish`, a publish of what it wrote, in the language only. A failed item, or a target that can't be written,
 * doesn't stop the others; `ok` is false if any failed. `only` (item IDs, for Try again) limits a target's writes to those
 * items. Cancel stops new writes. Each target's outcome is logged last.
 */
export async function runLanguageCopy(
  client: SdkClient,
  opts: { source: Env; targets: { env: Env; backup?: DataTree[]; only?: string[] }[]; trees: DataTree[]; language: string; languageLabel?: string; publish?: boolean },
  cb: RunCallbacks,
  signal?: AbortSignal,
): Promise<{ ok: boolean; results: LanguageResult[] }> {
  const { source, targets, trees, language, publish = false } = opts;
  const label = opts.languageLabel ?? language;
  const backups = targets.filter((t) => t.backup?.length);
  const { writeAt } = languageSteps(source, targets.map((t) => t.env), label, publish, backups.map((t) => t.env));
  const from = backups.length ? BACKUP_SHARE : 0;
  const read = from + (100 - from) * READ_SHARE;
  const share = (100 - read) / targets.length;
  const results: LanguageResult[] = [];
  let finished = false;

  // No content transfer job here (the backups clean up their own), so nothing for runSteps to clean up.
  const ok = await runSteps(client, [], '', cb, signal, false, async ({ begin, done }) => {
    for (const [i, { env, backup }] of backups.entries()) {
      const pct = span((from * i) / backups.length, (from * (i + 1)) / backups.length);
      begin(i, `Backing up ${env.name}.`);
      const zip = await backUp(client, env, backup!, cb, pct, signal).catch((e) => {
        if (signal?.aborted) throw e;
        throw new Error(`Backup of ${env.name} failed: ${message(e).replace(/\.?$/, '.')} Nothing was written to ${env.name}; to copy without a backup, untick it on Review.`);
      });
      if (zip) {
        cb.onBackup?.(zip, env);
        cb.onLog(`Backed up ${env.name}.`, 'success');
      } else cb.onLog(`Nothing on ${env.name} to back up.`, 'info');
      done(pct(100));
    }

    begin(backups.length, `Reading ${label} from ${source.name}.`);
    const api = await probeLanguageApi(client, source);
    if (!api.itemLanguageArg || !api.itemVersionField) throw new Error(`${source.name}'s authoring API can't read an item in a given language, so nothing was copied.`);
    const { items, truncated } = await sourceItems(client, source, trees, language, signal);
    if (truncated) cb.onLog(`The list holds more than ${num(LANGUAGE_LIMIT)} items on ${source.name}; only the first ${num(LANGUAGE_LIMIT)} are copied.`, 'warning');
    const mine = (only?: string[]) => (only ? items.filter((i) => only.some((id) => sameId(id, i.itemId))) : items);
    // Only what some target may write: every item with a version, unless each target names its own (Try again).
    const wanted = [...new Set(targets.flatMap((t) => mine(t.only)).filter((i) => i.hasVersion).map((i) => i.itemId))];
    const fields = await readLanguage(client, source, wanted, language, api);
    done(read);

    for (const [k, { env, only }] of targets.entries()) {
      const whole = span(read + share * k, read + share * (k + 1));
      const pct = (p: number) => whole(publish ? p * 0.95 : p);
      const result: LanguageResult = { target: env, added: [], updated: [], skipped: [], failed: [] };
      results.push(result);
      begin(writeAt[k], `Writing ${label} to ${env.name}.`);
      try {
        const target = await probeLanguageApi(client, env);
        const gaps = missingSupport(target);
        if (gaps.length) throw new Error(`${env.name}'s authoring API can't ${gaps.join(', or ')}.`);
        const planned = await plan(client, env, mine(only), language);
        result.skipped = planned.filter((p) => p.row.action === 'skip').map((p) => p.row);
        const todo = planned.filter((p) => p.row.action !== 'skip');
        let n = 0;
        await inParallel(todo, async (p) => {
          const { row } = p;
          try {
            const got = fields.get(row.itemId);
            if (!got) throw new Error(`it couldn't be read on ${source.name}.`);
            await writeItem(client, env, target, p, fieldsToWrite(got), language, cb, signal);
            (row.action === 'add' ? result.added : result.updated).push(row.path);
            cb.onLog(row.action === 'add' ? `Added ${label} to ${row.path}.` : `Updated ${label} on ${row.path}.`, 'info');
          } catch (e) {
            if (signal?.aborted) throw e;
            result.failed.push({ itemId: row.itemId, path: row.path, error: message(e) });
            cb.onLog(`Couldn't write ${label} to ${row.path} on ${env.name}: ${message(e)}`, 'error');
          }
          cb.onProgress(pct((100 * ++n) / todo.length));
        }, signal);
      } catch (e) {
        // Cancelled, or the target couldn't be planned or written at all: every item it hasn't settled fails with it, so
        // Try again writes those.
        const settled = new Set([...result.added, ...result.updated, ...result.failed.map((f) => f.path), ...result.skipped.map((s) => s.path)]);
        const error = signal?.aborted ? 'Cancelled before it was written.' : message(e);
        result.failed.push(...mine(only).filter((i) => i.hasVersion && !settled.has(i.path)).map((i) => ({ itemId: i.itemId, path: i.path, error })));
        if (signal?.aborted) throw e;
        cb.onLog(`Couldn't write ${label} to ${env.name}: ${message(e)}`, 'error');
      }
      cb.onStepChange(writeAt[k], result.failed.length ? 'fail' : 'done');
      cb.onProgress(pct(100));

      if (publish) {
        const written = [...result.added, ...result.updated];
        begin(writeAt[k] + 1, `Publishing ${label} to Experience Edge on ${env.name}.`);
        if (written.length) {
          // ponytail: one publish of every written item; split it if Sitecore refuses a very long list.
          const rows = written.map((itemPath): DataTree => ({ itemPath, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' }));
          await publishStep(client, env, rows, cb, writeAt[k] + 1, false, whole(100), signal, [language]);
        } else {
          cb.onLog(`Nothing was written to ${env.name}, so there is nothing to publish.`, 'info');
          done(whole(100));
        }
      }
    }
    finished = true;
    return results.every((r) => !r.failed.length);
  });

  for (const r of results) {
    cb.onLog(
      `Copied ${label} to ${r.target.name}: ${num(r.added.length)} added, ${num(r.updated.length)} updated, ${num(r.skipped.length)} skipped.`,
      finished && !r.failed.length ? 'success' : 'warning',
    );
    if (!r.failed.length) continue;
    const paths = r.failed.map((f) => f.path);
    const more = paths.length > 5 ? ` and ${num(paths.length - 5)} more` : '';
    const noun = paths.length === 1 ? 'item' : 'items';
    cb.onLog(`${num(paths.length)} ${noun} not written to ${r.target.name}: ${paths.slice(0, 5).join(', ')}${more}. Try again writes only those.`, 'error');
  }
  return { ok, results };
}
