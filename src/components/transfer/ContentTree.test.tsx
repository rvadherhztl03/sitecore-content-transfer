import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ContentTree } from '@/components/transfer/ContentTree';
import type { Env } from '@/lib/sdk';
import { fakeClient } from '@/test/fakeClient';

const ENV: Env = { id: 'r1', name: 'Dev', contextId: 'ctx-dev' };

const item = (name: string, path: string, hasChildren = false, displayName?: string) => ({
  itemId: name,
  name,
  displayName,
  path,
  children: { nodes: hasChildren ? [{ itemId: 'child' }] : [] },
});
const reply = (...nodes: ReturnType<typeof item>[]) => ({ data: { data: { item: { children: { nodes } } } } });

const TREE: Record<string, ReturnType<typeof item>[]> = {
  '/sitecore': [item('content', '/sitecore/content', true), item('media library', '/sitecore/media library')],
  '/sitecore/content': [item('Home', '/sitecore/content/Home')],
};
const byPath = (params: { body: { variables: { path: string } } }) => reply(...(TREE[params.body.variables.path] ?? []));

function setup(selectedPaths: string[] = [], title?: string, extra: Parameters<typeof fakeClient>[0] = {}) {
  const onToggle = vi.fn();
  const { client, calls } = fakeClient({ 'xmc.authoring.graphql': byPath, ...extra });
  const view = render(<ContentTree client={client} env={ENV} selectedPaths={selectedPaths} onToggle={onToggle} title={title} />);
  return { onToggle, calls, ...view };
}

describe('ContentTree', () => {
  it('renders the root children', async () => {
    setup();
    expect(await screen.findByText('content')).toBeInTheDocument();
    expect(screen.getByText('media library')).toBeInTheDocument();
  });

  it('shows the title as the card heading', async () => {
    setup([], 'Browse Dev');
    expect(screen.getByRole('heading', { name: 'Browse Dev' })).toBeInTheDocument();
    await screen.findByText('content');
  });

  it('has no heading without a title', async () => {
    setup();
    await screen.findByText('content');
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('searches with the new placeholder and keeps the filter label', async () => {
    setup();
    await screen.findByText('content');
    expect(screen.getByLabelText('Filter loaded items')).toHaveAttribute('placeholder', 'Search loaded items');
  });

  it('tints selected rows only', async () => {
    setup(['/sitecore/content']);
    const row = (await screen.findByRole('checkbox', { name: 'Select /sitecore/content' })).parentElement;
    expect(row).toHaveClass('bg-primary-50');
    expect(screen.getByRole('checkbox', { name: 'Select /sitecore/media library' }).parentElement).not.toHaveClass('bg-primary-50');
  });

  it('expanding loads children', async () => {
    setup();
    const expand = await screen.findByRole('button', { name: 'Expand content' });
    fireEvent.click(expand);
    expect(await screen.findByText('Home')).toBeInTheDocument();
    expect(screen.getByRole('treeitem', { name: 'content' })).toHaveAttribute('aria-expanded', 'true');
    expect(expand).toHaveAccessibleName('Collapse content');
  });

  it("keeps Radix's scroll content a block so long names can truncate", async () => {
    const { container } = setup();
    await screen.findByText('content');
    const root = container.querySelector('[data-slot=scroll-area]');
    // jsdom has no stylesheet: assert the DOM shape and class the override selector depends on.
    expect(root?.querySelector(':scope > [data-slot=scroll-area-viewport] > div')).toBeInTheDocument();
    expect(root).toHaveClass('[&>[data-slot=scroll-area-viewport]>div]:!block');
  });

  it('shows an expand button only for nodes with children', async () => {
    setup();
    await screen.findByText('media library');
    expect(screen.queryByRole('button', { name: 'Expand media library' })).not.toBeInTheDocument();
  });

  it('ticking selects a path', async () => {
    const { onToggle, unmount } = setup();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select /sitecore/content' }));
    expect(onToggle).toHaveBeenCalledWith('/sitecore/content', true);
    unmount();

    setup(['/sitecore/content']);
    expect(await screen.findByRole('checkbox', { name: 'Select /sitecore/content' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select /sitecore/media library' })).not.toBeChecked();
  });

  it('unticking reports checked=false', async () => {
    const { onToggle } = setup(['/sitecore/content']);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select /sitecore/content' }));
    expect(onToggle).toHaveBeenCalledWith('/sitecore/content', false);
  });

  it('filter shows matching loaded items', async () => {
    setup();
    await screen.findByText('content');
    fireEvent.change(screen.getByLabelText('Filter loaded items'), { target: { value: 'med' } });
    expect(screen.getByText('media library')).toBeInTheDocument();
    expect(screen.getByText('/sitecore/media library')).toBeInTheDocument();
    expect(screen.queryByText('content')).not.toBeInTheDocument();
  });

  it('tints selected rows in the filtered list too', async () => {
    setup(['/sitecore/media library']);
    await screen.findByText('content');
    fireEvent.change(screen.getByLabelText('Filter loaded items'), { target: { value: 'med' } });
    expect(screen.getByRole('checkbox', { name: 'Select /sitecore/media library' }).parentElement).toHaveClass('bg-primary-50');
  });

  it('shows Retry on error', async () => {
    let n = 0;
    const { client } = fakeClient({
      'xmc.authoring.graphql': (p) => (n++ === 0 ? { status: 500 } : byPath(p)),
    });
    render(<ContentTree client={client} env={ENV} selectedPaths={[]} onToggle={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('content')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('falls back to a generic message when the error has no text', async () => {
    const { client } = fakeClient({ 'xmc.authoring.graphql': () => ({ data: { errors: [{ message: '' }] } }) });
    render(<ContentTree client={client} env={ENV} selectedPaths={[]} onToggle={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load items.");
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('retries a failed child without touching its siblings', async () => {
    let homeCalls = 0;
    const { client } = fakeClient({
      'xmc.authoring.graphql': (p) =>
        p.body.variables.path === '/sitecore/content' && homeCalls++ === 0 ? { status: 500 } : byPath(p),
    });
    render(<ContentTree client={client} env={ENV} selectedPaths={[]} onToggle={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand content' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Home')).toBeInTheDocument();
    expect(screen.getByText('media library')).toBeInTheDocument();
  });

  it('ignores a stale response after the environment changes', async () => {
    const other: Env = { id: 'r2', name: 'QA', contextId: 'ctx-qa' };
    let releaseDev!: () => void;
    const devGate = new Promise<void>((r) => (releaseDev = r));
    const { client, calls } = fakeClient({
      'xmc.authoring.graphql': async (p) => {
        if (p.query.sitecoreContextId === 'ctx-dev') {
          await devGate;
          return reply(item('dev-only', '/sitecore/dev-only'));
        }
        return reply(item('qa-only', '/sitecore/qa-only'));
      },
    });
    const props = { client, selectedPaths: [], onToggle: vi.fn() };
    const { rerender } = render(<ContentTree {...props} env={ENV} />);
    rerender(<ContentTree {...props} env={other} />);
    expect(await screen.findByText('qa-only')).toBeInTheDocument();

    releaseDev();
    await vi.waitFor(() => expect(calls.filter((c) => c.key === 'xmc.authoring.graphql')).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('dev-only')).not.toBeInTheDocument();
    expect(screen.getByText('qa-only')).toBeInTheDocument();
  });

  describe('Start from', () => {
    const SITES = {
      'xmc.sites.listSites': () => ({ data: [{ id: 's1', name: 'home', displayName: 'Home Site', collectionId: 'c1' }] }),
      'xmc.sites.listCollections': () => ({ data: [{ id: 'c1', name: 'acme' }] }),
    };

    it('re-roots the tree at the picked site, keeping selection by path', async () => {
      TREE['/sitecore/content/acme/home'] = [item('Page', '/sitecore/content/acme/home/Page')];
      const { calls } = setup(['/sitecore/content/acme/home/Page'], undefined, SITES);
      await screen.findByText('media library');
      const picker = screen.getByLabelText('Start from');
      expect(picker).toHaveValue('/sitecore');
      await screen.findByRole('option', { name: 'Home Site' });
      fireEvent.change(picker, { target: { value: '/sitecore/content/acme/home' } });
      expect(await screen.findByText('Page')).toBeInTheDocument();
      expect(screen.queryByText('media library')).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Select /sitecore/content/acme/home/Page' })).toBeChecked();
      expect(screen.getByRole('treeitem', { name: 'Page' })).toHaveAttribute('aria-selected', 'true');
      expect(calls.at(-1)?.params.body.variables.path).toBe('/sitecore/content/acme/home');
      // The pick remounts the picker: it keeps focus, so arrow keys can step on to the next site.
      expect(screen.getByLabelText('Start from')).toHaveFocus();
    });

    it('offers only All content when the sites cannot be listed', async () => {
      setup([], undefined, { ...SITES, 'xmc.sites.listSites': () => ({ status: 500 }) });
      await screen.findByText('content');
      await new Promise((r) => setTimeout(r, 0));
      expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['All content']);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('labels items by display name, with the item name beside it when different', async () => {
    const { client } = fakeClient({ 'xmc.authoring.graphql': () => reply(item('home-page', '/sitecore/home-page', true, 'Home Page')) });
    render(<ContentTree client={client} env={ENV} selectedPaths={[]} onToggle={vi.fn()} />);
    expect(await screen.findByRole('treeitem', { name: 'Home Page' })).toHaveTextContent('home-page');
    expect(screen.getByRole('button', { name: 'Expand Home Page' })).toBeInTheDocument();
  });

  it('shows more children when there is another page', async () => {
    const { client, calls } = fakeClient({
      'xmc.authoring.graphql': (p) =>
        p.body.variables.after === 'c1'
          ? reply(item('b', '/sitecore/b'))
          : { data: { data: { item: { children: { nodes: [item('a', '/sitecore/a')], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } } } },
    });
    render(<ContentTree client={client} env={ENV} selectedPaths={[]} onToggle={vi.fn()} />);
    expect(await screen.findByText(/Showing first 1 items/)).toBeInTheDocument();
    expect(screen.getByRole('treeitem', { name: 'a' })).toHaveAttribute('aria-setsize', '-1');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('b')).toBeInTheDocument();
    expect(screen.getByText('a')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
    // The button is gone, so focus moves to the first added row rather than dropping to the page.
    expect(screen.getByRole('treeitem', { name: 'b' })).toHaveFocus();
    expect(calls.filter((c) => c.key === 'xmc.authoring.graphql').at(-1)?.params.body.variables.after).toBe('c1');
  });

  it('is a tree with one Tab stop that arrow keys, Space and Enter drive', async () => {
    const { onToggle } = setup();
    const content = await screen.findByRole('treeitem', { name: 'content' });
    const media = screen.getByRole('treeitem', { name: 'media library' });
    expect(screen.getByRole('tree')).toHaveAttribute('aria-multiselectable', 'true');
    expect(content).toHaveAttribute('aria-level', '1');
    expect(content).toHaveAttribute('aria-posinset', '1');
    expect(content).toHaveAttribute('aria-expanded', 'false');
    expect(media).not.toHaveAttribute('aria-expanded');
    const tabStops = () => [...document.querySelectorAll('[role=tree] [tabindex]')].filter((el) => el.getAttribute('tabindex') === '0');
    expect(tabStops()).toEqual([content]);

    content.focus();
    fireEvent.keyDown(content, { key: 'ArrowDown' });
    expect(media).toHaveFocus();
    expect(tabStops()).toEqual([media]);
    fireEvent.keyDown(media, { key: 'ArrowUp' });
    expect(content).toHaveFocus();

    fireEvent.keyDown(content, { key: 'ArrowRight' });
    const home = await screen.findByRole('treeitem', { name: 'Home' });
    expect(content).toHaveAttribute('aria-expanded', 'true');
    expect(home).toHaveAttribute('aria-level', '2');
    fireEvent.keyDown(content, { key: 'ArrowRight' });
    expect(home).toHaveFocus();
    fireEvent.keyDown(home, { key: 'ArrowLeft' });
    expect(content).toHaveFocus();
    fireEvent.keyDown(content, { key: 'ArrowLeft' });
    expect(content).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Home')).not.toBeInTheDocument();

    fireEvent.keyDown(content, { key: ' ' });
    expect(onToggle).toHaveBeenCalledWith('/sitecore/content', true);
    fireEvent.keyDown(content, { key: 'Enter' });
    expect(content).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(content, { key: 'End' });
    expect(media).toHaveFocus();
    fireEvent.keyDown(media, { key: 'Home' });
    expect(content).toHaveFocus();
  });
});
