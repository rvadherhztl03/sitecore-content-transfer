import { localDate } from '@/components/transfer/download';
import { ChangesToggle, FieldDiff } from '@/components/transfer/FieldDiff';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { COMPARE_LIMIT, changedSince, compareTrees, rowsFor, startOfDay, type CompareItem, type CompareStatus } from '@/lib/compare';
import { lastTransferFrom, loadHistory, type HistoryEntry } from '@/lib/history';
import { fetchSiteRoots, type Env, type SdkClient, type SiteRoot } from '@/lib/sdk';
import type { DataTree } from '@/lib/transfer';
import { cn } from '@/lib/utils';
import { useEffect, useRef, useState } from 'react';

type Props = {
  client: SdkClient;
  source: Env;
  target: Env;
  /** Where to start; `/sitecore/content` when left out (in `auto`, the first site's root when there is one). */
  initialPath?: string;
  /** Receives the queue rows for the picked items. */
  onAdd(rows: DataTree[]): void;
  /** Compares on mount, then ticks what Select newer and missing would. */
  auto?: boolean;
  /** Offers Transfer N items, which sends the picked items' rows here. */
  onTransfer?(rows: DataTree[]): void;
  limit?: number;
};

type State =
  | { status: 'idle' }
  | { status: 'running'; compared: number }
  | { status: 'stopped' }
  | { status: 'failed'; error: string }
  | { status: 'done'; root: string; items: CompareItem[]; truncated: boolean };

const ORDER: CompareStatus[] = ['new', 'changed', 'other', 'onlyTarget', 'same'];
const TONE: Record<CompareStatus, string> = {
  new: 'bg-primary-100 text-primary-700',
  changed: 'bg-warning-50 text-warning-600',
  other: 'bg-danger-50 text-danger-600',
  onlyTarget: 'bg-neutral-bg text-neutral-fg',
  same: 'bg-neutral-bg text-muted-foreground',
};
// Whether `items` (a run's rows) cover `path`: one of them is that item or above it. Sitecore paths ignore case.
const pathKey = (p: string) => p.replace(/\/+$/, '').toLowerCase();
const covers = (items: DataTree[], path: string) =>
  items.some((t) => pathKey(path) === pathKey(t.itemPath) || pathKey(path).startsWith(`${pathKey(t.itemPath)}/`));

const PICKABLE = (s: CompareStatus) => s === 'new' || s === 'changed';
// Missing on the target, or changed with the source edited last. A changed item newer on the target (or with no
// __Updated on a side) isn't: sending it would overwrite someone's edit there.
const NEWER = (i: CompareItem) => i.status === 'new' || (i.status === 'changed' && i.newer === 'source');
const BTN = 'h-9 rounded-lg px-3 pointer-coarse:h-11';

/** Compares a section of the source with the target and turns the picked new and changed items into queue rows. */
export function CompareView({ client, source, target, initialPath, onAdd, auto, onTransfer, limit = COMPARE_LIMIT }: Props) {
  const [root, setRoot] = useState(initialPath ?? '/sitecore/content');
  const [state, setState] = useState<State>({ status: 'idle' });
  const [shown, setShown] = useState<Set<CompareStatus>>(new Set(['new', 'changed', 'other', 'onlyTarget']));
  // The "Changed since" date (YYYY-MM-DD) picked; empty shows every item, and none picked yet starts on the last
  // transfer's day (see below).
  const [chosenSince, setSince] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState<number | null>(null);
  // The last successful transfer from this source into the target, from the target's history. History that can't be
  // read leaves the date empty.
  const [last, setLast] = useState<HistoryEntry>();
  // Whether that read is over (found, not found or failed): `auto` waits for it before ticking, so the date applies.
  const [historyRead, setHistoryRead] = useState(false);
  useEffect(() => {
    let alive = true;
    loadHistory(client, target)
      .then(
        (entries) => {
          const e = lastTransferFrom(entries, source);
          if (alive && e) setLast(e);
        },
        () => {},
      )
      .finally(() => alive && setHistoryRead(true));
    return () => {
      alive = false;
    };
  }, [client, source, target]);
  // The source's sites for Start from; null while listing. The Sites API's shapes aren't verified live: if it fails
  // or lists nothing, only the path box shows.
  const [sites, setSites] = useState<SiteRoot[] | null>(null);
  useEffect(() => {
    let alive = true;
    fetchSiteRoots(client, source).then(
      (s) => alive && setSites(s),
      () => alive && setSites([]),
    );
    return () => {
      alive = false;
    };
  }, [client, source]);
  // The changed items whose field diff is open.
  const [opened, setOpened] = useState<Set<string>>(new Set());
  // The comparison in progress; a result from any other (stopped or replaced) one is ignored.
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);

  const label: Record<CompareStatus, string> = {
    new: `New on ${source.name}`,
    changed: 'Changed',
    other: 'Different item',
    onlyTarget: `Only on ${target.name}`,
    same: 'Same',
  };

  // Whether a comparison was started, by `auto` or the author: `auto` starts one only if none was.
  const started = useRef(false);
  const compare = async (from = root) => {
    const path = from.trim();
    if (!path) return;
    started.current = true;
    run.current?.abort();
    const ctrl = new AbortController();
    run.current = ctrl;
    setPicked(new Set());
    setAdded(null);
    setOpened(new Set());
    setState({ status: 'running', compared: 0 });
    const mine = () => run.current === ctrl;
    try {
      const result = await compareTrees(client, source, target, path, {
        signal: ctrl.signal,
        limit,
        onProgress: (compared) => mine() && setState({ status: 'running', compared }),
      });
      if (mine()) setState({ status: 'done', root: path, ...result });
    } catch (e) {
      if (mine()) setState({ status: 'failed', error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (mine()) run.current = null;
    }
  };
  // `auto`: compares once on mount, from the given path or, once the sites are listed, the first site's root.
  useEffect(() => {
    if (!auto || started.current || (initialPath === undefined && sites === null)) return;
    const from = initialPath ?? sites?.[0]?.path ?? '/sitecore/content';
    setRoot(from);
    void compare(from);
    // compare is a fresh function each render; this only runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, initialPath, sites]);
  // Stops at once: requests already sent finish on their own and are ignored.
  const stop = () => {
    run.current?.abort();
    run.current = null;
    setState({ status: 'stopped' });
  };

  const done = state.status === 'done' ? state : null;
  // Changed since starts on the last transfer's day, but only when that transfer covered where the comparison starts
  // (it sent that item or one above it): otherwise its day says nothing about these items.
  const lastDay = last && covers(last.items, done?.root ?? root.trim()) ? localDate(new Date(last.at)) : '';
  const since = chosenSince ?? lastDay;
  const stamp = startOfDay(since);
  // The items the date lets through (all of them without one): the chip counts and Select newer and missing go by it too. An item
  // new on the source always shows: whenever it was last edited, the target doesn't have it.
  const dated = (stamp ? done?.items.filter((i) => i.status === 'new' || changedSince(i, stamp)) : done?.items) ?? [];
  const count = (s: CompareStatus) => dated.filter((i) => i.status === s).length;
  const newer = dated.filter(NEWER);
  // `auto` ticks them once per comparison, after the history read settles so the Changed since date has applied.
  // Render-phase, like a derived reset: the author can untick any afterwards. Picks the author made while the history
  // was still loading stay as they are.
  const [ticked, setTicked] = useState<typeof done>(null);
  const [search, setSearch] = useState('');
  if (auto && done && historyRead && ticked !== done) {
    setTicked(done);
    if (picked.size === 0) setPicked(new Set(newer.map((i) => i.path)));
  }
  // Then the statuses that are on. ponytail: the list stays flat, so a shown child keeps its indent when its parent is hidden.
  // And the search: by name or path, case-insensitive. Picks stay when it hides them.
  const q = search.trim().toLowerCase();
  const visible = dated.filter((i) => shown.has(i.status) && (!q || i.name.toLowerCase().includes(q) || i.path.toLowerCase().includes(q)));
  // Over every item, so the controls (and the date) stay even when the date hides them all.
  const differences = done?.items.filter((i) => i.status !== 'same').length ?? 0;
  const toggle = <T,>(set: Set<T>, value: T) => {
    const next = new Set(set);
    if (!next.delete(value)) next.add(value);
    return next;
  };
  const statusText = (i: CompareItem) =>
    i.status === 'changed' && i.newer ? `Changed · newer on ${(i.newer === 'source' ? source : target).name}` : label[i.status];

  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-[14px] border bg-white">
      <div className="flex flex-col gap-2.5 border-b px-4 py-3.5">
        <h2 className="text-[15px] font-semibold break-words">{`Compare ${source.name} with ${target.name}`}</h2>
        {!!sites?.length && (
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground shrink-0">Start from</span>
            <select
              value={sites.some((s) => s.path === root) ? root : ''}
              onChange={(e) => setRoot(e.target.value)}
              className="focus-visible:ring-primary/50 h-9 min-w-0 flex-1 rounded-lg border bg-white px-2 text-sm outline-none focus-visible:ring-[3px] pointer-coarse:h-11"
            >
              <option value="" disabled>
                Pick a site
              </option>
              {sites.map((s) => (
                <option key={s.path} value={s.path}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="flex gap-2">
          <Input
            aria-label="Compare from"
            className="rounded-lg font-mono text-sm pointer-coarse:h-11"
            value={root}
            onChange={(e) => setRoot(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && state.status !== 'running' && compare()}
          />
          {state.status === 'running' ? (
            <Button type="button" variant="outline" size="sm" className="h-10 rounded-lg px-3.5 pointer-coarse:h-11" onClick={stop}>
              Stop
            </Button>
          ) : (
            <Button type="button" variant="outline" size="sm" className="h-10 rounded-lg px-3.5 pointer-coarse:h-11" disabled={!root.trim()} onClick={() => compare()}>
              Compare
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3 p-3">
        {last && lastDay && since === lastDay && (
          <p role="status" className="text-muted-foreground flex flex-wrap items-center gap-x-1 px-1 text-sm">
            {`Since your last transfer to ${target.name} on ${new Date(last.at).toLocaleDateString()} ·`}
            <Button type="button" variant="link" size="xs" className="pointer-coarse:h-11" onClick={() => setSince('')}>
              Clear
            </Button>
          </p>
        )}
        {state.status === 'idle' && (
          <p className="text-muted-foreground px-1 py-2 text-sm">{`Compare a section to see what's new, changed or only on ${target.name}.`}</p>
        )}
        {state.status === 'running' && (
          <p role="status" className="text-muted-foreground px-1 text-sm">
            {`Compared ${state.compared} ${state.compared === 1 ? 'item' : 'items'}…`}
          </p>
        )}
        {state.status === 'stopped' && (
          <p role="status" className="text-muted-foreground px-1 text-sm">
            Comparison stopped.
          </p>
        )}
        {state.status === 'failed' && (
          <Alert variant="danger">
            <AlertDescription className="break-words">{`Couldn't compare: ${state.error}`}</AlertDescription>
          </Alert>
        )}
        {done && auto && historyRead && newer.length === 0 ? (
          <p role="status" className="text-success-700 px-1 text-sm font-medium">{stamp ? `Nothing newer or missing under ${done.root} since ${since}.` : `Nothing to send: ${target.name} is up to date under ${done.root}.`}</p>
        ) : (
          done &&
          differences === 0 && <p role="status" className="text-success-700 px-1 text-sm font-medium">{`No differences under ${done.root}.`}</p>
        )}
        {done && differences > 0 && (
          <>
            <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
              {ORDER.map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={shown.has(s)}
                  onClick={() => setShown((set) => toggle(set, s))}
                  className={cn(
                    'focus-visible:ring-primary/50 rounded-full border px-2.5 py-1 text-xs font-semibold outline-none focus-visible:ring-[3px] pointer-coarse:min-h-11',
                    shown.has(s) ? TONE[s] : 'text-muted-foreground bg-white',
                  )}
                >
                  {`${label[s]} ${count(s)}`}
                </button>
              ))}
            </div>
            <label className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-muted-foreground">Changed since</span>
              <Input type="date" className="w-auto rounded-lg text-sm pointer-coarse:h-11" value={since} onChange={(e) => setSince(e.target.value)} />
            </label>
            <Input
              type="search"
              aria-label="Search compared items"
              placeholder="Search by item name or path"
              className="rounded-lg text-sm pointer-coarse:h-11"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {done.truncated && (
              <p className="text-muted-foreground text-sm">{`Showing the first ${limit.toLocaleString()} items. Compare a smaller section to see the rest.`}</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" className={BTN} onClick={() => setPicked(new Set(newer.map((i) => i.path)))}>
                Select newer and missing
              </Button>
              {/* Adds to what's picked, so picks made under another date or filter stay. */}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={BTN}
                disabled={!visible.some((i) => PICKABLE(i.status))}
                onClick={() => setPicked((set) => new Set([...set, ...visible.filter((i) => PICKABLE(i.status)).map((i) => i.path)]))}
              >
                Pick all shown
              </Button>
              {onTransfer && (
                <Button type="button" size="sm" className={BTN} disabled={picked.size === 0} onClick={() => onTransfer(rowsFor(done.items, picked))}>
                  {`Transfer ${picked.size} ${picked.size === 1 ? 'item' : 'items'}`}
                </Button>
              )}
              <Button
                type="button"
                variant={onTransfer ? 'outline' : 'default'}
                size="sm"
                className={BTN}
                disabled={picked.size === 0}
                onClick={() => {
                  const rows = rowsFor(done.items, picked);
                  onAdd(rows);
                  setAdded(rows.length);
                  setPicked(new Set());
                }}
              >
                {`Add ${picked.size} to the list`}
              </Button>
              {added !== null && (
                <span role="status" className="text-success-700 text-sm font-medium">
                  {`Added ${added} to the list.`}
                </span>
              )}
            </div>
            {q && visible.length === 0 && (
              <p role="status" className="text-muted-foreground px-1 text-sm">{`No shown items match "${search.trim()}".`}</p>
            )}
            {!q && stamp && visible.length === 0 && done.items.some((i) => shown.has(i.status)) && (
              <p role="status" className="text-muted-foreground px-1 text-sm">{`No shown items were updated on ${source.name} since ${since}.`}</p>
            )}
            <ul aria-label="Differences" className="flex max-h-[520px] flex-col overflow-y-auto rounded-xl border">
              {visible.map((i) => (
                <li
                  key={i.path}
                  className="flex min-w-0 flex-col gap-2.5 border-b px-3 py-2.5 last:border-b-0"
                  style={{ paddingLeft: 12 + i.depth * 14 }}
                >
                  <div className="flex min-w-0 items-start gap-2.5">
                    {PICKABLE(i.status) ? (
                      <Checkbox
                        aria-label={`Pick ${i.path}`}
                        className="relative mt-0.5 size-[18px] pointer-coarse:after:absolute pointer-coarse:after:-inset-3.5"
                        checked={picked.has(i.path)}
                        onCheckedChange={() => setPicked((set) => toggle(set, i.path))}
                      />
                    ) : (
                      <span aria-hidden="true" className="size-[18px] shrink-0" />
                    )}
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-sm font-semibold break-words">{i.name}</span>
                      <span className="text-muted-foreground font-mono text-xs [overflow-wrap:anywhere]" title={i.path}>
                        {i.path}
                      </span>
                      {i.status === 'changed' && (
                        <ChangesToggle open={opened.has(i.path)} itemPath={i.path} onClick={() => setOpened((set) => toggle(set, i.path))} />
                      )}
                    </span>
                    <span className={cn('shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold', TONE[i.status])}>{statusText(i)}</span>
                  </div>
                  {opened.has(i.path) && <FieldDiff client={client} source={source} target={target} itemPath={i.path} />}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
