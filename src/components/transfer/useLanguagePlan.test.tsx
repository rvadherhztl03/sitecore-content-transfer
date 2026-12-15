import { canCopy, languageBackup, useLanguagePlan, useLanguages, type LanguagePlan } from '@/components/transfer/useLanguagePlan';
import type { Preflight } from '@/components/transfer/usePreflight';
import * as language from '@/lib/language';
import type { Env } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';
import { fakeClient } from '@/test/fakeClient';
import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/language', () => ({
  LANGUAGE_LIMIT: 5000,
  probeLanguageApi: vi.fn(),
  missingSupport: vi.fn(),
  sourceItems: vi.fn(),
  planTarget: vi.fn(),
}));
const lib = vi.mocked(language);

const DEV: Env = { id: 'd', name: 'Dev', contextId: 'ctx-dev' };
const QA: Env = { id: 'q', name: 'QA', contextId: 'ctx-qa' };
const PROD: Env = { id: 'p', name: 'Prod', contextId: 'ctx-prod' };
const HOME = '/sitecore/content/Home';
const TREES: DataTree[] = [{ itemPath: HOME, scope: 'ItemAndChildren', mergeStrategy: 'OverrideExistingItem' }];
const API = { itemLanguageArg: true, itemVersionField: true, addVersion: null, deleteVersion: null, updateInputs: ['itemId', 'language', 'version', 'fields'], itemFieldFields: ['name', 'value'] };
const ITEMS = [{ itemId: 'h', path: HOME, hasVersion: true }];
const row = (itemId: string, action: 'add' | 'update' | 'skip') => ({ itemId, path: `${HOME}/${itemId}`, action });

beforeEach(() => {
  vi.resetAllMocks();
  lib.probeLanguageApi.mockResolvedValue(API);
  lib.missingSupport.mockReturnValue([]);
  lib.sourceItems.mockResolvedValue({ items: ITEMS, truncated: false });
  lib.planTarget.mockImplementation(async (_c, t) => [row(`${t.id}-1`, 'add')]);
});

const { client } = fakeClient({});
const hook = (targets: Env[], code: string | undefined) =>
  renderHook((props) => useLanguagePlan(client, DEV, targets, TREES, props.code), { initialProps: { code } });

describe('useLanguagePlan', () => {
  it('probes every environment, reads the source once and plans each target from it', async () => {
    const { result } = hook([QA, PROD], 'zh-CN');
    expect(result.current).toEqual({
      probes: { d: { status: 'checking' }, q: { status: 'checking' }, p: { status: 'checking' } },
      targets: { q: { status: 'checking' }, p: { status: 'checking' } },
    });
    await waitFor(() => expect(result.current!.targets.p.status).toBe('done'));
    expect(lib.probeLanguageApi.mock.calls.map(([, env]) => env.id)).toEqual(['d', 'q', 'p']);
    expect(lib.sourceItems).toHaveBeenCalledOnce();
    expect(lib.sourceItems).toHaveBeenCalledWith(client, DEV, TREES, 'zh-CN', expect.any(AbortSignal));
    expect(lib.planTarget.mock.calls.map(([, env, items, code]) => [env.id, items, code])).toEqual([
      ['q', ITEMS, 'zh-CN'],
      ['p', ITEMS, 'zh-CN'],
    ]);
    expect(result.current).toEqual({
      probes: { d: { status: 'done', api: API, gaps: [] }, q: { status: 'done', api: API, gaps: [] }, p: { status: 'done', api: API, gaps: [] } },
      targets: { q: { status: 'done', rows: [row('q-1', 'add')], truncated: false }, p: { status: 'done', rows: [row('p-1', 'add')], truncated: false } },
    });
  });

  it('keeps the gaps and failures it finds, and a failed source read fails every target', async () => {
    lib.missingSupport.mockImplementation((api) => (api === API ? [] : ['add a version in a language']));
    lib.probeLanguageApi.mockImplementation(async (_c, env) => {
      if (env.id === 'p') throw new Error('Introspection is off');
      return env.id === 'q' ? { ...API, updateInputs: [] } : API;
    });
    lib.sourceItems.mockRejectedValue(new Error('Timeout'));
    const { result } = hook([QA, PROD], 'zh-CN');
    await waitFor(() => expect(result.current!.probes.p.status).toBe('failed'));
    await waitFor(() => expect(result.current!.targets.p.status).toBe('failed'));
    expect(result.current!.probes).toMatchObject({
      q: { status: 'done', gaps: ['add a version in a language'] },
      p: { status: 'failed', error: 'Introspection is off' },
    });
    expect(result.current!.targets).toEqual({ q: { status: 'failed', error: 'Timeout' }, p: { status: 'failed', error: 'Timeout' } });
  });

  it('does nothing without a language, and plans again for another one, dropping the old result', async () => {
    const { result, rerender } = hook([QA], undefined);
    expect(result.current).toBeUndefined();
    expect(lib.probeLanguageApi).not.toHaveBeenCalled();
    rerender({ code: 'zh-CN' });
    await waitFor(() => expect(result.current!.targets.q.status).toBe('done'));
    rerender({ code: 'fr-FR' });
    expect(result.current!.targets.q.status).toBe('checking');
    await waitFor(() => expect(result.current!.targets.q.status).toBe('done'));
    expect(lib.sourceItems.mock.calls.map((c) => c[3])).toEqual(['zh-CN', 'fr-FR']);
  });
});

describe('canCopy', () => {
  const ready: LanguagePlan = {
    probes: { d: { status: 'done', api: API, gaps: [] }, q: { status: 'done', api: API, gaps: [] } },
    targets: { q: { status: 'done', rows: [], truncated: false } },
  };
  const checked: Record<string, Preflight> = { q: { status: 'done', checks: new Map(), languages: [] } };
  const lacking: Record<string, Preflight> = { q: { status: 'done', checks: new Map(), languages: [{ code: 'ZH-cn', label: 'Chinese (zh-CN)', body: { languageCode: 'zh' } }] } };

  it('is true once every probe found what it needs, every target is planned and has the language', () => {
    expect(canCopy(ready, checked, [QA], 'zh-CN')).toBe(true);
  });

  it("is false when it couldn't check that a target has the language: the check failed, or its language check did", () => {
    expect(canCopy(ready, { q: { status: 'done', checks: new Map(), languagesError: 'Boom' } }, [QA], 'zh-CN')).toBe(false);
    expect(canCopy(ready, { q: { status: 'failed', error: 'Boom' } }, [QA], 'zh-CN')).toBe(false);
  });

  it('is false while anything is still checking, a probe found gaps or failed, a plan failed, or a target lacks the language', () => {
    expect(canCopy(undefined, checked, [QA], 'zh-CN')).toBe(false);
    expect(canCopy({ ...ready, probes: { ...ready.probes, d: { status: 'checking' } } }, checked, [QA], 'zh-CN')).toBe(false);
    expect(canCopy({ ...ready, probes: { ...ready.probes, q: { status: 'done', api: API, gaps: ['read an item in a given language'] } } }, checked, [QA], 'zh-CN')).toBe(false);
    expect(canCopy({ ...ready, probes: { ...ready.probes, q: { status: 'failed', error: 'x' } } }, checked, [QA], 'zh-CN')).toBe(false);
    expect(canCopy({ ...ready, targets: { q: { status: 'failed', error: 'x' } } }, checked, [QA], 'zh-CN')).toBe(false);
    expect(canCopy({ ...ready, targets: { q: { status: 'checking' } } }, checked, [QA], 'zh-CN')).toBe(false);
    expect(canCopy(ready, { q: { status: 'checking' } }, [QA], 'zh-CN')).toBe(false);
    expect(canCopy(ready, undefined, [QA], 'zh-CN')).toBe(false);
    expect(canCopy(ready, lacking, [QA], 'zh-CN')).toBe(false);
    // Another missing language doesn't matter.
    expect(canCopy(ready, lacking, [QA], 'fr-FR')).toBe(true);
  });
});

describe('languageBackup', () => {
  it('backs up the items the copy adds or updates, each on its own, and nothing before the plan is done', () => {
    expect(languageBackup({ status: 'done', truncated: false, rows: [row('a', 'add'), row('b', 'skip'), row('c', 'update')] })).toEqual([
      { itemPath: `${HOME}/a`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' },
      { itemPath: `${HOME}/c`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' },
    ]);
    expect(languageBackup({ status: 'checking' })).toEqual([]);
    expect(languageBackup(undefined)).toEqual([]);
  });
});

describe('useLanguages', () => {
  it("lists an environment's languages as code and label, and says why it couldn't", async () => {
    const ok = fakeClient({ 'xmc.sites.listLanguages': () => ({ data: [{ name: 'en', englishName: 'English' }, { name: 'zh-CN', englishName: 'Chinese (Simplified, PRC)' }] }) });
    const { result } = renderHook(() => useLanguages(ok.client, DEV));
    expect(result.current).toEqual({ status: 'loading' });
    await waitFor(() => expect(result.current?.status).toBe('done'));
    expect(result.current).toEqual({ status: 'done', list: [{ code: 'en', label: 'English (en)' }, { code: 'zh-CN', label: 'Chinese (zh-CN)' }] });

    const bad = fakeClient({ 'xmc.sites.listLanguages': () => ({ status: 500, error: { title: 'Boom' } }) });
    const failed = renderHook(() => useLanguages(bad.client, DEV));
    await waitFor(() => expect(failed.result.current).toEqual({ status: 'failed', error: 'HTTP 500: Boom' }));
    expect(renderHook(() => useLanguages(ok.client, undefined)).result.current).toBeUndefined();
  });
});
