/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ApplicationContext } from '@sitecore-marketplace-sdk/client';

/**
 * `liveContextId`: the Experience Edge (live) context, when the app was granted one; `contextId` is the preview one.
 * `role` and `blockAsTarget`: the environment's own settings (src/lib/settings.ts), once read. `settings`: whether
 * they're still being read, read, or couldn't be (left out where they aren't read at all).
 */
export type Env = {
  id: string;
  name: string;
  contextId: string;
  tenantName?: string;
  liveContextId?: string;
  role?: EnvKind;
  blockAsTarget?: boolean;
  settings?: 'loading' | 'done' | 'failed';
};

/** `timeoutMs`: this request's own timeout, instead of the client's default (the SDK then throws CoreError TIMEOUT). */
export type CallOptions = { params?: unknown; timeoutMs?: number };

export interface SdkClient {
  query(key: string, options?: CallOptions): Promise<any>;
  mutate(key: string, options?: CallOptions): Promise<any>;
}

/** `code`: the SDK's own error code (CoreError), such as 'TIMEOUT', when the request got no HTTP answer. */
export class SdkError extends Error {
  status?: number;
  code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'SdkError';
    this.status = status;
    this.code = code;
  }
}

export const CONTEXT_KIND: 'preview' | 'live' = 'preview';

// The SDK's published .d.ts re-exports from a missing ../src, so ApplicationContext resolves to `any`; type the entries here.
type Resource = {
  resourceId: string;
  tenantId?: string;
  tenantName?: string;
  tenantDisplayName?: string;
  context?: { live?: string; preview?: string };
};

export function toEnvs(ctx: ApplicationContext | undefined): Env[] {
  const entries: Resource[] = ctx?.resourceAccess ?? ctx?.resources ?? [];
  const envs = entries.flatMap((r) => {
    const contextId = r.context?.[CONTEXT_KIND];
    // In XM Cloud every entry shares the product's resourceId, so the tenant identifies the environment.
    const name = r.tenantDisplayName ?? r.tenantName ?? r.resourceId;
    const live = r.context?.live ? { liveContextId: r.context.live } : {};
    return contextId ? [{ id: r.tenantId ?? contextId, name, contextId, tenantName: r.tenantName, ...live, r }] : [];
  });
  // Same display name twice: add the tenant name, tenant id or resource id so the pickers can tell them apart.
  return envs.map(({ r, ...env }) =>
    envs.filter((e) => e.name === env.name).length > 1 ? { ...env, name: `${env.name} (${r.tenantName ?? r.tenantId ?? r.resourceId})` } : env,
  );
}

export type EnvKind = 'prod' | 'test' | 'dev';

const KINDS: [EnvKind, RegExp][] = [
  ['prod', /prod|prd|live/i],
  ['test', /qa|test|uat|stag/i],
  ['dev', /dev|local/i],
];

/**
 * The environment's role: its configured `role`, else a guess from its name and tenant name (prod beats test beats dev
 * across both), `null` when neither says.
 */
export function envKind(env: Env): EnvKind | null {
  if (env.role) return env.role;
  const texts = [env.name, env.tenantName].filter((t): t is string => !!t);
  return KINDS.find(([, re]) => texts.some((t) => re.test(t)))?.[0] ?? null;
}

const LABELS: [string, RegExp, EnvKind][] = [
  ['Prod', /prod|prd/i, 'prod'],
  ['Live', /live/i, 'prod'],
  ['Staging', /stag/i, 'test'],
  ['UAT', /uat/i, 'test'],
  ['QA', /qa/i, 'test'],
  ['Test', /test/i, 'test'],
  ['Dev', /dev/i, 'dev'],
  ['Local', /local/i, 'dev'],
];
const ROLE_LABELS: Record<EnvKind, string> = { prod: 'Prod', test: 'Test', dev: 'Dev' };

/**
 * The environment's own type as a short badge label, from its name and tenant name; the first pattern matching either
 * text wins, `null` when none does. A configured `role` that the name's label disagrees with wins: Prod, Test or Dev.
 */
export function envLabel(env: Env): string | null {
  const texts = [env.name, env.tenantName].filter((t): t is string => !!t);
  const found = LABELS.find(([, re]) => texts.some((t) => re.test(t)));
  if (env.role && found?.[2] !== env.role) return ROLE_LABELS[env.role];
  return found?.[0] ?? null;
}

// Returns '' when there is nothing useful to say (undefined, empty string or `{}`).
const errorText = (e: any): string => {
  const t = typeof e === 'string' ? e : (e?.message ?? e?.Message ?? e?.title ?? JSON.stringify(e));
  return typeof t === 'string' && t !== '{}' ? t : '';
};

export async function call<T = any>(
  client: SdkClient,
  env: Env,
  kind: 'query' | 'mutate',
  key: string,
  params: { path?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown } = {},
  timeoutMs?: number,
): Promise<{ data: T; response?: Response }> {
  const options: CallOptions = { params: { ...params, query: { ...params.query, sitecoreContextId: env.contextId } } };
  if (timeoutMs) options.timeoutMs = timeoutMs;
  // The SDK's own error (no HTTP answer, such as CoreError TIMEOUT): no status, its code kept.
  const failed = (e: any) => new SdkError(errorText(e) || 'SDK call failed', undefined, typeof e?.code === 'string' ? e.code : undefined);
  let res: any;
  try {
    res = await client[kind](key, options);
  } catch (e) {
    throw failed(e);
  }
  // query() catches thrown errors into `error` and wraps the hey-api result in `data`.
  if (kind === 'query' && res?.error !== undefined) throw failed(res.error);
  const { data, error, response } = (kind === 'query' ? res?.data : res) ?? {};
  if ((response && !response.ok) || error !== undefined) {
    const status: number | undefined = response?.status;
    if (status === 401 || status === 403) {
      throw new SdkError(`The app can't access ${env.name}. Grant it in Cloud Portal → app → environment access.`, status);
    }
    const text = errorText(error) || response?.statusText;
    throw new SdkError(`HTTP ${status}${text ? `: ${text}` : ''}`, status);
  }
  return { data, response };
}

/** `displayName`: what authors see in the content tree; the item name when it has none. */
export type TreeNode = { id: string; name: string; displayName: string; path: string; hasChildren: boolean };

// `key`: xmc.live.graphql queries Experience Edge instead (with the env's live context as `contextId`).
export async function graphql(
  client: SdkClient,
  env: Env,
  query: string,
  variables: Record<string, unknown>,
  key: 'xmc.authoring.graphql' | 'xmc.live.graphql' = 'xmc.authoring.graphql',
  timeoutMs?: number,
): Promise<any> {
  const { data } = await call(client, env, 'mutate', key, { body: { query, variables } }, timeoutMs);
  if (data?.errors?.length) throw new SdkError(data.errors[0].message);
  return data?.data;
}

// Children per page of the content tree.
export const TREE_PAGE = 1000;
// The page size goes in as a literal: the schema types `first` as PaginationAmount, not Int.
const CHILDREN_QUERY = `query GetItemChildren($path: String!, $after: String) {
  item(where: { path: $path, database: "master" }) {
    children(first: ${TREE_PAGE}, after: $after) {
      nodes { itemId name displayName path children(first: 1) { nodes { itemId } } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

const ITEM_ID_QUERY = `query GetItemId($path: String!) {
  item(where: { path: $path, database: "master" }) { itemId }
}`;

/** One page of an item's children; `next` is the cursor for the page after it, `null` on the last page. */
export async function fetchChildren(
  client: SdkClient,
  env: Env,
  path: string,
  after: string | null = null,
): Promise<{ nodes: TreeNode[]; next: string | null }> {
  const children = (await graphql(client, env, CHILDREN_QUERY, { path, after }))?.item?.children;
  const nodes: any[] = children?.nodes ?? [];
  // A cursor that doesn't move on ends the paging rather than offering the same page again.
  const end = children?.pageInfo?.hasNextPage ? (children.pageInfo.endCursor ?? null) : null;
  return {
    nodes: nodes.map((n) => ({
      id: n.itemId,
      name: n.name,
      displayName: n.displayName || n.name,
      path: n.path,
      hasChildren: (n.children?.nodes?.length ?? 0) > 0,
    })),
    next: end && end !== after ? end : null,
  };
}

export type SiteRoot = { label: string; path: string };

/**
 * Each site's root item, from the Sites API: SitecoreAI keeps a site at /sitecore/content/<collection>/<site>.
 * Sites without a name or a known collection are left out.
 */
export async function fetchSiteRoots(client: SdkClient, env: Env): Promise<SiteRoot[]> {
  const [sites, collections] = await Promise.all([
    call<any[]>(client, env, 'query', 'xmc.sites.listSites', {}),
    call<any[]>(client, env, 'query', 'xmc.sites.listCollections', {}),
  ]);
  const byId = new Map((Array.isArray(collections.data) ? collections.data : []).map((c) => [c.id, c]));
  const roots = (Array.isArray(sites.data) ? sites.data : []).flatMap((s) => {
    const c = byId.get(s.collectionId);
    return s.name && c?.name ? [{ label: s.displayName || s.name, path: `/sitecore/content/${c.name}/${s.name}`, collection: c.displayName || c.name }] : [];
  });
  // Same site label in two collections: add the collection so the picker can tell them apart.
  return roots.map(({ collection, ...r }) => (roots.filter((o) => o.label === r.label).length > 1 ? { ...r, label: `${r.label} (${collection})` } : r));
}

export async function fetchItemId(client: SdkClient, env: Env, path: string): Promise<string | null> {
  const data = await graphql(client, env, ITEM_ID_QUERY, { path });
  return data?.item?.itemId ?? null;
}
