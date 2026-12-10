// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { findDrift } from '@/lib/drift';
import type { ItemCheck } from '@/lib/preflight';
import { fakeClient, preflightReply } from '@/test/fakeClient';

const QA = { id: 'q', name: 'QA', contextId: 'ctx-qa' };
const GQL = 'xmc.authoring.graphql';
const base = { onSource: true, missingParents: [], otherParents: [], deleted: [] };
const seen = (itemPath: string, targetId?: string, targetRevision?: string): ItemCheck => ({
  ...base,
  itemPath,
  onTarget: targetId ? 'same' : 'new',
  targetId,
  targetRevision,
});

describe('findDrift', () => {
  it('lists what was added, deleted, replaced or edited since the check, in one query', async () => {
    const now: Record<string, { id: string; rev?: string }> = {
      '/a': { id: 'A', rev: 'r1' }, // unchanged
      '/b': { id: 'B', rev: 'r2' }, // edited
      '/c': { id: 'X', rev: 'r1' }, // replaced
      '/e': { id: 'E' }, // added
    };
    const { client, calls } = fakeClient({ [GQL]: preflightReply((_, path) => now[path]) });
    const checks = new Map([
      ['/a', seen('/a', '{a}', 'r1')],
      ['/b', seen('/b', 'B', 'r1')],
      ['/c', seen('/c', 'C', 'r1')],
      ['/d', seen('/d', 'D', 'r1')],
      ['/e', seen('/e')],
      ['/f', seen('/f')],
    ]);
    expect(await findDrift(client, QA, checks)).toEqual([
      { itemPath: '/b', change: 'edited' },
      { itemPath: '/c', change: 'replaced' },
      { itemPath: '/d', change: 'deleted' },
      { itemPath: '/e', change: 'added' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].params.body.query).toMatch(/^query Drift/);
    expect(calls[0].params.query.sitecoreContextId).toBe('ctx-qa');
  });

  it('reads nothing for no items', async () => {
    const { client, calls } = fakeClient({});
    expect(await findDrift(client, QA, new Map())).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
