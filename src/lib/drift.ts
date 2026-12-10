import { sameId, type ItemCheck } from '@/lib/preflight';
import { graphql, type Env, type SdkClient } from '@/lib/sdk';

/**
 * A picked item that changed on the target since the pre-flight check read it: `added` (nothing was there), `deleted`,
 * `replaced` (another item, by ID, is there now) or `edited` (same item, another `__Revision`).
 */
export type Drift = { itemPath: string; change: 'added' | 'deleted' | 'replaced' | 'edited' };

/**
 * Reads the picked items on the target again, in one query, and lists those that changed since `checks` (the target's
 * pre-flight results) were read. Reads the picked items only, as the pre-flight check does, not what's below them.
 */
export async function findDrift(client: SdkClient, target: Env, checks: Map<string, ItemCheck>): Promise<Drift[]> {
  const list = [...checks.values()];
  if (!list.length) return [];
  const query = `query Drift(${list.map((_, i) => `$p${i}: String!`).join(', ')}) {
${list.map((_, i) => `  p${i}: item(where: { path: $p${i}, database: "master" }) { itemId r: field(name: "__Revision") { value } }`).join('\n')}
}`;
  const data = (await graphql(client, target, query, Object.fromEntries(list.map((c, i) => [`p${i}`, c.itemPath])))) ?? {};
  return list.flatMap((c, i): Drift[] => {
    const id: string | undefined = data[`p${i}`]?.itemId;
    const rev: string | undefined = data[`p${i}`]?.r?.value ?? undefined;
    const change: Drift['change'] | null = !c.targetId
      ? id
        ? 'added'
        : null
      : !id
        ? 'deleted'
        : !sameId(id, c.targetId)
          ? 'replaced'
          : rev !== c.targetRevision
            ? 'edited'
            : null;
    return change ? [{ itemPath: c.itemPath, change }] : [];
  });
}
