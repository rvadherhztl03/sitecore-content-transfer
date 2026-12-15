import { HISTORY_PATH, createFolder } from '@/lib/history';
import { graphql, type Env, type EnvKind, type SdkClient } from '@/lib/sdk';

/** An environment's own settings, kept in that environment. `blockAsTarget`: never offered as a place to write to. */
export type EnvSettings = { role: EnvKind; blockAsTarget?: boolean };

// The app's folder is the History folder's parent (see history.ts), and the settings item sits beside History.
const APP = HISTORY_PATH.slice(0, HISTORY_PATH.lastIndexOf('/'));
const MODULES = APP.slice(0, APP.lastIndexOf('/'));
/** Where each environment keeps its settings: one item, the settings as JSON in its `__Long description`. */
export const SETTINGS_PATH = `${APP}/Settings`;
const FIELD = '__Long description';
const ROLES: EnvKind[] = ['prod', 'test', 'dev'];

const READ = `query Settings($m: String!, $c: String!, $s: String!) {
  m: item(where: { path: $m, database: "master" }) { itemId }
  c: item(where: { path: $c, database: "master" }) { itemId }
  s: item(where: { path: $s, database: "master" }) { itemId d: field(name: "${FIELD}") { value } }
}`;

// The stored JSON as an object, or {} when it's anything else. JSON recording another environment's id came with a
// transfer (the settings item sits in the content tree), so it's someone else's: {} too. JSON without an id is accepted.
function stored(value: string | null | undefined, envId: string): Record<string, unknown> {
  try {
    const v = JSON.parse(value ?? '');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return v.id !== undefined && v.id !== envId ? {} : v;
  } catch {
    return {};
  }
}

/** The settings in `value` for environment `envId`, or null when it isn't settings this app wrote for it. */
export function parseSettings(value: string | null | undefined, envId: string): EnvSettings | null {
  const s = stored(value, envId);
  if (!ROLES.includes(s.role as EnvKind)) return null;
  return s.blockAsTarget === true ? { role: s.role as EnvKind, blockAsTarget: true } : { role: s.role as EnvKind };
}

const read = async (client: SdkClient, env: Env) => (await graphql(client, env, READ, { m: MODULES, c: APP, s: SETTINGS_PATH })) ?? {};

/** `env`'s settings, or null when it has none yet. */
export async function loadSettings(client: SdkClient, env: Env): Promise<EnvSettings | null> {
  return parseSettings((await read(client, env)).s?.d?.value, env.id);
}

/**
 * Writes `change` to `env`'s master and resolves to the settings now there: reads the Settings item's JSON and changes
 * only the fields in `change` (so a change someone else saved meanwhile is kept), recording `env`'s id; creates the item
 * (and the app's folder) the first time.
 */
export async function saveSettings(client: SdkClient, env: Env, change: Partial<EnvSettings>): Promise<EnvSettings | null> {
  const found = await read(client, env);
  const value = JSON.stringify({ ...stored(found.s?.d?.value, env.id), ...change, id: env.id });
  if (found.s?.itemId) {
    const s = JSON.stringify;
    await graphql(
      client,
      env,
      `mutation UpdateSettingsItem {
  updateItem(input: { itemId: ${s(found.s.itemId)}, language: "en", fields: [{ name: ${s(FIELD)}, value: ${s(value)} }] }) { item { itemId } }
}`,
      {},
    );
  } else {
    if (!found.m?.itemId) throw new Error(`${MODULES} wasn't found.`);
    const app = found.c?.itemId ?? (await createFolder(client, env, 'Content Transfer', found.m.itemId));
    await createFolder(client, env, 'Settings', app, value);
  }
  return parseSettings(value, env.id);
}
