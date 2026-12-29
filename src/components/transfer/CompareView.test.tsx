/* eslint-disable @typescript-eslint/no-explicit-any */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CompareView } from '@/components/transfer/CompareView';
import type { Env } from '@/lib/sdk';
import { addEntry, type HistoryEntry } from '@/lib/history';
import { compareReply, fakeClient, fieldDiffReply, isFieldDiff, type CompareFake, type FakeReply } from '@/test/fakeClient';
import { historyReply, historyStore, isHistory } from '@/test/fakeHistory';

const DEV: Env = { id: 'd', name: 'Acme · Dev', contextId: 'ctx-dev' };
const QA: Env = { id: 'q', name: 'Acme · QA', contextId: 'ctx-qa' };
const GQL = 'xmc.authoring.graphql';
const R = '/sitecore/content/Acme';

const SOURCE: Record<string, CompareFake> = {
  [R]: { id: 'root', rev: 'r1' },
  [`${R}/Data`]: { id: 'data', rev: 'r2', updated: '20261015T000000Z' },
  [`${R}/Home`]: { id: 'home', rev: 'r1' },
  [`${R}/Home/News`]: { id: 'news', rev: 'r1' },
  [`${R}/Home/News/Launch`]: { id: 'launch', rev: 'r1' },
  [`${R}/Footer`]: { id: 'footer', rev: 'r1' },
};
const TARGET: Record<string, CompareFake> = {
  [R]: { id: 'root', rev: 'r1' },
  [`${R}/Data`]: { id: 'data', rev: 'r1', updated: '20261001T000000Z' },
  [`${R}/Home`]: { id: 'home', rev: 'r1' },
  [`${R}/Footer`]: { id: 'other-footer', rev: 'r1' },
  [`${R}/Old`]: { id: 'old', rev: 'r1' },
};

type Setup = {
  source?: Record<string, CompareFake>;
  target?: Record<string, CompareFake>;
  gql?: (p: any) => FakeReply | Promise<FakeReply>;
  limit?: number;
  initialPath?: string | null;
  auto?: boolean;
  /** More handlers, e.g. the Sites API. */
  extra?: Record<string, (p: any) => FakeReply>;
};
function setup({ source = SOURCE, target = TARGET, gql, limit, initialPath = R, auto, extra }: Setup = {}) {
  const { client, calls } = fakeClient({ [GQL]: gql ?? compareReply({ 'ctx-dev': source, 'ctx-qa': target }), ...extra });
  const onAdd = vi.fn();
  const onTransfer = vi.fn();
  render(
    <CompareView client={client} source={DEV} target={QA} initialPath={initialPath ?? undefined} onAdd={onAdd} limit={limit} auto={auto} onTransfer={auto ? onTransfer : undefined} />,
  );
  return { onAdd, onTransfer, calls };
}
// The source's one site: Home, in the Acme collection.
const SITES = {
  'xmc.sites.listSites': () => ({ data: [{ id: 's1', name: 'Home', displayName: 'Home Site', collectionId: 'c1' }] }),
  'xmc.sites.listCollections': () => ({ data: [{ id: 'c1', name: 'Acme' }] }),
};
const compare = () => fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const rows = () => within(screen.getByRole('list', { name: 'Differences' })).getAllByRole('listitem').map((li) => li.textContent);
const chip = (name: RegExp) => within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name });

describe('CompareView', () => {
  it('starts from the given path and explains what it does', () => {
    setup();
    expect(screen.getByRole('heading', { name: 'Compare Acme · Dev with Acme · QA' })).toBeInTheDocument();
    expect(screen.getByLabelText('Compare from')).toHaveValue(R);
    expect(screen.getByText("Compare a section to see what's new, changed or only on Acme · QA.")).toBeInTheDocument();
  });

  it('lists the differences in tree order with their status, and hides Same until asked', async () => {
    setup();
    compare();
    await screen.findByRole('list', { name: 'Differences' });
    expect(rows()).toEqual([
      `Data${R}/DataShow changesChanged · newer on Acme · Dev`,
      `Footer${R}/FooterDifferent item`,
      `News${R}/Home/NewsNew on Acme · Dev`,
      `Launch${R}/Home/News/LaunchNew on Acme · Dev`,
      `Old${R}/OldOnly on Acme · QA`,
    ]);
    expect(chip(/^New on Acme · Dev 2$/)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(/^Changed 1$/)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(/^Different item 1$/)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(/^Only on Acme · QA 1$/)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(/^Same 2$/)).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(chip(/^Same 2$/));
    expect(rows()).toContain(`Home${R}/HomeSame`);
    fireEvent.click(chip(/^Only on Acme · QA 1$/));
    expect(rows()).not.toContain(`Old${R}/OldOnly on Acme · QA`);
  });

  it('offers a checkbox only for new and changed items', async () => {
    setup();
    compare();
    await screen.findByRole('list', { name: 'Differences' });
    expect(screen.getAllByRole('checkbox').map((c) => c.getAttribute('aria-label'))).toEqual([`Pick ${R}/Data`, `Pick ${R}/Home/News`, `Pick ${R}/Home/News/Launch`]);
  });

  it('Select newer and missing, then Add puts the rows in the list', async () => {
    const { onAdd } = setup();
    compare();
    await screen.findByRole('list', { name: 'Differences' });
    expect(screen.getByRole('button', { name: 'Add 0 to the list' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Select newer and missing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 3 to the list' }));
    expect(onAdd).toHaveBeenCalledWith([
      { itemPath: `${R}/Data`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' },
      { itemPath: `${R}/Home/News`, scope: 'ItemAndDescendants', mergeStrategy: 'KeepExistingItem' },
    ]);
    expect(screen.getByText('Added 2 to the list.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add 0 to the list' })).toBeDisabled();
  });

  it('searches the results by name or path, keeping picks it hides', async () => {
    setup();
    compare();
    await screen.findByRole('list', { name: 'Differences' });
    fireEvent.click(screen.getByRole('button', { name: 'Select newer and missing' }));
    const search = screen.getByRole('searchbox', { name: 'Search compared items' });
    fireEvent.change(search, { target: { value: 'NEWS' } });
    expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News` })).toBeChecked();
    expect(screen.queryByRole('checkbox', { name: `Pick ${R}/Data` })).not.toBeInTheDocument();
    // Data is hidden, not unpicked.
    expect(screen.getByRole('button', { name: 'Add 3 to the list' })).toBeEnabled();
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('No shown items match "zzz".')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByRole('checkbox', { name: `Pick ${R}/Data` })).toBeChecked();
  });

  it('a single pick adds just that item', async () => {
    const { onAdd } = setup();
    compare();
    fireEvent.click(await screen.findByRole('checkbox', { name: `Pick ${R}/Home/News/Launch` }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 to the list' }));
    expect(onAdd).toHaveBeenCalledWith([{ itemPath: `${R}/Home/News/Launch`, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' }]);
  });

  it('Select newer and missing leaves out a changed item edited last on the target, which stays pickable by hand', async () => {
    const { onAdd } = setup({ target: { ...TARGET, [`${R}/Data`]: { id: 'data', rev: 'r1', updated: '20261020T000000Z' } } });
    compare();
    await screen.findByRole('list', { name: 'Differences' });
    expect(rows()[0]).toBe(`Data${R}/DataShow changesChanged · newer on Acme · QA`);
    fireEvent.click(screen.getByRole('button', { name: 'Select newer and missing' }));
    expect(screen.getByRole('checkbox', { name: `Pick ${R}/Data` })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 to the list' }));
    expect(onAdd).toHaveBeenCalledWith([{ itemPath: `${R}/Home/News`, scope: 'ItemAndDescendants', mergeStrategy: 'KeepExistingItem' }]);
    fireEvent.click(screen.getByRole('checkbox', { name: `Pick ${R}/Data` }));
    expect(screen.getByRole('button', { name: 'Add 1 to the list' })).toBeEnabled();
  });

  describe('Start from', () => {
    it('lists the sites, and picking one fills the path', async () => {
      setup({ extra: SITES });
      const site = await screen.findByRole('combobox', { name: 'Start from' });
      fireEvent.change(site, { target: { value: `${R}/Home` } });
      expect(screen.getByLabelText('Compare from')).toHaveValue(`${R}/Home`);
      expect(site).toHaveValue(`${R}/Home`);
    });

    it('is not there when the sites cannot be listed', async () => {
      const { calls } = setup({ extra: { ...SITES, 'xmc.sites.listSites': () => ({ status: 500 }) } });
      await waitFor(() => expect(calls.some((c) => c.key === 'xmc.sites.listSites')).toBe(true));
      await act(async () => {});
      expect(screen.queryByRole('combobox', { name: 'Start from' })).not.toBeInTheDocument();
      expect(screen.getByLabelText('Compare from')).toHaveValue(R);
    });
  });

  describe('auto', () => {
    it('compares on mount and ticks what is newer or missing; unticking changes the count, and Transfer sends the rows', async () => {
      const { onTransfer, onAdd } = setup({ auto: true });
      await screen.findByRole('list', { name: 'Differences' });
      await waitFor(() => expect(screen.getByRole('checkbox', { name: `Pick ${R}/Data` })).toBeChecked());
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News` })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News/Launch` })).toBeChecked();
      expect(screen.getByRole('button', { name: 'Add 3 to the list' })).toBeEnabled();
      fireEvent.click(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News/Launch` }));
      click('Transfer 2 items');
      expect(onTransfer).toHaveBeenCalledWith([
        { itemPath: `${R}/Data`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' },
        { itemPath: `${R}/Home/News`, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
      ]);
      expect(onAdd).not.toHaveBeenCalled();
    });

    it("doesn't tick a changed item edited last on the target", async () => {
      setup({ auto: true, target: { ...TARGET, [`${R}/Data`]: { id: 'data', rev: 'r1', updated: '20261020T000000Z' } } });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer 2 items' })).toBeEnabled());
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Data` })).not.toBeChecked();
    });

    it('starts from the first site when no path is given', async () => {
      const { calls } = setup({ auto: true, initialPath: null, extra: SITES });
      await screen.findByRole('list', { name: 'Differences' });
      expect(screen.getByLabelText('Compare from')).toHaveValue(`${R}/Home`);
      const walk = calls.filter((c) => c.key === GQL && !isHistory(c.params));
      expect((walk[0] as any).params.body.query).toContain(`"${R}/Home"`);
    });

    it("doesn't replace a comparison the author started before the sites were listed", async () => {
      let list!: () => void;
      const sites = new Promise<void>((r) => (list = r));
      setup({ auto: true, initialPath: null, extra: { ...SITES, 'xmc.sites.listSites': (() => sites.then(() => SITES['xmc.sites.listSites']())) as any } });
      fireEvent.change(screen.getByLabelText('Compare from'), { target: { value: R } });
      compare();
      await screen.findByRole('list', { name: 'Differences' });
      await act(async () => list());
      expect(screen.getByLabelText('Compare from')).toHaveValue(R);
      expect(rows()).toHaveLength(5);
    });

    it('keeps picks the author made while the history was loading', async () => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const history = historyReply(historyStore('ctx-qa'));
      const walk = compareReply({ 'ctx-dev': SOURCE, 'ctx-qa': TARGET });
      setup({ auto: true, gql: (p) => (isHistory(p) ? held.then(() => history(p)) : walk(p)) });
      fireEvent.click(await screen.findByRole('checkbox', { name: `Pick ${R}/Home/News/Launch` }));
      await act(async () => release());
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News/Launch` })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Data` })).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'Transfer 1 item' })).toBeEnabled();
    });

    it('says nothing is newer or missing since the Changed since date', async () => {
      const same = { ...SOURCE, [`${R}/Data`]: { id: 'data', rev: 'r1', updated: '20261020T000000Z' } };
      setup({ auto: true, source: SOURCE, target: same });
      expect(await screen.findByText(`Nothing to send: Acme · QA is up to date under ${R}.`)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Changed since'), { target: { value: '2026-10-01' } });
      expect(screen.getByText(`Nothing newer or missing under ${R} since 2026-10-01.`)).toBeInTheDocument();
    });

    it('says when there is nothing to send', async () => {
      setup({ auto: true, target: SOURCE });
      expect(await screen.findByText(`Nothing to send: Acme · QA is up to date under ${R}.`)).toBeInTheDocument();
      expect(screen.queryByText(/No differences/)).not.toBeInTheDocument();
    });
  });

  describe('Changed since', () => {
    // Dates are days from the one picked below, so the local time zone can't move any across it.
    const DATED_SOURCE: Record<string, CompareFake> = {
      ...SOURCE,
      [`${R}/Data`]: { id: 'data', rev: 'r2', updated: '20261015T120000Z' },
      [`${R}/Footer`]: { id: 'footer', rev: 'r1', updated: '20261018T120000Z' },
      [`${R}/Home/News`]: { id: 'news', rev: 'r1', updated: '20261020T120000Z' },
      [`${R}/Home/News/Launch`]: { id: 'launch', rev: 'r1', updated: '20260901T120000Z' },
      [`${R}/Home/Promo`]: { id: 'promo', rev: 'r1' },
    };
    const ALL = [
      `Data${R}/DataShow changesChanged · newer on Acme · Dev`,
      `Footer${R}/FooterDifferent item`,
      `News${R}/Home/NewsNew on Acme · Dev`,
      `Launch${R}/Home/News/LaunchNew on Acme · Dev`,
      `Promo${R}/Home/PromoNew on Acme · Dev`,
      `Old${R}/OldOnly on Acme · QA`,
    ];
    const since = () => screen.getByLabelText('Changed since');
    const setSince = (value: string) => fireEvent.change(since(), { target: { value } });
    const listed = async () => {
      compare();
      await screen.findByRole('list', { name: 'Differences' });
    };

    it('is a native date input, empty at first, so every item shows', async () => {
      setup({ source: DATED_SOURCE });
      await listed();
      expect(since()).toHaveAttribute('type', 'date');
      expect(since()).toHaveValue('');
      expect(rows()).toEqual(ALL);
    });

    it('shows only items the source updated since that day, and every item new on it, and clearing the date brings the rest back', async () => {
      setup({ source: DATED_SOURCE });
      await listed();
      setSince('2026-10-16');
      // Data was updated before, and Old has no source side. The new items show whatever their dates (Launch's is older,
      // Promo has none): the target doesn't have them.
      expect(rows()).toEqual([ALL[1], ALL[2], ALL[3], ALL[4]]);
      setSince('');
      expect(rows()).toEqual(ALL);
    });

    it('Select newer and missing picks only those the date shows, and the chips count what it shows', async () => {
      const { onAdd } = setup({ source: DATED_SOURCE });
      await listed();
      expect(chip(/^New on Acme · Dev 3$/)).toBeInTheDocument();
      setSince('2026-10-16');
      // Data was updated before the date. Only on has no source side.
      expect(chip(/^New on Acme · Dev 3$/)).toBeInTheDocument();
      expect(chip(/^Changed 0$/)).toBeInTheDocument();
      expect(chip(/^Only on Acme · QA 0$/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Select newer and missing' }));
      fireEvent.click(screen.getByRole('button', { name: 'Add 3 to the list' }));
      expect(onAdd).toHaveBeenCalledWith([
        { itemPath: `${R}/Home/News`, scope: 'ItemAndDescendants', mergeStrategy: 'KeepExistingItem' },
        { itemPath: `${R}/Home/Promo`, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
      ]);
    });

    it('works with the Show chips', async () => {
      setup({ source: DATED_SOURCE });
      await listed();
      setSince('2026-10-16');
      fireEvent.click(chip(/^New on Acme · Dev 3$/));
      expect(rows()).toEqual([ALL[1]]);
      fireEvent.click(chip(/^New on Acme · Dev 3$/));
      expect(rows()).toEqual([ALL[1], ALL[2], ALL[3], ALL[4]]);
    });

    it('says when nothing shown was updated since that day', async () => {
      setup({ source: DATED_SOURCE });
      await listed();
      // The new items would show whatever the date.
      fireEvent.click(chip(/^New on Acme · Dev 3$/));
      setSince('2027-01-01');
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
      expect(screen.getByText('No shown items were updated on Acme · Dev since 2027-01-01.')).toBeInTheDocument();
      setSince('');
      expect(screen.queryByText(/No shown items/)).not.toBeInTheDocument();
      expect(rows()).toEqual([ALL[0], ALL[1], ALL[5]]);
    });

    it('still says when the comparison stopped at the limit', async () => {
      setup({ source: DATED_SOURCE, limit: 3 });
      await listed();
      setSince('2026-10-10');
      expect(screen.getByText('Showing the first 3 items. Compare a smaller section to see the rest.')).toBeInTheDocument();
    });

    it('Pick all shown picks only the new and changed items on show, and adds to what is picked', async () => {
      const { onAdd } = setup({ source: DATED_SOURCE });
      await listed();
      setSince('2026-10-16');
      fireEvent.click(screen.getByRole('button', { name: 'Pick all shown' }));
      // The new items; Data is out of view, and Footer is a different item.
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News` })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News/Launch` })).toBeChecked();
      expect(screen.getByRole('button', { name: 'Add 3 to the list' })).toBeEnabled();

      setSince('');
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Data` })).not.toBeChecked();
      fireEvent.click(screen.getByRole('button', { name: 'Pick all shown' }));
      expect(screen.getByRole('button', { name: 'Add 4 to the list' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Add 4 to the list' }));
      expect(onAdd).toHaveBeenCalledWith([
        { itemPath: `${R}/Data`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' },
        { itemPath: `${R}/Home/News`, scope: 'ItemAndDescendants', mergeStrategy: 'KeepExistingItem' },
        { itemPath: `${R}/Home/Promo`, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
      ]);
    });

    it('Pick all shown follows the Show chips, and is off when nothing pickable is shown', async () => {
      setup({ source: DATED_SOURCE });
      await listed();
      fireEvent.click(chip(/^Changed 1$/));
      fireEvent.click(screen.getByRole('button', { name: 'Pick all shown' }));
      expect(screen.getByRole('button', { name: 'Add 3 to the list' })).toBeEnabled();
      expect(screen.getByRole('checkbox', { name: `Pick ${R}/Home/News` })).toBeChecked();
      fireEvent.click(chip(/^New on Acme · Dev 3$/));
      expect(screen.getByRole('button', { name: 'Pick all shown' })).toBeDisabled();
    });
  });

  it('shows progress, and Stop ends the comparison', async () => {
    let release!: () => void;
    const reply = compareReply({ 'ctx-dev': SOURCE, 'ctx-qa': TARGET });
    setup({ gql: (p) => (p.body.query.startsWith('query CompareLevel') ? new Promise<FakeReply>((r) => (release = () => r(reply(p)))) : reply(p)) });
    compare();
    expect(await screen.findByText('Compared 1 item…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await act(async () => release());
    expect(await screen.findByText('Comparison stopped.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Compare' })).toBeEnabled();
  });

  it('Show changes on a changed item opens its field diff, and picking still works', async () => {
    const tree = compareReply({ 'ctx-dev': SOURCE, 'ctx-qa': TARGET });
    const fields = fieldDiffReply({ 'ctx-dev': { [`${R}/Data`]: { Title: 'New' } }, 'ctx-qa': { [`${R}/Data`]: { Title: 'Old' } } });
    setup({ gql: (p) => (isFieldDiff(p) ? fields(p) : tree(p)) });
    compare();
    const show = await screen.findByRole('button', { name: `Show changes to ${R}/Data` });
    // Only the changed item has one.
    expect(screen.getAllByRole('button', { name: /^Show changes/ })).toEqual([show]);
    expect(show).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(show);
    expect(show).toHaveAccessibleName(`Hide changes to ${R}/Data`);
    expect(show).toHaveAttribute('aria-expanded', 'true');
    const diff = screen.getByRole('group', { name: `Changes to ${R}/Data on ${QA.name}` });
    expect(await within(diff).findByRole('button', { name: 'Show values of Title' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: `Pick ${R}/Data` }));
    expect(screen.getByRole('button', { name: 'Add 1 to the list' })).toBeEnabled();
    fireEvent.click(show);
    expect(screen.queryByRole('group', { name: `Changes to ${R}/Data on ${QA.name}` })).not.toBeInTheDocument();
  });

  it('says when nothing differs', async () => {
    setup({ target: SOURCE });
    compare();
    expect(await screen.findByText(`No differences under ${R}.`)).toBeInTheDocument();
  });

  it('says when it stopped at the limit', async () => {
    setup({ limit: 3 });
    compare();
    expect(await screen.findByText('Showing the first 3 items. Compare a smaller section to see the rest.')).toBeInTheDocument();
  });

  it('says why a comparison failed', async () => {
    setup({ initialPath: '/sitecore/content/Nope' });
    compare();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't compare: /sitecore/content/Nope isn't on Acme · Dev or Acme · QA.");
  });

  it('starts again from a new path on Enter', async () => {
    const { calls } = setup();
    fireEvent.change(screen.getByLabelText('Compare from'), { target: { value: `${R}/Home` } });
    fireEvent.keyDown(screen.getByLabelText('Compare from'), { key: 'Enter' });
    const walk = () => calls.filter((c) => c.key === GQL && !isHistory(c.params));
    await waitFor(() => expect(walk().length).toBeGreaterThan(0));
    expect((walk()[0] as any).params.body.query).toContain(`"${R}/Home"`);
  });

  describe('since the last transfer', () => {
    const run = (over: Partial<HistoryEntry>): HistoryEntry => ({
      id: 'run000000',
      kind: 'transfer',
      at: '2026-10-10T12:00:00.000Z',
      source: DEV.name,
      sourceId: DEV.id,
      target: QA.name,
      // It sent where the comparison starts.
      items: [{ itemPath: R, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' }],
      result: 'success',
      ...over,
    });
    async function withHistory(...entries: HistoryEntry[]) {
      const store = historyStore('ctx-qa');
      const { client: seed } = fakeClient({ [GQL]: historyReply(store) });
      for (const e of entries) await addEntry(seed, QA, e);
      const history = historyReply(store);
      const walk = compareReply({ 'ctx-dev': SOURCE, 'ctx-qa': TARGET });
      return setup({ gql: (p) => (isHistory(p) ? history(p) : walk(p)) });
    }
    const day = (iso: string) => {
      const d = new Date(iso);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    it('starts Changed since on the day of the last successful transfer from this source, and Clear empties it', async () => {
      // A failed run, another source's and a language copy don't count; the newest successful one does.
      await withHistory(
        run({ id: 'old000000', at: '2026-10-05T12:00:00.000Z' }),
        run({ id: 'new000000' }),
        run({ id: 'fail00000', at: '2026-10-12T12:00:00.000Z', result: 'fail' }),
        run({ id: 'other0000', at: '2026-10-13T12:00:00.000Z', sourceId: 'x', source: 'Other' }),
        run({ id: 'lang00000', at: '2026-10-14T12:00:00.000Z', kind: 'language', language: 'de' }),
      );
      const note = await screen.findByText(`Since your last transfer to ${QA.name} on ${new Date('2026-10-10T12:00:00.000Z').toLocaleDateString()} ·`);
      expect(note).toBeInTheDocument();
      compare();
      await screen.findByRole('list', { name: 'Differences' });
      expect(screen.getByLabelText('Changed since')).toHaveValue(day('2026-10-10T12:00:00.000Z'));
      // Only Data was updated on the source since then, and News and Launch are new on it.
      expect(rows()).toEqual([`Data${R}/DataShow changesChanged · newer on Acme · Dev`, `News${R}/Home/NewsNew on Acme · Dev`, `Launch${R}/Home/News/LaunchNew on Acme · Dev`]);
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
      expect(screen.getByLabelText('Changed since')).toHaveValue('');
      expect(screen.queryByText(/Since your last transfer/)).not.toBeInTheDocument();
      expect(rows()).toHaveLength(5);
    });

    it('matches entries recorded before the source id by the source name', async () => {
      await withHistory(run({ sourceId: undefined }));
      expect(await screen.findByText(/Since your last transfer to Acme · QA/)).toBeInTheDocument();
    });

    it('counts a run that sent an item above where the comparison starts, ignoring case', async () => {
      await withHistory(run({ items: [{ itemPath: '/sitecore/CONTENT/', scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' }] }));
      expect(await screen.findByText(/Since your last transfer to Acme · QA/)).toBeInTheDocument();
    });

    it("leaves the date empty when the last run didn't send where the comparison starts", async () => {
      await withHistory(run({ items: [{ itemPath: `${R}/Footer`, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' }] }));
      compare();
      await screen.findByRole('list', { name: 'Differences' });
      expect(screen.getByLabelText('Changed since')).toHaveValue('');
      expect(screen.queryByText(/Since your last transfer/)).not.toBeInTheDocument();
    });

    it('leaves the date empty without a matching run', async () => {
      await withHistory(run({ result: 'fail' }));
      await waitFor(() => expect(screen.getByText(/Compare a section/)).toBeInTheDocument());
      expect(screen.queryByText(/Since your last transfer/)).not.toBeInTheDocument();
    });
  });
});
