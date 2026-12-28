/* eslint-disable @typescript-eslint/no-explicit-any */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InstallFlow } from '@/components/transfer/InstallFlow';
import type { Env } from '@/lib/sdk';
import { TIMING } from '@/lib/transfer';
import { fakeClient, type FakeReply } from '@/test/fakeClient';
import { entriesIn, historyReply, historyStore, type HistoryStore } from '@/test/fakeHistory';
import { isSettings, settingsReply } from '@/test/fakeSettings';
import { SETTINGS_PATH } from '@/lib/settings';

const DEV: Env = { id: 'dev', name: 'Acme · Development', contextId: 'ctx-dev', tenantName: 'acme-dev' };
const QA: Env = { id: 'qa', name: 'Acme · QA', contextId: 'ctx-qa', tenantName: 'acme-qa' };
const PROD: Env = { id: 'prod', name: 'Acme Production', contextId: 'ctx-prod' };
const CT = 'xmc.contentTransfer.';
const NAME = 'p.zip';

type Handler = (params: any) => FakeReply | Promise<FakeReply>;

// Modelled on happyHandlers in src/lib/transfer.test.ts (only the calls an import makes), plus the run history.
function handlers(overrides: Record<string, Handler> = {}, history: HistoryStore = historyStore()): Record<string, Handler> {
  return {
    'host.user': () => ({ data: { id: 'u1', name: 'Jane Doe', email: 'jane@acme.com' } }),
    'xmc.authoring.graphql': historyReply(history),
    [CT + 'saveChunk']: () => ({}),
    [CT + 'completeChunkSetTransfer']: (p) => ({ data: { ContentTransferFileName: 'f-' + p.path.chunksetId + '.raif' } }),
    [CT + 'consumeFile']: () => ({}),
    [CT + 'getBlobState']: () => ({ data: { status: 'OK' } }),
    [CT + 'deleteContentTransfer']: () => ({}),
    ...Object.fromEntries(Object.entries(overrides).map(([k, h]) => [CT + k, h])),
  };
}

/** `settings`: each environment's settings JSON, by context ID, or 'fail' when they can't be read. */
function setup({
  envs = [DEV, QA, PROD],
  overrides = {},
  settings = {},
  initial,
}: { envs?: Env[]; overrides?: Record<string, Handler>; settings?: Record<string, string>; initial?: { file: File; targetId: string } } = {}) {
  const history = historyStore('ctx-dev', 'ctx-qa', 'ctx-prod');
  for (const [ctx, value] of Object.entries(settings)) history[ctx][SETTINGS_PATH] = { id: `${ctx}-settings`, name: 'Settings', value };
  const base = handlers(overrides, history);
  const gql = base['xmc.authoring.graphql'];
  const { client, calls } = fakeClient({
    ...base,
    'xmc.authoring.graphql': (p) =>
      isSettings(p) ? (settings[p.query.sitecoreContextId] === 'fail' ? { status: 500 } : settingsReply(history[p.query.sitecoreContextId])(p)) : gql(p),
  });
  const onHome = vi.fn();
  const view = render(<InstallFlow client={client} envs={envs} onHome={onHome} initial={initial} />);
  return { client, calls, onHome, history, ...view };
}

const META = [
  { ItemPath: '/sitecore/content/A', ItemId: 'id-a', Scope: 'ItemAndDescendants', MergeStrategy: 'OverrideExistingItem' },
  { ItemPath: '/sitecore/media library/B', ItemId: 'id-b', Scope: 'SingleItem', MergeStrategy: 'LatestWin' },
];

// A legacy zip (no chunk map) uploads as one chunk; `chunked` adds a map with two (4 + 6 bytes of raif).
async function zipFile(name: string, chunked = false) {
  const zip = new JSZip().file('package.raif', 'raif-bytes').file('package-metadata.json', JSON.stringify(META));
  if (chunked) {
    zip.file(
      'package-chunks.json',
      JSON.stringify([
        { chunkSet: 0, index: 0, isMedia: false, offset: 0, length: 4 },
        { chunkSet: 0, index: 1, isMedia: true, offset: 4, length: 6 },
      ]),
    );
  }
  return new File([await zip.generateAsync({ type: 'uint8array' })], name);
}

async function load(name = NAME, chunked = false) {
  fireEvent.change(screen.getByLabelText('Package file'), { target: { files: [await zipFile(name, chunked)] } });
  await screen.findByText(name);
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const install = () => screen.getByRole('button', { name: 'Install package' });
const target = (env: Env) => within(screen.getByRole('group', { name: 'Install into' })).getByRole('radio', { name: new RegExp(env.name) });
const pick = (env: Env) => fireEvent.click(target(env));
const prodBox = () => screen.getByRole('textbox', { name: 'Type Acme Production to confirm' });
const confirmProd = () => fireEvent.change(prodBox(), { target: { value: PROD.name } });
const ofKey = (calls: { key: string }[], k: string) => calls.filter((c) => c.key === CT + k) as any[];
// A promise handler that stays pending until `release()`; `ready()` waits until the engine reached it.
function hold() {
  let release!: () => void;
  return { handler: () => new Promise<FakeReply>((r) => (release = () => r({}))), release: () => release(), ready: () => waitFor(() => expect(release).toBeTypeOf('function')) };
}

describe('InstallFlow', () => {
  let pollMs: number;
  beforeEach(() => {
    pollMs = TIMING.pollMs;
    TIMING.pollMs = 0;
  });
  afterEach(() => {
    TIMING.pollMs = pollMs;
  });

  it('shows the screen with no target chosen, even with one environment', () => {
    setup({ envs: [QA] });
    expect(screen.getByRole('heading', { level: 1, name: 'Install a package' })).toBeInTheDocument();
    expect(within(screen.getByRole('banner')).getByText('Install a package')).toBeInTheDocument();
    expect(screen.getByText('Drop a .zip or .raif here, or browse')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Install into' })).queryByRole('radio', { checked: true })).not.toBeInTheDocument();
    // The database is not a choice: imports always write to master.
    expect(screen.queryByRole('radiogroup', { name: /database/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'web' })).not.toBeInTheDocument();
    expect(install()).toBeDisabled();
  });

  it('Install package needs a package and a target', async () => {
    setup();
    expect(screen.getByRole('contentinfo')).toHaveTextContent('No package');
    pick(QA);
    expect(install()).toBeDisabled();
    await load();
    expect(install()).toBeEnabled();
    expect(screen.getByRole('contentinfo')).toHaveTextContent(/2 items.*Acme · QA.*· master/);

    // An unusable file replaces the package, so there is nothing to install.
    fireEvent.change(screen.getByLabelText('Package file'), { target: { files: [new File(['x'], 'q.txt')] } });
    await screen.findByRole('alert');
    expect(install()).toBeDisabled();
  });

  it('Install package is disabled while a replacement package is being read', async () => {
    setup();
    await load();
    pick(QA);
    expect(install()).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Package file'), { target: { files: [await zipFile('r.zip')] } });
    expect(install()).toBeDisabled();
    await screen.findByText('r.zip');
    expect(install()).toBeEnabled();
  });

  it('opens with an initial file and target (Restore from backup), and a production target still needs its name', async () => {
    setup({ envs: [DEV, PROD], initial: { file: await zipFile('backup.zip'), targetId: PROD.id } });
    await screen.findByText('backup.zip');
    expect(target(PROD)).toBeChecked();
    expect(install()).toBeDisabled();
    confirmProd();
    expect(install()).toBeEnabled();
  });

  it('the header Cancel and Back go home', () => {
    const { onHome } = setup();
    click('Cancel');
    click('Back');
    expect(onHome).toHaveBeenCalledTimes(2);
  });

  it('a production target needs its name typed, and changing the target clears it', async () => {
    setup({ envs: [DEV, PROD] });
    await load();
    pick(DEV);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(install()).toBeEnabled();
    pick(PROD);
    expect(screen.getByText('Acme Production looks like a production environment.')).toBeInTheDocument();
    expect(install()).toBeDisabled();
    confirmProd();
    expect(install()).toBeEnabled();
    pick(DEV);
    pick(PROD);
    expect(prodBox()).toHaveValue('');
    expect(install()).toBeDisabled();
  });

  it("a package row that replaces everything below asks for the target's name", async () => {
    setup({ envs: [DEV, QA] });
    const zip = new JSZip().file('package.raif', 'r').file('package-metadata.json', JSON.stringify([{ ...META[0], MergeStrategy: 'OverrideExistingTree' }]));
    fireEvent.change(screen.getByLabelText('Package file'), { target: { files: [new File([await zip.generateAsync({ type: 'uint8array' })], NAME)] } });
    await screen.findByText(NAME);
    pick(QA);
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Type Acme · QA to confirm' })).toBeInTheDocument());
    expect(install()).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · QA to confirm' }), { target: { value: QA.name } });
    expect(install()).toBeEnabled();
  });

  it('follows the settings: a blocked target cannot be picked, and one whose settings cannot be read needs its name typed', async () => {
    setup({ settings: { 'ctx-dev': '{"role":"dev","blockAsTarget":true}', 'ctx-qa': 'fail' } });
    await waitFor(() => expect(target(DEV)).toBeDisabled());
    expect(await screen.findByText(/Couldn't read the settings of Acme · QA/)).toBeInTheDocument();
    await load();
    pick(QA);
    expect(screen.getByText("Acme · QA's settings couldn't be read, so it's treated as production.")).toBeInTheDocument();
    expect(install()).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · QA to confirm' }), { target: { value: QA.name } });
    expect(install()).toBeEnabled();
  });

  it('installs into the chosen target on master, then shows Package installed', async () => {
    const { calls } = setup();
    await load(NAME, true);
    pick(QA);
    click('Install package');

    // The screen steps aside for the run view.
    expect(screen.getByRole('heading', { level: 1, name: 'Installing package into Acme · QA' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: "What's inside" })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install package' })).not.toBeInTheDocument();
    const steps = within(screen.getByRole('list', { name: 'Steps' }));
    for (const label of ['Upload package', 'Assemble package on Acme · QA', 'Import into master', 'Verify']) {
      expect(steps.getByText(label)).toBeInTheDocument();
    }

    const heading = await screen.findByRole('heading', { level: 1, name: 'Package installed' });
    await waitFor(() => expect(heading).toHaveFocus());
    // Every call, and no other environment, went to the chosen target (asking the host who is signed in goes to none).
    expect(calls.length).toBeGreaterThan(0);
    // (Each environment's settings are read on arrival: those reads aside.)
    for (const c of calls.filter((c) => c.key !== 'host.user' && !c.params?.body?.query?.startsWith('query Settings'))) expect(c.params.query.sitecoreContextId).toBe('ctx-qa');
    const saves = ofKey(calls, 'saveChunk');
    expect(saves.map((c) => c.params.query.isMedia)).toEqual([false, true]);
    expect(ofKey(calls, 'consumeFile')[0].params.query).toMatchObject({ databaseName: 'master', sitecoreContextId: 'ctx-qa' });
    // The target keeps importing from the package after verify, so the transfer is not deleted there.
    expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(0);
    expect(screen.getByText('Items').parentElement).toHaveTextContent('Items2');
    expect(screen.getByText('Chunks').parentElement).toHaveTextContent('Chunks2');
    expect(screen.getByText('Took')).toBeInTheDocument();
  });

  it("records the install in the target's history, with the package's items", async () => {
    const { history } = setup();
    await load();
    pick(QA);
    click('Install package');
    await screen.findByText('Package installed');
    await waitFor(() => expect(entriesIn(history, 'ctx-qa')).toHaveLength(1));
    const [entry] = entriesIn(history, 'ctx-qa');
    expect(entry).toEqual({
      ...entry,
      kind: 'install',
      by: 'Jane Doe',
      target: QA.name,
      items: META.map((m) => ({ itemPath: m.ItemPath, scope: m.Scope, mergeStrategy: m.MergeStrategy })),
      result: 'success',
      itemCount: 2,
    });
    expect(entry).not.toHaveProperty('source');
  });

  it('records a failed import as failed, and one that failed before importing not at all', async () => {
    const failed = setup({ overrides: { consumeFile: () => ({ status: 500 }) } });
    await load();
    pick(QA);
    click('Install package');
    await screen.findByRole('heading', { level: 1, name: 'Install failed' });
    await waitFor(() => expect(entriesIn(failed.history, 'ctx-qa')).toHaveLength(1));
    expect(entriesIn(failed.history, 'ctx-qa')[0].result).toBe('fail');
    failed.unmount();

    const early = setup({ overrides: { saveChunk: () => ({ status: 500 }) } });
    await load();
    pick(QA);
    click('Install package');
    await screen.findByRole('heading', { level: 1, name: 'Install failed' });
    expect(early.calls.filter((c) => c.key === 'host.user')).toEqual([]);
  });

  it('leaves out the Items stat for a package without an item list', async () => {
    setup();
    fireEvent.change(screen.getByLabelText('Package file'), { target: { files: [new File(['raif'], 'bare.raif')] } });
    await screen.findByText('No metadata in this package.');
    expect(screen.getByRole('contentinfo')).toHaveTextContent('No item list');
    pick(QA);
    click('Install package');
    await screen.findByText('Package installed');
    expect(screen.queryByText('Items')).not.toBeInTheDocument();
    expect(screen.getByText('Chunks').parentElement).toHaveTextContent('Chunks1');
  });

  it('works with a single environment', async () => {
    const { calls } = setup({ envs: [QA] });
    await load();
    expect(install()).toBeDisabled();
    pick(QA);
    click('Install package');
    expect(await screen.findByText('Package installed')).toBeInTheDocument();
    expect(ofKey(calls, 'saveChunk').map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-qa']);
  });

  it('starts one run on two quick clicks', async () => {
    const { calls } = setup();
    await load();
    pick(QA);
    const start = install();
    // Both clicks land before React re-renders, so both reach the handler.
    act(() => {
      start.click();
      start.click();
    });
    expect(await screen.findByText('Package installed')).toBeInTheDocument();
    expect(ofKey(calls, 'saveChunk')).toHaveLength(1);
    expect(ofKey(calls, 'consumeFile')).toHaveLength(1);
  });

  it('leaves the header no way out while running, and home works again after', async () => {
    const saving = hold();
    const { calls, onHome } = setup({ overrides: { saveChunk: saving.handler } });
    await load();
    pick(QA);
    click('Install package');
    await saving.ready();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    const home = screen.getByRole('button', { name: 'Content Transfer' });
    expect(home).toBeDisabled();
    fireEvent.click(home);
    expect(onHome).not.toHaveBeenCalled();
    expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(0);

    saving.release();
    expect(await screen.findByText('Package installed')).toBeInTheDocument();
    // Still no header Cancel once the run is over; home is enabled.
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Content Transfer' }));
    expect(onHome).toHaveBeenCalledTimes(1);
  });

  it('offers Cancel only until the import starts', async () => {
    const importing = hold();
    setup({ overrides: { consumeFile: importing.handler } });
    await load();
    pick(QA);
    click('Install package');
    expect(screen.getByRole('button', { name: 'Cancel install' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel install' })).not.toBeInTheDocument());
    expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
    importing.release();
    expect(await screen.findByText('Package installed')).toBeInTheDocument();
  });

  it('keeps Cancel hidden once the import has failed, while cleanup is still running', async () => {
    const cleanup = hold();
    setup({ overrides: { consumeFile: () => ({ status: 500 }), deleteContentTransfer: cleanup.handler } });
    await load();
    pick(QA);
    click('Install package');
    // The failure is logged, and the import step marked failed, just before cleanup starts.
    await screen.findByText('HTTP 500');
    await cleanup.ready();
    expect(screen.queryByRole('button', { name: 'Cancel install' })).not.toBeInTheDocument();
    expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
    cleanup.release();
    expect(await screen.findByRole('heading', { level: 1, name: 'Install failed' })).toBeInTheDocument();
  });

  it('Cancel stops the upload, cleans up and ends as a failed run', async () => {
    const saving = hold();
    const { calls } = setup({ overrides: { saveChunk: saving.handler } });
    await load();
    pick(QA);
    click('Install package');
    await saving.ready();
    click('Cancel install');
    saving.release();
    expect(await screen.findByRole('heading', { level: 1, name: 'Install failed' })).toBeInTheDocument();
    expect(screen.getByText('Cancelled.')).toBeInTheDocument();
    expect(ofKey(calls, 'completeChunkSetTransfer')).toHaveLength(0);
    expect(ofKey(calls, 'deleteContentTransfer').map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-qa']);
  });

  it('unmount aborts the run', async () => {
    const saving = hold();
    const { calls, unmount } = setup({ overrides: { saveChunk: saving.handler } });
    await load();
    pick(QA);
    click('Install package');
    await saving.ready();
    unmount();
    saving.release();
    await waitFor(() => expect(ofKey(calls, 'deleteContentTransfer')).toHaveLength(1));
    expect(ofKey(calls, 'completeChunkSetTransfer')).toHaveLength(0);
  });

  it('Install another package starts over with an empty screen', async () => {
    setup({ envs: [DEV, PROD] });
    await load();
    pick(PROD);
    confirmProd();
    click('Install package');
    await screen.findByText('Package installed');

    click('Install another package');
    expect(screen.getByRole('heading', { level: 1, name: 'Install a package' })).toBeInTheDocument();
    expect(screen.queryByText(NAME)).not.toBeInTheDocument();
    expect(screen.getByText('Drop a .zip or .raif here, or browse')).toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Install into' })).queryByRole('radio', { checked: true })).not.toBeInTheDocument();
    expect(install()).toBeDisabled();

    await load();
    pick(PROD);
    expect(prodBox()).toHaveValue('');
    expect(install()).toBeDisabled();
  });

  it('Try again after a failure keeps the package and target, but asks for the name again', async () => {
    const { calls } = setup({ envs: [DEV, PROD], overrides: { saveChunk: () => ({ status: 500 }) } });
    await load();
    pick(PROD);
    confirmProd();
    click('Install package');
    const heading = await screen.findByRole('heading', { level: 1, name: 'Install failed' });
    await waitFor(() => expect(heading).toHaveFocus());

    click('Try again');
    expect(screen.getByRole('heading', { level: 1, name: 'Install a package' })).toBeInTheDocument();
    expect(screen.getByText(NAME)).toBeInTheDocument();
    expect(screen.getByText('/sitecore/content/A')).toBeInTheDocument();
    expect(target(PROD)).toBeChecked();
    expect(prodBox()).toHaveValue('');
    expect(install()).toBeDisabled();

    // The kept package installs again once confirmed.
    confirmProd();
    click('Install package');
    await screen.findByRole('heading', { level: 1, name: 'Install failed' });
    expect(ofKey(calls, 'saveChunk')).toHaveLength(2);
    expect(ofKey(calls, 'saveChunk').map((c) => c.params.query.sitecoreContextId)).toEqual(['ctx-prod', 'ctx-prod']);
  });
});
