/* eslint-disable @typescript-eslint/no-explicit-any */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '@/components/transfer/App';
import { fakeClient, type FakeReply } from '@/test/fakeClient';
import { addEntry } from '@/lib/history';
import { saveTransfer, type SavedTransfer } from '@/lib/saved';
import { saveDraft } from '@/lib/urlState';
import { historyReply, historyStore, isHistory, type HistoryStore } from '@/test/fakeHistory';
import { waitFor } from '@testing-library/react';

const ONE_ENV = 'Grant this app access to another environment in Cloud Portal to transfer between environments.';
const MISSING = 'Missing an environment? Grant this app access to it in Cloud Portal, then reopen the app.';

type Handler = (params: any) => FakeReply | Promise<FakeReply>;

const ENTRIES = [
  { tenantId: 'dev', tenantDisplayName: 'Acme · Development', tenantName: 'acme-dev' },
  { tenantId: 'qa', tenantDisplayName: 'Acme · QA', tenantName: 'acme-qa' },
  { tenantId: 'prod', tenantDisplayName: 'Acme · Production', tenantName: 'acme-prod' },
];
const context = (n: number) => ({
  data: { resourceAccess: ENTRIES.slice(0, n).map((e) => ({ ...e, resourceId: 'r', context: { preview: `ctx-${e.tenantId}` } })) },
});

function setup(ctx: Handler = () => context(3)) {
  const { client } = fakeClient({ 'application.context': ctx });
  return render(<App client={client} />);
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const start = () => screen.findByRole('heading', { name: 'What would you like to do?' });

describe('App', () => {
  it('lists the environments with badges and the connected chip', async () => {
    setup();
    expect(await screen.findByText('3 environments connected')).toBeInTheDocument();
    const list = within(screen.getByRole('list', { name: 'Environments' }));
    expect(list.getAllByRole('listitem')).toHaveLength(3);
    expect(list.getByText('Acme · Development')).toBeInTheDocument();
    expect(list.getByText('acme-dev')).toBeInTheDocument();
    expect(list.getByText('Dev')).toBeInTheDocument();
    expect(list.getByText('QA')).toBeInTheDocument();
    expect(list.getByText('Prod')).toBeInTheDocument();
    expect(screen.getByText(MISSING)).toBeInTheDocument();
    expect(screen.queryByText(ONE_ENV)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a transfer' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Content Transfer' })).toBeDisabled();
  });

  it('links to version 1, which links back here', async () => {
    setup();
    await start();
    // Outside Next's router there is no pathname, so the full-screen app is the way back.
    expect(screen.getByRole('link', { name: 'Open version 1 (classic)' })).toHaveAttribute('href', '/v1?back=%2Ffullscreen-extension');
  });

  it('shows skeletons and disables the actions while loading, including with no client yet', () => {
    render(<App client={null} />);
    expect(screen.getByRole('heading', { name: 'What would you like to do?' })).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Loading environments' })).toBeInTheDocument();
    for (const name of ['Start a transfer', 'Sync environments', 'Create a package', 'Install a package', 'View history']) expect(screen.getByRole('button', { name })).toBeDisabled();
    expect(screen.queryByText(/environments? connected/)).not.toBeInTheDocument();
    expect(screen.queryByText(ONE_ENV)).not.toBeInTheDocument();
  });

  it('opens Route for a transfer, and Cancel returns Home', async () => {
    setup();
    await start();
    click('Start a transfer');
    expect(await screen.findByRole('heading', { name: 'Where is the content going?' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What would you like to do?' })).not.toBeInTheDocument();
    click('Cancel');
    expect(await start()).toBeInTheDocument();
    expect(screen.getByText('3 environments connected')).toBeInTheDocument();
  });

  it('Sync environments opens a transfer that takes one target', async () => {
    setup();
    await start();
    expect(screen.getByText("Compare two environments and send only what's newer or missing.")).toBeInTheDocument();
    click('Sync environments');
    expect(await screen.findByRole('heading', { name: 'Which environments should match?' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: 'To' })).getByRole('checkbox', { name: /Production/ }));
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('drops the flow when going Home: the next open starts fresh', async () => {
    setup();
    await start();
    click('Start a transfer');
    const from = () => within(screen.getByRole('group', { name: 'From' }));
    fireEvent.click(await from().findByRole('radio', { name: /Production/ }));
    expect(from().getByRole('radio', { name: /Production/ })).toBeChecked();
    click('Cancel');
    await start();
    click('Start a transfer');
    expect(await from().findByRole('radio', { name: /Development/ })).toBeChecked();
    expect(from().getByRole('radio', { name: /Production/ })).not.toBeChecked();
  });

  it('opens export Route with only From', async () => {
    setup();
    await start();
    click('Create a package');
    expect(await screen.findByRole('heading', { name: 'Where is the content coming from?' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'From' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'To' })).not.toBeInTheDocument();
  });

  it('opens Install', async () => {
    setup();
    await start();
    click('Install a package');
    expect(await screen.findByRole('group', { name: 'Install into' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'What would you like to do?' })).not.toBeInTheDocument();
    click('Cancel');
    expect(await start()).toBeInTheDocument();
  });

  it('opens Transfer history on the first environment, and Back returns Home', async () => {
    const { client } = fakeClient({ 'application.context': () => context(3), 'xmc.authoring.graphql': historyReply(historyStore('ctx-dev')) });
    render(<App client={client} />);
    await start();
    click('View history');
    expect(await screen.findByRole('heading', { name: 'Transfer history' })).toBeInTheDocument();
    expect(await screen.findByText('No runs recorded in Acme · Development yet.')).toBeInTheDocument();
    click('Back');
    expect(await start()).toBeInTheDocument();
  });

  it('blocks the transfer with one environment but still offers export and install', async () => {
    setup(() => context(1));
    expect(await screen.findByText(ONE_ENV)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a transfer' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create a package' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Install a package' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'View history' })).toBeEnabled();
    expect(screen.getByText('1 environment connected')).toBeInTheDocument();
    expect(screen.getByText(MISSING)).toBeInTheDocument();
    click('Create a package');
    expect(await screen.findByRole('group', { name: 'From' })).toBeInTheDocument();
  });

  it('with no environments shows the access note, no chip, and disables every action', async () => {
    setup(() => context(0));
    expect(await screen.findByText(MISSING)).toBeInTheDocument();
    expect(screen.getByText(ONE_ENV)).toBeInTheDocument();
    expect(screen.queryByText(/environments? connected/)).not.toBeInTheDocument();
    for (const name of ['Start a transfer', 'Sync environments', 'Create a package', 'Install a package', 'View history']) expect(screen.getByRole('button', { name })).toBeDisabled();
  });

  it('shows a Retry alert when the context fails, and Retry reloads', async () => {
    let calls = 0;
    setup(() => {
      if (calls++ === 0) throw new Error('no context');
      return context(3);
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('no context');
    expect(screen.queryByText(/environments? connected/)).not.toBeInTheDocument();
    for (const name of ['Start a transfer', 'Sync environments', 'Create a package', 'Install a package', 'View history']) expect(screen.getByRole('button', { name })).toBeDisabled();
    click('Retry');
    expect(await screen.findByText('3 environments connected')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a transfer' })).toBeEnabled();
  });

  describe('workflow', () => {
    const DEV = { id: 'dev', name: 'Acme · Development', contextId: 'ctx-dev' };
    const QA = { id: 'qa', name: 'Acme · QA', contextId: 'ctx-qa' };
    const HOME = { itemPath: '/sitecore/content/Home', scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' } as const;
    const content = () => screen.findByRole('heading', { name: 'What should be copied?' });
    const queued = () => screen.getByRole('heading', { name: /^Selected/ });

    // History and saved-transfer queries from the store; any other query (the content tree) finds nothing.
    function boot(store: HistoryStore, urlState?: Handler) {
      const gql = (p: any): FakeReply => (isHistory(p) ? historyReply(store)(p) : { data: { data: { item: null } } });
      const handlers: Record<string, Handler> = { 'application.context': () => context(3), 'xmc.authoring.graphql': gql };
      if (urlState) handlers['application.urlState'] = urlState;
      const { client, calls } = fakeClient(handlers);
      render(<App client={client} />);
      return { calls, seed: fakeClient({ 'xmc.authoring.graphql': gql }).client };
    }
    const saved = (over: Partial<SavedTransfer> = {}): SavedTransfer => ({
      id: 'abc123',
      name: 'Weekly news',
      at: '2026-12-01T10:00:00.000Z',
      sourceId: 'dev',
      sourceName: DEV.name,
      targetIds: ['qa', 'gone'],
      targetNames: [QA.name, 'Gone'],
      trees: [HOME],
      ...over,
    });

    it('lists the transfers saved on an environment when asked, opens one on Content, and deletes one after asking', async () => {
      const store = historyStore('ctx-dev');
      const { seed } = boot(store);
      await saveTransfer(seed, DEV, saved());
      await saveTransfer(seed, DEV, saved({ id: 'def456', name: 'Old one', at: '2026-11-01T10:00:00.000Z' }));
      await start();
      click('Show saved transfers');
      const list = within(await screen.findByRole('list', { name: `Saved on ${DEV.name}` }));
      expect(list.getAllByRole('listitem').map((li) => li.querySelector('span span')!.textContent)).toEqual(['Weekly news', 'Old one']);
      expect(list.getAllByText(/Acme · Development → Acme · QA and Gone · 1 item · saved/)).toHaveLength(2);
      click('Delete Old one');
      expect(screen.getByText('Delete “Old one”?')).toBeInTheDocument();
      click('Keep');
      click('Delete Old one');
      click(/^Delete$/);
      await waitFor(() => expect(screen.queryByText('Old one')).not.toBeInTheDocument());
      click('Open Weekly news');
      await content();
      expect(queued()).toHaveTextContent('Selected 1');
      expect(screen.getByText(HOME.itemPath)).toBeInTheDocument();
      // The target this app no longer reaches is dropped.
      expect(within(screen.getByRole('radiogroup', { name: 'Pick items by' })).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Browse', 'Compare with Acme · QA']);
    });

    it('Save as transfer… on Content saves the route and list on the source', async () => {
      const store = historyStore('ctx-dev');
      boot(store);
      await start();
      click('Start a transfer');
      click(await screen.findByRole('button', { name: 'Continue' }).then((b) => b.textContent!));
      await content();
      fireEvent.change(screen.getByLabelText('Add by path'), { target: { value: HOME.itemPath } });
      click('Add');
      click('Save as transfer…');
      fireEvent.change(screen.getByLabelText('Transfer name'), { target: { value: 'Home only' } });
      click('Save');
      expect(await screen.findByText(/Saved “Home only”/)).toBeInTheDocument();
      const [item] = Object.entries(store['ctx-dev']).filter(([p]) => p.includes('/Content Transfer/Saved/'));
      expect(JSON.parse(item[1].value!)).toMatchObject({ name: 'Home only', sourceId: 'dev', targetIds: ['qa'], trees: [{ itemPath: HOME.itemPath }] });
      expect(JSON.parse(item[1].value!)).not.toHaveProperty('backup');
    });

    it('Run again on a history entry opens the transfer on Content with its list', async () => {
      const store = historyStore('ctx-dev');
      const { seed } = boot(store);
      await addEntry(seed, DEV, { id: 'run111', kind: 'transfer', at: '2026-12-01T10:00:00.000Z', source: QA.name, sourceId: 'qa', target: DEV.name, items: [HOME], result: 'success' });
      await start();
      click('View history');
      click(await screen.findByRole('button', { name: 'Run again' }).then((b) => b.textContent!));
      await content();
      expect(screen.getByText(HOME.itemPath)).toBeInTheDocument();
      expect(screen.getByText(`Tick items in ${QA.name}, or paste a path. Each item can bring everything under it.`)).toBeInTheDocument();
    });

    it('reopens the screen and step in the URL state, ignoring environments it no longer reaches, and saves it as the user moves', async () => {
      const { calls } = boot(historyStore('ctx-dev'), () => ({ data: { state: { screen: 'transfer', step: 1, sourceId: 'qa', targetIds: ['gone', 'prod'] } } }));
      await content();
      expect(screen.getByText(/Tick items in Acme · QA/)).toBeInTheDocument();
      const saves = () => calls.filter((c) => c.kind === 'mutate' && c.key === 'application.urlState').map((c) => c.params.state);
      await waitFor(() => expect(saves().at(-1)).toEqual({ screen: 'transfer', step: 1, sourceId: 'qa', targetIds: ['prod'] }));
      click('Back');
      await waitFor(() => expect(saves().at(-1)).toEqual({ screen: 'transfer', step: 0, sourceId: 'qa', targetIds: ['prod'] }));
      click('Cancel');
      await start();
      await waitFor(() => expect(saves().at(-1)).toBeNull());
    });

    it('reopens Transfer history on the saved environment', async () => {
      boot(historyStore('ctx-dev', 'ctx-qa'), () => ({ data: { state: { screen: 'history', envId: 'qa' } } }));
      expect(await screen.findByText('No runs recorded in Acme · QA yet.')).toBeInTheDocument();
    });

    it('restores the unsent list kept for the source, with a notice; Discard empties it', async () => {
      saveDraft('dev', [HOME]);
      boot(historyStore('ctx-dev'));
      await start();
      click('Start a transfer');
      click(await screen.findByRole('button', { name: 'Continue' }).then((b) => b.textContent!));
      await content();
      expect(screen.getByText('Restored your unsent list (1 item) ·')).toBeInTheDocument();
      expect(queued()).toHaveTextContent('Selected 1');
      click('Discard');
      expect(queued()).toHaveTextContent('Selected 0');
      expect(screen.queryByText(/Restored your unsent list/)).not.toBeInTheDocument();
      expect(localStorage.getItem('content-transfer:draft:dev')).toBeNull();
      fireEvent.change(screen.getByLabelText('Add by path'), { target: { value: '/sitecore/content/About' } });
      click('Add');
      expect(JSON.parse(localStorage.getItem('content-transfer:draft:dev')!)).toEqual([expect.objectContaining({ itemPath: '/sitecore/content/About' })]);
    });

    it('maps Package Designer options for people coming from it', async () => {
      setup();
      await start();
      fireEvent.click(screen.getByText('Coming from Package Designer?'));
      const rows = within(screen.getByRole('table')).getAllByRole('row').map((r) => r.textContent);
      expect(rows).toEqual([
        'Package DesignerThis app',
        'Add ItemThis item',
        'Add with Subitems+ Everything below',
        'OverwriteReplace this item only',
        'Merge (the entire tree)Replace it and everything below',
        "SkipKeep what's there",
      ]);
    });
  });
});
