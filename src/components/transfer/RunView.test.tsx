import { RunView, failureText, formatDuration, formatTimeLeft, timeLeft, type LogLine, type RunKind } from '@/components/transfer/RunView';
import type { Env } from '@/lib/sdk';
import type { StepStatus } from '@/lib/transfer';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const DEV: Env = { id: 'dev', name: 'Acme · Development', contextId: 'c1', tenantName: 'acme-dev' };
const QA: Env = { id: 'qa', name: 'Acme · QA', contextId: 'c2', tenantName: 'acme-qa' };

const LOGS: LogLine[] = [
  { time: '10:42:03', text: 'Created transfer on Acme · Development', type: 'info' },
  { time: '10:43:59', text: 'Copying chunk 6 / 12', type: 'info' },
  { time: '10:44:17', text: 'Copying chunk 7 / 12', type: 'info' },
];
const steps = (...rows: [StepStatus, number?][]) => rows.map(([status, ms], i) => ({ label: `Step ${i + 1}`, status, ms }));

function setup(props: Partial<React.ComponentProps<typeof RunView>> = {}) {
  const handlers = { onCancel: vi.fn(), onAgain: vi.fn(), onHome: vi.fn(), onDownload: vi.fn() };
  const view = render(
    <RunView
      kind="transfer"
      source={DEV}
      targets={[QA]}
      steps={steps(['done', 3000], ['running'], ['pending'])}
      progress={58}
      logs={LOGS}
      running
      result={null}
      {...handlers}
      {...props}
    />,
  );
  return { ...handlers, ...view };
}

const done = (kind: RunKind, extra: Partial<React.ComponentProps<typeof RunView>> = {}) =>
  setup({
    kind,
    running: false,
    result: 'success',
    progress: 100,
    steps: steps(['done', 3000], ['done', 200000]),
    info: { chunkCount: 12, itemCount: 184 },
    tookMs: 200000,
    ...extra,
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('formatDuration', () => {
  it.each([
    [45000, '45 s'],
    [200000, '3 min 20 s'],
    [3720000, '1 h 2 min'],
    [0, '0 s'],
    [60000, '1 min'],
    [3600000, '1 h'],
    [59600, '1 min'],
    [-5, '0 s'],
  ])('%d ms -> %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('RunView running', () => {
  it('shows the status, title, percent and an accessible progressbar', () => {
    setup();
    expect(screen.getByText('In progress')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Copying content to Acme · QA' })).toBeInTheDocument();
    expect(screen.getByText('58%')).toBeInTheDocument();
    const bar = screen.getByRole('progressbar', { name: 'Transfer progress' });
    expect(bar).toHaveAttribute('aria-valuenow', '58');
    expect(bar).toHaveAttribute('aria-valuemin', '0');
    expect(bar).toHaveAttribute('aria-valuemax', '100');
  });

  it('clamps an out-of-range progress', () => {
    setup({ progress: 140 });
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
  });

  it.each([
    ['export', 'Packaging content from Acme · Development', 'Export progress'],
    ['install', 'Installing package into Acme · QA', 'Install progress'],
  ] as const)('titles the %s run', (kind, title, label) => {
    setup({ kind });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: label })).toBeInTheDocument();
  });

  it('announces the latest chunk from the logs in a polite live region', () => {
    setup();
    const live = document.querySelector('[aria-live="polite"]');
    expect(live).toHaveTextContent('Copying chunk 7 of 12');
    expect(live).not.toHaveTextContent('6 of 12');
  });

  it('uses the last matching chunk line, not simply the last log line', () => {
    setup({
      logs: [
        { time: '1', text: 'Copying chunk 5 / 12', type: 'info' },
        { time: '2', text: 'Copying chunk 6 / 12', type: 'info' },
        { time: '3', text: 'Assembling package on Acme · QA', type: 'info' },
      ],
    });
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent('Copying chunk 6 of 12');
  });

  it('takes the verb from the log line and leaves the live region empty without a chunk line', () => {
    const { rerender, container } = setup({ logs: [{ time: '1', text: 'Uploading chunk 3 / 10', type: 'info' }] });
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent('Uploading chunk 3 of 10');
    rerender(
      <RunView kind="transfer" steps={[]} progress={5} logs={[{ time: '1', text: 'Waiting', type: 'info' }]} running result={null} onAgain={vi.fn()} onHome={vi.fn()} />,
    );
    expect(container.querySelector('[aria-live="polite"]')).toBeEmptyDOMElement();
  });

  it('lists the steps with a status word and the duration of finished ones', () => {
    setup({
      steps: [
        { label: 'Create job', status: 'done', ms: 45000 },
        { label: 'Copy chunks', status: 'done', ms: 200000 },
        { label: 'Assemble', status: 'running' },
        { label: 'Verify', status: 'pending' },
      ],
    });
    const items = within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent('Create job');
    expect(items[0]).toHaveTextContent('Done');
    expect(items[0]).toHaveTextContent('45 s');
    expect(items[1]).toHaveTextContent('3 min 20 s');
    expect(items[2]).toHaveAttribute('aria-current', 'step');
    expect(items[2]).toHaveTextContent('Running');
    expect(items[2]).not.toHaveTextContent(/\d+ s/);
    expect(items[3]).toHaveTextContent('Not started');
    expect(within(items[3]).getByText('Not started')).toHaveClass('sr-only');
  });

  it('shows the dark activity log with the lines and times', () => {
    setup();
    expect(screen.getByRole('heading', { level: 2, name: 'Activity' })).toBeInTheDocument();
    expect(screen.getByText('Created transfer on Acme · Development')).toBeInTheDocument();
    expect(screen.getByText('10:44:17')).toBeInTheDocument();
  });

  it('calls onCancel from the kind-specific Cancel button', () => {
    const { onCancel } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel transfer' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['export', 'Cancel export'],
    ['install', 'Cancel install'],
  ] as const)('labels Cancel for %s', (kind, name) => {
    setup({ kind });
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  it.each(['transfer', 'install'] as const)('without onCancel a %s says it cannot be cancelled', (kind) => {
    setup({ kind, onCancel: undefined });
    expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Cancel/ })).not.toBeInTheDocument();
  });

  it.each([
    ['transfer', 'Keep this tab open until the transfer finishes.'],
    ['export', 'Keep this tab open until the export finishes.'],
    ['install', 'Keep this tab open until the install finishes.'],
  ] as const)('footer of a cancellable %s asks to keep the tab open', (kind, text) => {
    setup({ kind });
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByText(text)).toBeInTheDocument();
    expect(within(footer).getByRole('button', { name: `Cancel ${kind}` })).toBeInTheDocument();
  });

  it('footer shows the can-not-cancel note instead of the keep-open line, and compact has neither line', () => {
    const { unmount } = setup({ onCancel: undefined });
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
    expect(screen.queryByText(/Keep this tab open/)).not.toBeInTheDocument();
    unmount();
    setup({ compact: true });
    expect(screen.queryByText(/Keep this tab open/)).not.toBeInTheDocument();
  });

  it('without onCancel an export shows neither Cancel nor the import note nor a footer', () => {
    setup({ kind: 'export', onCancel: undefined });
    expect(screen.queryByRole('button', { name: /^Cancel/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/can't be cancelled/)).not.toBeInTheDocument();
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
  });

  it('shows no result actions while running', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Back to home' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});

describe('RunView complete', () => {
  it.each([
    ['transfer', 'Transfer complete', 'Content from Acme · Development is now in Acme · QA.'],
    ['export', 'Package ready', 'Your package is ready to download.'],
    ['install', 'Package installed', 'The package is now in Acme · QA.'],
    ['restore', 'Restore complete', 'Acme · QA is back as it was before the transfer.'],
  ] as const)('titles and summarises a %s', (kind, title, summary) => {
    done(kind);
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByText(summary)).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Cancel/ })).not.toBeInTheDocument();
  });

  it('shows the Items, Chunks and Took stats', () => {
    done('transfer');
    expect(screen.getByText('Items').nextSibling).toHaveTextContent('184');
    expect(screen.getByText('Chunks').nextSibling).toHaveTextContent('12');
    expect(screen.getByText('Took').nextSibling).toHaveTextContent('3 min 20 s');
  });

  it('omits stats it has no data for', () => {
    done('transfer', { info: undefined, tookMs: 45000 });
    expect(screen.queryByText('Items')).not.toBeInTheDocument();
    expect(screen.queryByText('Chunks')).not.toBeInTheDocument();
    expect(screen.getByText('Took').nextSibling).toHaveTextContent('45 s');
  });

  it('omits Items when the item count is unknown but still shows Chunks', () => {
    done('install', { info: { chunkCount: 3 } });
    expect(screen.queryByText('Items')).not.toBeInTheDocument();
    expect(screen.getByText('Chunks').nextSibling).toHaveTextContent('3');
  });

  it('omits the stats row entirely when there is nothing to show', () => {
    done('transfer', { info: undefined, tookMs: undefined });
    for (const label of ['Items', 'Chunks', 'Took']) expect(screen.queryByText(label)).not.toBeInTheDocument();
  });

  it('transfer: Start another transfer and Back to home', () => {
    const { onAgain, onHome } = done('transfer');
    fireEvent.click(screen.getByRole('button', { name: 'Start another transfer' }));
    expect(onAgain).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Back to home' }));
    expect(onHome).toHaveBeenCalledOnce();
  });

  it('export: Download package calls onDownload only, Start another export calls onAgain', () => {
    const { onDownload, onAgain } = done('export');
    fireEvent.click(screen.getByRole('button', { name: 'Download package' }));
    expect(onDownload).toHaveBeenCalledOnce();
    expect(onAgain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Start another export' }));
    expect(onAgain).toHaveBeenCalledOnce();
  });

  it('export: no Download button without onDownload', () => {
    done('export', { onDownload: undefined });
    expect(screen.queryByRole('button', { name: 'Download package' })).not.toBeInTheDocument();
  });

  it('install: Install another package calls onAgain', () => {
    const { onAgain } = done('install');
    fireEvent.click(screen.getByRole('button', { name: 'Install another package' }));
    expect(onAgain).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Download package' })).not.toBeInTheDocument();
  });

  it('keeps the log in a collapsed details titled Activity log', () => {
    const { container } = done('transfer');
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
    expect(within(details!).getByText('Activity log').tagName).toBe('SUMMARY');
    expect(details).toContainElement(screen.getByText('Copying chunk 7 / 12'));
  });
});

describe('formatTimeLeft', () => {
  it.each([
    [null, ''],
    [NaN, ''],
    [Infinity, ''],
    [-1, ''],
    [0, 'less than a minute left'],
    [59_000, 'less than a minute left'],
    [60_000, 'about 1 min left'],
    [125_000, 'about 3 min left'],
    [59 * 60_000, 'about 59 min left'],
    [60 * 60_000, 'about 1 h left'],
    [150 * 60_000, 'about 3 h left'],
  ])('%s → "%s"', (ms, text) => expect(formatTimeLeft(ms)).toBe(text));
});

describe('timeLeft', () => {
  const line = (text: string, at?: number): LogLine => ({ time: '', text, type: 'info', at });

  it('projects the rest of the phase from the rate its chunks started at', () => {
    // 4 more chunks in 10 s; chunks 5..12 (8) left → 20 s.
    expect(timeLeft([line('Copying chunk 1 / 12', 0), line('Waiting', 4000), line('Copying chunk 5 / 12', 10_000)])).toBe(20_000);
  });

  it('is null without enough signal: one chunk, under 5 s, or no times', () => {
    expect(timeLeft([])).toBeNull();
    expect(timeLeft([line('Copying chunk 1 / 12', 0)])).toBeNull();
    expect(timeLeft([line('Copying chunk 1 / 12', 0), line('Copying chunk 8 / 12', 4999)])).toBeNull();
    expect(timeLeft([line('Copying chunk 1 / 12'), line('Copying chunk 8 / 12')])).toBeNull();
  });

  it('times only the current phase: another verb, total or target before it is left out', () => {
    const logs = [
      line('Backup chunk 1 / 3', 0),
      line('Backup chunk 3 / 3', 60_000),
      line('Copying chunk 1 / 4', 100_000),
      line('Copying chunk 4 / 4', 160_000),
      // The next target restarts at 1.
      line('Copying chunk 1 / 4', 200_000),
      line('Copying chunk 2 / 4', 210_000),
    ];
    expect(timeLeft(logs)).toBe(30_000);
    expect(timeLeft(logs.slice(0, 3))).toBeNull();
  });

  it('shows the estimate next to the chunk count, outside the live region', () => {
    const { container } = setup({ logs: [line('Copying chunk 1 / 12', 0), line('Copying chunk 5 / 12', 10_000)] });
    expect(container.querySelector('[aria-live="polite"]')).toHaveTextContent(/^Copying chunk 5 of 12$/);
    expect(screen.getByText('· less than a minute left')).toBeInTheDocument();
  });

  it('hides the estimate once the last chunk has started (the import that follows is not measured)', () => {
    setup({ logs: [line('Copying chunk 1 / 12', 0), line('Copying chunk 12 / 12', 10_000)] });
    expect(screen.queryByText(/left$/)).not.toBeInTheDocument();
  });

  it('shows no estimate without enough signal', () => {
    setup();
    expect(screen.queryByText(/left$/)).not.toBeInTheDocument();
  });
});

describe('failureText', () => {
  const err = (text: string): LogLine[] => [...LOGS, { time: '10:45:00', text, type: 'error' }, { time: '10:45:01', text: 'Cleaned up', type: 'info' }];
  const busy = "Sitecore didn't answer in time or was too busy. Wait a minute, then press Try again.";
  it.each([
    [
      "The app can't access Acme · QA. Grant it in Cloud Portal → app → environment access.",
      "The app isn't allowed to use Acme · QA. Ask an admin to check its access to Acme · QA in Cloud Portal.",
    ],
    ['Access denied', "The app isn't allowed to use the target. Ask an admin to check its access to the target in Cloud Portal."],
    ['[client SDK] Request timed out', busy],
    ['HTTP 503: Service Unavailable', busy],
    ['Failed to fetch', busy],
    [
      "The package is damaged: chunk 2 doesn't match its checksum. Nothing was written.",
      'The package file is damaged, so nothing was written. Export it again and install the new file.',
    ],
    ['HTTP 500: Internal Server Error', 'It stopped with this error: “HTTP 500: Internal Server Error”'],
  ])('%s', (line, text) => expect(failureText(err(line), 'transfer', 'the target')).toBe(text));

  it('uses the last error line, and clips a long one', () => {
    const logs: LogLine[] = [...err('HTTP 500: first'), { time: '10:46:00', text: 'HTTP 500: second', type: 'error' }];
    expect(failureText(logs, 'transfer', 'QA')).toBe('It stopped with this error: “HTTP 500: second”');
    expect(failureText(err('x'.repeat(300)), 'transfer', 'QA')).toBe(`It stopped with this error: “${'x'.repeat(200)}…”`);
  });

  it('says a cancelled run was cancelled, and points at the log when there is no error', () => {
    expect(failureText([...LOGS, { time: '10:45:00', text: 'Cancelled.', type: 'warning' }], 'export', 'QA')).toBe('The export was cancelled.');
    expect(failureText(LOGS, 'transfer', 'QA')).toBe('See the activity log for details.');
  });

  it('reads the cause, not item paths, and a cancel after an earlier error was a cancel', () => {
    const line = '2 items not written to QA: /sitecore/content/Acme/Unauthorized, /sitecore/content/network. Try again writes only those.';
    expect(failureText(err(line), 'transfer', 'QA')).toBe(`It stopped with this error: “${line}”`);
    const cancelled: LogLine[] = [...err('Publish timed out'), { time: '10:46:00', text: 'Cancelled.', type: 'warning' }];
    expect(failureText(cancelled, 'transfer', 'QA')).toBe('The transfer was cancelled.');
  });

  it('is shown on a failed run', () => {
    setup({ running: false, result: 'fail', logs: err('[client SDK] Request timed out') });
    expect(screen.getByText(busy)).toBeInTheDocument();
  });
});

describe('RunView failed', () => {
  it.each([
    ['transfer', 'Transfer failed'],
    ['export', 'Export failed'],
    ['install', 'Install failed'],
    ['restore', 'Restore failed'],
  ] as const)('titles a failed %s', (kind, title) => {
    setup({ kind, running: false, result: 'fail' });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  });

  it('shows the failing step, the expanded log, Try again and Back to home', () => {
    const { container, onAgain, onHome } = setup({
      running: false,
      result: 'fail',
      steps: steps(['done', 3000], ['fail', 1000], ['pending']),
    });
    const items = within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem');
    expect(items[1]).toHaveTextContent('Failed');
    expect(screen.getByText('See the activity log for details.')).toBeInTheDocument();
    expect(container.querySelector('details')).toBeNull();
    expect(screen.getByText('Copying chunk 7 / 12')).toBeVisible();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Cancel/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onAgain).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Back to home' }));
    expect(onHome).toHaveBeenCalledOnce();
  });
});

describe('RunView late result', () => {
  it('offers no Cancel once a result is in, even if running lags behind', () => {
    setup({ running: true, result: 'fail' });
    expect(screen.queryByRole('button', { name: /^Cancel/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
  });
});

describe('RunView Copy log', () => {
  it('copies "<time> <text>" lines and confirms with Copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Copy log' }));
    expect(writeText).toHaveBeenCalledWith(LOGS.map((l) => `${l.time} ${l.text}`).join('\n'));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('goes back to Copy log after two seconds', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    vi.useFakeTimers();
    setup();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy log' }));
    });
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByRole('button', { name: 'Copy log' })).toBeInTheDocument();
  });

  it('shows Copy failed when the clipboard is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Copy log' }));
    expect(await screen.findByRole('button', { name: 'Copy failed' })).toBeInTheDocument();
  });

  it('shows Copy failed when the clipboard rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Copy log' }));
    expect(await screen.findByRole('button', { name: 'Copy failed' })).toBeInTheDocument();
  });

  it('clears its timer on unmount', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    vi.useFakeTimers();
    const { unmount } = setup();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy log' }));
    });
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is disabled without logs', () => {
    setup({ logs: [] });
    expect(screen.getByRole('button', { name: 'Copy log' })).toBeDisabled();
  });

  it('is also available in the collapsed log of a finished run', () => {
    done('transfer');
    expect(screen.getByRole('button', { name: 'Copy log' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download log' })).toBeInTheDocument();
  });
});

describe('RunView Download log', () => {
  it('saves the "<time> <text>" lines as a .txt named for the kind, target and time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 24, 9, 5));
    let blob!: Blob;
    Object.assign(URL, { createObjectURL: vi.fn((b: Blob) => ((blob = b), 'blob:log')), revokeObjectURL: vi.fn() });
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Download log' }));
    expect(names).toEqual(['transfer-log-Acme · QA-2026-12-24-0905.txt']);
    expect(blob.type).toBe('text/plain');
    expect(await blob.text()).toBe(LOGS.map((l) => `${l.time} ${l.text}`).join('\n'));
    click.mockRestore();
  });

  it('is disabled without logs', () => {
    setup({ logs: [] });
    expect(screen.getByRole('button', { name: 'Download log' })).toBeDisabled();
  });
});

describe('RunView layout', () => {
  it('renders a sticky footer landmark for the full page', () => {
    setup();
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByRole('button', { name: 'Cancel transfer' })).toBeInTheDocument();
  });

  it.each([
    ['running', {}],
    ['complete', { running: false, result: 'success' as const }],
  ])('the full page %s is the main landmark, with the footer outside it', (_n, props) => {
    setup(props);
    const main = screen.getByRole('main');
    expect(within(main).getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(main.querySelector('footer')).toBeNull();
    if (props.result !== 'success') expect(screen.getByRole('contentinfo').closest('main')).toBeNull();
  });

  it('compact leaves <main> to its host', () => {
    setup({ compact: true });
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
  });

  it('compact has no footer landmark; actions are inline', () => {
    const { onCancel, container } = setup({ compact: true });
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
    expect(container.querySelector('.sticky')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel transfer' }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('compact shows the can-not-cancel note inline', () => {
    setup({ compact: true, onCancel: undefined });
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
    expect(screen.getByText("The import can't be cancelled once it starts.")).toBeInTheDocument();
  });

  it.each([
    ['complete', { running: false, result: 'success' as const }],
    ['failed', { running: false, result: 'fail' as const }],
  ])('compact %s keeps its actions and has no footer', (_n, props) => {
    const { onAgain } = setup({ compact: true, ...props });
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to home' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button').find((b) => /another transfer|Try again/.test(b.textContent ?? ''))!);
    expect(onAgain).toHaveBeenCalledOnce();
  });
});

describe('RunView complete with an unfinished step', () => {
  it('says which step did not finish, since the result card shows no steps', () => {
    done('transfer', { steps: [{ label: 'Verify', status: 'done' }, { label: 'Publish to Experience Edge', status: 'fail' }] });
    expect(screen.getByText("Publish to Experience Edge didn't finish. See the activity log.")).toBeInTheDocument();
  });

  it('says nothing when every step finished', () => {
    done('transfer');
    expect(screen.queryByText(/didn't finish/)).not.toBeInTheDocument();
  });
});

describe('RunView restore', () => {
  const PROD: Env = { id: 'prod', name: 'Acme · Production', contextId: 'c3', tenantName: 'acme-prod' };
  const QUESTION = 'Restore Acme · QA to how it was before this transfer?';

  it('asks first; Keep as is closes the question without restoring, Restore now restores', () => {
    const onRestore = vi.fn();
    done('transfer', { backups: [{ target: QA, onDownload: vi.fn(), onRestore }] });
    expect(screen.queryByRole('group', { name: QUESTION })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore Acme · QA' }));
    const question = screen.getByRole('group', { name: QUESTION });
    expect(question).toHaveTextContent(
      'This writes the backup back into Acme · QA: items in it are replaced, and trees backed up with + Everything below lose anything the transfer added under them. Changes made on Acme · QA since the transfer are overwritten.',
    );
    expect(screen.queryByRole('button', { name: 'Restore Acme · QA' })).not.toBeInTheDocument();
    fireEvent.click(within(question).getByRole('button', { name: 'Keep as is' }));
    expect(screen.queryByRole('group', { name: QUESTION })).not.toBeInTheDocument();
    expect(onRestore).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Restore Acme · QA' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore now' }));
    expect(onRestore).toHaveBeenCalledOnce();
    expect(screen.queryByRole('group', { name: QUESTION })).not.toBeInTheDocument();
  });

  it('a production target needs its name typed before Restore now, every time it asks', () => {
    done('transfer', { targets: [PROD], backups: [{ target: PROD, onDownload: vi.fn(), onRestore: vi.fn() }] });
    const ask = () => fireEvent.click(screen.getByRole('button', { name: 'Restore Acme · Production' }));
    ask();
    expect(screen.getByRole('button', { name: 'Restore now' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Type Acme · Production to confirm' }), { target: { value: 'Acme · Production' } });
    expect(screen.getByRole('button', { name: 'Restore now' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep as is' }));
    ask();
    expect(screen.getByRole('textbox', { name: 'Type Acme · Production to confirm' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Restore now' })).toBeDisabled();
  });

  it('a failed run offers it too', () => {
    setup({ running: false, result: 'fail', backups: [{ target: QA, onDownload: vi.fn(), onRestore: vi.fn() }] });
    expect(screen.getByRole('button', { name: 'Restore Acme · QA' })).toBeInTheDocument();
  });

  it('is not offered without onRestore', () => {
    done('transfer', { backups: [{ target: QA, onDownload: vi.fn() }] });
    expect(screen.queryByRole('button', { name: /^Restore/ })).not.toBeInTheDocument();
  });
});

describe('RunView with several targets', () => {
  const UAT: Env = { id: 'uat', name: 'Acme · UAT', contextId: 'c4', tenantName: 'acme-uat' };

  it('names every target while running and when done', () => {
    setup({ targets: [QA, UAT] });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Copying content to Acme · QA and Acme · UAT');
  });

  it('says which targets got the content when the run stops', () => {
    setup({ targets: [QA, UAT], running: false, result: 'fail', finished: [QA] });
    expect(screen.getByText('Acme · QA got the content before the transfer stopped, so Try again leaves it out.')).toBeInTheDocument();
  });

  it('one backup keeps the plain wording', () => {
    const onDownload = vi.fn();
    done('transfer', { backups: [{ target: QA, onDownload }] });
    expect(screen.getByText('A backup of Acme · QA from before this transfer was downloaded. Install it into Acme · QA to undo the transfer.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download backup' }));
    expect(onDownload).toHaveBeenCalledOnce();
  });

  it('offers each backup and restore by target, and restores only the one confirmed', () => {
    const qa = { target: QA, onDownload: vi.fn(), onRestore: vi.fn() };
    const uat = { target: UAT, onDownload: vi.fn(), onRestore: vi.fn() };
    done('transfer', { targets: [QA, UAT], backups: [qa, uat] });
    expect(
      screen.getByText(
        'Backups of Acme · QA and Acme · UAT from before this transfer were downloaded (if your browser blocked one, download it again here). Install a backup into its own environment to undo the transfer.',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download Acme · UAT backup' }));
    expect(uat.onDownload).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Restore Acme · UAT' }));
    // While it asks, no other restore can start.
    expect(screen.queryByRole('button', { name: 'Restore Acme · QA' })).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('group', { name: 'Restore Acme · UAT to how it was before this transfer?' })).getByRole('button', { name: 'Restore now' }));
    expect(uat.onRestore).toHaveBeenCalledOnce();
    expect(qa.onRestore).not.toHaveBeenCalled();
  });
});

describe('RunView unfinished steps', () => {
  it('names every step that failed without failing the run', () => {
    done('transfer', {
      steps: [
        { label: 'Verify on QA', status: 'done' },
        { label: 'Publish to Experience Edge on QA', status: 'fail' },
        { label: 'Publish to Experience Edge on UAT', status: 'fail' },
      ],
    });
    expect(
      screen.getByText("Publish to Experience Edge on QA and Publish to Experience Edge on UAT didn't finish. See the activity log."),
    ).toBeInTheDocument();
  });
});

describe('RunView background write note', () => {
  const NOTE = /in the background/;
  const BIG = { info: { chunkCount: 40, itemCount: 20000 } };

  it('a finished transfer with enough items says they can be used and how long Sitecore writes them', () => {
    done('transfer', BIG);
    expect(
      screen.getByText(
        "The 20,000 items are in Acme · QA and can be used now. Sitecore keeps writing them to the database in the background for about 67 minutes; until then Acme · QA may answer slowly, and another transfer into it waits its turn. This tab doesn't need to stay open for it.",
      ),
    ).toBeInTheDocument();
  });

  it('names every target, and says it is on each', () => {
    const UAT: Env = { id: 'uat', name: 'Acme · UAT', contextId: 'c4' };
    done('transfer', { ...BIG, targets: [QA, UAT] });
    expect(screen.getByText(/^The 20,000 items are in Acme · QA and Acme · UAT and can be used now\..* for about 67 minutes on each; until then Acme · QA and Acme · UAT may answer slowly, and another transfer into them waits its turn\./)).toBeInTheDocument();
  });

  it('says nothing while the transfer runs, even during the import', () => {
    const transfer = ['Copy chunks to Acme · QA', 'Import into master', 'Verify'].map((label, i) => ({ label, status: (['done', 'running', 'pending'] as const)[i] }));
    setup({ ...BIG, steps: transfer });
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(screen.queryByText(/takes about/)).not.toBeInTheDocument();
  });

  it.each([
    ['under 2 minutes of writing', 'transfer' as const, { info: { chunkCount: 4, itemCount: 224 } }],
    ['without an item count', 'transfer' as const, { info: { chunkCount: 40 } }],
    ['for an export', 'export' as const, BIG],
    ['for an install', 'install' as const, BIG],
  ])('says nothing %s', (_n, kind, props) => {
    done(kind, props);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it('says nothing once the run failed', () => {
    setup({ ...BIG, running: false, result: 'fail' });
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});

describe('RunView skipped items', () => {
  it.each(['transfer', 'export'] as const)('a %s that skipped items says so on the result', (kind) => {
    done(kind, { info: { chunkCount: 12, itemCount: 20000, processed: 19950, skipped: 50 } });
    expect(
      screen.getByText(
        `Sitecore skipped 50 of 20,000 items while packaging on Acme · Development (items that failed or were filtered out). Check those items before relying on this ${kind}.`,
      ),
    ).toBeInTheDocument();
  });

  it('says nothing when none were skipped', () => {
    done('transfer');
    expect(screen.queryByText(/Sitecore skipped/)).not.toBeInTheDocument();
  });
});

describe('RunView language copy', () => {
  const PROD: Env = { id: 'prod', name: 'Acme · Production', contextId: 'c3' };
  const row = (n: number) => ({ itemId: `i${n}`, path: `/sitecore/content/Home/P${n}` });
  const result = (target: Env, added: number, updated: number, skipped: number, failed = 0) => ({
    target,
    added: Array.from({ length: added }, (_, n) => row(n).itemId),
    updated: Array.from({ length: updated }, (_, n) => row(100 + n).itemId),
    skipped: Array.from({ length: skipped }, (_, n) => ({ ...row(200 + n), action: 'skip' as const, reason: 'notOnTarget' as const })),
    failed: Array.from({ length: failed }, (_, n) => ({ ...row(300 + n), error: 'HTTP 500' })),
  });
  const LANG = 'Chinese (zh-CN)';

  it('names the language while running and offers Cancel', () => {
    const { onCancel } = setup({ kind: 'language', language: LANG });
    expect(screen.getByRole('heading', { level: 1, name: 'Copying Chinese (zh-CN) to Acme · QA' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel copy' }));
    expect(onCancel).toHaveBeenCalled();
  });

  it("says what it did on each target when it's done", () => {
    done('language', { language: LANG, targets: [QA, PROD], info: undefined, results: [result(QA, 12, 3, 4), result(PROD, 2, 0, 1)] });
    expect(screen.getByRole('heading', { level: 1, name: 'Language copied' })).toBeInTheDocument();
    expect(screen.getByText('Chinese (zh-CN) from Acme · Development is now in Acme · QA and Acme · Production.')).toBeInTheDocument();
    const outcome = screen.getByRole('list', { name: 'Outcome' });
    expect(within(outcome).getAllByRole('listitem').map((l) => l.textContent)).toEqual([
      'Copied Chinese (zh-CN) to Acme · QA: 12 added, 3 updated, 4 skipped.',
      'Copied Chinese (zh-CN) to Acme · Production: 2 added, 0 updated, 1 skipped.',
    ]);
  });

  it('when items failed, counts them and says Try again copies only those', () => {
    const { onAgain } = setup({ kind: 'language', language: LANG, running: false, result: 'fail', results: [result(QA, 1, 0, 0, 2)] });
    expect(screen.getByRole('heading', { level: 1, name: 'Copy failed' })).toBeInTheDocument();
    expect(screen.getByText('Copied Chinese (zh-CN) to Acme · QA: 1 added, 0 updated, 0 skipped, 2 failed.')).toBeInTheDocument();
    expect(screen.getByText('Try again copies only the 2 items that failed.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onAgain).toHaveBeenCalled();
  });

  it('warns that a restore puts back every language, after a language copy only', () => {
    const backups = [{ target: QA, onDownload: vi.fn(), onRestore: vi.fn() }];
    const CAVEAT = 'This puts back every language of these items as it was before the copy, so any later edits to them, in any language, are lost.';
    const first = done('language', { language: LANG, backups, results: [result(QA, 1, 0, 0)] });
    fireEvent.click(screen.getByRole('button', { name: 'Restore Acme · QA' }));
    expect(screen.getByText(CAVEAT)).toBeInTheDocument();
    first.unmount();
    done('transfer', { backups });
    fireEvent.click(screen.getByRole('button', { name: 'Restore Acme · QA' }));
    expect(screen.queryByText(CAVEAT)).not.toBeInTheDocument();
  });
});
