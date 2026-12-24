/* eslint-disable @typescript-eslint/no-explicit-any */
import { PanelFlow } from '@/components/transfer/PanelFlow';
import { TIMING } from '@/lib/transfer';
import { fakeClient, fieldDiffReply, isFieldDiff, isPreflight, isRelated, preflightReply, relatedReply, type FakeReply, type RelatedFake } from '@/test/fakeClient';
import { entriesIn, historyReply, historyStore, isHistory, type HistoryStore } from '@/test/fakeHistory';
import { isSettings, settingsReply } from '@/test/fakeSettings';
import { SETTINGS_PATH } from '@/lib/settings';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const DEV = 'Acme · Development';
const QA = 'Acme · QA';
const PROD = 'Acme Production';
const HOME = '/sitecore/content/Acme/Home';
const ABOUT = '/sitecore/content/Acme/About';
const NEWS = '/sitecore/content/Acme/News';
const ONE_ENV = 'Grant this app access to another environment in Cloud Portal to transfer between environments.';
const NO_PAGE = 'Open a page in the Pages editor to send it.';
const CT = 'xmc.contentTransfer.';

type Handler = (params: any) => FakeReply | Promise<FakeReply>;
// The backup test stubs these; afterEach puts the originals back.
const URL_FNS = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };

const context = (...names: string[]) => ({
  data: { resourceAccess: names.map((name, i) => ({ resourceId: `r${i + 1}`, tenantDisplayName: name, context: { preview: `ctx-${name}` } })) },
});

type Find = Parameters<typeof preflightReply>[0];
// Every path is on both environments as the same item.
const EVERYWHERE: Find = (_, path) => ({ id: path });
// The default: like EVERYWHERE, except QA doesn't have the page yet, so there is nothing to back up.
const NEW_ON_QA: Find = (ctx, path) => (ctx === `ctx-${QA}` && path === HOME ? undefined : { id: path });

// Modelled on happyHandlers in src/lib/transfer.test.ts, plus the run history.
function handlers(
  names: string[],
  overrides: Record<string, Handler>,
  find: Find = NEW_ON_QA,
  related: Record<string, RelatedFake[]> = {},
  history: HistoryStore = historyStore(),
): Record<string, Handler> {
  let statusCalls = 0;
  return {
    'application.context': () => context(...names),
    'host.user': () => ({ data: { id: 'u1', name: 'Jane Doe', email: 'jane@acme.com' } }),
    [CT + 'createContentTransfer']: () => ({}),
    [CT + 'getContentTransferStatus']: () =>
      statusCalls++ === 0
        ? { data: { State: 'Processing' } }
        : { data: { State: 'Completed', ChunkSetsMetadata: [{ ChunkSetId: 'cs1', ChunkCount: 2, TotalItemCount: 3 }] } },
    [CT + 'getChunk']: (p) => ({ data: new Blob(['c' + p.path.chunkId]), headers: { 'content-disposition': 'attachment; IsMedia=false' } }),
    [CT + 'saveChunk']: () => ({}),
    [CT + 'completeChunkSetTransfer']: (p) => ({ data: { ContentTransferFileName: 'f-' + p.path.chunksetId + '.raif' } }),
    [CT + 'consumeFile']: () => ({}),
    [CT + 'getBlobState']: () => ({ data: { status: 'OK' } }),
    [CT + 'deleteContentTransfer']: () => ({}),
    // The pre-flight check, and the page's children for "This page + child pages".
    'xmc.sites.listLanguages': () => ({ data: [{ name: 'en' }] }),
    'xmc.authoring.graphql': (p) =>
      isHistory(p)
        ? historyReply(history)(p)
        : isPreflight(p)
        ? preflightReply(find)(p)
        : isRelated(p)
          ? relatedReply(related)(p)
          : p.body.query.startsWith('mutation')
          ? { data: { data: { publishItem: { operationId: 'op-1' } } } }
          : p.body.query.includes('publishingStatus')
            ? { data: { data: { publishingStatus: { state: 'COMPLETED', isDone: true, isFailed: false, processed: 1 } } } }
            : { data: { data: { item: { children: { nodes: ['Team', 'Jobs'].map((n) => ({ itemId: n, name: n, path: `${HOME}/${n}`, children: { nodes: [] } })) } } } } },
    ...Object.fromEntries(Object.entries(overrides).map(([k, h]) => [CT + k, h])),
  };
}

type Page = { pageName?: string; pagePath?: string };
const HOME_PAGE: Page = { pageName: 'Home', pagePath: HOME };

function setup({
  names = [DEV, QA, PROD],
  overrides = {},
  page = HOME_PAGE,
  find,
  related,
  sdk = {},
}: { names?: string[]; overrides?: Record<string, Handler>; page?: Page; find?: Find; related?: Record<string, RelatedFake[]>; sdk?: Record<string, Handler> } = {}) {
  const history = historyStore(...names.map((n) => `ctx-${n}`));
  // `sdk`: other SDK calls to answer, by their full key.
  const { client, calls } = fakeClient({ ...handlers(names, overrides, find, related, history), ...sdk });
  const view = render(<PanelFlow client={client} {...page} />);
  return { calls, history, ...view, show: (next: Page) => view.rerender(<PanelFlow client={client} {...next} />) };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const ofKey = (calls: { key: string }[], k: string) => calls.filter((c) => c.key === CT + k) as any[];
const send = () => screen.getByRole('button', { name: /^Send to / });
const ready = () => screen.findByLabelText('From');

// Opens a Radix select from the keyboard and picks an option.
function pick(label: string, option: string) {
  fireEvent.keyDown(screen.getByLabelText(label), { key: 'Enter' });
  fireEvent.click(screen.getByRole('option', { name: option }));
}
async function route(from = DEV, to = QA, options: Parameters<typeof setup>[0] = {}) {
  const view = setup(options);
  await ready();
  pick('From', from);
  pick('To', to);
  return view;
}
// Opens the review and waits for its pre-flight check to finish, so Start runs with its result.
// Types the target's name into its confirmation, which a production target, or "Replace it and everything below",
// needs. toReview does it for a target that isn't production; production is left to each test.
const confirmWrite = (name: string) => {
  const box = screen.queryByRole('textbox', { name: `Type ${name} to confirm` });
  if (box) fireEvent.change(box, { target: { value: name } });
};
async function toReview(from = DEV, to = QA, options: Parameters<typeof setup>[0] = {}) {
  const view = await route(from, to, options);
  fireEvent.click(send());
  await waitFor(() => expect(screen.queryAllByText(/^Checking/)).toHaveLength(0));
  if (to !== PROD) confirmWrite(to);
  return view;
}

describe('PanelFlow', () => {
  let pollMs: number;
  beforeEach(() => {
    pollMs = TIMING.pollMs;
    TIMING.pollMs = 0;
  });
  afterEach(() => {
    TIMING.pollMs = pollMs;
    Object.assign(URL, URL_FNS);
  });

  describe('Form', () => {
    it('shows the page and starts with nothing picked and Send disabled', async () => {
      setup();
      expect(screen.getByRole('heading', { level: 1, name: 'Send this page' })).toBeInTheDocument();
      expect(await ready()).toHaveTextContent('Choose an environment');
      expect(screen.getByText('Home')).toBeInTheDocument();
      expect(screen.getByText(HOME)).toBeInTheDocument();
      expect(screen.getByLabelText('To')).toHaveTextContent('Choose an environment');
      expect(screen.getByLabelText('Include')).toHaveTextContent('This page + all subpages');
      expect(screen.getByLabelText('If it already exists on the target')).toHaveTextContent('Replace matching pages, delete nothing');
      expect(send()).toHaveAccessibleName('Send to target');
      expect(send()).toBeDisabled();
      expect(screen.getByText("You'll confirm before anything is written.")).toBeInTheDocument();
    });

    it('names the target on Send once both environments are picked', async () => {
      await route();
      expect(send()).toHaveAccessibleName('Send to Acme · QA');
      expect(send()).toBeEnabled();
      expect(screen.getByLabelText('If it already exists on Acme · QA')).toBeInTheDocument();
    });

    it('stays disabled until both are picked', async () => {
      setup();
      await ready();
      pick('From', DEV);
      expect(send()).toBeDisabled();
    });

    it('stays disabled with the same environment twice, and says why', async () => {
      await route(QA, QA);
      expect(send()).toBeDisabled();
      expect(screen.getByText('From and To must be different environments.')).toBeInTheDocument();
      pick('To', DEV);
      expect(send()).toBeEnabled();
      expect(screen.queryByText('From and To must be different environments.')).not.toBeInTheDocument();
    });

    it('offers the Panel wording for replacing only this page', async () => {
      await route();
      fireEvent.keyDown(screen.getByLabelText('If it already exists on Acme · QA'), { key: 'Enter' });
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
        'Replace it and everything below',
        'Replace matching pages, delete nothing',
        "Keep what's there",
      ]);
    });

    it('keeps long labels readable: the value truncates and carries the full name as a title', async () => {
      await route();
      const from = screen.getByLabelText('From');
      expect(from).toHaveAttribute('title', DEV);
      expect(from.className).toContain('*:data-[slot=select-value]:truncate');
      expect(from.className).toContain('*:data-[slot=select-value]:block');
      expect(from.className).not.toContain('*:data-[slot=select-value]:flex');
    });

    it('without a page it says so and Send stays disabled', async () => {
      await route(DEV, QA, { page: {} });
      expect(screen.getByText(NO_PAGE)).toBeInTheDocument();
      expect(send()).toBeDisabled();
    });

    it('with one environment it shows the access message instead of the pickers', async () => {
      setup({ names: [DEV] });
      expect(await screen.findByText(ONE_ENV)).toBeInTheDocument();
      expect(screen.queryByLabelText('From')).not.toBeInTheDocument();
      expect(send()).toBeDisabled();
    });

    it('shows a Retry alert when the environments fail to load', async () => {
      let calls = 0;
      const { client } = fakeClient({
        ...handlers([DEV, QA], {}),
        'application.context': () => {
          if (calls++ === 0) throw new Error('no context');
          return context(DEV, QA);
        },
      });
      render(<PanelFlow client={client} {...HOME_PAGE} />);
      expect(await screen.findByRole('alert')).toHaveTextContent('no context');
      click('Retry');
      expect(await ready()).toBeInTheDocument();
    });
  });

  describe('Review', () => {
    it('shows the route, the page and what will happen, with Start and Back', async () => {
      await toReview();
      expect(screen.getByRole('heading', { name: 'Ready to transfer' })).toBeInTheDocument();
      expect(screen.getByText('Nothing has been written yet. Check the route and items, then start.')).toBeInTheDocument();
      const review = screen.getByRole('region', { name: 'Review' });
      expect(within(review).getByText(DEV)).toBeInTheDocument();
      expect(within(review).getByText(QA)).toBeInTheDocument();
      expect(within(review).getByText(HOME)).toBeInTheDocument();
      expect(within(review).getByText('This page + all subpages')).toBeInTheDocument();
      expect(within(review).getByText('Replace matching pages, delete nothing')).toBeInTheDocument();
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
      expect(screen.getByText(/You can cancel until the import into Acme · QA starts/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
      expect(screen.queryByLabelText('From')).not.toBeInTheDocument();
    });

    it('reflects the include and merge choices, and warns only when replacing the tree', async () => {
      await route();
      pick('Include', 'This page only');
      pick('If it already exists on Acme · QA', 'Replace this page only');
      fireEvent.click(send());
      const review = screen.getByRole('region', { name: 'Review' });
      expect(within(review).getByText('This page only')).toBeInTheDocument();
      expect(within(review).getByText('Replace this page only')).toBeInTheDocument();
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
    });

    it('child pages moves off replacing everything below and no longer offers it', async () => {
      await route();
      pick('Include', 'This page + child pages');
      const merge = screen.getByLabelText('If it already exists on Acme · QA');
      expect(merge).toHaveTextContent('Replace it and its child pages');
      fireEvent.keyDown(merge, { key: 'Enter' });
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Replace it and its child pages', "Keep what's there"]);
      fireEvent.click(screen.getByRole('option', { name: 'Replace it and its child pages' }));
      fireEvent.click(send());
      const review = screen.getByRole('region', { name: 'Review' });
      expect(within(review).getByText('This page + child pages')).toBeInTheDocument();
      expect(within(review).getByText('Replace it and its child pages')).toBeInTheDocument();
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
    });

    it('this page only does not offer replacing everything below', async () => {
      await route();
      pick('Include', 'This page only');
      const merge = screen.getByLabelText('If it already exists on Acme · QA');
      expect(merge).toHaveTextContent('Replace this page only');
      fireEvent.keyDown(merge, { key: 'Enter' });
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Replace this page only', "Keep what's there"]);
    });

    it('Back returns to the form with the choices kept', async () => {
      await toReview();
      click('Back');
      expect(screen.getByLabelText('From')).toHaveTextContent(DEV);
      expect(screen.getByLabelText('To')).toHaveTextContent(QA);
      expect(send()).toBeEnabled();
    });

    it('a production target needs the checkbox before Start, every time the review opens', async () => {
      await toReview(DEV, PROD);
      const start = () => screen.getByRole('button', { name: 'Start' });
      expect(screen.getByText('Acme Production looks like a production environment.')).toBeInTheDocument();
      expect(start()).toBeDisabled();
      confirmWrite(PROD);
      expect(start()).toBeEnabled();
      click('Back');
      fireEvent.click(send());
      expect(screen.getByRole('textbox', { name: 'Type Acme Production to confirm' })).toHaveValue('');
      expect(start()).toBeDisabled();
    });

    it('a ticked production box does not carry over to another production target', async () => {
      await toReview(DEV, PROD, { names: [DEV, PROD, 'Acme Prod EU'] });
      confirmWrite(PROD);
      click('Back');
      pick('To', 'Acme Prod EU');
      fireEvent.click(send());
      expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    });

    it('adds a missing language to a production target only once its box is ticked', async () => {
      const created: unknown[] = [];
      await toReview(DEV, PROD, {
        sdk: {
          'xmc.sites.listLanguages': (p) => ({ data: p.query.sitecoreContextId === `ctx-${DEV}` ? [{ name: 'en' }, { name: 'fr-FR', englishName: 'French (France)' }] : [{ name: 'en' }] }),
          'xmc.sites.createLanguage': (p) => (created.push(p.body), { data: {} }),
        },
      });
      const add = () => screen.getByRole('button', { name: `Add it to ${PROD}` });
      expect(add()).toBeDisabled();
      confirmWrite(PROD);
      fireEvent.click(add());
      expect(await screen.findByText(`Added French (fr-FR) to ${PROD}.`)).toHaveAttribute('role', 'status');
      expect(created).toEqual([{ languageCode: 'fr', regionCode: 'FR' }]);
    });

    it('a non-production target asks for its name only when the page replaces everything below, which is not the default', async () => {
      await route();
      fireEvent.click(send());
      const start = () => screen.getByRole('button', { name: 'Start' });
      expect(screen.queryByRole('textbox', { name: /to confirm$/ })).not.toBeInTheDocument();
      expect(start()).toBeEnabled();
      click('Back');
      pick('If it already exists on Acme · QA', 'Replace it and everything below');
      fireEvent.click(send());
      expect(screen.getByRole('note')).toHaveTextContent('1 item replaces everything below it on Acme · QA.');
      expect(screen.getByText('"Replace it and everything below" deletes items on Acme · QA that the source doesn\'t have.')).toBeInTheDocument();
      expect(start()).toBeDisabled();
      fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · QA to confirm' }), { target: { value: 'Acme · Q' } });
      expect(start()).toBeDisabled();
      confirmWrite(QA);
      expect(start()).toBeEnabled();
    });
  });

  describe('Safety', () => {
    it("doesn't let an environment blocked in its settings be the target, and follows its configured role", async () => {
      const base = handlers([DEV, QA, PROD], {})['xmc.authoring.graphql'];
      const own: Record<string, string> = { [`ctx-${PROD}`]: '{"role":"prod","blockAsTarget":true}', [`ctx-${QA}`]: '{"role":"prod"}' };
      await route(DEV, QA, {
        sdk: {
          'xmc.authoring.graphql': (p) =>
            isSettings(p) ? settingsReply(own[p.query.sitecoreContextId] ? { [SETTINGS_PATH]: { id: 's', value: own[p.query.sitecoreContextId] } } : {})(p) : base(p),
        },
      });
      fireEvent.keyDown(screen.getByLabelText('To'), { key: 'Enter' });
      await waitFor(() => expect(screen.getByRole('option', { name: `${PROD} (blocked as a target)` })).toHaveAttribute('aria-disabled', 'true'));
      fireEvent.click(screen.getByRole('option', { name: QA }));
      fireEvent.click(send());
      expect(await screen.findByText('Acme · QA is marked as production.')).toBeInTheDocument();
    });

    it("reads the target's settings again at Start, and stops when it has just been blocked", async () => {
      const base = handlers([DEV, QA, PROD], {})['xmc.authoring.graphql'];
      const own: Record<string, string> = {};
      const { calls } = await toReview(DEV, QA, {
        sdk: {
          'xmc.authoring.graphql': (p) =>
            isSettings(p) ? settingsReply(own[p.query.sitecoreContextId] ? { [SETTINGS_PATH]: { id: 's', value: own[p.query.sitecoreContextId] } } : {})(p) : base(p),
        },
      });
      own[`ctx-${QA}`] = '{"role":"test","blockAsTarget":true}';
      click('Start');
      expect(await screen.findByText('Acme · QA has just been blocked as a target in its settings, so nothing was sent. Pick another target.')).toBeInTheDocument();
      expect(calls.filter((c) => c.key.startsWith(CT))).toEqual([]);
      // Back on the form, where it can't be picked.
      expect(await screen.findByText("Blocked as a target in this environment's settings.")).toBeInTheDocument();
    });

    it("keeps Start off while the target's settings are being read, and asks for its name when they can't be", async () => {
      const base = handlers([DEV, QA, PROD], {})['xmc.authoring.graphql'];
      let answer!: (r: FakeReply) => void;
      await toReview(DEV, QA, {
        names: [DEV, QA],
        find: (ctx, path) => ({ id: path }),
        sdk: {
          'xmc.authoring.graphql': (p) =>
            isSettings(p) && p.query.sitecoreContextId === `ctx-${QA}` ? new Promise<FakeReply>((r) => (answer = r)) : base(p),
        },
      });
      expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
      answer({ status: 500 });
      expect(await screen.findByText(/Couldn't read the settings of Acme · QA/)).toBeInTheDocument();
      expect(screen.getByText("Acme · QA's settings couldn't be read, so it's treated as production.")).toBeInTheDocument();
    });

    it('blocks Start when the page changed on the target since the review, until the checks run again', async () => {
      let rev = 'r1';
      const { calls } = await toReview(DEV, QA, { find: (ctx, path) => ({ id: path, rev: ctx === `ctx-${QA}` ? rev : undefined }) });
      rev = 'r2';
      click('Start');
      const note = await screen.findByRole('note', { name: 'Changed on Acme · QA since you reviewed' });
      expect(note).toHaveTextContent(`${HOME} · edited`);
      expect(calls.filter((c) => c.key.startsWith(CT))).toEqual([]);
      fireEvent.click(within(note).getByRole('button', { name: 'Re-run checks' }));
      await waitFor(() => expect(screen.queryByRole('note', { name: /^Changed on/ })).not.toBeInTheDocument());
      click('Start');
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
    });
  });

  describe('Pre-flight check', () => {
    const ACME = '/sitecore/content/Acme';

    it('shows what the target holds for the page', async () => {
      await toReview(DEV, QA, { find: EVERYWHERE });
      const review = screen.getByRole('region', { name: 'Review' });
      expect(await screen.findByText('Pre-flight check: everything is in place on Acme · QA.')).toBeInTheDocument();
      expect(within(review).getByText('On Acme · QA').closest('div')).toHaveTextContent('Exists');
    });

    it('Add missing parents sends them before the page, and shows them in the review', async () => {
      const { calls } = await toReview(DEV, QA, {
        find: (ctx, path) => (ctx === `ctx-${QA}` && (path === ACME || path === HOME) ? undefined : { id: path }),
      });
      const note = await screen.findByRole('note', { name: 'Missing parents on Acme · QA' });
      fireEvent.click(within(note).getByRole('button', { name: 'Add missing parents' }));
      const review = screen.getByRole('region', { name: 'Review' });
      expect(within(review).getByText('Also sends').closest('div')).toHaveTextContent(ACME);
      expect(await screen.findByText('Pre-flight check: everything is in place on Acme · QA.')).toBeInTheDocument();
      click('Start');
      await screen.findByRole('heading', { name: 'Transfer complete' });
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual([
        { itemPath: ACME, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
        { itemPath: HOME, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingItem' },
      ]);
    });

    it('Add missing items sends what the page uses along with it', async () => {
      const SHARED = '/sitecore/content/Acme/Data/Shared';
      const { calls } = await toReview(DEV, QA, {
        related: { [`ctx-${DEV}`]: [{ id: 'h', path: HOME, renderings: `<r s:ds="${SHARED}" />` }, { id: 's', path: SHARED, name: 'Shared' }] },
      });
      const note = screen.getByRole('note', { name: `Used by your items but not on ${QA}` });
      fireEvent.click(within(note).getByRole('button', { name: 'Add 1 missing item' }));
      expect(within(screen.getByRole('region', { name: 'Review' })).getByText('Also sends').closest('div')).toHaveTextContent(SHARED);
      await waitFor(() => expect(screen.queryAllByText(/^Checking/)).toHaveLength(0));
      click('Start');
      await screen.findByRole('heading', { name: 'Transfer complete' });
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual([
        { itemPath: SHARED, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
        { itemPath: HOME, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingItem' },
      ]);
    });

    it('a page whose template the target lacks says so, and Start stays available', async () => {
      const PAGE_ID = 'abcdef00-0000-0000-0000-000000000001';
      const PAGE = '/sitecore/templates/Project/Acme/Page';
      await toReview(DEV, QA, { related: { [`ctx-${DEV}`]: [{ id: 'h', path: HOME, template: PAGE_ID }, { id: PAGE_ID, path: PAGE, name: 'Page' }] } });
      expect(within(screen.getByRole('region', { name: 'Review' })).getByText('On Acme · QA').closest('div')).toHaveTextContent('Template missing');
      const note = screen.getByRole('note', { name: 'Missing on Acme · QA: templates and renderings' });
      expect(within(note).getByRole('listitem')).toHaveTextContent(`Template Page ${PAGE} · used by Home`);
      expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    });

    it('a fresh review starts without the parents added last time', async () => {
      await toReview(DEV, QA, { find: (ctx, path) => (ctx === `ctx-${QA}` && path === ACME ? undefined : { id: path }) });
      fireEvent.click(within(await screen.findByRole('note', { name: 'Missing parents on Acme · QA' })).getByRole('button', { name: 'Add missing parents' }));
      click('Back');
      fireEvent.click(send());
      expect(screen.queryByText('Also sends')).not.toBeInTheDocument();
    });
  });

  describe('Publish', () => {
    it('is offered unticked, and ticked publishes the page on the target', async () => {
      const { calls } = await toReview();
      const box = screen.getByRole('checkbox', { name: 'Publish to Experience Edge when done' });
      expect(box).not.toBeChecked();
      fireEvent.click(box);
      click('Start');
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
      const publishes = calls.filter((c: any) => c.key === 'xmc.authoring.graphql' && c.params.body.query.startsWith('mutation') && !isHistory(c.params)) as any[];
      expect(publishes).toHaveLength(1);
      expect(publishes[0].params.query.sitecoreContextId).toBe(`ctx-${QA}`);
      expect(publishes[0].params.body.query).toContain(`rootItemPaths: ["${HOME}"]`);
      expect(publishes[0].params.body.query).toContain('publishSubItems: true');
    });
  });

  describe('Backup', () => {
    it('backs up the page on the target first, and offers the backup afterwards', async () => {
      Object.assign(URL, { createObjectURL: () => 'blob:b', revokeObjectURL: () => {} });
      const { calls } = await toReview(DEV, QA, { find: EVERYWHERE });
      expect(screen.getByRole('checkbox', { name: 'Back up Acme · QA first' })).toBeChecked();
      click('Start');
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
      expect(ofKey(calls, 'createContentTransfer').map((c) => c.params.query.sitecoreContextId)).toEqual([`ctx-${QA}`, `ctx-${DEV}`]);
      expect(screen.getByRole('button', { name: 'Download backup' })).toBeInTheDocument();
    });

    it('Restore puts the backup back into the target', async () => {
      Object.assign(URL, { createObjectURL: () => 'blob:b', revokeObjectURL: () => {} });
      const { calls } = await toReview(DEV, QA, { find: EVERYWHERE });
      click('Start');
      await screen.findByRole('heading', { name: 'Transfer complete' });
      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { name: 'Restore complete' })).toBeInTheDocument();
      expect(ofKey(calls, 'consumeFile').map((c) => c.params.query.sitecoreContextId)).toEqual([`ctx-${QA}`, `ctx-${QA}`]);
    });

    it('says there is nothing to back up for a page the target does not have', async () => {
      await toReview();
      expect(screen.getByText('Nothing on Acme · QA to back up.')).toBeInTheDocument();
    });
  });

  describe('Run', () => {
    it('sends the reviewed page, scope, merge and route, once', async () => {
      const { calls } = await toReview();
      const start = screen.getByRole('button', { name: 'Start' });
      fireEvent.click(start);
      fireEvent.click(start);
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
      const create = ofKey(calls, 'createContentTransfer');
      expect(create).toHaveLength(1);
      expect(create[0].params.query.sitecoreContextId).toBe(`ctx-${DEV}`);
      expect(create[0].params.body.configuration.dataTrees).toEqual([
        { itemPath: HOME, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingItem' },
      ]);
      expect(ofKey(calls, 'saveChunk').map((c) => c.params.query.sitecoreContextId)).toEqual([`ctx-${QA}`, `ctx-${QA}`]);
      expect(ofKey(calls, 'consumeFile')[0].params.query).toMatchObject({ databaseName: 'master', sitecoreContextId: `ctx-${QA}` });
    });

    it("records the send in the target's history", async () => {
      const { history } = await toReview();
      click('Start');
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
      await waitFor(() => expect(entriesIn(history, `ctx-${QA}`)).toHaveLength(1));
      const [entry] = entriesIn(history, `ctx-${QA}`);
      expect(entry).toEqual({
        ...entry,
        kind: 'transfer',
        by: 'Jane Doe',
        source: DEV,
        target: QA,
        items: [{ itemPath: HOME, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingItem' }],
        result: 'success',
        itemCount: 3,
      });
    });

    it('with a backup first, a send that failed before the import records nothing', async () => {
      Object.assign(URL, { createObjectURL: () => 'blob:b', revokeObjectURL: () => {} });
      const { calls } = await toReview(DEV, QA, {
        find: EVERYWHERE,
        // The backup assembles nothing; the send fails assembling on the target, the step before its import.
        overrides: { completeChunkSetTransfer: () => ({ status: 500 }) },
      });
      click('Start');
      expect(await screen.findByRole('heading', { name: 'Transfer failed' })).toBeInTheDocument();
      expect(calls.filter((c) => c.key === 'host.user')).toEqual([]);
    });

    it('child pages sends the page and each child page on its own', async () => {
      const { calls } = await route();
      pick('Include', 'This page + child pages');
      fireEvent.click(send());
      click('Start');
      await screen.findByRole('heading', { name: 'Transfer complete' });
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual(
        [HOME, `${HOME}/Team`, `${HOME}/Jobs`].map((itemPath) => ({ itemPath, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' })),
      );
    });

    it('this page only, replacing only this page, is what is sent', async () => {
      const { calls } = await route();
      pick('Include', 'This page only');
      pick('If it already exists on Acme · QA', 'Replace this page only');
      fireEvent.click(send());
      click('Start');
      await screen.findByRole('heading', { name: 'Transfer complete' });
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual([
        { itemPath: HOME, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' },
      ]);
    });

    it('focuses the result heading and Back to home returns to the form with the route kept', async () => {
      await toReview();
      click('Start');
      const heading = await screen.findByRole('heading', { name: 'Transfer complete' });
      await waitFor(() => expect(heading).toHaveFocus());
      expect(screen.queryByRole('button', { name: 'Start' })).not.toBeInTheDocument();
      click('Back to home');
      expect(screen.getByRole('heading', { level: 1, name: 'Send this page' })).toBeInTheDocument();
      expect(screen.getByLabelText('From')).toHaveTextContent(DEV);
      expect(send()).toHaveAccessibleName('Send to Acme · QA');
    });

    it('a failed run offers Try again, which returns to a fresh review', async () => {
      await toReview(DEV, PROD, { overrides: { getContentTransferStatus: () => ({ data: { State: 'Failed' } }) } });
      confirmWrite(PROD);
      click('Start');
      const heading = await screen.findByRole('heading', { name: 'Transfer failed' });
      await waitFor(() => expect(heading).toHaveFocus());
      click('Try again');
      expect(screen.getByRole('heading', { name: 'Ready to transfer' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start' })).toBeDisabled();
    });

    it('offers Cancel until the import starts, then explains it cannot be cancelled', async () => {
      let release!: () => void;
      let create!: () => void;
      await toReview(DEV, QA, {
        overrides: {
          // Held at its first call, so the run can't pass Cancel before the test looks (Start first checks for drift).
          createContentTransfer: () => new Promise<FakeReply>((r) => (create = () => r({}))),
          consumeFile: () => new Promise<FakeReply>((r) => (release = () => r({}))),
        },
      });
      click('Start');
      expect(await screen.findByRole('button', { name: 'Cancel transfer' })).toBeInTheDocument();
      create();
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel transfer' })).not.toBeInTheDocument());
      expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
      release();
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
    });

    it('Cancel before the import stops the run', async () => {
      const { calls } = await toReview(DEV, QA, { overrides: { getContentTransferStatus: () => ({ data: { State: 'Processing' } }) } });
      click('Start');
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel transfer' }));
      expect(await screen.findByRole('heading', { name: 'Transfer failed' })).toBeInTheDocument();
      expect(ofKey(calls, 'saveChunk')).toHaveLength(0);
      // Cancelled while the source was still packaging: only the source has the transfer to clean up.
      expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(1);
    });

    it('unmount aborts the run', async () => {
      // Chunks are read several at a time: hold every read, then let them all finish after the unmount.
      const releases: (() => void)[] = [];
      const { calls, unmount } = await toReview(DEV, QA, {
        overrides: { getChunk: () => new Promise<FakeReply>((r) => void releases.push(() => r({ data: new Blob(['c']) }))) },
      });
      click('Start');
      await waitFor(() => expect(releases).toHaveLength(2));
      unmount();
      for (const release of releases) release();
      await waitFor(() => expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(2));
      expect(ofKey(calls, 'saveChunk')).toHaveLength(0);
    });
  });

  describe('Held page', () => {
    it('a new page during review does not change what is run; the form shows it after Back to home', async () => {
      let release!: () => void;
      let chunks = 0;
      const { calls, show } = await toReview(DEV, QA, {
        overrides: {
          getChunk: () =>
            chunks++ === 0 ? new Promise<FakeReply>((r) => (release = () => r({ data: new Blob(['c']) }))) : { data: new Blob(['c']) },
        },
      });
      // The editor moves to another page while the review is open...
      show({ pageName: 'About', pagePath: ABOUT });
      const review = screen.getByRole('region', { name: 'Review' });
      expect(within(review).getByText(HOME)).toBeInTheDocument();
      expect(screen.queryByText(ABOUT)).not.toBeInTheDocument();

      click('Start');
      await waitFor(() => expect(release).toBeTypeOf('function'));
      // ...and again while the run is in progress.
      show({ pageName: 'News', pagePath: NEWS });
      release();
      expect(await screen.findByRole('heading', { name: 'Transfer complete' })).toBeInTheDocument();
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees[0].itemPath).toBe(HOME);

      click('Back to home');
      expect(screen.getByText('News')).toBeInTheDocument();
      expect(screen.getByText(NEWS)).toBeInTheDocument();
      expect(screen.queryByText(HOME)).not.toBeInTheDocument();
    });

    it('Back from the review applies the latest page', async () => {
      const { show } = await toReview();
      show({ pageName: 'About', pagePath: ABOUT });
      click('Back');
      expect(screen.getByText(ABOUT)).toBeInTheDocument();
      fireEvent.click(send());
      expect(within(screen.getByRole('region', { name: 'Review' })).getByText(ABOUT)).toBeInTheDocument();
    });

    it('a page that goes away on the form leaves Send disabled', async () => {
      const { show } = await route();
      show({});
      expect(screen.getByText(NO_PAGE)).toBeInTheDocument();
      expect(send()).toBeDisabled();
    });
  });

  describe('Field changes', () => {
    it('Show changes compares the page with the one it overwrites', async () => {
      const h = handlers([DEV, QA, PROD], {}, EVERYWHERE);
      const gql = h['xmc.authoring.graphql'];
      const fields = fieldDiffReply({ [`ctx-${DEV}`]: { [HOME]: { Title: 'Home' } }, [`ctx-${QA}`]: { [HOME]: { Title: 'Old home' } } });
      const { client } = fakeClient({ ...h, 'xmc.authoring.graphql': (p) => (isFieldDiff(p) ? fields(p) : gql(p)) });
      render(<PanelFlow client={client} {...HOME_PAGE} />);
      await ready();
      pick('From', DEV);
      pick('To', QA);
      fireEvent.click(send());
      const show = await screen.findByRole('button', { name: `Show changes to ${HOME}` });
      fireEvent.click(show);
      expect(show).toHaveAttribute('aria-expanded', 'true');
      const diff = within(screen.getByRole('region', { name: 'Review' })).getByRole('group', { name: `Changes to ${HOME} on ${QA}` });
      fireEvent.click(await within(diff).findByRole('button', { name: 'Show values of Title' }));
      expect(within(diff).getByRole('group', { name: QA })).toHaveTextContent('Old home');
    });

    it('is not offered for a page the target does not have', async () => {
      await toReview();
      expect(screen.queryByRole('button', { name: /^Show changes/ })).not.toBeInTheDocument();
    });
  });
});
