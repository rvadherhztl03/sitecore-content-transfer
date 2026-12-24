import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Icon } from '@/lib/icon';
import { fetchChildren, fetchSiteRoots, type Env, type SdkClient, type SiteRoot, type TreeNode } from '@/lib/sdk';
import { cn } from '@/lib/utils';
import { mdiChevronDown, mdiChevronRight, mdiFileOutline, mdiFolderOutline, mdiMagnify } from '@mdi/js';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

const ALL = '/sitecore';

/** A loaded page set of children: `next` is the cursor for more, `more` the state of loading them. */
type Page = { nodes: TreeNode[]; next: string | null; more?: 'loading' | { error: string } };
type Entry = Page | 'loading' | { error: string };
type Props = {
  client: SdkClient;
  env: Env;
  selectedPaths: string[];
  onToggle(path: string, checked: boolean): void;
  /** Card heading, e.g. `Browse Acme · Development`. */
  title?: string;
};

const ROW = 'flex min-h-10 items-center gap-2 rounded-lg pr-2.5 pointer-coarse:min-h-11';
const isPage = (e: Entry | undefined): e is Page => typeof e === 'object' && 'nodes' in e;
const indent = (depth: number) => ({ paddingLeft: `${0.625 + depth * 1.25}rem` });

// Keyed by environment: switching env remounts the browser, which drops the site list, the cache, the expansion state
// and the filter, and lets the unmount guards discard any response still in flight for the previous env.
export function ContentTree(props: Props) {
  return <Browser key={props.env.id} {...props} />;
}

function Browser(props: Props) {
  const [root, setRoot] = useState(ALL);
  const [sites, setSites] = useState<SiteRoot[]>([]);
  // A pick remounts the tree and the picker with it: focus the new picker so arrow keys can keep stepping through sites.
  const [picked, setPicked] = useState(false);

  // The Sites API's shapes aren't verified live: if it fails or lists nothing, the picker only offers All content.
  useEffect(() => {
    let alive = true;
    fetchSiteRoots(props.client, props.env).then(
      (s) => alive && setSites(s),
      () => {},
    );
    return () => {
      alive = false;
    };
    // Mount only: this component is remounted per environment (see ContentTree).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const picker = (
    <label className="flex items-center gap-2 text-sm">
      <span className="text-muted-foreground shrink-0">Start from</span>
      <select
        value={root}
        autoFocus={picked}
        onChange={(e) => {
          setPicked(true);
          setRoot(e.target.value);
        }}
        className="focus-visible:ring-primary/50 h-9 min-w-0 flex-1 rounded-lg border bg-white px-2 text-sm outline-none focus-visible:ring-[3px] pointer-coarse:h-11"
      >
        <option value={ALL}>All content</option>
        {sites.map((s) => (
          <option key={s.path} value={s.path}>
            {s.label}
          </option>
        ))}
      </select>
    </label>
  );
  // Another root remounts the tree like an environment switch; selection is by full path, so it carries over.
  return <Tree key={root} {...props} root={root} picker={picker} />;
}

function Tree({ client, env, selectedPaths, onToggle, title, root, picker }: Props & { root: string; picker: ReactNode }) {
  const [cache, setCache] = useState<Record<string, Entry>>({ [root]: 'loading' });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');
  const [focused, setFocused] = useState<string | null>(null);
  const alive = useRef(true);
  const rows = useRef(new Map<string, HTMLElement>());
  // The first row Show more added, focused once it renders (the button may be gone by then).
  const shown = useRef<string | null>(null);
  const selected = useMemo(() => new Set(selectedPaths), [selectedPaths]);

  const load = async (path: string) => {
    setCache((c) => ({ ...c, [path]: 'loading' }));
    let entry: Entry;
    try {
      entry = await fetchChildren(client, env, path);
    } catch (e) {
      entry = { error: e instanceof Error ? e.message : String(e) };
    }
    if (alive.current) setCache((c) => ({ ...c, [path]: entry }));
  };

  const loadMore = async (path: string, page: Page) => {
    setCache((c) => ({ ...c, [path]: { ...page, more: 'loading' } }));
    let entry: Page;
    try {
      const next = await fetchChildren(client, env, path, page.next);
      entry = { nodes: [...page.nodes, ...next.nodes], next: next.next };
      shown.current = next.nodes[0]?.path ?? null;
    } catch (e) {
      entry = { ...page, more: { error: e instanceof Error ? e.message : String(e) } };
    }
    if (alive.current) setCache((c) => ({ ...c, [path]: entry }));
  };

  useEffect(() => {
    alive.current = true;
    void load(root);
    return () => {
      alive.current = false;
    };
    // Mount only: this component is remounted per environment and root (see ContentTree).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (shown.current && rows.current.has(shown.current)) {
      focusRow(shown.current);
      shown.current = null;
    }
  });

  const toggle = (path: string, isOpen: boolean) => {
    setOpen((o) => ({ ...o, [path]: isOpen }));
    if (isOpen && !cache[path]) void load(path);
  };

  // The rows the keyboard moves through, top to bottom: loaded children of the root and of every open item.
  const visible: { n: TreeNode; parent: string }[] = [];
  const walk = (path: string) => {
    const e = cache[path];
    if (!isPage(e)) return;
    for (const n of e.nodes) {
      visible.push({ n, parent: path });
      if (open[n.path]) walk(n.path);
    }
  };
  walk(root);
  // Roving tabindex: one row is the tree's single Tab stop, the focused one, else the first.
  const active = visible.some((v) => v.n.path === focused) ? focused : visible[0]?.n.path;

  const focusRow = (path: string | undefined) => {
    if (!path) return;
    setFocused(path);
    rows.current.get(path)?.focus();
  };

  // The row a key or focus event belongs to: the treeitem itself, or the row holding the expand button or checkbox.
  const rowOf = (el: HTMLElement) => (el.getAttribute('role') === 'treeitem' ? el : el.closest<HTMLElement>('[data-row]'))?.dataset.path;

  const onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    const path = rowOf(target);
    const i = visible.findIndex((v) => v.n.path === path);
    if (i < 0) return;
    const { n, parent } = visible[i];
    // Space and Enter on the checkbox or expand button do their own thing.
    if (target.getAttribute('role') !== 'treeitem' && (e.key === ' ' || e.key === 'Enter')) return;
    const keys: Record<string, () => void> = {
      ArrowDown: () => focusRow(visible[i + 1]?.n.path),
      ArrowUp: () => focusRow(visible[i - 1]?.n.path),
      Home: () => focusRow(visible[0]?.n.path),
      End: () => focusRow(visible.at(-1)?.n.path),
      ArrowRight: () => {
        if (!n.hasChildren) return;
        if (!open[n.path]) toggle(n.path, true);
        else if (visible[i + 1]?.parent === n.path) focusRow(visible[i + 1].n.path);
      },
      ArrowLeft: () => {
        if (n.hasChildren && open[n.path]) toggle(n.path, false);
        else if (parent !== root) focusRow(parent);
      },
      ' ': () => onToggle(n.path, !selected.has(n.path)),
      Enter: () => n.hasChildren && toggle(n.path, !open[n.path]),
    };
    if (!keys[e.key]) return;
    e.preventDefault();
    keys[e.key]();
  };

  // The pseudo-element grows the tap target to 44px on touch screens without shifting the layout.
  const check = (n: TreeNode, inTree = false) => (
    <Checkbox
      aria-label={`Select ${n.path}`}
      tabIndex={inTree ? -1 : undefined}
      className="relative size-[18px] pointer-coarse:after:absolute pointer-coarse:after:-inset-3.5"
      checked={selected.has(n.path)}
      onCheckedChange={(c) => onToggle(n.path, c === true)}
    />
  );
  const nodeIcon = (n: TreeNode) => (
    <Icon path={n.hasChildren ? mdiFolderOutline : mdiFileOutline} className="text-muted-foreground size-5 shrink-0" />
  );
  const rowTone = (n: TreeNode) => (selected.has(n.path) ? 'bg-primary-50' : 'hover:bg-neutral-bg');
  const nameClass = (n: TreeNode) => cn('min-w-0 truncate text-md', selected.has(n.path) && 'font-semibold');
  // The display name is the label; the item name follows, for developers, when it differs.
  const label = (n: TreeNode) => (
    <>
      <span className={nameClass(n)} title={n.path}>
        {n.displayName}
      </span>
      {n.displayName !== n.name && <span className="text-muted-foreground min-w-0 truncate font-mono text-xs">{n.name}</span>}
    </>
  );

  const row = (n: TreeNode, depth: number, pos: number, size: number): ReactNode => (
    <div
      key={n.path}
      ref={(el) => void (el ? rows.current.set(n.path, el) : rows.current.delete(n.path))}
      role="treeitem"
      data-path={n.path}
      aria-label={n.displayName}
      aria-level={depth + 1}
      aria-posinset={pos}
      aria-setsize={size}
      aria-expanded={n.hasChildren ? !!open[n.path] : undefined}
      aria-selected={selected.has(n.path)}
      tabIndex={n.path === active ? 0 : -1}
      className="rounded-lg outline-none [&:focus-visible>[data-row]]:ring-[3px] [&:focus-visible>[data-row]]:ring-primary/50"
    >
      <div data-row data-path={n.path} className={cn(ROW, rowTone(n))} style={indent(depth)}>
        {n.hasChildren ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            tabIndex={-1}
            className="size-7 rounded-md pointer-coarse:size-11"
            aria-label={`${open[n.path] ? 'Collapse' : 'Expand'} ${n.displayName}`}
            onClick={() => toggle(n.path, !open[n.path])}
          >
            <Icon path={open[n.path] ? mdiChevronDown : mdiChevronRight} />
          </Button>
        ) : (
          <span className="size-7 shrink-0 pointer-coarse:size-11" aria-hidden />
        )}
        {check(n, true)}
        {nodeIcon(n)}
        {label(n)}
      </div>
      {open[n.path] && branch(n.path, depth + 1)}
    </div>
  );

  const branch = (path: string, depth: number): ReactNode => {
    const entry = cache[path];
    if (!entry || entry === 'loading') {
      return (
        <div role="status" aria-label="Loading" className="flex flex-col gap-1 py-1 pr-2" style={indent(depth)}>
          <Skeleton className="h-6 w-48" />
          <Skeleton className="h-6 w-40" />
        </div>
      );
    }
    if (!isPage(entry)) {
      return (
        <div className="py-1 pr-2" style={indent(depth)}>
          <Alert variant="danger" className="py-2">
            <AlertDescription className="flex flex-wrap items-center gap-x-2">
              <span className="min-w-0 break-words">{entry.error || "Couldn't load items."}</span>
              <Button type="button" variant="link" size="xs" className="pointer-coarse:h-11" onClick={() => void load(path)}>
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        </div>
      );
    }
    if (entry.nodes.length === 0) {
      return (
        <p className="text-muted-foreground py-1 pr-2 text-sm" style={indent(depth)}>
          No items.
        </p>
      );
    }
    // With more pages to come the set's full size is unknown, which ARIA spells -1.
    const size = entry.next ? -1 : entry.nodes.length;
    const nodes = entry.nodes.map((n, i) => row(n, depth, i + 1, size));
    // Show more stays an ordinary button (its own Tab stop), outside the rows the arrow keys move through.
    const more = entry.next && (
      <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 py-1 pr-2 text-sm" style={indent(depth)}>
        <span>Showing first {entry.nodes.length.toLocaleString('en-US')} items ·</span>
        <Button
          type="button"
          variant="link"
          size="xs"
          className="pointer-coarse:h-11"
          aria-disabled={entry.more === 'loading'}
          onClick={() => entry.more !== 'loading' && void loadMore(path, entry)}
        >
          {entry.more === 'loading' ? 'Loading…' : 'Show more'}
        </Button>
        {typeof entry.more === 'object' && <span className="text-danger-fg min-w-0 break-words">{entry.more.error || "Couldn't load more items."}</span>}
      </div>
    );
    return depth === 0 ? (
      <>
        {nodes}
        {more}
      </>
    ) : (
      <>
        <div role="group">{nodes}</div>
        {more}
      </>
    );
  };

  // A filter replaces the tree with a flat list; it only sees nodes that are already loaded.
  const query = filter.trim().toLowerCase();
  const matches = query
    ? Object.values(cache)
        .flatMap((e) => (isPage(e) ? e.nodes : []))
        .filter((n) => n.displayName.toLowerCase().includes(query) || n.name.toLowerCase().includes(query))
    : [];

  return (
    <section className="flex min-w-0 flex-col overflow-hidden rounded-[14px] border bg-white">
      <div className="flex flex-col gap-2.5 border-b px-4 py-3.5">
        {title && <h2 className="text-[15px] font-semibold break-words">{title}</h2>}
        {picker}
        <div className="relative">
          <Icon path={mdiMagnify} className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2" aria-hidden />
          <Input
            aria-label="Filter loaded items"
            placeholder="Search loaded items"
            className="rounded-lg pl-10 text-sm pointer-coarse:h-11"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      </div>
      {/* Radix wraps the content in a `display: table` div (inline style), which grows to the widest row and defeats `truncate`; force it to a block. */}
      <ScrollArea className="h-100 [&>[data-slot=scroll-area-viewport]>div]:!block">
        <div className="p-2">
          {!query ? (
            <div
              role="tree"
              aria-multiselectable="true"
              aria-label={title ?? 'Content tree'}
              onKeyDown={onKeyDown}
              onFocus={(e) => {
                const path = rowOf(e.target as HTMLElement);
                if (path) setFocused(path);
              }}
            >
              {branch(root, 0)}
            </div>
          ) : matches.length === 0 ? (
            <p className="text-muted-foreground px-2 py-1 text-sm">{"No loaded items match. Search only covers folders you've opened."}</p>
          ) : (
            <ul>
              {matches.map((n) => (
                <li key={n.path} className={cn(ROW, 'pl-2.5', rowTone(n))}>
                  {check(n)}
                  {nodeIcon(n)}
                  {label(n)}
                  <span className="text-muted-foreground min-w-0 truncate font-mono text-xs" title={n.path}>
                    {n.path}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </ScrollArea>
    </section>
  );
}
