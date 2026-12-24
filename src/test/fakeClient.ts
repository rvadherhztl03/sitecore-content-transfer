/* eslint-disable @typescript-eslint/no-explicit-any */
import type { SdkClient } from '@/lib/sdk';

export type FakeReply = { data?: unknown; status?: number; headers?: Record<string, string>; error?: unknown };
type Handler = (params: any) => FakeReply | Promise<FakeReply>;

export function fakeClient(handlers: Record<string, Handler>) {
  // `timeoutMs`: the request's own timeout, when the call set one.
  const calls: { kind: 'query' | 'mutate'; key: string; params: any; timeoutMs?: number }[] = [];
  const run = async (kind: 'query' | 'mutate', key: string, opts?: { params?: unknown; timeoutMs?: number }) => {
    calls.push({ kind, key, params: opts?.params, ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    const handler = handlers[key];
    if (!handler) throw new Error(`unexpected call ${key}`);
    let reply: FakeReply;
    try { reply = await handler(opts?.params); }
    catch (error) { if (kind === 'query') return { data: undefined, error }; throw error; }
    if (!key.startsWith('xmc.')) return { data: reply.data };
    const status = reply.status ?? 200;
    const result = {
      data: status < 400 ? (reply.data ?? {}) : undefined, // real client returns {} for 204/empty bodies
      error: status >= 400 ? (reply.error ?? {}) : undefined, // real client: error = body || {}
      response: new Response(null, { status, headers: reply.headers }),
    };
    return kind === 'query' ? { data: result } : result;
  };
  const client: SdkClient = { query: (k, o) => run('query', k, o), mutate: (k, o) => run('mutate', k, o) };
  return { client, calls };
}

type Found = { id: string; rev?: string; children?: { id: string; name: string }[] };

/**
 * Answers the pre-flight GraphQL query (src/lib/preflight.ts): `find(contextId, path)` gives the item at that path in that
 * environment, or nothing. `p…` aliases get the item's ID, `c…` aliases its children; each alias is named like its variable.
 */
export const preflightReply = (find: (contextId: string, path: string) => Found | undefined) => (p: any): FakeReply => {
  const data: Record<string, unknown> = {};
  for (const [k, path] of Object.entries(p.body.variables as Record<string, string>)) {
    const it = find(p.query.sitecoreContextId, path);
    data[k] = !it ? null : k.startsWith('c') ? { children: { nodes: (it.children ?? []).map((c) => ({ itemId: c.id, name: c.name })) } } : { itemId: it.id, ...(it.rev && { r: { value: it.rev } }) };
  }
  return { data: { data } };
};

/** Whether a GraphQL call is the pre-flight query, or the drift check at Start (src/lib/drift.ts), which reads its `p…` aliases again. */
export const isPreflight = (p: any) => typeof p?.body?.query === 'string' && /^query (Preflight|Drift)\b/.test(p.body.query);

/** `template` is the item's template ID. */
export type RelatedFake = { id: string; path: string; name?: string; fields?: Record<string, string>; renderings?: string; final?: string; template?: string; updated?: string };

/** Whether a GraphQL call is one of the related-content scan's or the template and rendering check's queries (src/lib/related.ts). */
export const isRelated = (p: any) => typeof p?.body?.query === 'string' && /^query (Related|Definitions)/.test(p.body.query);

/**
 * Answers the related-content scan and the template and rendering check from per-environment item lists (keyed by
 * context ID). Each alias says what it asks for: `i…` reads a queued item's fields by path, `r…` resolves an ID or path,
 * `t…` looks a path or ID up on the target.
 */
export const relatedReply = (items: Record<string, RelatedFake[]>) => (p: any): FakeReply => {
  const all = items[p.query.sitecoreContextId] ?? [];
  const data: Record<string, unknown> = {};
  for (const [, alias, by, literal] of (p.body.query as string).matchAll(/(\w+): item\(where: \{ (path|itemId): ("[^"]*")/g)) {
    const value: string = JSON.parse(literal);
    const it = all.find((i) => (by === 'path' ? i.path === value : i.id.toLowerCase() === value.replace(/[{}]/g, '').toLowerCase()));
    data[alias] = !it
      ? null
      : alias.startsWith('i')
        ? {
            itemId: it.id,
            fields: { nodes: Object.entries(it.fields ?? {}).map(([name, v]) => ({ name, value: v })) },
            r: it.renderings === undefined ? null : { value: it.renderings },
            f: it.final === undefined ? null : { value: it.final },
            template: it.template === undefined ? null : { templateId: it.template },
          }
        : { itemId: it.id, path: it.path, name: it.name ?? it.path.split('/').pop(), u: it.updated === undefined ? null : { value: it.updated } };
  }
  return { data: { data } };
};

export type CompareFake = { id: string; rev?: string; updated?: string };

/**
 * Answers the compare walk (src/lib/compare.ts) from per-environment maps of path → item (keyed by context ID); an item's
 * children are the paths one level below it, in map order. Alias `root` reads the item itself, `c…` its children.
 */
export const compareReply = (worlds: Record<string, Record<string, CompareFake>>) => (p: any): FakeReply => {
  const items = worlds[p.query.sitecoreContextId] ?? {};
  const node = (path: string) => {
    const it = items[path];
    return { itemId: it.id, name: path.split('/').pop(), path, r: it.rev === undefined ? null : { value: it.rev }, u: it.updated === undefined ? null : { value: it.updated } };
  };
  const data: Record<string, unknown> = {};
  for (const [, alias, literal] of (p.body.query as string).matchAll(/(\w+): item\(where: \{ path: ("[^"]*")/g)) {
    const path: string = JSON.parse(literal);
    const kids = () => Object.keys(items).filter((k) => k.startsWith(`${path}/`) && !k.slice(path.length + 1).includes('/'));
    data[alias] = !items[path] ? null : alias === 'root' ? node(path) : { children: { nodes: kids().map(node) } };
  }
  return { data: { data } };
};

/** Whether a GraphQL call is the field diff's query (src/lib/diff.ts). */
export const isFieldDiff = (p: any) => typeof p?.body?.query === 'string' && p.body.query.startsWith('query FieldDiff');

/**
 * Answers the field diff from per-environment maps of path → field name → value (keyed by context ID), in map order; a
 * path that isn't in its environment's map has no item there.
 */
export const fieldDiffReply = (items: Record<string, Record<string, Record<string, string>>>) => (p: any): FakeReply => {
  const path: string = JSON.parse((p.body.query as string).match(/item\(where: \{ path: ("[^"]*")/)![1]);
  const fields = items[p.query.sitecoreContextId]?.[path];
  return { data: { data: { item: fields ? { fields: { nodes: Object.entries(fields).map(([name, value]) => ({ name, value })) } } : null } } };
};
