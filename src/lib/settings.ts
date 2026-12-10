import { HISTORY_PATH } from '@/lib/history';
import { graphql, type Env, type EnvKind, type SdkClient } from '@/lib/sdk';

/** An environment's own settings, kept in that environment. `blockAsTarget`: never offered as a place to write to. */
export type EnvSettings = { role: EnvKind; blockAsTarget?: boolean };

// The app's folder is the History folder's parent (see history.ts), and the settings item sits beside History.
const APP = HISTORY_PATH.slice(0, HISTORY_PATH.lastIndexOf('/'));
const MODULES = APP.slice(0, APP.lastIndexOf('/'));
/** Where each environment keeps its settings: one item, the settings as JSON in its `__Long description`. */
export const SETTINGS_PATH = `${APP}/Settings`;
// Sitecore's built-in Folder template, as history.ts uses for its folders and entries.
const FOLDER = '{A87A00B1-E6DB-45AB-8B54-636FEC3B5523}';
const FIELD = '__Long description';
const ROLES: EnvKind[] = ['prod', 'test', 'dev'];

const READ = `query Settings($m: String!, $c: String!, $s: String!) {
  m: item(where: { path: $m, database: "master" }) { itemId }
  c: item(where: { path: $c, database: "master" }) { itemId }
  s: item(where: { path: $s, database: "master" }) { itemId d: field(name: "${FIELD}") { value } }
}`;

/** The settings in `value`, or null when it isn't settings this app wrote. */
export function parseSettings(value?: string | null): EnvSettings | null {
  try {
    const s = JSON.parse(value ?? '');
    if (!ROLES.includes(s?.role)) return null;
    return s.blockAsTarget === true ? { role: s.role, blockAsTarget: true } : { role: s.role };
  } catch {
    return null;
  }
}

const read = async (client: SdkClient, env: Env) => (await graphql(client, env, READ, { m: MODULES, c: APP, s: SETTINGS_PATH })) ?? {};

/** `env`'s settings, or null when it has none yet. */
export async function loadSettings(client: SdkClient, env: Env): Promise<EnvSettings | null> {
  return parseSettings((await read(client, env)).s?.d?.value);
}

// ponytail: history.ts keeps its createItem helper private (and isn't ours to change), so these two mutations are
// written here; export createFolder from history.ts and reuse it if a third caller appears.
const s = JSON.stringify;
async function create(client: SdkClient, env: Env, name: string, parent: string, value?: string): Promise<string> {
  const fields = value === undefined ? '' : `, fields: [{ name: ${s(FIELD)}, value: ${s(value)} }]`;
  const data = await graphql(
    client,
    env,
    `mutation CreateSettingsItem {
  createItem(input: { name: ${s(name)}, templateId: ${s(FOLDER)}, parent: ${s(parent)}, language: "en"${fields} }) { item { itemId } }
}`,
    {},
  );
  const id: string | undefined = data?.createItem?.item?.itemId;
  if (!id) throw new Error(`${name} wasn't created.`);
  return id;
}

/** Writes `settings` to `env`'s master: updates its Settings item, or creates it (and the app's folder) the first time. */
export async function saveSettings(client: SdkClient, env: Env, settings: EnvSettings): Promise<void> {
  const found = await read(client, env);
  const value = JSON.stringify(settings);
  if (found.s?.itemId) {
    await graphql(
      client,
      env,
      `mutation UpdateSettingsItem {
  updateItem(input: { itemId: ${s(found.s.itemId)}, language: "en", fields: [{ name: ${s(FIELD)}, value: ${s(value)} }] }) { item { itemId } }
}`,
      {},
    );
    return;
  }
  if (!found.m?.itemId) throw new Error(`${MODULES} wasn't found.`);
  const app = found.c?.itemId ?? (await create(client, env, 'Content Transfer', found.m.itemId));
  await create(client, env, 'Settings', app, value);
}
