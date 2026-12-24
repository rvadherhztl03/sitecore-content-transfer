/* eslint-disable @typescript-eslint/no-explicit-any */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HistoryView } from '@/components/transfer/HistoryView';
import { addEntry, type HistoryEntry } from '@/lib/history';
import type { Env } from '@/lib/sdk';
import { fakeClient, type FakeReply } from '@/test/fakeClient';
import { historyReply, historyStore, type HistoryStore } from '@/test/fakeHistory';

const DEV: Env = { id: 'dev', name: 'Acme · Development', contextId: 'ctx-dev', tenantName: 'acme-dev' };
const QA: Env = { id: 'qa', name: 'Acme · QA', contextId: 'ctx-qa', tenantName: 'acme-qa' };
const GQL = 'xmc.authoring.graphql';
const HOME = '/sitecore/content/Home';

const OLDER: HistoryEntry = {
  id: 'older0000',
  kind: 'install',
  at: '2026-11-18T09:05:00.000Z',
  target: QA.name,
  items: [{ itemPath: '/sitecore/media library/Logo', scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' }],
  result: 'fail',
};
const NEWER: HistoryEntry = {
  id: 'newer0000',
  kind: 'transfer',
  at: '2026-11-19T14:32:00.000Z',
  by: 'Jane Doe',
  source: DEV.name,
  target: QA.name,
  items: [
    { itemPath: HOME, scope: 'ItemAndDescendants', mergeStrategy: 'OverrideExistingTree' },
    { itemPath: `${HOME}/News`, scope: 'ItemAndChildren', mergeStrategy: 'OverrideExistingItem' },
  ],
  result: 'success',
  itemCount: 12,
};

async function seeded() {
  const store = historyStore('ctx-dev', 'ctx-qa');
  const { client } = fakeClient({ [GQL]: historyReply(store) });
  await addEntry(client, QA, OLDER);
  await addEntry(client, QA, NEWER);
  return store;
}

function setup(gql: (p: any) => FakeReply | Promise<FakeReply>, props: Partial<React.ComponentProps<typeof HistoryView>> = {}) {
  const { client, calls } = fakeClient({ [GQL]: gql });
  const onHome = vi.fn();
  render(<HistoryView client={client} envs={[QA, DEV]} onHome={onHome} {...props} />);
  return { calls, onHome };
}

const runs = () => screen.findByRole('list', { name: `Runs into ${QA.name}` });

describe('HistoryView', () => {
  it('lists the first environment’s runs newest first: when, who, from → to, how many and the result', async () => {
    setup(historyReply(await seeded()));
    expect(screen.getByRole('radio', { name: /Acme · QA/ })).toBeChecked();
    const rows = within(await runs()).getAllByRole('group');
    expect(rows).toHaveLength(2);
    const [first, second] = rows.map((r) => r.querySelector('summary')!.textContent);
    expect(first).toMatch(/^Acme · Development\s*to\s*Acme · QA/);
    expect(first).toContain(`${new Date(NEWER.at).toLocaleString()} · by Jane Doe · 12 items`);
    expect(first).toContain('Transfer complete');
    // An install has no source and no one it knows ran it.
    expect(second).toMatch(/^Package\s*to\s*Acme · QA/);
    expect(second).toContain(`${new Date(OLDER.at).toLocaleString()} · 1 item`);
    expect(second).not.toContain('by');
    expect(second).toContain('Install failed');
  });

  it('opens a run to its item paths, each with what it includes and what happens if it exists', async () => {
    setup(historyReply(await seeded()));
    const row = within(await runs()).getAllByRole('group')[0];
    expect(row).not.toHaveAttribute('open');
    fireEvent.click(row.querySelector('summary')!);
    expect(row).toHaveAttribute('open');
    expect(within(row).getByText(HOME)).toBeInTheDocument();
    expect(within(row).getByText('Item + everything below · Replace it and everything below')).toBeInTheDocument();
    expect(within(row).getByText('Item + its children · Replace it and its children')).toBeInTheDocument();
  });

  it('names the language of a language copy, and lists its items without an "if it exists" rule', async () => {
    const store = historyStore('ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    await addEntry(client, QA, { ...NEWER, kind: 'language', language: 'zh-CN', result: 'fail', itemCount: undefined });
    setup(historyReply(store));
    const row = within(await runs()).getAllByRole('group')[0];
    const summary = row.querySelector('summary')!.textContent;
    expect(summary).toContain('2 items · zh-CN only');
    expect(summary).toContain('Copy failed');
    fireEvent.click(row.querySelector('summary')!);
    expect(within(row).getByText('Item + everything below')).toBeInTheDocument();
  });

  it('switches to another environment, which has nothing recorded yet', async () => {
    const { calls } = setup(historyReply(await seeded()));
    await runs();
    fireEvent.click(screen.getByRole('radio', { name: /Acme · Development/ }));
    expect(await screen.findByText('No runs recorded in Acme · Development yet.')).toBeInTheDocument();
    expect(calls.at(-1)!.params.query.sitecoreContextId).toBe('ctx-dev');
  });

  it('Refresh loads the list again, picking up a run saved after it loaded', async () => {
    const store = historyStore('ctx-dev', 'ctx-qa');
    const { client } = fakeClient({ [GQL]: historyReply(store) });
    setup(historyReply(store));
    expect(await screen.findByText(`No runs recorded in ${QA.name} yet.`)).toBeInTheDocument();
    await addEntry(client, QA, NEWER);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(within(await runs()).getAllByRole('group')).toHaveLength(1);
    expect(screen.getByText('1 run')).toBeInTheDocument();
  });

  it('shows a load error with Retry, which loads again', async () => {
    const store: HistoryStore = await seeded();
    let fail = true;
    setup((p) => (fail ? { data: { errors: [{ message: 'Access denied' }] } } : historyReply(store)(p)));
    expect(await screen.findByText(`Couldn't load the history of ${QA.name}`)).toBeInTheDocument();
    expect(screen.getByText('Access denied')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: `Runs into ${QA.name}` })).getAllByRole('group')).toHaveLength(2));
  });

  it('shows skeletons while loading, and Back goes home', async () => {
    const { onHome } = setup(() => new Promise(() => {}));
    expect(screen.getByRole('status', { name: 'Loading history' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onHome).toHaveBeenCalled();
  });

  describe('Run again and Send to another environment', () => {
    const open = async (onOpen = vi.fn()) => {
      setup(historyReply(await seeded()), { onOpen });
      const rows = within(await runs()).getAllByRole('group');
      return { onOpen, rows };
    };

    it('reopens a transfer into this environment on Content, or with no target on Route', async () => {
      const { onOpen, rows } = await open();
      fireEvent.click(within(rows[0]).getByRole('button', { name: 'Run again' }));
      expect(onOpen).toHaveBeenLastCalledWith({ sourceId: DEV.id, trees: NEWER.items, language: undefined, targetIds: [QA.id], step: 1 });
      fireEvent.click(within(rows[0]).getByRole('button', { name: 'Send to another environment' }));
      expect(onOpen).toHaveBeenLastCalledWith({ sourceId: DEV.id, trees: NEWER.items, language: undefined, targetIds: [], step: 0 });
    });

    it('is not offered for an install, a source this app no longer reaches, or a run without a list', async () => {
      const store = historyStore('ctx-qa');
      const { client } = fakeClient({ [GQL]: historyReply(store) });
      await addEntry(client, QA, OLDER);
      await addEntry(client, QA, { ...NEWER, id: 'gone00000', source: 'Gone', sourceId: 'gone' });
      await addEntry(client, QA, { ...NEWER, id: 'empty0000', items: [] });
      setup(historyReply(store), { onOpen: vi.fn() });
      await runs();
      expect(screen.queryByRole('button', { name: 'Run again' })).not.toBeInTheDocument();
    });

    it('keeps the language of a language copy, and is not offered without onOpen', async () => {
      const store = historyStore('ctx-qa');
      const { client } = fakeClient({ [GQL]: historyReply(store) });
      await addEntry(client, QA, { ...NEWER, kind: 'language', language: 'de' });
      const onOpen = vi.fn();
      setup(historyReply(store), { onOpen });
      fireEvent.click(within(await runs()).getByRole('button', { name: 'Run again' }));
      expect(onOpen.mock.calls[0][0]).toMatchObject({ language: 'de' });
    });
  });

  describe('Restore from backup', () => {
    // sha256 of "aa".
    const BACKUP = { name: 'backup-Acme · QA-2026-11-19-1432.zip', sha256: '961b6dd3ede3cb8ecbaacbd68de040cd78eb2ed5889130cceb4c49268ea4d506' };
    const open = async () => {
      const store = historyStore('ctx-qa');
      const { client } = fakeClient({ [GQL]: historyReply(store) });
      await addEntry(client, QA, OLDER);
      await addEntry(client, QA, { ...NEWER, backup: BACKUP });
      const onRestore = vi.fn();
      setup(historyReply(store), { onRestore });
      await runs();
      return onRestore;
    };
    const pickFile = (file: File) => fireEvent.change(screen.getByLabelText('Backup file'), { target: { files: [file] } });

    it('is offered only on a run that recorded its backup, naming the file', async () => {
      await open();
      expect(screen.getAllByRole('button', { name: 'Restore from backup…' })).toHaveLength(1);
      expect(screen.getByText(new RegExp(`Needs the backup downloaded after this run, ${BACKUP.name}.*every language`))).toBeInTheDocument();
    });

    it("refuses a file that isn't the backup, and changes nothing", async () => {
      const onRestore = await open();
      pickFile(new File(['other'], BACKUP.name));
      expect(await screen.findByText(`That isn't the backup taken before this run (expected ${BACKUP.name}). Nothing was changed.`)).toBeInTheDocument();
      expect(onRestore).not.toHaveBeenCalled();
    });

    it('opens the restore with the matching file and this environment', async () => {
      const onRestore = await open();
      const file = new File(['aa'], 'renamed.zip');
      pickFile(file);
      await waitFor(() => expect(onRestore).toHaveBeenCalledWith(file, QA.id));
    });
  });

  it('opens on the given environment and reports the one shown', async () => {
    const onEnvChange = vi.fn();
    setup(historyReply(await seeded()), { initialEnvId: DEV.id, onEnvChange });
    expect(screen.getByRole('radio', { name: /Acme · Development/ })).toBeChecked();
    expect(onEnvChange).toHaveBeenLastCalledWith(DEV.id);
    fireEvent.click(screen.getByRole('radio', { name: /Acme · QA/ }));
    expect(onEnvChange).toHaveBeenLastCalledWith(QA.id);
  });
});
