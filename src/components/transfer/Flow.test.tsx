/* eslint-disable @typescript-eslint/no-explicit-any */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Flow, type FlowStart } from '@/components/transfer/Flow';
import * as language from '@/lib/language';
import { buildPackage } from '@/lib/package';
import { newTree } from '@/lib/queue';
import type { Env } from '@/lib/sdk';
import { TIMING } from '@/lib/transfer';
import {
  compareReply,
  fakeClient,
  isPreflight,
  isRelated,
  preflightReply,
  relatedReply,
  type CompareFake,
  type FakeReply,
  type RelatedFake,
} from '@/test/fakeClient';
import { entriesIn, historyReply, historyStore, isHistory, type HistoryStore } from '@/test/fakeHistory';
import { isSettings, settingsReply } from '@/test/fakeSettings';
import { SETTINGS_PATH } from '@/lib/settings';

// The language-copy engine is tested on its own; here each test gives it the answers it needs.
vi.mock('@/lib/language', () => ({
  LANGUAGE_LIMIT: 5000,
  probeLanguageApi: vi.fn(),
  missingSupport: vi.fn(),
  sourceItems: vi.fn(),
  planTarget: vi.fn(),
  languageSteps: vi.fn(),
  runLanguageCopy: vi.fn(),
}));
const lib = vi.mocked(language);

const DEV: Env = { id: 'dev', name: 'Acme · Development', contextId: 'ctx-dev', tenantName: 'acme-dev' };
const QA: Env = { id: 'qa', name: 'Acme · QA', contextId: 'ctx-qa', tenantName: 'acme-qa' };
const PROD: Env = { id: 'prod', name: 'Acme Production', contextId: 'ctx-prod' };
// An environment as the flow holds it once its own settings were read (it has none).
const read = (env: Env): Env => ({ ...env, settings: 'done' });
const HOME = '/sitecore/content/Home';
const CT = 'xmc.contentTransfer.';

type Handler = (params: any) => FakeReply | Promise<FakeReply>;

type Find = Parameters<typeof preflightReply>[0];
// Every path is on both environments as the same item.
const EVERYWHERE: Find = (_, path) => ({ id: path });
// The default: like EVERYWHERE, except QA doesn't have Home yet. The check finds nothing wrong, and with nothing on QA
// to overwrite there is no backup step.
const NEW_ON_QA: Find = (ctx, path) => (ctx === 'ctx-qa' && path === HOME ? undefined : { id: path });

// Modelled on happyHandlers in src/lib/transfer.test.ts, plus the tree query, the pre-flight check and the run history.
function handlers(
  overrides: Record<string, Handler> = {},
  find: Find | Handler = NEW_ON_QA,
  related: Record<string, RelatedFake[]> = {},
  compare: Record<string, Record<string, CompareFake>> = {},
  history: HistoryStore = historyStore(),
  settings: Record<string, string> = {},
): Record<string, Handler> {
  let statusCalls = 0;
  // Each environment's settings item sits in its history store (creating it goes through the history's createItem).
  for (const [ctx, value] of Object.entries(settings)) (history[ctx] ??= {})[SETTINGS_PATH] = { id: `${ctx}-settings`, name: 'Settings', value };
  const check: Handler = find.length === 2 ? preflightReply(find as Find) : (find as Handler);
  return {
    'host.user': () => ({ data: { id: 'u1', name: 'Jane Doe', email: 'jane@acme.com' } }),
    'xmc.authoring.graphql': (p) =>
      isSettings(p)
        ? settings[p.query.sitecoreContextId] === 'fail'
          ? { status: 500 }
          : settingsReply((history[p.query.sitecoreContextId] ??= {}))(p)
        : isHistory(p)
        ? historyReply(history)(p)
        : isPreflight(p)
        ? check(p)
        : isRelated(p)
          ? relatedReply(related)(p)
          : p.body.query.startsWith('query Compare')
            ? compareReply(compare)(p)
            : p.body.query.startsWith('mutation')
          ? { data: { data: { publishItem: { operationId: 'op-1' } } } }
          : p.body.query.includes('publishingStatus')
            ? { data: { data: { publishingStatus: { state: 'COMPLETED', isDone: true, isFailed: false, processed: 2 } } } }
            : { data: { data: { item: { children: { nodes: [{ itemId: 'c', name: 'content', path: '/sitecore/content', children: { nodes: [] } }] } } } } },
    'xmc.sites.listLanguages': () => ({ data: [{ name: 'en' }] }),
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
    ...Object.fromEntries(Object.entries(overrides).map(([k, h]) => [CT + k, h])),
  };
}

function setup({
  mode = 'transfer',
  envs = [DEV, QA, PROD],
  overrides = {},
  find,
  related,
  compare,
  languages,
  settings,
  initial,
}: {
  mode?: 'transfer' | 'export';
  envs?: Env[];
  overrides?: Record<string, Handler>;
  find?: Find | Handler;
  related?: Record<string, RelatedFake[]>;
  compare?: Record<string, Record<string, CompareFake>>;
  /** Each environment's languages (`listLanguages`), by context ID; every one has only `en` without it. */
  languages?: Record<string, { name: string; englishName?: string }[]>;
  /** Each environment's own settings item (its JSON), by context ID, or 'fail' while reading them fails; none without it. */
  settings?: Record<string, string>;
  initial?: FlowStart;
} = {}) {
  // Every environment has /sitecore/system/Modules, where the run history goes.
  const history = historyStore('ctx-dev', 'ctx-qa', 'ctx-prod');
  const { client, calls } = fakeClient({
    ...handlers(overrides, find, related, compare, history, settings),
    ...(languages && { 'xmc.sites.listLanguages': (p: any) => ({ data: languages[p.query.sitecoreContextId] ?? [{ name: 'en' }] }) }),
  });
  const onHome = vi.fn();
  const view = render(<Flow client={client} mode={mode} envs={envs} onHome={onHome} initial={initial} />);
  return { client, calls, onHome, history, ...view };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const group = (name: string) => screen.getByRole('group', { name });
// From is one pick (radios); To can be several (checkboxes).
const radio = (legend: string, env: Env) => within(group(legend)).getByRole(legend === 'To' ? 'checkbox' : 'radio', { name: new RegExp(env.name) });
const stepBar = () => screen.getByRole('navigation', { name: 'Transfer steps' });
const ofKey = (calls: { key: string }[], k: string) => calls.filter((c) => c.key === CT + k) as any[];
// jsdom may lack these; the export test stubs them and afterEach puts the originals back.
const URL_FNS = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };

// The tree loads its root on arrival at Content; wait for it so no update lands outside act().
async function toContent() {
  click('Continue');
  await screen.findByText('content');
}
function addPath(path = HOME) {
  fireEvent.change(screen.getByLabelText('Add by path'), { target: { value: path } });
  click('Add');
}
// Counts downloads by file name.
function downloads() {
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:b'), revokeObjectURL: vi.fn() });
  const names: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    names.push(this.download);
  });
  return names;
}
const creates = (calls: { key: string }[]) => ofKey(calls, 'createContentTransfer').map((c) => c.params.query.sitecoreContextId);
const ctxs = (calls: { key: string }[], k: string) => ofKey(calls, k).map((c) => c.params.query.sitecoreContextId);
// Waits for a transfer's pre-flight check to finish, so Start runs with its result.
const checked = () => waitFor(() => expect(screen.queryAllByText(/^Checking/)).toHaveLength(0));
// Types a target's name into its confirmation, which a production target, or a row that replaces everything below, needs.
const confirmWrite = (env: Env) => fireEvent.change(screen.getByRole('textbox', { name: `Type ${env.name} to confirm` }), { target: { value: env.name } });
// Confirms the targets that ask only because a row replaces everything below them; production stays for each test to confirm.
const confirmNonProd = () => [DEV, QA].forEach((env) => screen.queryByRole('textbox', { name: `Type ${env.name} to confirm` }) && confirmWrite(env));
// Holds the run at its first call (creating the job) until `release`: Start first reads the target again (the drift
// check), so the run starts a moment after the click, and without a hold it could finish before the test looks.
function hold() {
  let release = () => {};
  const createContentTransfer = () => new Promise<FakeReply>((r) => (release = () => r({})));
  return { overrides: { createContentTransfer }, release: () => release() };
}
async function toReview(review = 'Review transfer') {
  await toContent();
  addPath();
  click(review);
  if (review === 'Review transfer') await checked();
  confirmNonProd();
}

describe('Flow', () => {
  let pollMs: number;
  beforeEach(() => {
    pollMs = TIMING.pollMs;
    TIMING.pollMs = 0;
  });
  afterEach(() => {
    TIMING.pollMs = pollMs;
    vi.restoreAllMocks();
    Object.assign(URL, URL_FNS);
  });

  describe('Route', () => {
    it('selects the first two environments by default', () => {
      setup();
      expect(screen.getByRole('heading', { level: 1, name: 'Where is the content going?' })).toBeInTheDocument();
      expect(radio('From', DEV)).toBeChecked();
      expect(radio('To', QA)).toBeChecked();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
      expect(within(stepBar()).getByText('Acme · Development → Acme · QA · master')).toBeInTheDocument();
    });

    it('has no database choice: a transfer always writes to master', () => {
      setup();
      expect(screen.queryByRole('radiogroup', { name: /database/i })).not.toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /database/i })).not.toBeInTheDocument();
      expect(within(screen.getByRole('contentinfo')).getByText('· master')).toBeInTheDocument();
    });

    it('disables the source in To and the target in From', () => {
      setup();
      expect(radio('To', DEV)).toBeDisabled();
      expect(within(group('To')).getByText('Already the source')).toBeInTheDocument();
      expect(radio('From', QA)).toBeDisabled();
      expect(within(group('From')).getByText('Already the target')).toBeInTheDocument();
    });

    it('swaps source and target', () => {
      setup();
      click('Swap source and target');
      expect(radio('From', QA)).toBeChecked();
      expect(radio('To', DEV)).toBeChecked();
    });

    it('changing the source clears the queue', async () => {
      setup();
      await toContent();
      addPath();
      expect(screen.getByRole('button', { name: 'Review transfer' })).toBeEnabled();
      fireEvent.click(within(stepBar()).getByRole('button', { name: /Route/ }));
      fireEvent.click(radio('From', PROD));
      await toContent();
      expect(screen.getByText('Pick items from the tree or paste a path.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Review transfer' })).toBeDisabled();
      expect(screen.getByRole('heading', { name: 'Browse Acme Production' })).toBeInTheDocument();
    });

    it('a vanished target on Review returns to Route, and re-picking needs Continue', async () => {
      const { client, rerender } = setup();
      await toReview();
      expect(screen.getByRole('heading', { level: 1, name: 'Ready to transfer' })).toBeInTheDocument();
      rerender(<Flow client={client} mode="transfer" envs={[DEV, PROD]} onHome={vi.fn()} />);
      expect(screen.getByRole('heading', { level: 1, name: 'Where is the content going?' })).toBeInTheDocument();
      fireEvent.click(radio('To', PROD));
      expect(screen.getByRole('heading', { level: 1, name: 'Where is the content going?' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
    });

    it('a vanished environment is unselected', () => {
      const { client, rerender } = setup();
      rerender(<Flow client={client} mode="transfer" envs={[DEV, PROD]} onHome={vi.fn()} />);
      expect(within(group('To')).queryByRole('checkbox', { checked: true })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    });

    it('export shows only From', () => {
      setup({ mode: 'export' });
      expect(radio('From', DEV)).toBeChecked();
      expect(screen.queryByRole('group', { name: 'To' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Swap source and target' })).not.toBeInTheDocument();
      expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
      expect(screen.getByText('New export')).toBeInTheDocument();
    });

    it('Cancel in the header goes home', () => {
      const { onHome } = setup();
      expect(screen.getByText('New transfer')).toBeInTheDocument();
      click('Cancel');
      expect(onHome).toHaveBeenCalledTimes(1);
    });
  });

  describe('Focus', () => {
    const heading = (name: string) => screen.getByRole('heading', { level: 1, name });

    it('stays where it is on first mount', () => {
      setup();
      expect(document.body).toHaveFocus();
    });

    it('moves to the new step heading on Continue, Review, Edit, Back and the step bar', async () => {
      setup();
      await toContent();
      expect(heading('What should be copied?')).toHaveFocus();
      addPath();
      click('Review transfer');
      expect(heading('Ready to transfer')).toHaveFocus();
      click('Edit');
      expect(heading('What should be copied?')).toHaveFocus();
      click('Back');
      expect(heading('Where is the content going?')).toHaveFocus();
      await toContent();
      fireEvent.click(within(stepBar()).getByRole('button', { name: /Route/ }));
      expect(heading('Where is the content going?')).toHaveFocus();
    });

    it('does not steal focus when the queue changes within a step', async () => {
      setup();
      await toContent();
      fireEvent.change(screen.getByLabelText('Add by path'), { target: { value: HOME } });
      screen.getByLabelText('Add by path').focus();
      click('Add');
      expect(heading('What should be copied?')).not.toHaveFocus();
    });
  });

  describe('Compare', () => {
    const R = '/sitecore/content/Acme';
    const tab = (name: string | RegExp) => screen.getByRole('radio', { name });

    it('picks new and changed items from a comparison into the list, and Browse still shows the tree', async () => {
      setup({
        compare: {
          'ctx-dev': { [R]: { id: 'root', rev: '1' }, [`${R}/Home`]: { id: 'home', rev: '2', updated: '20261015T000000Z' }, [`${R}/News`]: { id: 'news', rev: '1' } },
          'ctx-qa': { [R]: { id: 'root', rev: '1' }, [`${R}/Home`]: { id: 'home', rev: '1', updated: '20261001T000000Z' } },
        },
      });
      await toContent();
      expect(tab('Browse')).toBeChecked();
      fireEvent.click(tab('Compare with Acme · QA'));
      expect(screen.getByLabelText('Compare from')).toHaveValue('/sitecore/content');
      fireEvent.change(screen.getByLabelText('Compare from'), { target: { value: R } });
      click('Compare');
      await screen.findByRole('list', { name: 'Differences' });
      click('Select newer and missing');
      click('Add 2 to the list');
      expect(screen.getByRole('heading', { name: 'Selected 2' })).toBeInTheDocument();
      expect(screen.getByLabelText(`If ${R}/Home exists`)).toHaveTextContent('Replace this item only');
      expect(screen.getByLabelText(`If ${R}/News exists`)).toHaveTextContent("Keep what's there");

      fireEvent.click(tab('Browse'));
      expect(screen.getByText('content')).toBeVisible();
      // The comparison is kept while switching.
      fireEvent.click(tab('Compare with Acme · QA'));
      expect(screen.getByRole('list', { name: 'Differences' })).toBeInTheDocument();
    });

    it('starts from the first queued item', async () => {
      setup();
      await toContent();
      addPath(HOME);
      fireEvent.click(tab('Compare with Acme · QA'));
      expect(screen.getByLabelText('Compare from')).toHaveValue(HOME);
    });

    describe('Sync environments', () => {
      const C = '/sitecore/content';
      const COMPARE = {
        'ctx-dev': { [C]: { id: 'c', rev: '1' }, [`${C}/Home`]: { id: 'home', rev: '2', updated: '20261015T000000Z' }, [`${C}/News`]: { id: 'news', rev: '1' } },
        'ctx-prod': { [C]: { id: 'c', rev: '1' }, [`${C}/Home`]: { id: 'home', rev: '1', updated: '20261001T000000Z' } },
        'ctx-qa': { [C]: { id: 'c', rev: '1' }, [`${C}/Home`]: { id: 'home', rev: '1', updated: '20261001T000000Z' } },
      };

      it('takes exactly one target', () => {
        setup({ initial: { sync: true } });
        expect(screen.getByRole('heading', { level: 1, name: 'Which environments should match?' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
        expect(screen.queryByText('Sync sends to one environment: pick one.')).not.toBeInTheDocument();
        fireEvent.click(radio('To', PROD));
        expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
        expect(screen.getByText('Sync sends to one environment: pick one.')).toBeInTheDocument();
        fireEvent.click(radio('To', QA));
        expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
      });

      it('after Back from Review, Transfer sends only what is still ticked', async () => {
        setup({ compare: COMPARE, initial: { sync: true } });
        click('Continue');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer 2 items' })).toBeEnabled());
        click('Transfer 2 items');
        expect(screen.getAllByText(`${C}/News`).length).toBeGreaterThan(0);
        click('Back');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer 2 items' })).toBeEnabled());
        fireEvent.click(screen.getByRole('checkbox', { name: `Pick ${C}/News` }));
        click('Transfer 1 item');
        expect(screen.getByRole('heading', { level: 1, name: 'Ready to transfer' })).toBeInTheDocument();
        expect(screen.getAllByText(`${C}/Home`).length).toBeGreaterThan(0);
        expect(screen.queryByText(`${C}/News`)).not.toBeInTheDocument();
      });

      it("neither sends nor overwrites the source's unsent list", async () => {
        const kept = [newTree('/sitecore/content/Draft')];
        localStorage.setItem('content-transfer:draft:dev', JSON.stringify(kept));
        setup({ compare: COMPARE, initial: { sync: true } });
        click('Continue');
        expect(screen.queryByText(/Restored your unsent list/)).not.toBeInTheDocument();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer 2 items' })).toBeEnabled());
        click('Transfer 2 items');
        expect(screen.queryByText('/sitecore/content/Draft')).not.toBeInTheDocument();
        expect(JSON.parse(localStorage.getItem('content-transfer:draft:dev')!)).toEqual(kept);
        localStorage.clear();
      });

      it('opens on Compare with the newer and missing items ticked, and Transfer lands on Review, still asking for the production name', async () => {
        setup({ compare: COMPARE, initial: { sync: true, targetIds: ['prod'] } });
        click('Continue');
        expect(screen.getByRole('heading', { level: 1, name: 'Newer and missing items' })).toBeInTheDocument();
        expect(screen.getByText("Ticked: newer on Acme · Development or missing on Acme Production. Untick anything you don't want to send.")).toBeInTheDocument();
        expect(tab('Compare with Acme Production')).toBeChecked();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Transfer 2 items' })).toBeEnabled());
        click('Transfer 2 items');
        expect(screen.getByRole('heading', { level: 1, name: 'Ready to transfer' })).toBeInTheDocument();
        expect(screen.getAllByText(`${C}/Home`).length).toBeGreaterThan(0);
        expect(screen.getAllByText(`${C}/News`).length).toBeGreaterThan(0);
        await checked();
        const start = () => screen.getByRole('button', { name: 'Start transfer' });
        expect(start()).toBeDisabled();
        confirmWrite(PROD);
        expect(start()).toBeEnabled();
      });
    });

    it('export has no target to compare with', async () => {
      setup({ mode: 'export' });
      await toContent();
      expect(screen.queryByRole('radio', { name: /^Compare with/ })).not.toBeInTheDocument();
    });
  });

  describe('Content', () => {
    it('needs at least one item to continue', async () => {
      setup();
      await toContent();
      expect(screen.getByRole('heading', { name: 'Browse Acme · Development' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Review transfer' })).toBeDisabled();
      addPath();
      expect(screen.getByRole('button', { name: 'Review transfer' })).toBeEnabled();
      expect(within(stepBar()).getByText('1 item')).toBeInTheDocument();
    });

    it('ticks and unticks items in the tree', async () => {
      setup();
      await toContent();
      const box = screen.getByRole('checkbox', { name: 'Select /sitecore/content' });
      fireEvent.click(box);
      expect(screen.getByRole('button', { name: 'Remove /sitecore/content' })).toBeInTheDocument();
      fireEvent.click(box);
      expect(screen.queryByRole('button', { name: 'Remove /sitecore/content' })).not.toBeInTheDocument();
    });
  });

  describe('Pre-flight check', () => {
    const PAGE = '/sitecore/content/Acme/Page';
    const ACME = '/sitecore/content/Acme';
    const GQL = 'xmc.authoring.graphql';

    it('checks the target on Review and shows what it holds for each item', async () => {
      setup({ find: EVERYWHERE });
      await toContent();
      addPath();
      click('Review transfer');
      expect(screen.getByRole('status')).toHaveTextContent('Checking Acme · QA…');
      expect(await screen.findByText('Pre-flight check: everything is in place on Acme · QA.')).toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: 'On Acme · QA' })).toBeInTheDocument();
      expect(screen.getByRole('row', { name: /Home/ })).toHaveTextContent('Exists');
    });

    it('Add missing parents puts the parent in the list, and the transfer sends it first', async () => {
      const { calls } = setup({ find: (ctx, path) => (ctx === 'ctx-qa' && (path === ACME || path === PAGE) ? undefined : { id: path }) });
      await toContent();
      addPath(PAGE);
      click('Review transfer');
      const note = await screen.findByRole('note', { name: 'Missing parents on Acme · QA' });
      expect(within(note).getByText(ACME)).toBeInTheDocument();
      expect(screen.getByRole('row', { name: /Page/ })).toHaveTextContent('Parent missing');
      fireEvent.click(within(note).getByRole('button', { name: 'Add missing parents' }));
      expect(await screen.findByText('Pre-flight check: everything is in place on Acme · QA.')).toBeInTheDocument();
      const [, parent, page] = screen.getAllByRole('row');
      expect(parent).toHaveTextContent(`Acme${ACME}New`);
      expect(page).toHaveTextContent(`Page${PAGE}New`);
      confirmNonProd();
      click('Start transfer');
      await screen.findByText('Transfer complete');
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual([
        { itemPath: ACME, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
        newTree(PAGE),
      ]);
    });

    it('Remove from the list drops the items the source lacks', async () => {
      setup({ find: (ctx, path) => (ctx === 'ctx-dev' && path === HOME ? undefined : { id: path }) });
      await toReview();
      const note = await screen.findByRole('note', { name: 'Not found on Acme · Development' });
      fireEvent.click(within(note).getByRole('button', { name: 'Remove from the list' }));
      expect(screen.queryByRole('row', { name: /Home/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeDisabled();
    });

    it('a failed check says so and does not block Start', async () => {
      setup({ find: () => ({ status: 500 }) });
      await toReview();
      expect(await screen.findByRole('note', { name: "Couldn't run the pre-flight check on Acme · QA: HTTP 500. You can still start." })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeEnabled();
    });

    it('Add missing items puts what the item uses into the list, and the transfer sends it', async () => {
      const HERO = '/sitecore/media library/Acme/Hero';
      const HERO_ID = '11111111-2222-3333-4444-555555555555';
      const { calls } = setup({
        related: { 'ctx-dev': [{ id: 'h', path: HOME, fields: { Image: `<image mediaid="{${HERO_ID}}" />` } }, { id: HERO_ID, path: HERO, name: 'Hero' }], 'ctx-qa': [] },
      });
      await toReview();
      const note = screen.getByRole('note', { name: `Used by your items but not on ${QA.name}` });
      expect(within(note).getByRole('listitem')).toHaveTextContent(`Hero ${HERO} · used by Home`);
      fireEvent.click(within(note).getByRole('button', { name: 'Add 1 missing item' }));
      await checked();
      expect(screen.queryByRole('note', { name: `Used by your items but not on ${QA.name}` })).not.toBeInTheDocument();
      click('Start transfer');
      await screen.findByText('Transfer complete');
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual([
        newTree(HOME),
        { itemPath: HERO, scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' },
      ]);
    });

    it('export runs no check', async () => {
      const { calls } = setup({ mode: 'export' });
      await toReview('Review export');
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(calls.filter((c) => c.key === GQL && isPreflight(c.params))).toHaveLength(0);
    });
  });

  describe('Backup', () => {
    const box = () => screen.getByRole('checkbox', { name: 'Back up Acme · QA first' });

    it('is offered, ticked, when the transfer overwrites items on the target', async () => {
      setup({ find: EVERYWHERE });
      await toReview();
      expect(box()).toBeChecked();
      expect(box()).toHaveAccessibleDescription(
        'Saves what this transfer overwrites on Acme · QA as a package, so you can restore it with Install a package. Large trees take longer.',
      );
    });

    it('says so when nothing on the target would be overwritten', async () => {
      setup();
      await toReview();
      expect(screen.getByText('Nothing on Acme · QA to back up.')).toBeInTheDocument();
      expect(screen.queryByRole('checkbox', { name: /Back up/ })).not.toBeInTheDocument();
    });

    it('backs up the target first, downloads it, and offers it again with how to restore it', async () => {
      const names = downloads();
      const { calls } = setup({ find: EVERYWHERE });
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(creates(calls)).toEqual(['ctx-qa', 'ctx-dev']);
      expect(ofKey(calls, 'createContentTransfer')[0].params.body.configuration.dataTrees).toEqual([
        { itemPath: HOME, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' },
      ]);
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^backup-Acme · QA-\d{4}-\d{2}-\d{2}-\d{4}\.zip$/);
      expect(screen.getByText('A backup of Acme · QA from before this transfer was downloaded. Install it into Acme · QA to undo the transfer.')).toBeInTheDocument();
      click('Download backup');
      expect(names).toEqual([names[0], names[0]]);
    });

    it('unticked, transfers without a backup', async () => {
      const { calls } = setup({ find: EVERYWHERE });
      await toReview();
      fireEvent.click(box());
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(creates(calls)).toEqual(['ctx-dev']);
      expect(screen.queryByRole('button', { name: 'Download backup' })).not.toBeInTheDocument();
    });

    it('keeps Cancel up to the import step, which the backup step moves along by one', async () => {
      let release!: () => void;
      setup({ find: EVERYWHERE, overrides: { completeChunkSetTransfer: (p) => new Promise<FakeReply>((r) => (release = () => r({ data: { ContentTransferFileName: `f-${p.path.chunksetId}.raif` } }))) } });
      await toReview();
      click('Start transfer');
      await waitFor(() => expect(release).toBeTypeOf('function'));
      // Assembling on the target: nothing imported yet.
      expect(screen.getByRole('button', { name: 'Cancel transfer' })).toBeInTheDocument();
      release();
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
    });

    it('a failed transfer offers the backup to put the target back', async () => {
      downloads();
      setup({ find: EVERYWHERE, overrides: { consumeFile: () => ({ status: 500 }) } });
      await toReview();
      click('Start transfer');
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer failed' })).toBeInTheDocument();
      expect(screen.getByText('A backup of Acme · QA from before this transfer was downloaded. Install it into Acme · QA to put it back as it was.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download backup' })).toBeInTheDocument();
      // The import had started, so QA may have changed: it can be restored.
      expect(screen.getByRole('button', { name: 'Restore Acme · QA' })).toBeInTheDocument();
    });

    it('a transfer that failed before the import offers no Restore: QA was not written', async () => {
      downloads();
      setup({ find: EVERYWHERE, overrides: { saveChunk: () => ({ status: 500 }) } });
      await toReview();
      click('Start transfer');
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer failed' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download backup' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Restore Acme · QA' })).not.toBeInTheDocument();
    });

    // Runs a backed-up transfer to the end and confirms the restore.
    async function restore(options: Parameters<typeof setup>[0] = {}) {
      downloads();
      const view = setup({ find: EVERYWHERE, ...options });
      await toReview();
      click('Start transfer');
      await screen.findByText('Transfer complete');
      click('Restore Acme · QA');
      click('Restore now');
      return view;
    }

    it('Restore installs the backup back into the target', async () => {
      const { calls } = await restore();
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(screen.getByText('Acme · QA is back as it was before the transfer.')).toBeInTheDocument();
      // The transfer saved its two chunks on QA, then the restore uploaded the backup's two.
      const saves = ofKey(calls, 'saveChunk');
      expect(saves.map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-qa', 'ctx-qa', 'ctx-qa', 'ctx-qa']);
      expect(await Promise.all(saves.slice(2).map((c) => c.params.body.text()))).toEqual(['c0', 'c1']);
      expect(saves[2].params.path.transferId).not.toBe(saves[0].params.path.transferId);
      expect(ofKey(calls, 'consumeFile').map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-qa', 'ctx-qa']);
      expect(screen.getByRole('button', { name: 'Download backup' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Restore Acme · QA' })).not.toBeInTheDocument();
    });

    it('a failed restore offers Try again, which restores again', async () => {
      let consumes = 0;
      await restore({ overrides: { consumeFile: () => (consumes++ === 1 ? { status: 500 } : {}) } });
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore failed' })).toBeInTheDocument();
      click('Try again');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(consumes).toBe(3);
    });

    it('Start another transfer after a restore starts over at Route', async () => {
      await restore();
      await screen.findByRole('heading', { level: 1, name: 'Restore complete' });
      click('Start another transfer');
      expect(screen.getByRole('heading', { level: 1, name: 'Where is the content going?' })).toBeInTheDocument();
    });
  });

  describe('Several targets', () => {
    const pickProd = () => fireEvent.click(radio('To', PROD));

    it('picks more than one target: names them all, drops the swap and keeps them out of From', () => {
      setup();
      pickProd();
      expect(radio('To', QA)).toBeChecked();
      expect(radio('To', PROD)).toBeChecked();
      expect(within(stepBar()).getByText('Acme · Development → Acme · QA and Acme Production · master')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Swap source and target' })).not.toBeInTheDocument();
      expect(radio('From', PROD)).toBeDisabled();
      expect(within(group('From')).getAllByText('Already a target')).toHaveLength(2);
      // Unpicking every target leaves no route.
      fireEvent.click(radio('To', QA));
      pickProd();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    });

    it('compares with each target on its own tab', async () => {
      setup();
      pickProd();
      await toContent();
      const tabs = within(screen.getByRole('radiogroup', { name: 'Pick items by' })).getAllByRole('radio').map((r) => r.textContent);
      expect(tabs).toEqual(['Browse', 'Compare with Acme · QA', 'Compare with Acme Production']);
      fireEvent.click(screen.getByRole('radio', { name: 'Compare with Acme Production' }));
      expect(screen.getByRole('heading', { name: 'Compare Acme · Development with Acme Production' })).toBeInTheDocument();
    });

    it('backs up and transfers to each target in turn, confirming production, and restores each on its own', async () => {
      const names = downloads();
      const { calls } = setup({ find: EVERYWHERE });
      pickProd();
      await toReview();
      expect(screen.getByRole('columnheader', { name: 'On Acme Production' })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Back up Acme · QA and Acme Production first' })).toBeChecked();
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeDisabled();
      confirmWrite(PROD);
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(creates(calls)).toEqual(['ctx-qa', 'ctx-prod', 'ctx-dev']);
      expect(ctxs(calls, 'consumeFile')).toEqual(['ctx-qa', 'ctx-prod']);
      expect(names).toHaveLength(2);
      expect(screen.getByText('Content from Acme · Development is now in Acme · QA and Acme Production.')).toBeInTheDocument();

      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(ctxs(calls, 'consumeFile')).toEqual(['ctx-qa', 'ctx-prod', 'ctx-qa']);
      // Production can still be restored from here; QA, just restored, can't again.
      expect(screen.queryByRole('button', { name: 'Restore Acme · QA' })).not.toBeInTheDocument();
      click('Restore Acme Production');
      expect(screen.getByRole('button', { name: 'Restore now' })).toBeDisabled();
    });

    it('a failure on a later target says which got the content', async () => {
      downloads();
      setup({ find: EVERYWHERE, overrides: { consumeFile: (p) => (p.query.sitecoreContextId === 'ctx-prod' ? { status: 500 } : {}) } });
      pickProd();
      await toReview();
      confirmWrite(PROD);
      click('Start transfer');
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer failed' })).toBeInTheDocument();
      expect(screen.getByText('Acme · QA got the content before the transfer stopped, so Try again leaves it out.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restore Acme · QA' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download Acme Production backup' })).toBeInTheDocument();
      // Try again goes back to Review for the rest only: QA already has the content (and its original backup).
      click('Try again');
      expect(screen.getByRole('heading', { level: 1, name: 'Ready to transfer' })).toBeInTheDocument();
      expect(within(screen.getByRole('region', { name: 'Route' })).queryByText('Acme · QA')).not.toBeInTheDocument();
      expect(screen.getByRole('columnheader', { name: 'On Acme Production' })).toBeInTheDocument();
    });

    it('writes to production last, whatever the pick order', () => {
      setup();
      fireEvent.click(radio('To', QA));
      pickProd();
      fireEvent.click(radio('To', QA));
      expect(within(stepBar()).getByText('Acme · Development → Acme · QA and Acme Production · master')).toBeInTheDocument();
    });

    it('a failed restore can be tried again after restoring another target', async () => {
      downloads();
      let consumes = 0;
      setup({ find: EVERYWHERE, overrides: { consumeFile: () => (++consumes === 3 ? { status: 500 } : {}) } });
      pickProd();
      await toReview();
      confirmWrite(PROD);
      click('Start transfer');
      await screen.findByText('Transfer complete');
      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore failed' })).toBeInTheDocument();
      click('Restore Acme Production');
      confirmWrite(PROD);
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restore Acme · QA' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Restore Acme Production' })).not.toBeInTheDocument();
    });
  });

  describe('Publish', () => {
    const publishes = (calls: { key: string; params: any }[]) =>
      calls.filter((c) => c.key === 'xmc.authoring.graphql' && c.params.body.query.startsWith('mutation') && !isHistory(c.params));
    const box = () => screen.getByRole('checkbox', { name: 'Publish to Experience Edge when done' });

    it('is offered, unticked: publishing makes the content live', async () => {
      setup();
      await toReview();
      expect(box()).not.toBeChecked();
      expect(box()).toHaveAccessibleDescription(
        'Publishes the transferred items on Acme · QA once the import finishes, in every language Acme · QA has. Only changed items are sent.',
      );
    });

    it('ticked, publishes on the target as the last step', async () => {
      const { calls } = setup();
      await toReview();
      fireEvent.click(box());
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      const [publish] = publishes(calls);
      expect(publishes(calls)).toHaveLength(1);
      expect(publish.params.query.sitecoreContextId).toBe('ctx-qa');
      expect(publish.params.body.query).toContain(`rootItemPaths: ["${HOME}"]`);
      // The activity log (collapsed on Complete) ends the publish step before the run.
      expect(screen.getByText('Published to Experience Edge.')).toBeInTheDocument();
    });

    it('unticked, publishes nothing', async () => {
      const { calls } = setup();
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(publishes(calls)).toHaveLength(0);
    });

    it('a restore after a published transfer publishes what it puts back', async () => {
      Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:b'), revokeObjectURL: vi.fn() });
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const { calls } = setup({ find: EVERYWHERE });
      await toReview();
      fireEvent.click(box());
      click('Start transfer');
      await screen.findByText('Transfer complete');
      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(publishes(calls)).toHaveLength(2);
      expect(publishes(calls)[1].params.body.query).toContain(`rootItemPaths: ["${HOME}"]`);
    });
  });

  describe('Review → Run', () => {
    it('starts one run on two quick clicks and sends what was reviewed', async () => {
      const { calls } = setup();
      await toReview();
      const start = screen.getByRole('button', { name: 'Start transfer' });
      // Both clicks land before React re-renders, so both reach the handler.
      act(() => {
        start.click();
        start.click();
      });
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      const create = ofKey(calls, 'createContentTransfer');
      expect(create).toHaveLength(1);
      expect(create[0].params.query.sitecoreContextId).toBe('ctx-dev');
      expect(create[0].params.body.configuration.dataTrees).toEqual([newTree(HOME)]);
      expect(ofKey(calls, 'saveChunk').map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-qa', 'ctx-qa']);
      expect(ofKey(calls, 'consumeFile')[0].params.query).toMatchObject({ databaseName: 'master', sitecoreContextId: 'ctx-qa' });
    });

    it('locks the step bar and hides header Cancel while running', async () => {
      const run = hold();
      setup({ overrides: run.overrides });
      await toReview();
      click('Start transfer');
      await screen.findByText('Create job on Acme · Development');
      expect(within(stepBar()).queryAllByRole('button')).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      expect(screen.getByText('Create job on Acme · Development')).toBeInTheDocument();
      expect(screen.getByText('Copy chunks to Acme · QA')).toBeInTheDocument();
      expect(screen.getByText('Import into master')).toBeInTheDocument();
      run.release();
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
    });

    it('shows the stats on completion, focuses the heading, and Start another transfer keeps the route', async () => {
      setup();
      await toReview();
      click('Start transfer');
      const heading = await screen.findByRole('heading', { level: 1, name: 'Transfer complete' });
      await waitFor(() => expect(heading).toHaveFocus());
      expect(screen.getByText('Items').parentElement).toHaveTextContent('Items3');
      expect(screen.getByText('Chunks').parentElement).toHaveTextContent('Chunks2');
      expect(screen.getByText('Took')).toBeInTheDocument();
      // Locked after the result too: only RunView's buttons lead on.
      expect(within(stepBar()).queryAllByRole('button')).toHaveLength(0);
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Content Transfer' })).toBeEnabled();

      click('Start another transfer');
      expect(screen.getByRole('heading', { level: 1, name: 'Where is the content going?' })).toBeInTheDocument();
      expect(radio('From', DEV)).toBeChecked();
      expect(radio('To', QA)).toBeChecked();
      await toContent();
      expect(screen.getByText('Pick items from the tree or paste a path.')).toBeInTheDocument();
    });

    it('keeps the run footer outside main so it stays a page landmark', async () => {
      const run = hold();
      setup({ overrides: run.overrides });
      await toReview();
      click('Start transfer');
      await screen.findByRole('button', { name: 'Cancel transfer' });
      const footer = screen.getByRole('contentinfo');
      expect(footer.closest('main')).toBeNull();
      expect(within(footer).getByRole('button', { name: 'Cancel transfer' })).toBeInTheDocument();
      expect(screen.getByRole('main')).toContainElement(screen.getByRole('heading', { level: 1, name: 'Copying content to Acme · QA' }));
      run.release();
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
    });

    it('omits the Items stat when the package does not report a count', async () => {
      setup({
        overrides: { getContentTransferStatus: () => ({ data: { State: 'Completed', ChunkSetsMetadata: [{ ChunkSetId: 'cs1', ChunkCount: 2 }] } }) },
      });
      await toReview();
      click('Start transfer');
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer complete' })).toBeInTheDocument();
      expect(screen.queryByText('Items')).not.toBeInTheDocument();
      expect(screen.getByText('Chunks').parentElement).toHaveTextContent('Chunks2');
    });

    it('offers Cancel until the import starts', async () => {
      let release!: () => void;
      const run = hold();
      setup({ overrides: { ...run.overrides, consumeFile: () => new Promise<FakeReply>((r) => (release = () => r({}))) } });
      await toReview();
      click('Start transfer');
      expect(await screen.findByRole('button', { name: 'Cancel transfer' })).toBeInTheDocument();
      run.release();
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel transfer' })).not.toBeInTheDocument());
      expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
      release();
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
    });

    it('keeps Cancel hidden once the import has failed, while cleanup is still running', async () => {
      let release!: () => void;
      let cleanups = 0;
      setup({
        overrides: {
          consumeFile: () => ({ status: 500 }),
          // Cleanup runs on the source, then the target: hold the first, let the second through.
          deleteContentTransfer: () => (cleanups++ === 0 ? new Promise<FakeReply>((r) => (release = () => r({}))) : {}),
        },
      });
      await toReview();
      click('Start transfer');
      // The failure is logged, and the import step marked failed, just before cleanup starts.
      await screen.findByText('HTTP 500');
      await waitFor(() => expect(release).toBeTypeOf('function'));
      expect(screen.queryByRole('button', { name: 'Cancel transfer' })).not.toBeInTheDocument();
      expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
      release();
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer failed' })).toBeInTheDocument();
    });

    it('the header home button is disabled while running and does not abort', async () => {
      let release!: () => void;
      let chunks = 0;
      const { calls, onHome } = setup({
        overrides: {
          getChunk: () =>
            chunks++ === 0 ? new Promise<FakeReply>((r) => (release = () => r({ data: new Blob(['c']) }))) : { data: new Blob(['c']) },
        },
      });
      await toReview();
      click('Start transfer');
      await waitFor(() => expect(release).toBeTypeOf('function'));
      const home = screen.getByRole('button', { name: 'Content Transfer' });
      expect(home).toBeDisabled();
      fireEvent.click(home);
      expect(onHome).not.toHaveBeenCalled();
      expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(0);
      // Later chunks resolve at once; the run carries on to the end.
      release();
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(ofKey(calls, 'saveChunk').length).toBeGreaterThan(0);
    });

    it('unmount aborts the run', async () => {
      // Chunks are read several at a time: hold every read, then let them all finish after the unmount.
      const releases: (() => void)[] = [];
      const { calls, unmount } = setup({
        overrides: { getChunk: () => new Promise<FakeReply>((r) => void releases.push(() => r({ data: new Blob(['c']) }))) },
      });
      await toReview();
      click('Start transfer');
      await waitFor(() => expect(releases).toHaveLength(2));
      unmount();
      for (const release of releases) release();
      await waitFor(() => expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(2));
      expect(ofKey(calls, 'saveChunk')).toHaveLength(0);
    });
  });

  it('a production target needs the checkbox before Start, every time Review opens', async () => {
    setup({ envs: [DEV, PROD] });
    await toReview();
    const start = () => screen.getByRole('button', { name: 'Start transfer' });
    expect(start()).toBeDisabled();
    confirmWrite(PROD);
    expect(start()).toBeEnabled();
    click('Back');
    click('Review transfer');
    expect(start()).toBeDisabled();
  });

  it('a failed run shows Transfer failed and Try again returns to Review', async () => {
    setup({ overrides: { getContentTransferStatus: () => ({ data: { State: 'Failed' } }) } });
    await toReview();
    click('Start transfer');
    const heading = await screen.findByRole('heading', { level: 1, name: 'Transfer failed' });
    await waitFor(() => expect(heading).toHaveFocus());
    // Durations of the finished and the failed step.
    expect(within(screen.getByRole('list', { name: 'Steps' })).getAllByText('0 s')).toHaveLength(2);
    click('Try again');
    expect(screen.getByRole('heading', { level: 1, name: 'Ready to transfer' })).toHaveFocus();
  });

  describe('History', () => {
    it('records the transfer on the target once it ends, with who ran it, without holding up the result', async () => {
      const { history } = setup();
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      await waitFor(() => expect(entriesIn(history, 'ctx-qa')).toHaveLength(1));
      const [entry] = entriesIn(history, 'ctx-qa');
      expect(entry).toEqual({
        ...entry,
        kind: 'transfer',
        by: 'Jane Doe',
        source: DEV.name,
        target: QA.name,
        items: [newTree(HOME)],
        result: 'success',
        itemCount: 3,
      });
      expect(new Date(entry.at).getTime()).toBeLessThanOrEqual(Date.now());
      expect(entriesIn(history, 'ctx-dev')).toEqual([]);
    });

    it('records a run that stopped on a later target on each target that got as far as the import', async () => {
      downloads();
      const { history } = setup({ find: EVERYWHERE, overrides: { consumeFile: (p) => (p.query.sitecoreContextId === 'ctx-prod' ? { status: 500 } : {}) } });
      fireEvent.click(radio('To', PROD));
      await toReview();
      confirmWrite(PROD);
      click('Start transfer');
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer failed' })).toBeInTheDocument();
      await waitFor(() => expect(entriesIn(history, 'ctx-prod')).toHaveLength(1));
      expect(entriesIn(history, 'ctx-qa').map((e) => e.result)).toEqual(['success']);
      expect(entriesIn(history, 'ctx-prod').map((e) => e.result)).toEqual(['fail']);
    });

    it('does not record a restore', async () => {
      downloads();
      const { history, calls } = setup({ find: EVERYWHERE });
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      await waitFor(() => expect(entriesIn(history, 'ctx-qa')).toHaveLength(1));
      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(calls.filter((c) => c.key === 'host.user')).toHaveLength(1);
      expect(entriesIn(history, 'ctx-qa')).toHaveLength(1);
    });

    it('records nothing for a transfer that failed before the import', async () => {
      downloads();
      const { history, calls } = setup({ find: EVERYWHERE, overrides: { getContentTransferStatus: () => ({ data: { State: 'Failed' } }) } });
      await toReview();
      click('Start transfer');
      expect(await screen.findByRole('heading', { level: 1, name: 'Transfer failed' })).toBeInTheDocument();
      expect(calls.filter((c) => c.key === 'host.user')).toEqual([]);
      expect(entriesIn(history, 'ctx-qa')).toEqual([]);
    });

    it('logs a warning when the run cannot be recorded, and the transfer still completes', async () => {
      const { history } = setup();
      // QA has no /sitecore/system/Modules.
      history['ctx-qa'] = {};
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(await screen.findByText("Couldn't record this run in Acme · QA's history: /sitecore/system/Modules wasn't found.")).toBeInTheDocument();
    });
  });

  describe('Safety', () => {
    // A row that deletes nothing, so only a production target asks for its name.
    const ROW: DataTree = { itemPath: HOME, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' };

    it('drops a target blocked in its settings that comes in from Run again, a saved transfer or the URL', async () => {
      setup({ settings: { 'ctx-prod': '{"role":"prod","blockAsTarget":true}' }, initial: { step: 1, sourceId: 'dev', targetIds: ['prod'], trees: [ROW] } });
      expect(await screen.findByRole('heading', { level: 1, name: 'Where is the content going?' })).toBeInTheDocument();
      await waitFor(() => expect(radio('To', PROD)).toBeDisabled());
      expect(radio('To', PROD)).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    });

    it("reads the targets' settings again at Start, and stops when one has just been marked as production", async () => {
      const { calls, history } = setup({ initial: { step: 1, sourceId: 'dev', targetIds: ['qa'], trees: [ROW] } });
      await screen.findByText('content');
      click('Review transfer');
      await checked();
      history['ctx-qa'][SETTINGS_PATH] = { id: 'qa-settings', name: 'Settings', value: '{"role":"prod"}' };
      click('Start transfer');
      expect(
        await screen.findByText('It has just been marked as production, so nothing was sent to Acme · QA. Type its name to confirm, then start again.'),
      ).toBeInTheDocument();
      expect(calls.filter((c) => c.key.startsWith(CT))).toEqual([]);
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeDisabled();
      confirmWrite(QA);
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
    });

    it("doesn't start when the typed name is taken back while Start's checks are reading", async () => {
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const reply = preflightReply(EVERYWHERE);
      const { calls } = setup({
        find: (p: any) => (p.body.query.startsWith('query Drift') ? gate.then(() => reply(p)) : reply(p)),
        initial: { step: 1, sourceId: 'dev', targetIds: ['prod'], trees: [ROW] },
      });
      await screen.findByText('content');
      click('Review transfer');
      await checked();
      confirmWrite(PROD);
      click('Start transfer');
      fireEvent.change(screen.getByRole('textbox', { name: `Type ${PROD.name} to confirm` }), { target: { value: '' } });
      await act(async () => release());
      await waitFor(() => expect(screen.getByRole('button', { name: 'Start transfer' })).toBeDisabled());
      expect(calls.filter((c) => c.key.startsWith(CT))).toEqual([]);
      expect(screen.queryByRole('heading', { level: 1, name: /^Transfer/ })).not.toBeInTheDocument();
    });

    it("says when a target's settings can't be read, asks for its name until they are, and Retry reads them again", async () => {
      const settings: Record<string, string> = { 'ctx-qa': 'fail' };
      setup({ settings, initial: { step: 1, sourceId: 'dev', targetIds: ['qa'], trees: [ROW] } });
      expect(await screen.findByText(/Couldn't read the settings of Acme · QA/)).toBeInTheDocument();
      await screen.findByText('content');
      click('Review transfer');
      await checked();
      expect(screen.getByText("Acme · QA's settings couldn't be read, so it's treated as production.")).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeDisabled();
      delete settings['ctx-qa'];
      click('Retry');
      await waitFor(() => expect(screen.queryByText(/Couldn't read the settings/)).not.toBeInTheDocument());
      expect(screen.queryByRole('textbox', { name: 'Type Acme · QA to confirm' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeEnabled();
    });

    it("keeps the source's unsent list when a list is opened, until that list is edited", async () => {
      const kept = [newTree('/sitecore/content/Kept')];
      localStorage.setItem('content-transfer:draft:dev', JSON.stringify(kept));
      setup({ initial: { step: 1, sourceId: 'dev', targetIds: ['qa'], trees: [ROW] } });
      await screen.findByText('content');
      expect(JSON.parse(localStorage.getItem('content-transfer:draft:dev')!)).toEqual(kept);
      addPath('/sitecore/content/Acme/News');
      expect(JSON.parse(localStorage.getItem('content-transfer:draft:dev')!)).toEqual([ROW, newTree('/sitecore/content/Acme/News')]);
      localStorage.clear();
    });

    it('opens with Back up on and Publish off, whatever the opened transfer had', async () => {
      setup({ find: EVERYWHERE, initial: { step: 1, sourceId: 'dev', targetIds: ['qa'], trees: [ROW], backup: false, publish: true } as FlowStart });
      await screen.findByText('content');
      click('Review transfer');
      await checked();
      expect(screen.getByRole('checkbox', { name: 'Back up Acme · QA first' })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: /^Publish to Experience Edge/ })).not.toBeChecked();
    });

    it("follows each environment's own settings: a configured role over the name, and a target it blocks", async () => {
      setup({ settings: { 'ctx-qa': '{"role":"prod"}', 'ctx-prod': '{"role":"prod","blockAsTarget":true}' } });
      await waitFor(() => expect(radio('To', PROD)).toBeDisabled());
      expect(within(group('To')).getByText("Blocked as a target in this environment's settings")).toBeInTheDocument();
      await toContent();
      addPath();
      click('Review transfer');
      await checked();
      expect(screen.getByText('Acme · QA is marked as production.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeDisabled();
      confirmWrite(QA);
      expect(screen.getByRole('button', { name: 'Start transfer' })).toBeEnabled();
    });

    it('saves a role to the environment from its card, after confirming', async () => {
      const { calls } = setup();
      // Off until QA's settings have been read.
      expect(within(group('To')).getByRole('button', { name: 'Settings for Acme · QA' })).toBeDisabled();
      await waitFor(() => expect(within(group('To')).getByRole('button', { name: 'Settings for Acme · QA' })).toBeEnabled());
      fireEvent.click(within(group('To')).getByRole('button', { name: 'Settings for Acme · QA' }));
      click('Mark as production');
      click('Save to Acme · QA');
      await waitFor(() => expect(within(group('To')).getAllByText('Prod')).toHaveLength(2));
      const saved = calls.filter((c) => c.key === 'xmc.authoring.graphql' && /^mutation (CreateHistoryItem|UpdateSettingsItem)/.test(c.params.body.query));
      expect(saved.map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-qa', 'ctx-qa']);
    });

    it('blocks Start when a picked item changed on the target since Review, until the checks run again', async () => {
      let rev = 'r1';
      const { calls } = setup({ find: (ctx, path) => ({ id: path, rev: ctx === 'ctx-qa' ? rev : undefined }) });
      await toReview();
      rev = 'r2';
      click('Start transfer');
      const note = await screen.findByRole('note', { name: 'Changed on Acme · QA since you reviewed' });
      expect(note).toHaveTextContent(`${HOME} · edited`);
      expect(calls.filter((c) => c.key.startsWith(CT))).toEqual([]);
      fireEvent.click(within(note).getByRole('button', { name: 'Re-run checks' }));
      await waitFor(() => expect(screen.queryByRole('note', { name: /^Changed on/ })).not.toBeInTheDocument());
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(creates(calls)).toContain('ctx-dev');
    });
  });

  describe('Report', () => {
    // The downloaded files' contents, in order.
    const saved = () => Promise.all(vi.mocked(URL.createObjectURL).mock.calls.map(([b]) => (b as Blob).text()));

    it('Download report on Review saves the route, the list and the pre-flight check as HTML', async () => {
      const names = downloads();
      setup();
      await toReview();
      click('Download report');
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^transfer-report-\d{4}-\d{2}-\d{2}-\d{4}\.html$/);
      const [html] = await saved();
      expect(html).toContain('<h1>Transfer report</h1>');
      expect(html).toContain(`${DEV.name} → ${QA.name}`);
      expect(html).toContain(HOME);
      expect(html).toContain('Pre-flight check on Acme · QA');
      expect(html).not.toContain('Activity log');
    });

    it('Download report on the run screen adds the run, and keeps the check Review had', async () => {
      downloads();
      setup();
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      click('Download report');
      const [html] = await saved();
      expect(html).toContain('Pre-flight check on Acme · QA');
      expect(html).toContain('>New<');
      expect(html).toContain('Activity log');
      expect(html).toContain('Transfer complete.');
      expect(html).toContain('Verify');
    });

    it('is offered on an export too', async () => {
      downloads();
      setup({ mode: 'export' });
      await toReview('Review export');
      click('Download report');
      const [html] = await saved();
      expect(html).toContain('<h1>Export report</h1>');
      expect(html).not.toContain('Pre-flight');
    });

    it('is not offered while restoring', async () => {
      downloads();
      setup({ find: EVERYWHERE });
      await toReview();
      click('Start transfer');
      expect(await screen.findByText('Transfer complete')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download report' })).toBeInTheDocument();
      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Download report' })).not.toBeInTheDocument();
    });
  });

  describe('One language', () => {
    const ZH = { name: 'zh-CN', englishName: 'Chinese (Simplified, PRC)' };
    // Development has Chinese; QA and Production have it too unless a test says otherwise.
    const EN = { name: 'en', englishName: 'English' };
    const LANGS = { 'ctx-dev': [EN, ZH], 'ctx-qa': [EN, ZH], 'ctx-prod': [EN, ZH] };
    const API = { itemLanguageArg: true, itemVersionField: true, addVersion: null, updateInputs: ['itemId', 'language', 'version', 'fields'], itemFieldFields: ['name', 'value'] };
    const HOME_ROW = { itemId: 'home-id', path: HOME };
    // What the next run does on each target, by context ID: the item IDs that fail there.
    let failing: Record<string, string[]>;

    beforeEach(() => {
      failing = {};
      vi.mocked(lib.probeLanguageApi).mockReset().mockResolvedValue(API);
      vi.mocked(lib.missingSupport).mockReset().mockReturnValue([]);
      vi.mocked(lib.sourceItems).mockReset().mockResolvedValue({ items: [{ ...HOME_ROW, hasVersion: true }], truncated: false });
      vi.mocked(lib.planTarget).mockReset().mockResolvedValue([{ ...HOME_ROW, action: 'update' }]);
      vi.mocked(lib.languageSteps)
        .mockReset()
        .mockImplementation((source, targets, code, _publish, backups) => ({
          labels: [...backups.map((b) => `Back up ${b.name}`), `Read ${code} from ${source.name}`, ...targets.map((t) => `Write ${code} to ${t.name}`)],
          writeAt: targets.map((_, k) => backups.length + 1 + k),
        }));
      // Backs up, reads, then writes each target: the items in `failing` fail there, the rest are updated.
      vi.mocked(lib.runLanguageCopy)
        .mockReset()
        .mockImplementation(async (_client, opts, cb) => {
          let i = 0;
          const step = (status: 'done' | 'fail') => (cb.onStepChange(i, 'running'), cb.onStepChange(i++, status));
          for (const t of opts.targets.filter((t) => t.backup?.length)) {
            // A package Restore can read back.
            const items = t.backup!.map((b) => ({ path: b.itemPath, id: HOME_ROW.itemId, scope: b.scope, mergeStrategy: b.mergeStrategy }));
            cb.onBackup?.(await buildPackage([{ chunkSet: 0, index: 0, isMedia: false, data: new Blob(['backup']) }], items), t.env);
            step('done');
          }
          step('done');
          const results = opts.targets.map(({ env, only }) => {
            const ids = only ?? [HOME_ROW.itemId];
            const failed = ids.filter((id) => failing[env.contextId]?.includes(id)).map((itemId) => ({ itemId, path: HOME, error: 'HTTP 500' }));
            step(failed.length ? 'fail' : 'done');
            return { target: env, added: [], updated: ids.filter((id) => !failed.some((f) => f.itemId === id)), skipped: [], failed };
          });
          return { ok: results.every((r) => !r.failed.length), results };
        });
    });

    const languageSelect = () => screen.getByRole('combobox', { name: 'Language' });
    async function pickChinese() {
      fireEvent.click(screen.getByRole('radio', { name: /^One language/ }));
      await waitFor(() => expect(languageSelect()).toBeEnabled());
      fireEvent.change(languageSelect(), { target: { value: 'zh-CN' } });
    }
    async function toCopyReview(languages: typeof LANGS = LANGS) {
      const view = setup({ languages });
      await pickChinese();
      await toContent();
      addPath();
      click('Review transfer');
      await checked();
      return view;
    }
    const start = () => screen.getByRole('button', { name: 'Start copy' });

    it('offers Everything, picked, or One language with the source\'s languages; Continue waits for a pick', async () => {
      setup({ languages: LANGS });
      expect(screen.getByRole('radio', { name: /^Everything/ })).toBeChecked();
      expect(screen.queryByRole('combobox', { name: 'Language' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('radio', { name: /^One language/ }));
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
      await waitFor(() => expect(languageSelect()).toBeEnabled());
      expect(within(languageSelect()).getAllByRole('option').map((o) => o.textContent)).toEqual(['Pick a language', 'English (en)', 'Chinese (zh-CN)']);
      fireEvent.change(languageSelect(), { target: { value: 'zh-CN' } });
      expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
      expect(within(stepBar()).getByText('Acme · Development → Acme · QA · master · Chinese (zh-CN) only')).toBeInTheDocument();
    });

    it('changing the source resets the language', async () => {
      setup({ languages: LANGS });
      await pickChinese();
      fireEvent.click(radio('From', PROD));
      expect(languageSelect()).toHaveValue('');
      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    });

    it("says when the source's languages can't be listed", async () => {
      const view = setup();
      view.unmount();
      const { client } = fakeClient({ ...handlers(), 'xmc.sites.listLanguages': () => ({ status: 500, error: { title: 'Boom' } }) });
      render(<Flow client={client} mode="transfer" envs={[DEV, QA]} onHome={vi.fn()} />);
      fireEvent.click(screen.getByRole('radio', { name: /^One language/ }));
      expect(await screen.findByText("Couldn't list the languages of Acme · Development: HTTP 500: Boom")).toBeInTheDocument();
    });

    it('is not offered on an export', () => {
      setup({ mode: 'export' });
      expect(screen.queryByRole('group', { name: 'What to copy' })).not.toBeInTheDocument();
    });

    it('hides the "If it exists" choice on Content', async () => {
      setup({ languages: LANGS });
      await pickChinese();
      await toContent();
      addPath();
      expect(screen.queryByText('If it exists')).not.toBeInTheDocument();
    });

    it('plans the copy on Review and enables Start once every check is in', async () => {
      await toCopyReview();
      expect(screen.getByRole('heading', { level: 1, name: 'Ready to copy Chinese (zh-CN)' })).toBeInTheDocument();
      expect(await screen.findByText('0 versions to add · 1 to update · 0 skipped')).toBeInTheDocument();
      await waitFor(() => expect(start()).toBeEnabled());
      expect(lib.sourceItems).toHaveBeenCalledWith(expect.anything(), read(DEV), [newTree(HOME)], 'zh-CN', expect.any(AbortSignal));
      expect(vi.mocked(lib.probeLanguageApi).mock.calls.map(([, env]) => env.id)).toEqual(['dev', 'qa']);
    });

    it('keeps Start off while the target lacks the language, and offers to add it', async () => {
      await toCopyReview({ ...LANGS, 'ctx-qa': [EN] });
      expect(await screen.findByRole('button', { name: 'Add it to Acme · QA' })).toBeEnabled();
      expect(screen.getByText("Acme · QA doesn't have Chinese (zh-CN), so nothing can be copied in it. Add it first: Start stays off until then.")).toBeInTheDocument();
      await screen.findByText('0 versions to add · 1 to update · 0 skipped');
      expect(start()).toBeDisabled();
    });

    it("keeps Start off while an environment's authoring API can't do the copy, and names the gap", async () => {
      vi.mocked(lib.missingSupport).mockImplementation(() => ['add a version in a language']);
      await toCopyReview();
      expect(await screen.findByRole('note', { name: /^Acme · QA's authoring API can't add a version in a language/ })).toBeInTheDocument();
      await screen.findByText('0 versions to add · 1 to update · 0 skipped');
      expect(start()).toBeDisabled();
    });

    it('copies with the steps the engine names, backs up what it writes, and records the language in history', async () => {
      const names = downloads();
      const { history } = await toCopyReview();
      await waitFor(() => expect(start()).toBeEnabled());
      fireEvent.click(start());
      expect(await screen.findByRole('heading', { level: 1, name: 'Language copied' })).toBeInTheDocument();
      const backup = [{ itemPath: HOME, scope: 'SingleItem', mergeStrategy: 'OverrideExistingItem' }];
      expect(lib.languageSteps).toHaveBeenCalledWith(read(DEV), [read(QA)], 'Chinese (zh-CN)', false, [read(QA)]);
      expect(lib.runLanguageCopy).toHaveBeenCalledWith(
        expect.anything(),
        { source: read(DEV), targets: [{ env: read(QA), backup }], trees: [newTree(HOME)], language: 'zh-CN', languageLabel: 'Chinese (zh-CN)', publish: false },
        expect.objectContaining({ onBackup: expect.any(Function) }),
        expect.any(AbortSignal),
      );
      expect(screen.getByText('Copied Chinese (zh-CN) to Acme · QA: 0 added, 1 updated, 0 skipped.')).toBeInTheDocument();
      expect(names[0]).toMatch(/^backup-Acme · QA-/);
      await waitFor(() => expect(entriesIn(history, 'ctx-qa')).toHaveLength(1));
      expect(entriesIn(history, 'ctx-qa')[0]).toMatchObject({ kind: 'language', language: 'zh-CN', target: QA.name, result: 'success' });
    });

    it('Try again copies only the failed items, on the targets they failed on, without a new backup', async () => {
      downloads();
      failing = { 'ctx-prod': [HOME_ROW.itemId] };
      setup({ languages: LANGS });
      fireEvent.click(radio('To', PROD));
      await pickChinese();
      await toContent();
      addPath();
      click('Review transfer');
      await checked();
      confirmWrite(PROD);
      await waitFor(() => expect(start()).toBeEnabled());
      fireEvent.click(start());
      expect(await screen.findByRole('heading', { level: 1, name: 'Copy failed' })).toBeInTheDocument();
      expect(screen.getByText('Try again copies only the item that failed.')).toBeInTheDocument();
      failing = {};
      click('Try again');
      expect(await screen.findByRole('heading', { level: 1, name: 'Language copied' })).toBeInTheDocument();
      expect(vi.mocked(lib.runLanguageCopy).mock.calls[1][1].targets).toEqual([{ env: read(PROD), only: [HOME_ROW.itemId] }]);
      expect(lib.languageSteps).toHaveBeenLastCalledWith(read(DEV), [read(PROD)], 'Chinese (zh-CN)', false, []);
      // Both backups from the first run can still be restored: both targets were written.
      expect(screen.getByRole('button', { name: 'Restore Acme · QA' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restore Acme Production' })).toBeInTheDocument();
    });

    it("keeps Start off when it can't check that the target has the language", async () => {
      const view = setup();
      view.unmount();
      const { client } = fakeClient({
        ...handlers(),
        'xmc.sites.listLanguages': (p: any) => (p.query.sitecoreContextId === 'ctx-qa' ? { status: 500, error: { title: 'Boom' } } : { data: [EN, ZH] }),
      });
      render(<Flow client={client} mode="transfer" envs={[DEV, QA]} onHome={vi.fn()} />);
      await pickChinese();
      await toContent();
      addPath();
      click('Review transfer');
      await checked();
      expect(await screen.findByRole('note', { name: "Couldn't check that Acme · QA has Chinese (zh-CN)." })).toHaveTextContent('HTTP 500: Boom. Start stays off until it can.');
      await screen.findByText('0 versions to add · 1 to update · 0 skipped');
      expect(start()).toBeDisabled();
    });

    it('after Try again, the result and the report cover every target of the first run', async () => {
      downloads();
      const saved = () => Promise.all(vi.mocked(URL.createObjectURL).mock.calls.map(([b]) => (b as Blob).text()));
      failing = { 'ctx-prod': [HOME_ROW.itemId] };
      setup({ languages: LANGS });
      fireEvent.click(radio('To', PROD));
      await pickChinese();
      await toContent();
      addPath();
      click('Review transfer');
      await checked();
      confirmWrite(PROD);
      await waitFor(() => expect(start()).toBeEnabled());
      fireEvent.click(start());
      await screen.findByRole('heading', { level: 1, name: 'Copy failed' });
      failing = {};
      click('Try again');
      await screen.findByRole('heading', { level: 1, name: 'Language copied' });
      expect(within(screen.getByRole('list', { name: 'Outcome' })).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
        'Copied Chinese (zh-CN) to Acme · QA: 0 added, 1 updated, 0 skipped.',
        'Copied Chinese (zh-CN) to Acme Production: 0 added, 1 updated, 0 skipped.',
      ]);
      expect(screen.getByText('Chinese (zh-CN) from Acme · Development is now in Acme · QA and Acme Production.')).toBeInTheDocument();
      click('Download report');
      const report = (await saved()).at(-1)!;
      expect(report).toContain('Chinese (zh-CN) on Acme · QA');
      expect(report).toContain('Chinese (zh-CN) on Acme Production');
      expect(report.match(/<strong>Outcome:<\/strong> 0 added, 1 updated, 0 skipped</g)).toHaveLength(2);
    });

    it('a restore after a published language copy publishes only that language', async () => {
      downloads();
      const { calls } = await toCopyReview();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Publish Chinese (zh-CN) to Experience Edge when done' }));
      await waitFor(() => expect(start()).toBeEnabled());
      fireEvent.click(start());
      await screen.findByRole('heading', { level: 1, name: 'Language copied' });
      click('Restore Acme · QA');
      click('Restore now');
      expect(await screen.findByRole('heading', { level: 1, name: 'Restore complete' })).toBeInTheDocument();
      const publishes = (calls as any[]).filter((c) => c.params?.body?.query?.includes('publishItem'));
      expect(publishes).toHaveLength(1);
      expect(publishes[0].params.body.query).toContain('languages: ["zh-CN"]');
    });

    it('Restore warns that it puts back every language', async () => {
      downloads();
      await toCopyReview();
      await waitFor(() => expect(start()).toBeEnabled());
      fireEvent.click(start());
      await screen.findByRole('heading', { level: 1, name: 'Language copied' });
      click('Restore Acme · QA');
      expect(screen.getByText('This puts back every language of these items as it was before the copy, so any later edits to them, in any language, are lost.')).toBeInTheDocument();
    });

    it('Download report names the language and the plan, and after the run each outcome', async () => {
      downloads();
      const saved = () => Promise.all(vi.mocked(URL.createObjectURL).mock.calls.map(([b]) => (b as Blob).text()));
      await toCopyReview();
      await waitFor(() => expect(start()).toBeEnabled());
      click('Download report');
      const [review] = await saved();
      expect(review).toContain('<title>Language copy report: Acme · Development → Acme · QA</title>');
      expect(review).toContain('Chinese (zh-CN) on Acme · QA');
      expect(review).toContain('Update its version');
      fireEvent.click(start());
      await screen.findByRole('heading', { level: 1, name: 'Language copied' });
      click('Download report');
      expect((await saved()).at(-1)).toContain('<strong>Outcome:</strong> 0 added, 1 updated, 0 skipped');
    });
  });

  it('export success downloads once and Download package downloads again', async () => {
    const create = vi.fn(() => 'blob:pkg');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const { calls } = setup({ mode: 'export' });
    await toReview('Review export');
    click('Create package');
    expect(await screen.findByText('Package ready')).toBeInTheDocument();
    expect(create).toHaveBeenCalledTimes(1);
    // An earlier test's download can still revoke its own URL (a second after its click) while this one runs.
    expect(revoke).not.toHaveBeenCalledWith('blob:pkg');
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:pkg'), { timeout: 1500 });
    expect(names[0]).toMatch(/^contentTransfer-Acme · Development-\d{4}-\d{2}-\d{2}\.zip$/);
    expect(ofKey(calls, 'saveChunk')).toHaveLength(0);

    click('Download package');
    expect(create).toHaveBeenCalledTimes(2);
    expect(names[1]).toBe(names[0]);
  });
});
