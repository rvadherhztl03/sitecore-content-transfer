import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PublishChoice, ReviewStep, TypedConfirm, needsProdConfirm, needsTypedConfirm } from '@/components/transfer/ReviewStep';
import type { LanguagePlan } from '@/components/transfer/useLanguagePlan';
import type { Preflight } from '@/components/transfer/usePreflight';
import { languageDiff } from '@/lib/language';
import { newTree } from '@/lib/queue';
import type { ItemCheck } from '@/lib/preflight';
import type { Env } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';
import { fakeClient, fieldDiffReply } from '@/test/fakeClient';

// A language copy's field diff reads through the whole engine, tested in language.test.ts; here it answers directly.
vi.mock('@/lib/language', async (original) => ({ ...(await original<typeof import('@/lib/language')>()), languageDiff: vi.fn() }));

const DEV: Env = { id: 'd', name: 'Acme · Development', contextId: 'cd', tenantName: 'acme-dev' };
const QA: Env = { id: 'q', name: 'Acme · QA', contextId: 'cq', tenantName: 'acme-qa' };
const PROD: Env = { id: 'p', name: 'Acme · Production', contextId: 'cp', tenantName: 'acme-prod' };

const HOME: DataTree = { itemPath: '/sitecore/content/Acme/Home', scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' };
const HERO: DataTree = { itemPath: '/sitecore/media library/Acme/Hero', scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' };

function setup(props: Partial<React.ComponentProps<typeof ReviewStep>> = {}) {
  const onProdChecked = vi.fn();
  const onEdit = vi.fn();
  render(
    <ReviewStep
      mode="transfer"
      source={DEV}
      targets={[QA]}
      database="master"
      trees={[HOME, HERO]}
      prodChecked={[]}
      onProdChecked={onProdChecked}
      onEdit={onEdit}
      {...props}
    />,
  );
  return { onProdChecked, onEdit };
}

describe('needsProdConfirm', () => {
  it('is true only for a production-looking target', () => {
    expect(needsProdConfirm(PROD)).toBe(true);
    expect(needsProdConfirm(QA)).toBe(false);
    expect(needsProdConfirm(undefined)).toBe(false);
  });
});

describe('needsTypedConfirm', () => {
  it('is true for a production target, or any row that replaces everything below', () => {
    expect(needsTypedConfirm(PROD, [HERO])).toBe(true);
    expect(needsTypedConfirm(QA, [HERO])).toBe(false);
    expect(needsTypedConfirm(QA, [HERO, HOME])).toBe(true);
    expect(needsTypedConfirm(undefined, [HOME])).toBe(false);
  });

  it('is false for a freshly added row on a non-production target, which deletes nothing', () => {
    const added = newTree('/sitecore/content/Acme/Home');
    expect(needsTypedConfirm(QA, [added])).toBe(false);
    expect(needsTypedConfirm(PROD, [added])).toBe(true);
  });

  it('follows a configured role over the name', () => {
    expect(needsTypedConfirm({ ...QA, role: 'prod' }, [HERO])).toBe(true);
    expect(needsTypedConfirm({ ...PROD, role: 'test' }, [HERO])).toBe(false);
  });

  it("is true for a target whose settings couldn't be read, until they are", () => {
    expect(needsTypedConfirm({ ...QA, settings: 'failed' }, [HERO])).toBe(true);
    expect(needsTypedConfirm({ ...QA, settings: 'done' }, [HERO])).toBe(false);
  });
});

describe('TypedConfirm', () => {
  it("confirms only once the target's exact name is typed", () => {
    const onChange = vi.fn();
    render(<TypedConfirm target={PROD} trees={[HERO]} onChange={onChange} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Acme · Production looks like a production environment.');
    const box = screen.getByRole('textbox', { name: 'Type Acme · Production to confirm' });
    fireEvent.change(box, { target: { value: 'acme · production' } });
    expect(onChange).toHaveBeenLastCalledWith(false);
    fireEvent.change(box, { target: { value: ' Acme · Production ' } });
    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it('says why: a configured production role, and a row that deletes', () => {
    render(<TypedConfirm target={{ ...QA, role: 'prod' }} trees={[HOME]} onChange={vi.fn()} />);
    expect(screen.getByText('Acme · QA is marked as production.')).toBeInTheDocument();
    expect(screen.getByText('"Replace it and everything below" deletes items on Acme · QA that the source doesn\'t have.')).toBeInTheDocument();
  });
});

describe('TypedConfirm unread settings', () => {
  it('says the target is treated as production', () => {
    render(<TypedConfirm target={{ ...QA, settings: 'failed' }} trees={[HERO]} onChange={vi.fn()} />);
    expect(screen.getByText("Acme · QA's settings couldn't be read, so it's treated as production.")).toBeInTheDocument();
  });
});

describe('PublishChoice', () => {
  const DICT: DataTree = { itemPath: '/sitecore/system/Dictionary/Acme', scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' };
  it("notes the items outside Edge's publishable roots, only while publishing is on", () => {
    const { rerender } = render(<PublishChoice targets={[QA]} checked={false} onChange={vi.fn()} trees={[HOME, HERO, DICT]} />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    rerender(<PublishChoice targets={[QA]} checked onChange={vi.fn()} trees={[HOME, HERO, DICT]} />);
    const note = screen.getByRole('note', { name: "1 item outside Experience Edge's publishable roots" });
    expect(note).toHaveTextContent("won't reach Experience Edge unless the ExperienceEdge.PublishableRoots setting on Acme · QA includes them");
    expect(within(note).getByText(DICT.itemPath)).toBeInTheDocument();
    expect(within(note).queryByText(HOME.itemPath)).not.toBeInTheDocument();
  });
});

describe('ReviewStep', () => {
  it('shows the heading, both environment names and the database', () => {
    setup();
    expect(screen.getByRole('heading', { level: 1, name: 'Ready to transfer' })).toBeInTheDocument();
    expect(screen.getByText('Nothing has been written yet. Check the route and items, then start.')).toBeInTheDocument();
    const route = screen.getByRole('region', { name: 'Route' });
    expect(within(route).getByText('From')).toBeInTheDocument();
    expect(within(route).getByText('Acme · Development')).toBeInTheDocument();
    expect(within(route).getByText('To')).toBeInTheDocument();
    expect(within(route).getByText('Acme · QA')).toBeInTheDocument();
    expect(within(route).getByText(/acme-dev · reads from master/)).toBeInTheDocument();
    expect(within(route).getByText(/acme-qa · writes to master/)).toBeInTheDocument();
  });

  it('reads from master on the From card and names the chosen database only on the To card', () => {
    setup({ database: 'web' });
    const route = screen.getByRole('region', { name: 'Route' });
    const card = (label: string) => within(route).getByText(label).closest('div')!;
    expect(card('From')).toHaveTextContent('acme-dev · reads from master');
    expect(card('From')).not.toHaveTextContent('web');
    expect(card('To')).toHaveTextContent('acme-qa · writes to web');
  });

  it('lists each path with its name, long labels and a column named for the target', () => {
    setup();
    expect(screen.getByRole('columnheader', { name: 'If it exists on Acme · QA' })).toBeInTheDocument();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Home')).toBeInTheDocument();
    expect(within(rows[0]).getByText('/sitecore/content/Acme/Home')).toHaveClass('font-mono');
    expect(within(rows[0]).getByText('Item + everything below')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Replace it and everything below')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Hero')).toBeInTheDocument();
    expect(within(rows[1]).getByText('This item only')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Replace this item only')).toBeInTheDocument();
  });

  it('scrolls the table sideways instead of overflowing', () => {
    setup();
    expect(screen.getByRole('table').parentElement).toHaveClass('overflow-x-auto');
  });

  it('warns for one tree replacement', () => {
    setup();
    expect(screen.getByText('1 item replaces everything below it on Acme · QA.')).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(/^1 item replaces everything below it on Acme · QA\.$/);
  });

  it('warns for several tree replacements', () => {
    setup({ trees: [HOME, { ...HERO, mergeStrategy: 'OverrideExistingTree' }] });
    expect(screen.getByText('2 items replace everything below them on Acme · QA.')).toBeInTheDocument();
  });

  it('shows no tree warning without OverrideExistingTree', () => {
    setup({ trees: [HERO, { ...HOME, mergeStrategy: 'KeepExistingItem' }] });
    expect(screen.queryByText(/replaces? everything below/)).not.toBeInTheDocument();
  });

  it('shows the cancel note for the target', () => {
    setup();
    expect(
      screen.getByText(
        'Large trees can take a few minutes. You can cancel until the import into Acme · QA starts; after that the target finishes on its own.',
      ),
    ).toBeInTheDocument();
  });

  it('asks a non-production target for its name only when a row replaces everything below', () => {
    setup({ trees: [HERO] });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('asks for the target name when a row replaces everything below, and reports it typed', () => {
    const { onProdChecked } = setup();
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · QA to confirm' }), { target: { value: 'Acme · QA' } });
    expect(onProdChecked).toHaveBeenCalledWith(QA, true);
  });

  it('asks to confirm a production target and reports the name typed', () => {
    const { onProdChecked } = setup({ targets: [PROD], trees: [HERO] });
    expect(screen.getByText('Acme · Production looks like a production environment.')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · Production to confirm' }), { target: { value: 'Acme · Production' } });
    expect(onProdChecked).toHaveBeenCalledWith(PROD, true);
  });

  it('asks no name for a one-language copy to a non-production target, which deletes nothing', () => {
    setup({ language: { code: 'fr-FR', label: 'French (fr-FR)' } });
    expect(screen.queryByRole('textbox', { name: /to confirm$/ })).not.toBeInTheDocument();
  });

  it('lists what changed on a target since the check, with Re-run checks', async () => {
    const recheck = vi.fn(async () => {});
    const done: Preflight = { status: 'done', checks: new Map(), recheck };
    setup({
      trees: [HERO],
      preflights: { [QA.id]: done },
      drift: { [QA.id]: [{ itemPath: HERO.itemPath, change: 'edited' }, { itemPath: HOME.itemPath, change: 'replaced' }] },
    });
    const note = screen.getByRole('note', { name: 'Changed on Acme · QA since you reviewed' });
    expect(note).toHaveTextContent(`${HERO.itemPath} · edited`);
    expect(note).toHaveTextContent(`${HOME.itemPath} · replaced by a different item`);
    fireEvent.click(within(note).getByRole('button', { name: 'Re-run checks' }));
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  });

  it('shows From only, with no warnings, confirmation or note, in export mode', () => {
    setup({ mode: 'export', targets: [PROD] });
    expect(screen.getByRole('heading', { level: 1, name: 'Ready to export' })).toBeInTheDocument();
    expect(screen.getByText('Check the items, then create the package.')).toBeInTheDocument();
    const route = screen.getByRole('region', { name: 'Route' });
    expect(within(route).getByText('Acme · Development')).toBeInTheDocument();
    expect(within(route).queryByText('To')).not.toBeInTheDocument();
    expect(screen.queryByText(/replaces? everything below/)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.queryByText(/Large trees can take/)).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'If it exists' })).toBeInTheDocument();
  });

  it('calls onEdit from the Edit button', () => {
    const { onEdit } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it('keeps long names and paths reachable with a title', () => {
    const path = `/sitecore/content/${'Very-Long-Segment/'.repeat(8)}Leaf`;
    setup({ trees: [{ ...HOME, itemPath: path }] });
    expect(screen.getByText(path)).toHaveAttribute('title', path);
  });
});

describe('ReviewStep field changes', () => {
  const KEEP: DataTree = { itemPath: '/sitecore/content/Acme/Keep', scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' };
  const NEW: DataTree = { itemPath: '/sitecore/content/Acme/New', scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' };
  const check = (itemPath: string, onTarget: ItemCheck['onTarget']): [string, ItemCheck] => [
    itemPath,
    { itemPath, onSource: true, onTarget, missingParents: [], otherParents: [], deleted: [] },
  ];
  const preflight: Preflight = {
    status: 'done',
    checks: new Map([check(HOME.itemPath, 'same'), check(HERO.itemPath, 'same'), check(KEEP.itemPath, 'same'), check(NEW.itemPath, 'new')]),
  };
  const { client } = fakeClient({
    'xmc.authoring.graphql': fieldDiffReply({ cd: { [HERO.itemPath]: { Alt: 'Hero' } }, cq: { [HERO.itemPath]: { Alt: 'Old hero' } } }),
  });
  const toggles = () => screen.queryAllByRole('button', { name: /^Show changes to / }).map((b) => b.getAttribute('aria-label'));

  it('offers Show changes only on the same item being overwritten, and only with a client', () => {
    const { unmount } = render(
      <ReviewStep mode="transfer" source={DEV} targets={[QA]} database="master" trees={[HOME, HERO, KEEP, NEW]} prodChecked={[]} onProdChecked={() => {}} onEdit={() => {}} preflights={{ [QA.id]: preflight }} />,
    );
    expect(toggles()).toEqual([]);
    unmount();
    setup({ trees: [HOME, HERO, KEEP, NEW], preflights: { [QA.id]: preflight }, client });
    expect(toggles()).toEqual([`Show changes to ${HOME.itemPath}`, `Show changes to ${HERO.itemPath}`]);
  });

  it('opens the diff in a full-width row right after the item', async () => {
    setup({ trees: [HOME, HERO, KEEP, NEW], preflights: { [QA.id]: preflight }, client });
    const show = screen.getByRole('button', { name: `Show changes to ${HERO.itemPath}` });
    fireEvent.click(show);
    expect(show).toHaveAttribute('aria-expanded', 'true');
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(6);
    const cell = within(rows[3]).getByRole('cell');
    expect(cell).toHaveAttribute('colspan', '4');
    expect(within(cell).getByRole('group', { name: `Changes to ${HERO.itemPath} on ${QA.name}` })).toBeInTheDocument();
    expect(await within(cell).findByRole('button', { name: 'Show values of Alt' })).toBeInTheDocument();
    fireEvent.click(show);
    expect(screen.getAllByRole('row')).toHaveLength(5);
  });
});

describe('ReviewStep with several targets', () => {
  const UAT: Env = { id: 'uat', name: 'Acme · UAT', contextId: 'cu', tenantName: 'acme-uat' };
  const PROD2: Env = { id: 'prod', name: 'Acme · Production', contextId: 'cp', tenantName: 'acme-prod' };
  const same = (itemPath: string): Preflight => ({
    status: 'done',
    checks: new Map([[itemPath, { itemPath, onSource: true, onTarget: 'same', missingParents: [], otherParents: [], deleted: [] }]]),
  });

  it('shows every target on the route, a column each, and their checks', () => {
    setup({ targets: [QA, UAT], preflights: { [QA.id]: { status: 'checking' }, [UAT.id]: { status: 'failed', error: 'Boom' } } });
    const route = screen.getByRole('region', { name: 'Route' });
    expect(within(route).getByText('Acme · QA')).toBeInTheDocument();
    expect(within(route).getByText('Acme · UAT')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'On Acme · QA' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'On Acme · UAT' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'If it exists' })).toBeInTheDocument();
    expect(screen.getByText('Checking Acme · QA…')).toBeInTheDocument();
    expect(screen.getByText("Couldn't run the pre-flight check on Acme · UAT: Boom. You can still start.")).toBeInTheDocument();
    expect(screen.getByText('1 item replaces everything below it on Acme · QA and Acme · UAT.')).toBeInTheDocument();
  });

  it('gives the targets their order, and says what only concerns the source once', () => {
    const missing: Preflight = {
      status: 'done',
      checks: new Map([[HERO.itemPath, { itemPath: HERO.itemPath, onSource: false, onTarget: 'new', missingParents: [], otherParents: [], deleted: [] }]]),
    };
    setup({ targets: [QA, UAT], trees: [HERO], preflights: { [QA.id]: missing, [UAT.id]: missing } });
    const route = screen.getByRole('region', { name: 'Route' });
    expect(within(route).getByText('Then to')).toBeInTheDocument();
    expect(screen.getAllByRole('note', { name: 'Not found on Acme · Development' })).toHaveLength(1);
  });

  it('offers to update a related item only when it is older on every target, since the list is shared', () => {
    const rel = (onTarget: 'changed' | 'same' | 'new'): Preflight => ({ ...same(HERO.itemPath), related: [{ itemPath: '/sitecore/content/Acme/Data/Promo', name: 'Promo', usedBy: [HERO.itemPath], onTarget }] });
    const onTreesChange = vi.fn();
    setup({ targets: [QA, UAT], trees: [HERO], onTreesChange, preflights: { [QA.id]: rel('changed'), [UAT.id]: rel('same') } });
    expect(screen.queryByRole('button', { name: /^Update 1 changed item/ })).not.toBeInTheDocument();
    cleanup();
    setup({ targets: [QA, UAT], trees: [HERO], onTreesChange, preflights: { [QA.id]: rel('changed'), [UAT.id]: rel('new') } });
    fireEvent.click(screen.getByRole('button', { name: /^Update 1 changed item/ }));
    expect(onTreesChange).toHaveBeenCalledWith([HERO, { itemPath: '/sitecore/content/Acme/Data/Promo', scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' }]);
  });

  it('asks to confirm each production target', () => {
    const { onProdChecked } = setup({ targets: [QA, PROD2], trees: [HERO], prodChecked: [] });
    expect(screen.getAllByRole('textbox', { name: /^Type .* to confirm$/ })).toHaveLength(1);
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · Production to confirm' }), { target: { value: 'Acme · Production' } });
    expect(onProdChecked).toHaveBeenCalledWith(PROD2, true);
  });

  it('offers Show changes per target, named for it', () => {
    const { client } = fakeClient({});
    setup({ targets: [QA, UAT], trees: [HERO], preflights: { [QA.id]: same(HERO.itemPath), [UAT.id]: { status: 'checking' } }, client });
    expect(screen.getAllByRole('button', { name: /^Show changes/ }).map((b) => b.getAttribute('aria-label'))).toEqual([
      `Show changes to ${HERO.itemPath} on Acme · QA`,
    ]);
  });
});

describe('ReviewStep locks, approval and languages', () => {
  const UAT: Env = { id: 'uat', name: 'Acme · UAT', contextId: 'cu', tenantName: 'acme-uat' };
  const FR = { code: 'fr-FR', label: 'French (fr-FR)', body: { languageCode: 'fr', regionCode: 'FR' } };
  const done = (extra: Partial<Extract<Preflight, { status: 'done' }>> = {}): Preflight => ({
    status: 'done',
    checks: new Map([[HOME.itemPath, { itemPath: HOME.itemPath, onSource: true, onTarget: 'same', missingParents: [], otherParents: [], deleted: [] }]]),
    ...extra,
  });
  const unapproved = [{ itemPath: HOME.itemPath, state: 'Draft' }];

  it('shows what is locked and which languages are missing for each target, and what is not approved once', () => {
    const qa = done({ locked: [{ itemPath: HOME.itemPath, lockedBy: 'sitecore\\jane' }], unapproved, languages: [FR] });
    setup({ targets: [QA, UAT], trees: [HOME], preflights: { [QA.id]: qa, [UAT.id]: done({ locked: [{ itemPath: HOME.itemPath }], unapproved, languages: [FR] }) } });
    expect(screen.getAllByRole('note', { name: 'Not approved on Acme · Development' })).toHaveLength(1);
    expect(screen.getByRole('note', { name: 'Locked on Acme · QA' })).toHaveTextContent('sitecore\\jane');
    expect(screen.getByRole('note', { name: 'Locked on Acme · UAT' })).toBeInTheDocument();
    expect(screen.getByRole('note', { name: "Language Acme · QA doesn't have" })).toBeInTheDocument();
    expect(screen.getByRole('note', { name: "Language Acme · UAT doesn't have" })).toBeInTheDocument();
  });

  it('offers to add the languages only with a client, on the target that lacks them, and checks that target again', async () => {
    const recheck = vi.fn(async () => {});
    const preflights = { [QA.id]: done({ languages: [FR], recheck }), [UAT.id]: done() };
    const { client, calls } = fakeClient({ 'xmc.sites.createLanguage': () => ({ data: {} }) });

    const { unmount } = render(
      <ReviewStep mode="transfer" source={DEV} targets={[QA, UAT]} database="master" trees={[HOME]} prodChecked={[]} onProdChecked={() => {}} onEdit={() => {}} preflights={preflights} />,
    );
    expect(screen.queryByRole('button', { name: /^Add it to/ })).not.toBeInTheDocument();
    unmount();

    setup({ targets: [QA, UAT], trees: [HOME], preflights, client });
    fireEvent.click(screen.getByRole('button', { name: 'Add it to Acme · QA' }));
    await waitFor(() => expect(recheck).toHaveBeenCalledOnce());
    expect(calls.map((c) => [c.key, c.params.query.sitecoreContextId, c.params.body])).toEqual([['xmc.sites.createLanguage', 'cq', FR.body]]);
  });

  it("keeps a production target's button off until that target's box is ticked", () => {
    const { client } = fakeClient({ 'xmc.sites.createLanguage': () => ({ data: {} }) });
    const preflights = { [QA.id]: done({ languages: [FR] }), [PROD.id]: done({ languages: [FR] }) };
    setup({ targets: [QA, PROD], trees: [HOME], preflights, client, prodChecked: [] });
    expect(screen.getByRole('button', { name: 'Add it to Acme · QA' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Add it to Acme · Production' })).toBeDisabled();
  });

  it("enables a production target's button once its box is ticked", () => {
    const { client } = fakeClient({ 'xmc.sites.createLanguage': () => ({ data: {} }) });
    setup({ targets: [PROD], trees: [HOME], preflights: { [PROD.id]: done({ languages: [FR] }) }, client, prodChecked: [PROD.id] });
    expect(screen.getByRole('button', { name: 'Add it to Acme · Production' })).toBeEnabled();
  });
});

describe('ReviewStep in a language copy', () => {
  const LANG = { code: 'zh-CN', label: 'Chinese (zh-CN)' };
  const API = { itemLanguageArg: true, itemVersionField: true, addVersion: { name: 'addItemVersion', inputs: ['itemId', 'language'] }, updateInputs: ['itemId', 'language', 'fields'], itemFieldFields: ['name', 'value'] };
  const ok = { status: 'done', api: API, gaps: [] } as const;
  const row = (path: string, action: 'add' | 'update' | 'skip', reason?: 'noSourceVersion' | 'notOnTarget' | 'otherItem') => ({ itemId: path, path, action, reason });
  const pages = (n: number) => Array.from({ length: n }, (_, i) => row(`${HOME.itemPath}/Page ${i + 1}`, 'add'));
  const plan = (rows: ReturnType<typeof row>[], extra: Partial<LanguagePlan> = {}): LanguagePlan => ({
    probes: { [DEV.id]: ok, [QA.id]: ok },
    targets: { [QA.id]: { status: 'done', rows, truncated: false } },
    ...extra,
  });
  const ROWS = [
    row(HOME.itemPath, 'update'),
    row(HERO.itemPath, 'add'),
    row('/sitecore/content/Acme/Old', 'skip', 'noSourceVersion'),
    row('/sitecore/content/Acme/Gone', 'skip', 'notOnTarget'),
    row('/sitecore/content/Acme/Other', 'skip', 'otherItem'),
  ];
  const copy = (p?: LanguagePlan, props: Partial<React.ComponentProps<typeof ReviewStep>> = {}) => setup({ language: { ...LANG, plan: p }, ...props });

  it('says only the language is written, and drops the "If it exists" column and the tree warning', () => {
    copy(plan(ROWS));
    expect(screen.getByRole('heading', { level: 1, name: 'Ready to copy Chinese (zh-CN)' })).toBeInTheDocument();
    expect(screen.getByText('Nothing has been written yet. Only this language is written: other languages, shared fields and item IDs stay as they are.')).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /If it exists/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/replaces everything below/)).not.toBeInTheDocument();
    expect(screen.getByText('You can cancel at any time: the copy stops before its next item, and what it wrote stays.')).toBeInTheDocument();
  });

  it('counts and lists what each target gets: versions to add, to update, and skipped by reason', () => {
    copy(plan(ROWS));
    const qa = screen.getByRole('region', { name: 'Chinese (zh-CN) on Acme · QA' });
    expect(within(qa).getByText('1 version to add · 1 to update · 3 skipped')).toBeInTheDocument();
    expect(within(within(qa).getByRole('list', { name: 'Versions to add' })).getByText(HERO.itemPath)).toBeInTheDocument();
    expect(within(within(qa).getByRole('list', { name: 'Versions to update' })).getByText(HOME.itemPath)).toBeInTheDocument();
    expect(within(qa).getByRole('heading', { name: 'Skipped: No Chinese (zh-CN) version on Acme · Development (1)' })).toBeInTheDocument();
    expect(within(qa).getByRole('heading', { name: 'Skipped: Not on Acme · QA (1)' })).toBeInTheDocument();
    expect(within(within(qa).getByRole('list', { name: 'Skipped: A different item on Acme · QA' })).getByText('/sitecore/content/Acme/Other')).toBeInTheDocument();
  });

  it('shows 20 paths a list, then all of them on Show all', () => {
    copy(plan(pages(25)));
    const list = () => screen.getByRole('list', { name: 'Versions to add' });
    expect(within(list()).getAllByRole('listitem')).toHaveLength(20);
    const all = screen.getByRole('button', { name: 'Show all 25' });
    expect(all).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(all);
    expect(within(list()).getAllByRole('listitem')).toHaveLength(25);
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(within(list()).getAllByRole('listitem')).toHaveLength(20);
  });

  it('notes a folder whose children were cut at 1,000', () => {
    copy({ ...plan([]), targets: { [QA.id]: { status: 'done', rows: pages(1), truncated: true, wide: true } } });
    expect(screen.getByRole('note', { name: 'A folder has more than 1,000 children; only the first 1,000 were read.' })).toBeInTheDocument();
    expect(screen.queryByRole('note', { name: /first 5,000/ })).not.toBeInTheDocument();
  });

  it('notes a plan cut at 5,000 items', () => {
    copy({ ...plan([]), targets: { [QA.id]: { status: 'done', rows: pages(1), truncated: true } } });
    expect(screen.getByRole('note', { name: 'Only the first 5,000 items are copied.' })).toHaveTextContent('Your list covers more than that on Acme · Development. Copy the rest in another run.');
  });

  it('says when a target is still being planned, or why it could not be', () => {
    const { rerender } = render(
      <ReviewStep mode="transfer" source={DEV} targets={[QA]} database="master" trees={[HOME]} prodChecked={[]} onProdChecked={vi.fn()} onEdit={vi.fn()} language={{ ...LANG, plan: { ...plan([]), targets: { [QA.id]: { status: 'checking' } } } }} />,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Planning the copy to Acme · QA…');
    rerender(
      <ReviewStep mode="transfer" source={DEV} targets={[QA]} database="master" trees={[HOME]} prodChecked={[]} onProdChecked={vi.fn()} onEdit={vi.fn()} language={{ ...LANG, plan: { ...plan([]), targets: { [QA.id]: { status: 'failed', error: 'Timeout' } } } }} />,
    );
    expect(screen.getByRole('note')).toHaveTextContent("Couldn't plan the copy to Acme · QA: Timeout. Start stays off.");
  });

  it('opens the field diff of an update in the language, on Show changes, with only what the copy writes', async () => {
    vi.mocked(languageDiff).mockResolvedValue([
      { name: 'Title', source: '你好', target: '旧', changed: true },
      { name: 'Text', source: 'Default', target: 'Own', changed: true, reset: true },
    ]);
    const { client } = fakeClient({});
    copy(plan(ROWS), { client });
    // The items table has none of its own: the plan's update rows do.
    expect(screen.getAllByRole('button', { name: /^Show changes/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: `Show changes to ${HOME.itemPath}` }));
    expect(await screen.findByText('Acme · Development compared with Acme · QA: zh-CN, latest version. Only the fields the copy writes are shown.')).toBeInTheDocument();
    expect(languageDiff).toHaveBeenCalledWith(client, DEV, QA, { itemId: HOME.itemPath, path: HOME.itemPath }, 'zh-CN');
    const fields = within(screen.getByRole('list', { name: 'Fields' }));
    expect(fields.getAllByRole('listitem').map((li) => li.firstElementChild!.textContent)).toEqual([
      'TitleChangedShow values',
      'TextReset to standard valueShow values',
    ]);
  });

  it('names what an environment can\'t do, or why it couldn\'t be checked, and says Start stays off', () => {
    copy(plan(ROWS, { probes: { [DEV.id]: { status: 'failed', error: 'Introspection is off' }, [QA.id]: { status: 'done', api: API, gaps: ['read an item in a given language', 'add a version in a language'] } } }));
    expect(screen.getByRole('note', { name: /^Couldn't check what Acme · Development's authoring API supports/ })).toHaveTextContent(
      "Couldn't check what Acme · Development's authoring API supports: Introspection is off. Start stays off.",
    );
    expect(
      within(screen.getByRole('region', { name: 'Chinese (zh-CN) on Acme · QA' })).getByRole('note', {
        name: "Acme · QA's authoring API can't read an item in a given language and add a version in a language, so the copy can't run there. Start stays off.",
      }),
    ).toBeInTheDocument();
  });

  it('shows each environment\'s probe in a collapsed Authoring API support', () => {
    copy(plan(ROWS, { probes: { [DEV.id]: ok, [QA.id]: { status: 'checking' } } }));
    const details = screen.getByText('Authoring API support').closest('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('Acme · DevelopmentReads an item in a languageYes');
    expect(details).toHaveTextContent('Adds a versionaddItemVersion(itemId, language)');
    expect(details).toHaveTextContent('updateItem inputsitemId, language, fields');
    expect(details).toHaveTextContent('MissingNothing');
    expect(details).toHaveTextContent('Acme · QAChecking…');
  });

  it('names only the language being copied as missing on the target, and says Start waits for it', () => {
    const DE = { code: 'de-DE', label: 'German (de-DE)', body: { languageCode: 'de', regionCode: 'DE' } };
    const ZH = { code: 'zh-CN', label: 'Chinese (zh-CN)', body: { languageCode: 'zh', regionCode: 'CN' } };
    const checks = new Map([[HOME.itemPath, { itemPath: HOME.itemPath, onSource: true, onTarget: 'same' as const, missingParents: [], otherParents: [], deleted: [] }]]);
    const { client } = fakeClient({});
    copy(plan(ROWS), { client, trees: [HOME], preflights: { [QA.id]: { status: 'done', checks, languages: [DE, ZH] } } });
    const note = screen.getByRole('note', { name: "Language Acme · QA doesn't have" });
    expect(note).toHaveTextContent("Acme · QA doesn't have Chinese (zh-CN), so nothing can be copied in it. Add it first: Start stays off until then.");
    expect(note).not.toHaveTextContent('German');
    expect(within(note).getByRole('button', { name: 'Add it to Acme · QA' })).toBeEnabled();
  });

  it('words the backup and publish choices for the language', () => {
    copy(plan(ROWS), { backup: { targets: [QA], available: true, checked: true, onChange: vi.fn() }, publish: { checked: false, onChange: vi.fn() } });
    expect(screen.getByRole('checkbox', { name: 'Back up Acme · QA first' })).toHaveAccessibleDescription(
      'Saves the items this copy writes to on Acme · QA, in every language, as a package, so you can restore them with Install a package.',
    );
    expect(screen.getByRole('checkbox', { name: 'Publish Chinese (zh-CN) to Experience Edge when done' })).toHaveAccessibleDescription(
      "Publishes the items this copy writes on Acme · QA, in Chinese (zh-CN) only, once it finishes. Skipped items aren't published.",
    );
  });
});
