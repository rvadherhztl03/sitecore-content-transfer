import { graphql, type Env, type SdkClient } from '@/lib/sdk';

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
