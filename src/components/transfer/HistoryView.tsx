import type { FlowStart } from '@/components/transfer/Flow';
import { EnvironmentCards } from '@/components/transfer/EnvironmentCards';
import { ActionBar, AppHeader, BTN, MAIN, PageHeading } from '@/components/transfer/Layout';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { loadHistory, type HistoryEntry } from '@/lib/history';
import { Icon } from '@/lib/icon';
import { sha256 } from '@/lib/package';
import { SCOPES, labelOf, mergesFor } from '@/lib/queue';
import type { Env, SdkClient } from '@/lib/sdk';
import { cn } from '@/lib/utils';
import { mdiArrowRight, mdiChevronDown, mdiRefresh } from '@mdi/js';
import { useEffect, useRef, useState } from 'react';

/**
 * `onOpen`: opens a transfer prefilled from a run (Run again, Send to another environment). `initialEnvId` and
 * `onEnvChange`: the environment shown, kept in the URL state. `onRestore`: opens Install with a run's backup file, checked, and
 * the environment shown as the target.
 */
type Props = {
  client: SdkClient;
  envs: Env[];
  onHome(): void;
  onOpen?(start: FlowStart): void;
  onRestore?(file: File, targetId: string): void;
  initialEnvId?: string;
  onEnvChange?(id: string): void;
};
type State = { entries: HistoryEntry[]; loading: boolean; error: string | null };

const PILL = 'inline-flex shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold';

/** Restore from backup: takes the backup file downloaded before the run, and only that file (checked by its SHA-256). */
function RestoreBackup({ backup, onRestore }: { backup: NonNullable<HistoryEntry['backup']>; onRestore(file: File): void }) {
  const [error, setError] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  // Hashing a big zip takes a while: once the user has left this entry, a late answer neither opens Install nor shows an error.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const check = async (file: File | undefined) => {
    if (!file) return;
    setError(undefined);
    const match = (await sha256(file)) === backup.sha256;
    if (!alive.current) return;
    if (match) onRestore(file);
    else setError(`That isn't the backup taken before this run (expected ${backup.name}). Nothing was changed.`);
  };
  return (
    <>
      <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={() => inputRef.current?.click()}>
        Restore from backup…
      </Button>
      <input
        ref={inputRef}
        type="file"
        accept=".zip"
        aria-label="Backup file"
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          void check(file);
        }}
      />
      <p className="text-muted-foreground w-full text-xs break-words">
        {`Needs the backup downloaded after this run, ${backup.name}. It puts back every item in it as it was before the run, in every language, so later edits to them are lost.`}
      </p>
      {error && (
        <Alert variant="danger" className="w-full">
          <AlertDescription className="break-words">{error}</AlertDescription>
        </Alert>
      )}
    </>
  );
}

type EntryProps = { entry: HistoryEntry; onAgain?(): void; onElsewhere?(): void; onRestore?(file: File): void };

function Entry({ entry, onAgain, onElsewhere, onRestore }: EntryProps) {
  const count = entry.itemCount ?? (entry.items.length || undefined);
  const ok = entry.result === 'success';
  const language = entry.kind === 'language';
  // Only a run that backed this target up first (recorded since Restore from backup) can be undone from here.
  const restorable = !!onRestore && !!entry.backup && entry.kind !== 'install';
  const result = language ? (ok ? 'Language copied' : 'Copy failed') : `${entry.kind === 'install' ? 'Install' : 'Transfer'} ${ok ? 'complete' : 'failed'}`;
  return (
    <li>
      <details className="group">
        <summary className="hover:bg-muted/50 flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1.5 px-5 py-3.5 [&::-webkit-details-marker]:hidden">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex flex-wrap items-center gap-2 text-[15px] font-medium break-words">
              {entry.source ?? 'Package'}
              <Icon path={mdiArrowRight} className="text-primary size-4 shrink-0" aria-hidden="true" />
              <span className="sr-only">to</span>
              {entry.target}
            </span>
            <span className="text-muted-foreground text-[13px] break-words">
              <time dateTime={entry.at}>{new Date(entry.at).toLocaleString()}</time>
              {entry.by && ` · by ${entry.by}`}
              {count !== undefined && ` · ${count} ${count === 1 ? 'item' : 'items'}`}
              {language && ` · ${entry.language} only`}
            </span>
          </span>
          <span className={cn(PILL, ok ? 'bg-success-50 text-success-600' : 'bg-danger-50 text-danger-600')}>{result}</span>
          <Icon path={mdiChevronDown} className="text-muted-foreground size-5 transition-transform group-open:rotate-180" aria-hidden="true" />
        </summary>
        {entry.items.length ? (
          <ul className="m-0 flex list-none flex-col gap-2 px-5 pt-1 pb-4">
            {entry.items.map((t) => (
              <li key={t.itemPath} className="flex flex-col gap-0.5">
                <span className="font-mono text-xs [overflow-wrap:anywhere]">{t.itemPath}</span>
                <span className="text-muted-foreground text-xs">
                  {/* A language copy has no "If it exists" choice. */}
                  {language ? labelOf(SCOPES, t.scope, true) : `${labelOf(SCOPES, t.scope, true)} · ${labelOf(mergesFor(t.scope), t.mergeStrategy, true)}`}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground px-5 pt-1 pb-4 text-sm">The package had no item list.</p>
        )}
        {((onAgain && onElsewhere) || restorable) && (
          <div className="flex flex-wrap gap-2 px-5 pb-4">
            {onAgain && onElsewhere && (
              <>
                <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={onAgain}>
                  Run again
                </Button>
                <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={onElsewhere}>
                  Send to another environment
                </Button>
              </>
            )}
            {restorable && <RestoreBackup backup={entry.backup!} onRestore={onRestore!} />}
          </div>
        )}
      </details>
    </li>
  );
}

/** What was moved into each environment: pick one, and its recorded runs are listed newest first. */
export function HistoryView({ client, envs, onHome, onOpen, onRestore, initialEnvId, onEnvChange }: Props) {
  const [envId, setEnvId] = useState(envs.some((e) => e.id === initialEnvId) ? initialEnvId : envs[0]?.id);
  useEffect(() => {
    if (envId) onEnvChange?.(envId);
  }, [envId, onEnvChange]);
  const [state, setState] = useState<State>({ entries: [], loading: true, error: null });
  const [attempt, setAttempt] = useState(0);
  const env = envs.find((e) => e.id === envId);

  useEffect(() => {
    if (!env) return;
    let alive = true;
    setState({ entries: [], loading: true, error: null });
    loadHistory(client, env).then(
      (entries) => alive && setState({ entries, loading: false, error: null }),
      (e) => alive && setState({ entries: [], loading: false, error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      alive = false;
    };
  }, [client, env, attempt]);

  const { entries, loading, error } = state;
  // A transfer or language copy whose list and source are known can be opened again: into this environment (Run
  // again, on Content) or with no target yet (Send to another environment, on Route). Entries recorded before the
  // source id was kept find their source by name.
  const opener = (e: HistoryEntry) => {
    const src = envs.find((x) => (e.sourceId ? x.id === e.sourceId : x.name === e.source));
    if (!onOpen || !env || e.kind === 'install' || !src || !e.items.length) return {};
    const start = { sourceId: src.id, trees: e.items, language: e.language };
    return {
      onAgain: () => onOpen({ ...start, targetIds: [env.id], step: 1 }),
      onElsewhere: () => onOpen({ ...start, targetIds: [], step: 0 }),
    };
  };
  const count = entries.length === 1 ? '1 run' : `${entries.length} runs`;

  return (
    <div className="bg-muted flex min-h-screen flex-col">
      <AppHeader crumb="Transfer history" onHome={onHome} />
      <main className={MAIN}>
        <PageHeading title="Transfer history" sub="See what was moved into each environment, who moved it and when." />
        <div className="flex flex-wrap items-start gap-5">
          <EnvironmentCards legend="Environment" name="history-env" envs={envs} value={env?.id} onChange={setEnvId} />
          {env && (
            <section aria-labelledby="history-runs" className="flex min-w-0 flex-[2_1_460px] flex-col overflow-hidden rounded-[14px] border bg-white">
              <div className="flex items-center justify-between gap-3 border-b px-5 py-[18px]">
                <h2 id="history-runs" className="text-base font-semibold break-words">{`Runs into ${env.name}`}</h2>
                <span className="flex shrink-0 items-center gap-3">
                  {!loading && !error && <span className="text-muted-foreground text-[13px]">{count}</span>}
                  {/* A run is saved in the background just after it ends, so it can land after this list loaded. */}
                  <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" disabled={loading} onClick={() => setAttempt((n) => n + 1)}>
                    <Icon path={mdiRefresh} className="size-4" aria-hidden="true" />
                    Refresh
                  </Button>
                </span>
              </div>
              {loading ? (
                <div role="status" aria-label="Loading history" className="flex flex-col gap-3 p-5">
                  <Skeleton className="h-11" />
                  <Skeleton className="h-11" />
                  <Skeleton className="h-11" />
                </div>
              ) : error ? (
                <div className="p-5">
                  <Alert variant="danger">
                    <AlertTitle>{`Couldn't load the history of ${env.name}`}</AlertTitle>
                    <AlertDescription className="flex flex-wrap items-center gap-x-2">
                      <span className="min-w-0 break-words">{error}</span>
                      <Button type="button" variant="link" size="xs" className="pointer-coarse:h-11" onClick={() => setAttempt((n) => n + 1)}>
                        Retry
                      </Button>
                    </AlertDescription>
                  </Alert>
                </div>
              ) : entries.length === 0 ? (
                <p className="text-muted-foreground p-5 text-sm">{`No runs recorded in ${env.name} yet.`}</p>
              ) : (
                <ul aria-label={`Runs into ${env.name}`} className="m-0 list-none divide-y p-0">
                  {entries.map((e) => (
                    <Entry key={e.id} entry={e} {...opener(e)} onRestore={onRestore && env && ((file) => onRestore(file, env.id))} />
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      </main>
      <ActionBar summary={null}>
        <Button type="button" variant="outline" className={BTN} onClick={onHome}>
          Back
        </Button>
      </ActionBar>
    </div>
  );
}
