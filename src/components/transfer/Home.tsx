import { ONE_ENV, listOf } from '@/components/transfer/copy';
import type { FlowStart } from '@/components/transfer/Flow';
import { EnvBadge } from '@/components/transfer/EnvironmentCards';
import { BTN, MAIN } from '@/components/transfer/Layout';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Icon } from '@/lib/icon';
import { deleteSaved, loadSaved, type SavedTransfer } from '@/lib/saved';
import type { Env, SdkClient } from '@/lib/sdk';
import { cn } from '@/lib/utils';
import { mdiChevronDown, mdiDatabaseArrowRight, mdiDownload, mdiHistory, mdiSync, mdiUpload } from '@mdi/js';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';

export type Screen = 'transfer' | 'export' | 'install' | 'history';
/** What Home's cards open: a screen, or a transfer in sync mode (`sync`). */
export type Action = Screen | 'sync';
/** `client`: null until the environments are in. `onOpenSaved`: opens a transfer prefilled from a saved one. */
type Props = {
  client?: SdkClient | null;
  envs: Env[];
  loading: boolean;
  error: string | null;
  onRetry(): void;
  onOpen(action: Action): void;
  onOpenSaved?(start: FlowStart): void;
};

const MISSING_ENV = 'Missing an environment? Grant this app access to it in Cloud Portal, then reopen the app.';

const STEPS = [
  ['Choose a route', 'Where content comes from, and where it goes.'],
  ['Pick content', 'Tick items in the tree or paste paths.'],
  ['Review', 'See exactly what will be written.'],
  ['Watch it run', 'Live progress, step by step.'],
];

const CARDS = [
  {
    screen: 'transfer',
    icon: mdiDatabaseArrowRight,
    title: 'Transfer between environments',
    body: 'Copy items — and everything under them — straight from one environment into another.',
    action: 'Start a transfer',
  },
  {
    screen: 'sync',
    icon: mdiSync,
    title: 'Sync environments',
    body: "Compare two environments and send only what's newer or missing.",
    action: 'Sync environments',
  },
  {
    screen: 'export',
    icon: mdiDownload,
    title: 'Export a package',
    body: 'Download selected items as a .zip you can keep, review, or install later.',
    action: 'Create a package',
  },
  {
    screen: 'install',
    icon: mdiUpload,
    title: 'Install a package',
    body: 'Upload a .zip or .raif package and install it into one of your environments.',
    action: 'Install a package',
  },
  {
    screen: 'history',
    icon: mdiHistory,
    title: 'Transfer history',
    body: 'See what was moved into each environment, who moved it and when.',
    action: 'View history',
  },
] as const;

type Saved = SavedTransfer & { itemId: string };
type List = { status: 'loading' } | { status: 'failed'; error: string } | { status: 'done'; list: Saved[] };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The transfers saved on one environment (their source), loaded when asked: Open prefills a transfer, Delete asks first. */
function SavedTransfers({ client, envs, onOpen }: { client: SdkClient; envs: Env[]; onOpen(start: FlowStart): void }) {
  const [envId, setEnvId] = useState(envs[0]?.id);
  const [state, setState] = useState<List>();
  const [confirm, setConfirm] = useState<string>();
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const env = envs.find((e) => e.id === envId);

  const load = () => {
    if (!env) return;
    setState({ status: 'loading' });
    setDeleteError(null);
    loadSaved(client, env).then(
      (list) => setState({ status: 'done', list }),
      (e) => setState({ status: 'failed', error: message(e) }),
    );
  };
  const remove = async (t: Saved) => {
    setConfirm(undefined);
    setDeleteError(null);
    try {
      await deleteSaved(client, env!, t.itemId);
      setState((s) => (s?.status === 'done' ? { status: 'done', list: s.list.filter((x) => x.itemId !== t.itemId) } : s));
    } catch (e) {
      setDeleteError(`Couldn't delete “${t.name}”: ${message(e)}`);
    }
  };

  return (
    <section aria-labelledby="saved-transfers" className="flex min-w-0 flex-col overflow-hidden rounded-[14px] border bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-[18px]">
        <h2 id="saved-transfers" className="text-base font-semibold">
          Saved transfers
        </h2>
        <span className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="text-muted-foreground">Saved on</span>
            <select
              value={envId}
              onChange={(e) => {
                setEnvId(e.target.value);
                setState(undefined);
                setDeleteError(null);
              }}
              className="focus-visible:ring-primary/50 h-9 max-w-[240px] rounded-lg border bg-white px-2 text-sm outline-none focus-visible:ring-[3px] pointer-coarse:h-11"
            >
              {envs.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </select>
          </label>
          <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" disabled={state?.status === 'loading'} onClick={load}>
            {state ? 'Refresh' : 'Show saved transfers'}
          </Button>
        </span>
      </div>
      {!state ? (
        <p className="text-muted-foreground px-5 py-3.5 text-sm">Name a route and list with Save as transfer… on the Content step, then open it again from here.</p>
      ) : state.status === 'loading' ? (
        <div role="status" aria-label="Loading saved transfers" className="p-5">
          <Skeleton className="h-11" />
        </div>
      ) : state.status === 'failed' ? (
        <div className="p-5">
          <Alert variant="danger">
            <AlertTitle>{`Couldn't load the saved transfers of ${env?.name}`}</AlertTitle>
            <AlertDescription className="break-words">{state.error}</AlertDescription>
          </Alert>
        </div>
      ) : state.list.length === 0 ? (
        <p className="text-muted-foreground px-5 py-3.5 text-sm">{`No transfers saved on ${env?.name} yet.`}</p>
      ) : (
        <ul aria-label={`Saved on ${env?.name}`} className="m-0 list-none divide-y p-0">
          {state.list.map((t) => (
            <li key={t.itemId} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[15px] font-medium break-words">{t.name}</span>
                <span className="text-muted-foreground text-[13px] break-words">
                  {`${t.sourceName} → ${listOf(t.targetNames) || 'no target'} · ${t.trees.length} ${t.trees.length === 1 ? 'item' : 'items'} · saved ${new Date(t.at).toLocaleDateString()}`}
                </span>
              </span>
              {confirm === t.itemId ? (
                <span className="flex flex-wrap items-center gap-2 text-sm">
                  {`Delete “${t.name}”?`}
                  <Button type="button" colorScheme="danger" size="sm" className="pointer-coarse:h-11" onClick={() => void remove(t)}>
                    Delete
                  </Button>
                  <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={() => setConfirm(undefined)}>
                    Keep
                  </Button>
                </span>
              ) : (
                <span className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    className="pointer-coarse:h-11"
                    aria-label={`Open ${t.name}`}
                    onClick={() =>
                      onOpen({ step: 1, sourceId: t.sourceId, targetIds: t.targetIds, trees: t.trees, language: t.language })
                    }
                  >
                    Open
                  </Button>
                  <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" aria-label={`Delete ${t.name}`} onClick={() => setConfirm(t.itemId)}>
                    Delete
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {deleteError && (
        <p role="alert" className="text-danger-600 px-5 pb-3.5 text-sm break-words">
          {deleteError}
        </p>
      )}
    </section>
  );
}

// Package Designer's options (retired in SitecoreAI) and their equivalents here, per Sitecore's migration doc.
const PACKAGE_DESIGNER = [
  ['Add Item', 'This item'],
  ['Add with Subitems', '+ Everything below'],
  ['Overwrite', 'Replace this item only'],
  ['Merge (the entire tree)', 'Replace it and everything below'],
  ['Skip', "Keep what's there"],
];

function PackageDesignerCard() {
  return (
    <details className="group rounded-[14px] border bg-white">
      <summary className="hover:bg-muted/50 flex cursor-pointer list-none items-center justify-between gap-3 rounded-[14px] px-5 py-[18px] [&::-webkit-details-marker]:hidden">
        <span className="text-base font-semibold">Coming from Package Designer?</span>
        <Icon path={mdiChevronDown} className="text-muted-foreground size-5 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="flex flex-col gap-3 px-5 pb-5 text-sm">
        <p className="text-muted-foreground">
          Package Designer is retired in SitecoreAI, and packages can no longer be created or installed there. Transfer copies items straight between
          environments; for the .zip workflow, use <strong>Export a package</strong> and <strong>Install a package</strong> above. Its options map to these:
        </p>
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="text-muted-foreground border-b text-[13px]">
              <th className="py-1.5 pr-3 font-medium">Package Designer</th>
              <th className="py-1.5 font-medium">This app</th>
            </tr>
          </thead>
          <tbody>
            {PACKAGE_DESIGNER.map(([pd, here]) => (
              <tr key={pd} className="border-b last:border-b-0">
                <td className="py-1.5 pr-3">{pd}</td>
                <td className="py-1.5 font-medium">{here}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** The start screen: what to do, which environments the app can reach, and the transfers saved on them. */
export function Home({ client, envs, loading, error, onRetry, onOpen, onOpenSaved }: Props) {
  // The v1 page's "Back to version 2" returns to this extension page.
  const pathname = usePathname();
  const ready = !loading && !error;
  // Export, install and history need one environment; a transfer or sync needs two.
  const canOpen = (screen: Action) => ready && envs.length >= (screen === 'transfer' || screen === 'sync' ? 2 : 1);

  return (
    <main className={cn(MAIN, 'gap-8 pt-10 pb-14')}>
      <section className="flex flex-col gap-2">
        <h1 className="text-[30px] leading-tight font-semibold tracking-tight">What would you like to do?</h1>
        <p className="text-muted-foreground max-w-[680px] text-base">
          Move items between your XM Cloud environments. You pick environments by name — no client IDs, secrets or hosts.
        </p>
      </section>

      <section aria-label="Actions" className="flex flex-wrap gap-5">
        {CARDS.map(({ screen, icon, title, body, action }) => {
          const primary = screen === 'transfer';
          // Only the transfer can be blocked by having too few environments, and says why.
          const note = primary && ready && envs.length < 2;
          return (
            <article
              key={screen}
              className={cn(
                'flex min-w-0 flex-[1_1_240px] flex-col gap-4 rounded-[14px] border bg-white p-6',
                primary && 'border-primary shadow-[0_1px_2px_rgba(20,20,40,0.04),0_8px_24px_rgba(110,63,255,0.08)]',
              )}
            >
              <span className={cn('grid size-12 place-items-center rounded-xl', primary ? 'bg-primary-100 text-primary-700' : 'bg-neutral-bg text-neutral-fg')}>
                <Icon path={icon} className="size-[26px]" aria-hidden="true" />
              </span>
              <div className="flex flex-col gap-1.5">
                <h2 className="text-lg font-semibold">{title}</h2>
                <p className="text-muted-foreground text-sm">{body}</p>
                {note && (
                  <p id="one-env" className="text-warning-600 text-sm">
                    {ONE_ENV}
                  </p>
                )}
              </div>
              <div className="mt-auto">
                <Button
                  type="button"
                  variant={primary ? 'default' : 'outline'}
                  className={BTN}
                  disabled={!canOpen(screen)}
                  aria-describedby={note ? 'one-env' : undefined}
                  onClick={() => onOpen(screen)}
                >
                  {action}
                </Button>
              </div>
            </article>
          );
        })}
      </section>

      <section className="flex flex-wrap items-start gap-5">
        <div className="flex min-w-0 flex-[2_1_460px] flex-col overflow-hidden rounded-[14px] border bg-white">
          <div className="flex items-center justify-between gap-3 border-b px-5 py-[18px]">
            <h2 className="text-base font-semibold">Environments this app can reach</h2>
            {ready && <span className="text-muted-foreground text-[13px]">{envs.length}</span>}
          </div>
          {loading ? (
            <div role="status" aria-label="Loading environments" className="flex flex-col gap-3 p-5">
              <Skeleton className="h-11" />
              <Skeleton className="h-11" />
              <Skeleton className="h-11" />
            </div>
          ) : error ? (
            <div className="p-5">
              <Alert variant="danger">
                <AlertTitle>Couldn&apos;t load environments</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center gap-x-2">
                  <span className="min-w-0 break-words">{error}</span>
                  <Button type="button" variant="link" size="xs" className="pointer-coarse:h-11" onClick={onRetry}>
                    Retry
                  </Button>
                </AlertDescription>
              </Alert>
            </div>
          ) : envs.length === 0 ? (
            <div className="p-5">
              <Alert variant="warning">
                <AlertDescription>{MISSING_ENV}</AlertDescription>
              </Alert>
            </div>
          ) : (
            <>
              <ul aria-label="Environments" className="m-0 list-none divide-y p-0">
                {envs.map((env) => (
                  <li key={env.id} className="flex items-center justify-between gap-3 px-5 py-3.5">
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-[15px] font-medium break-words" title={env.name}>
                        {env.name}
                      </span>
                      {env.tenantName && (
                        <span className="text-muted-foreground font-mono text-xs break-all" title={env.tenantName}>
                          {env.tenantName}
                        </span>
                      )}
                    </span>
                    <EnvBadge env={env} />
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground bg-muted/50 border-t px-5 py-3.5 text-[13px]">{MISSING_ENV}</p>
            </>
          )}
        </div>

        <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-4 rounded-[14px] border bg-white p-5">
          <h2 className="text-base font-semibold">How a transfer works</h2>
          <ol className="m-0 flex list-none flex-col gap-3.5 p-0">
            {STEPS.map(([label, hint], i) => (
              <li key={label} className="flex items-start gap-3">
                <span aria-hidden="true" className="bg-primary-100 text-primary-700 grid size-[26px] shrink-0 place-items-center rounded-full text-[13px] font-semibold">
                  {i + 1}
                </span>
                <span className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium">{label}</span>
                  <span className="text-muted-foreground text-[13px]">{hint}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      </section>

      {client && ready && envs.length >= 2 && onOpenSaved && <SavedTransfers client={client} envs={envs} onOpen={onOpenSaved} />}

      <PackageDesignerCard />

      <p className="text-muted-foreground text-[13px]">
        Need the first version, with client credentials?{' '}
        <Link href={`/v1?back=${encodeURIComponent(pathname ?? '/fullscreen-extension')}`} className="text-primary-600 font-medium underline-offset-2 hover:underline">
          Open version 1 (classic)
        </Link>
      </p>
    </main>
  );
}
