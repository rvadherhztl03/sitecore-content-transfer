import { EnvironmentCards, SettingsAlert } from '@/components/transfer/EnvironmentCards';
import { ImportPanel, type LoadedPackage } from '@/components/transfer/ImportPanel';
import { ActionBar, AppHeader, BTN, MAIN, PageHeading } from '@/components/transfer/Layout';
import { TypedConfirm, needsTypedConfirm } from '@/components/transfer/ReviewStep';
import { RunView } from '@/components/transfer/RunView';
import { useEnvSettings } from '@/components/transfer/useEnvSettings';
import { useRun } from '@/components/transfer/useRun';
import { Button } from '@/components/ui/button';
import { withHistory, type RunRecord } from '@/lib/history';
import { Icon } from '@/lib/icon';
import type { Env, SdkClient } from '@/lib/sdk';
import { DATABASE, IMPORT_STEP, runImport, type DataTree, type MergeStrategy, type Scope } from '@/lib/transfer';
import { mdiArrowRight } from '@mdi/js';
import { useState } from 'react';

/** `initial`: a package file and target to start with (Restore from backup in History); the usual checks still apply. */
type Props = { client: SdkClient; envs: Env[]; onHome(): void; initial?: { file: File; targetId: string } };

/** Install a .zip or .raif package into a chosen environment: one screen, then the run. Owns the package, the target and the run. */
export function InstallFlow({ client, envs: granted, onHome, initial }: Props) {
  // Each environment with its own settings (role, blocked as a target).
  const { envs, failed, retry } = useEnvSettings(client, granted);
  const [pkg, setPkg] = useState<LoadedPackage | null>(null);
  // Bumped to give ImportPanel a fresh, empty state; it owns what its file card shows.
  const [fresh, setFresh] = useState(0);
  const [targetId, setTargetId] = useState(initial?.targetId);
  // The target id whose name was typed to confirm, cleared whenever the target changes.
  const [prodFor, setProdFor] = useState<string | null>(null);
  // `run` is null until Install package is clicked.
  const runner = useRun();
  const { run, running } = runner;

  // An id that is no longer in `envs` counts as unselected, and so does one blocked as a target.
  const target = envs.find((e) => e.id === targetId && !e.blockAsTarget);
  const prodChecked = !!target && prodFor === target.id;
  // The package's rows, as written: one that replaces everything below an item asks for the target's name too.
  const rows = (pkg?.items ?? []).map((i): DataTree => ({ itemPath: i.path, scope: i.scope as Scope, mergeStrategy: i.mergeStrategy as MergeStrategy }));
  const canStart = !!pkg && !!target && target.settings !== 'loading' && !(needsTypedConfirm(target, rows) && !prodChecked);

  const pickTarget = (id: string) => {
    setTargetId(id);
    setProdFor(null);
  };

  const start = () => {
    if (!canStart) return;
    const tgt = target!;
    const { parts, items } = pkg!;
    // A bare .raif has no item list, so there is no count to show.
    const itemCount = items.length || undefined;
    const record: RunRecord = {
      kind: 'install',
      targets: [tgt],
      importAt: [IMPORT_STEP.import],
      items: rows,
      itemCount,
    };
    void runner.start(
      {
        labels: ['Upload package', `Assemble package on ${tgt.name}`, `Import into ${DATABASE}`, 'Verify'],
        targets: [tgt],
        info: { chunkCount: parts.reduce((n, p) => n + p.chunks.length, 0), itemCount },
      },
      withHistory(client, record, (cb, signal) => runImport(client, { target: tgt, database: DATABASE, parts }, cb, signal)),
    );
  };

  const again = () => {
    // A failed run goes back to the screen as it was; a finished one starts over.
    if (run?.result !== 'fail') {
      setPkg(null);
      setFresh((n) => n + 1);
      setTargetId(undefined);
    }
    // Writing to production again needs a new confirmation either way.
    setProdFor(null);
    runner.reset();
  };

  const count = !pkg ? 'No package' : pkg.items.length === 1 ? '1 item' : pkg.items.length ? `${pkg.items.length} items` : 'No item list';

  return (
    <div className="bg-muted flex min-h-screen flex-col">
      {/* No way out through the header while running (leaving would abort the run), and no Cancel once a run
          exists: RunView's own buttons lead on. */}
      <AppHeader crumb="Install a package" onHome={running ? undefined : onHome} onCancel={run ? undefined : onHome} />
      {/* The screen stays mounted (hidden) during a run: ImportPanel keeps the loaded package for a retry. */}
      <main hidden={!!run} className={MAIN}>
        <PageHeading title="Install a package" sub="Choose a package, check what's inside, and pick where it goes." />
        <div className="flex flex-wrap items-start gap-5">
          <div className="flex min-w-0 flex-[1.2_1_420px] flex-col">
            {/* The initial file only until a new install starts over. */}
            <ImportPanel key={fresh} initialFile={fresh ? undefined : initial?.file} onPackage={setPkg} />
          </div>
          <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-4">
            {/* The cards' fieldset has a flex-basis meant for a row; a plain wrapper keeps it from setting a height here. */}
            <div>
              <EnvironmentCards legend="Install into" name="target" envs={envs} value={target?.id} targets onChange={pickTarget} />
            </div>
            <SettingsAlert failed={failed} onRetry={retry} />
            {/* Not during a run: Try again or a new install asks for the name again. Keyed by target: each needs its own. */}
            {!run && target && needsTypedConfirm(target, rows) && (
              <TypedConfirm key={target.id} target={target} trees={rows} onChange={(v) => setProdFor(v ? target.id : null)} />
            )}
          </div>
        </div>
      </main>
      {run ? (
        <div ref={runner.headingRef} className="flex flex-1 flex-col [&_h1]:outline-none">
          <RunView
            kind="install"
            targets={run.targets}
            steps={run.steps}
            progress={run.progress}
            logs={run.logs}
            running={run.running}
            result={run.result}
            tookMs={run.tookMs}
            info={run.info}
            // Cancel is offered until the target starts importing; after that it finishes on its own.
            onCancel={runner.canCancelUntil(IMPORT_STEP.import) ? runner.cancel : undefined}
            onAgain={again}
            onHome={onHome}
          />
        </div>
      ) : (
        <ActionBar
          summary={
            <>
              <strong className="text-foreground font-semibold break-words">{count}</strong>
              {target && (
                <>
                  <Icon path={mdiArrowRight} className="text-primary size-[18px] shrink-0" aria-hidden="true" />
                  <span className="sr-only">to</span>
                  <strong className="text-foreground font-semibold break-words">{target.name}</strong>
                  <span className="text-muted-foreground">{`· ${DATABASE}`}</span>
                </>
              )}
            </>
          }
        >
          <Button type="button" variant="outline" className={BTN} onClick={onHome}>
            Back
          </Button>
          <Button type="button" className={BTN} disabled={!canStart} onClick={start}>
            Install package
          </Button>
        </ActionBar>
      )}
    </div>
  );
}
