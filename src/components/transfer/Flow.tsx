import { CompareView } from '@/components/transfer/CompareView';
import { ContentTree } from '@/components/transfer/ContentTree';
import { listOf } from '@/components/transfer/copy';
import { backupName, download, localDate } from '@/components/transfer/download';
import { EnvironmentCards, SettingsAlert } from '@/components/transfer/EnvironmentCards';
import type { CopyLanguage } from '@/components/transfer/LanguagePlan';
import { ActionBar, AppHeader, BTN, MAIN, PageHeading } from '@/components/transfer/Layout';
import { ReviewStep, needsProdConfirm, needsTypedConfirm } from '@/components/transfer/ReviewStep';
import { RunView } from '@/components/transfer/RunView';
import { Segmented } from '@/components/transfer/Segmented';
import { SelectionQueue } from '@/components/transfer/SelectionQueue';
import { Stepper } from '@/components/transfer/Stepper';
import { canCopy, languageBackup, useLanguagePlan, useLanguages, type TargetPlan } from '@/components/transfer/useLanguagePlan';
import { settingsStop, useEnvSettings } from '@/components/transfer/useEnvSettings';
import { useDrift, usePreflights, type Preflight } from '@/components/transfer/usePreflight';
import { useRun } from '@/components/transfer/useRun';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { withHistory, type RunRecord } from '@/lib/history';
import { Icon } from '@/lib/icon';
import { languageSteps, runLanguageCopy, type LanguageResult } from '@/lib/language';
import { mergeTrees, newTree } from '@/lib/queue';
import type { Env, SdkClient } from '@/lib/sdk';
import { readPackage } from '@/lib/package';
import { saveTransfer } from '@/lib/saved';
import { readDraft, saveDraft } from '@/lib/urlState';
import { buildReport } from '@/lib/report';
import {
  DATABASE,
  IMPORT_STEP,
  backupTreesFor,
  runExport,
  runImport,
  runTransfer,
  transferSteps,
  type DataTree,
  type MergeStrategy,
  type Scope,
  type TransferTarget,
} from '@/lib/transfer';
import { cn } from '@/lib/utils';
import { mdiArrowRight, mdiSwapHorizontal } from '@mdi/js';
import { useEffect, useRef, useState, type ReactNode } from 'react';

type Mode = 'transfer' | 'export';
/**
 * Where a flow opens, from a saved transfer, a history entry or the URL state. Unknown environment ids count as unpicked,
 * and so does a target blocked in its settings. Back up and publish always start as on a new transfer. `sync` (Sync
 * environments): one target, and Content opens on Compare, which ticks what's newer or missing and can go straight to Review.
 */
export type FlowStart = { step?: number; sourceId?: string; targetIds?: string[]; trees?: DataTree[]; language?: string; sync?: boolean };
/** The step and route, as the user moves; null once a run has ended. */
export type FlowState = { step: number; sourceId?: string; targetIds: string[] };
type Props = { client: SdkClient; mode: Mode; envs: Env[]; onHome(): void; initial?: FlowStart; onState?(state: FlowState | null): void };

const PUBLISH_STEP = 'Publish to Experience Edge';

const exportSteps = (source: Env) => [`Create job on ${source.name}`, 'Package content', 'Download & zip'];

/** What a transfer copies: everything (a package of each item in every language), or one language's versions. */
type Copy = { kind: 'everything' } | { kind: 'language'; language: string };

const COPY_CHOICES = [
  { kind: 'everything', title: 'Everything', hint: 'Each item in every language, as a package.' },
  { kind: 'language', title: 'One language', hint: "Adds or updates one language's versions on items the target already has. Nothing else changes." },
] as const;

// A target the run writes to: what to back up there first and, on Try again of a language copy, the only items to copy.
type LanguageTarget = { env: Env; backup?: DataTree[]; only?: string[] };

/**
 * A language copy's results after a Try again: on each target it retried, what it added, updated and skipped adds to what
 * the earlier runs did, and what still failed is what failed now; the other targets keep their results.
 */
const mergeResults = (before: LanguageResult[], retry: LanguageResult[]): LanguageResult[] =>
  before.map((b) => {
    const r = retry.find((x) => x.target.id === b.target.id);
    return r ? { ...b, added: [...b.added, ...r.added], updated: [...b.updated, ...r.updated], skipped: [...b.skipped, ...r.skipped], failed: r.failed } : b;
  });

/** The transfer and export flow: Route ▸ Content ▸ Review ▸ Run. Owns the route, the queue and the run. */
export function Flow({ client, mode, envs: granted, onHome, initial, onState }: Props) {
  const transfer = mode === 'transfer';
  const sync = transfer && !!initial?.sync;
  // Each environment with its own settings (role, blocked as a target), read when the flow starts.
  const { envs, save: saveSettings, failed, retry, reload } = useEnvSettings(client, granted);
  // Why the last Start stopped short after reading the targets' settings again.
  const [startError, setStartError] = useState<string>();
  const drift = useDrift(client);
  const [step, setStep] = useState(initial?.step ?? 0);
  const [sourceId, setSourceId] = useState<string | undefined>(initial?.sourceId ?? envs[0]?.id);
  // The targets, in the order picked: a transfer writes to each in turn.
  const [targetIds, setTargetIds] = useState<string[]>(initial?.targetIds ?? (envs[1] ? [envs[1].id] : []));
  // Without a list to open, the unsent list this browser kept for the source comes back, with a notice. A sync neither
  // reads nor saves it: its list is only what Compare ticked, and the draft waits for the next normal transfer.
  const [draft] = useState(() => (initial?.trees || sync ? [] : readDraft(initial?.sourceId ?? envs[0]?.id)));
  const [trees, setTrees] = useState<DataTree[]>(initial?.trees ?? draft);
  const [restored, setRestored] = useState(draft.length);
  // The Content step's left panel (transfer only): the tree (`browse`), or a comparison with one target (its id), each
  // opened on first use and kept while switching. A sync opens on its target's (`compare`, whichever target it is by then).
  const [view, setView] = useState(sync ? 'compare' : 'browse');
  const [compared, setCompared] = useState<string[]>([]);
  // The production targets whose box is ticked: a fresh visit to Review needs them ticked again.
  const [prodFor, setProdFor] = useState<string[]>([]);
  // `run` is null unless on the run step.
  const runner = useRun();
  const { run, running } = runner;
  // The export's package, kept for Download package.
  const [zip, setZip] = useState<{ blob: Blob; name: string }>();
  // "Back up <targets> first" (on by default), the backups the current transfer made (in target order) and where its
  // steps sit (see transferSteps).
  const [backupOn, setBackupOn] = useState(true);
  const [backupZips, setBackupZips] = useState<{ target: Env; blob: Blob; name: string }[]>([]);
  // Per target of the run: the step that starts writing to it (its import, or a language copy's write) and the step
  // whose finishing means it got everything (Verify, or the write).
  const [layout, setLayout] = useState<{ firstImport: number; importAt: number[]; doneAt: number[] }>();
  // The target the current run restores, when it is a restore rather than the transfer, and the targets whose backups
  // can still be restored from there (the ones the transfer wrote to, less those restored since).
  const [restoringId, setRestoringId] = useState<string>();
  const [restorable, setRestorable] = useState<string[]>([]);
  // "Publish to Experience Edge when done" (off by default), and whether the current transfer publishes: a restore then
  // publishes too, so the live site goes back as well.
  const [publishOn, setPublishOn] = useState(false);
  const [withPublish, setWithPublish] = useState(false);
  // The pre-flight results the current run started with, for its report: the check only runs on Review.
  const [ranChecks, setRanChecks] = useState<Record<string, Preflight>>();
  // "What to copy" (transfer only). With one language: the language the run copies, the plan Review showed, what it
  // did on each target, and the targets earlier runs of it wrote to (before a Try again that copies only what failed).
  const [copy, setCopy] = useState<Copy>(initial?.language ? { kind: 'language', language: initial.language } : { kind: 'everything' });
  const [ranLanguage, setRanLanguage] = useState<CopyLanguage>();
  const [ranPlans, setRanPlans] = useState<Record<string, TargetPlan>>();
  const [languageResults, setLanguageResults] = useState<LanguageResult[]>();
  const [wroteBefore, setWroteBefore] = useState<string[]>([]);

  // An id that is no longer in `envs` (e.g. after a Retry) counts as unselected, and so does a target that is the source.
  const source = envs.find((e) => e.id === sourceId);
  // In the order picked, but production last: a run that stops partway never leaves it ahead of the others.
  const targets = transfer
    ? targetIds.flatMap((id) => envs.filter((e) => e.id === id && e.id !== sourceId && !e.blockAsTarget)).sort((a, b) => +needsProdConfirm(a) - +needsProdConfirm(b))
    : [];
  // A sync compares with one target.
  const routeOk = !!source && (!transfer || (sync ? targets.length === 1 : targets.length > 0));
  // A language copy deletes nothing, so only a production target needs its name typed.
  const prodOk = targets.every((t) => !needsTypedConfirm(t, copy.kind === 'language' ? [] : trees) || prodFor.includes(t.id));
  const names = listOf(targets.map((t) => t.name));
  // A comparison with a target that's no longer picked falls back to the tree.
  const viewing = targets.some((t) => t.id === view) ? view : view === 'compare' && targets[0] ? targets[0].id : 'browse';
  // Lost the route on a later step (an environment vanished): back to Route, so re-picking a card doesn't
  // jump ahead to the remembered step. Render-phase reset; this pass still shows Route.
  if (!run && !routeOk && step) setStep(0);
  const current = run ? 3 : routeOk ? step : 0;
  // The source's languages, for the language select (one-language copies only).
  const languages = useLanguages(client, transfer && copy.kind === 'language' ? source : undefined);
  const copyLang: CopyLanguage | undefined =
    transfer && copy.kind === 'language' && copy.language
      ? { code: copy.language, label: (languages?.status === 'done' && languages.list.find((l) => l.code === copy.language)?.label) || copy.language }
      : undefined;
  const copyOk = copy.kind === 'everything' || !!copyLang;
  // Checks every target while on Review (transfer only); changing the list there re-checks them. A language copy
  // replaces nothing below an item, so its rows are checked as items, and related content is read in its language.
  const preflights = usePreflights(
    client,
    transfer && current === 2 ? source : undefined,
    targets,
    copyLang ? trees.map((t): DataTree => ({ ...t, mergeStrategy: 'OverrideExistingItem' })) : trees,
    copyLang?.code,
  );
  // What a language copy writes on each target, planned on Review.
  const languagePlan = useLanguagePlan(client, current === 2 && copyLang ? source : undefined, targets, trees, copyLang?.code);
  // What to back up on a target. Without its finished check (still checking, or it failed), every row that can overwrite.
  // A language copy backs up the items it adds or updates there.
  const backupTrees = (t: Env) => {
    if (copyLang) return languageBackup(languagePlan?.targets[t.id]);
    const p = preflights?.[t.id];
    return backupTreesFor(trees, p?.status === 'done' ? p.checks : undefined);
  };
  // While a language copy is still being planned, any target may have something to back up.
  const planning = !!copyLang && targets.some((t) => languagePlan?.targets[t.id]?.status !== 'done');
  const toBackUp = planning ? targets : targets.filter((t) => backupTrees(t).length > 0);

  // Moving to another step puts focus on its heading. Not on first mount, and not into the run: useRun focuses its own.
  const page = useRef<HTMLDivElement>(null);
  const shown = useRef(current);
  useEffect(() => {
    if (shown.current === current) return;
    shown.current = current;
    if (!run) page.current?.querySelector<HTMLElement>('main h1')?.focus();
  }, [current, run]);

  // The list is kept as the source's draft until it's sent. An opened list (a saved transfer, Run again) only once it's
  // edited, so it doesn't replace the draft the source already had.
  useEffect(() => {
    if (!sync && trees !== initial?.trees) saveDraft(sourceId, trees);
  }, [sync, sourceId, trees, initial?.trees]);
  // The route and step go to the URL state; a run that ended clears it, and a successful one its draft too.
  const ended = run?.result;
  const ranFrom = run?.source?.id;
  const hasRun = !!run;
  useEffect(() => {
    if (ended === 'success' && restoringId === undefined && !sync) saveDraft(ranFrom, []);
    if (ended) onState?.(null);
    else if (!hasRun) onState?.({ step: current, sourceId, targetIds });
  }, [ended, ranFrom, restoringId, sync, hasRun, current, sourceId, targetIds, onState]);

  const go = (i: number) => {
    runner.reset();
    setRestoringId(undefined);
    setProdFor([]);
    setStartError(undefined);
    setStep(i);
  };
  const changeSource = (id?: string) => {
    if (id === sourceId) return;
    setSourceId(id);
    // The queued paths may not exist on another source, nor the language; that source's own draft comes back.
    const kept = sync ? [] : readDraft(id);
    setTrees(kept);
    setRestored(kept.length);
    setCopy((c) => (c.kind === 'language' ? { kind: 'language', language: '' } : c));
  };
  // Only offered with one target.
  const swap = () => {
    changeSource(targets[0].id);
    setTargetIds(sourceId ? [sourceId] : []);
  };
  const toggle = (path: string, checked: boolean) =>
    setTrees((t) => (checked ? mergeTrees(t, [newTree(path)]) : t.filter((x) => x.itemPath !== path)));

  // A language copy also waits for its plan, and stays off while an environment can't do it or a target lacks the language.
  // A target whose settings are still being read may turn out to be blocked or production: Start waits for them.
  const canStart =
    routeOk &&
    copyOk &&
    trees.length > 0 &&
    prodOk &&
    !targets.some((t) => t.settings === 'loading') &&
    (!copyLang || canCopy(languagePlan, preflights, targets, copyLang.code));
  // What Start is checked against once its reads are back: anything changed on Review meanwhile needs Start again.
  const route = targets.map((t) => t.id).join('|');
  const latest = useRef({ canStart, trees, route });
  useEffect(() => {
    latest.current = { canStart, trees, route };
  });

  // Runs after withHistory's own onBackup (the run passes it in `cb`), which keeps the backup's name and checksum for Restore from backup.
  const onBackup = (blob: Blob, env: Env) => {
    const pkg = { target: env, blob, name: backupName(env.name) };
    setBackupZips((zips) => [...zips, pkg]);
    download(pkg.blob, pkg.name);
  };

  // Copies one language to the targets. `retry` (Try again): only the targets with failed items, only those items, and
  // no new backup, since the first one still holds what was there before.
  const startLanguage = (src: Env, lang: CopyLanguage, retry?: LanguageResult[]) => {
    const publish = retry ? withPublish : publishOn;
    const plan: LanguageTarget[] = retry
      ? retry.filter((r) => r.failed.length).map((r) => ({ env: r.target, only: r.failed.map((f) => f.itemId) }))
      : targets.map((env) => ({ env, backup: backupOn ? backupTrees(env) : undefined }));
    const envs = plan.map((t) => t.env);
    const { labels, writeAt } = languageSteps(src, envs, lang.label, publish, plan.filter((t) => t.backup?.length).map((t) => t.env));
    setLayout({ firstImport: 0, importAt: writeAt, doneAt: writeAt });
    setWithPublish(publish);
    setRanLanguage(lang);
    setLanguageResults(undefined);
    const record: RunRecord = { kind: 'language', language: lang.code, source: src, targets: envs, importAt: writeAt, items: trees };
    void runner.start(
      { labels, source: src, targets: envs },
      withHistory(client, record, async (cb, signal) => {
        const opts = { source: src, targets: plan, trees, language: lang.code, languageLabel: lang.label, publish };
        const { ok, results } = await runLanguageCopy(client, opts, { ...cb, onBackup: (zip, env) => { cb.onBackup?.(zip, env); onBackup(zip, env); } }, signal);
        // The result screen and the report go on covering every target of the first run.
        setLanguageResults(retry ? mergeResults(retry, results) : results);
        return ok;
      }),
    );
  };

  const start = async () => {
    if (!canStart) return;
    setStartError(undefined);
    if (transfer) {
      // Blocks when a picked item changed on a target since its pre-flight check read it, or a target's settings now
      // block it or ask for its name.
      const [same, fresh] = await Promise.all([drift.pass(preflights, targets), reload!(targets)]);
      const stop = settingsStop(fresh, prodFor, copy.kind === 'language' ? [] : trees);
      if (stop) return setStartError(stop);
      if (!same) return;
      const now = latest.current;
      if (!now.canStart || now.trees !== trees || now.route !== route) return;
    }
    const src = source!;
    setZip(undefined);
    setBackupZips([]);
    setRestoringId(undefined);
    setRestorable([]);
    setWroteBefore([]);
    setRanChecks(preflights);
    setRanLanguage(undefined);
    setLanguageResults(undefined);
    if (copyLang) {
      setRanPlans(languagePlan?.targets);
      return startLanguage(src, copyLang);
    }
    if (!transfer) {
      void runner.start({ labels: exportSteps(src), source: src }, async (cb, signal) => {
        const blob = await runExport(client, { source: src, dataTrees: trees }, cb, signal);
        if (!blob) return false;
        const pkg = { blob, name: `contentTransfer-${src.name}-${localDate()}.zip` };
        setZip(pkg);
        download(pkg.blob, pkg.name);
        return true;
      });
      return;
    }
    const plan: TransferTarget[] = targets.map((env) => ({ env, backup: backupOn ? backupTrees(env) : [] }));
    const publish = publishOn;
    const steps = transferSteps(src, plan, publish);
    // Each target imports two steps after its Copy step, then verifies (see transferSteps).
    const importAt = steps.targetAt.map((at) => at + 2);
    setLayout({ firstImport: steps.firstImport, importAt, doneAt: importAt.map((at) => at + 1) });
    setWithPublish(publish);
    const record: RunRecord = { kind: 'transfer', source: src, targets, importAt, items: trees };
    void runner.start(
      { labels: steps.labels, source: src, targets },
      withHistory(client, record, (cb, signal) =>
        runTransfer(client, { source: src, targets: plan, database: DATABASE, dataTrees: trees, publish }, { ...cb, onBackup: (zip, env) => { cb.onBackup?.(zip, env); onBackup(zip, env); } }, signal),
      ),
    );
  };

  // The targets a run wrote to; for a language copy, every target of its first run, even after a Try again of some.
  const ranTargets = () => (ranLanguage && languageResults?.length ? languageResults.map((r) => r.target) : (run?.targets ?? []));

  // The route, the list, the checks and, once started, the run, as one HTML file. A run reports the route it started with.
  const downloadReport = () => {
    const at = new Date();
    const lang = run ? ranLanguage : copyLang;
    const html = buildReport({
      mode,
      source: run?.source ?? source!,
      targets: run ? ranTargets() : targets,
      trees,
      preflights: run ? ranChecks : preflights,
      run,
      at,
      language: lang && { label: lang.label, plans: run ? ranPlans : languagePlan?.targets, results: run ? languageResults : undefined },
    });
    download(new Blob([html], { type: 'text/html' }), `transfer-report-${localDate(at)}-${at.toTimeString().slice(0, 5).replace(':', '')}.html`);
  };
  const reportButton = (
    <Button type="button" variant="outline" className={BTN} onClick={downloadReport}>
      Download report
    </Button>
  );

  const count = `${trees.length} ${trees.length === 1 ? 'item' : 'items'}`;
  const pair = transfer ? `${source?.name} → ${names}` : (source?.name ?? '');
  const routeText = transfer ? `${pair} · ${DATABASE}${copyLang ? ` · ${copyLang.label} only` : ''}` : pair;
  const steps = [
    { label: 'Route', hint: routeOk ? routeText : transfer ? 'Source and target' : 'Source' },
    { label: 'Content', hint: count },
    { label: 'Review', hint: "Confirm what's written" },
    { label: transfer ? 'Transfer' : 'Export', hint: 'Live progress' },
  ];

  let body: ReactNode;
  let footer: ReactNode = null;
  if (run) {
    const restoring = restoringId !== undefined;
    // Export has no import phase; a transfer can be cancelled until the first target starts importing, and a language
    // copy at any time (it stops before its next item).
    const importStep = restoring ? IMPORT_STEP.import : (layout?.firstImport ?? IMPORT_STEP.transfer);
    const copied = !restoring && ranLanguage ? ranLanguage : undefined;
    const cancellable = !transfer || !!copied || runner.canCancelUntil(importStep);
    // Per target of the run: written to once its import (or write) started (a failed run may have changed it), finished
    // once verified (or written). Targets an earlier run of the same copy wrote to count as written too.
    const ran = restoring ? [] : (run.targets ?? []);
    const status = (at?: number) => (at === undefined ? 'pending' : (run.steps[at]?.status ?? 'pending'));
    const written = [...new Set([...wroteBefore, ...ran.filter((_, k) => status(layout?.importAt[k]) !== 'pending').map((t) => t.id)])];
    const finished = ran.filter((_, k) => status(layout?.doneAt[k]) === 'done');
    // Installs a target's backup back into it, as a fresh run. The targets the transfer wrote to stay restorable from
    // there until their restore succeeds.
    const restore = (tgt: Env) => {
      const pkg = backupZips.find((b) => b.target.id === tgt.id)!;
      if (!restoring) setRestorable(written);
      runner.reset();
      setRestoringId(tgt.id);
      const labels = [`Upload backup to ${tgt.name}`, `Assemble package on ${tgt.name}`, `Import into ${DATABASE}`, 'Verify', ...(withPublish ? [PUBLISH_STEP] : [])];
      void runner.start({ labels, targets: [tgt] }, async (cb, signal) => {
        const { parts, items } = await readPackage(new File([pkg.blob], pkg.name));
        // The transfer was published: publish what the backup puts back, so the live site goes back too.
        const publish = withPublish
          ? items.map((i): DataTree => ({ itemPath: i.path, scope: i.scope as Scope, mergeStrategy: i.mergeStrategy as MergeStrategy }))
          : undefined;
        // After a language copy only that language was published, so only it goes back on the live site: publishing
        // every language would also send the other languages' unpublished edits.
        const ok = await runImport(client, { target: tgt, database: DATABASE, parts, publish, publishLanguages: ranLanguage && [ranLanguage.code] }, cb, signal);
        if (ok) setRestorable((ids) => ids.filter((id) => id !== tgt.id));
        return ok;
      });
    };
    body = (
      <div ref={runner.headingRef} className="flex flex-1 flex-col [&_h1]:outline-none">
        {/* A restore isn't the transfer the report describes. */}
        {!restoring && <div className="mx-auto flex w-full max-w-[1120px] justify-end px-4 pt-5 sm:px-8">{reportButton}</div>}
        <RunView
          kind={restoring ? 'restore' : copied ? 'language' : mode}
          language={ranLanguage?.label}
          results={copied ? languageResults : undefined}
          source={run.source}
          targets={copied ? ranTargets() : run.targets}
          steps={run.steps}
          progress={run.progress}
          logs={run.logs}
          running={run.running}
          result={run.result}
          tookMs={run.tookMs}
          info={run.info}
          onCancel={cancellable ? runner.cancel : undefined}
          onAgain={() => {
            const failed = run.result === 'fail';
            if (restoring && failed) return restore(run.targets![0]);
            // A language copy that failed on some items copies only those again, straight away.
            if (copied && failed && languageResults?.some((r) => r.failed.length)) {
              setWroteBefore(written);
              return startLanguage(run.source!, copied, languageResults);
            }
            if (!failed) setTrees([]);
            // The targets that got the content before the failure aren't sent it again (nor backed up over their backup).
            else if (finished.length) setTargetIds((ids) => ids.filter((id) => !finished.some((t) => t.id === id)));
            go(failed ? 2 : 0);
          }}
          onHome={onHome}
          onDownload={zip ? () => download(zip.blob, zip.name) : undefined}
          backups={backupZips.map((b) => ({
            target: b.target,
            onDownload: () => download(b.blob, b.name),
            // The target being restored has Try again instead.
            onRestore: (restoring ? restorable.filter((id) => id !== restoringId) : written).includes(b.target.id) ? () => restore(b.target) : undefined,
          }))}
          // A language copy says what it did on each target instead.
          finished={ran.length > 1 && !copied ? finished : undefined}
        />
      </div>
    );
  } else if (current === 0) {
    body = (
      <main className={MAIN}>
        {sync ? (
          <PageHeading title="Which environments should match?" sub="Pick the environment with the latest content and the one to bring up to date." />
        ) : transfer ? (
          <PageHeading title="Where is the content going?" sub="Pick the environment to copy from and one or more to copy into." />
        ) : (
          <PageHeading title="Where is the content coming from?" sub="Pick the environment to package content from." />
        )}
        <div className="grid gap-4 md:grid-cols-[1fr_auto_1fr]">
          <EnvironmentCards
            legend="From"
            name="source"
            envs={envs}
            value={source?.id}
            disabledIds={targets.map((t) => t.id)}
            disabledReason={targets.length > 1 ? 'Already a target' : 'Already the target'}
            onChange={changeSource}
            onSaveSettings={saveSettings}
          />
          {transfer && (
            <>
              <div className="flex items-center justify-center">
                {targets.length === 1 ? (
                  <button
                    type="button"
                    aria-label="Swap source and target"
                    onClick={swap}
                    className="focus-visible:ring-primary/50 hover:bg-neutral-bg grid size-12 cursor-pointer place-items-center rounded-full border bg-white shadow-[0_2px_8px_rgba(20,20,40,0.06)] outline-none focus-visible:ring-[3px]"
                  >
                    <Icon path={mdiSwapHorizontal} className="text-primary-600 size-[22px] rotate-90 md:rotate-0" aria-hidden="true" />
                  </button>
                ) : (
                  <Icon path={mdiArrowRight} className="text-primary size-[22px] rotate-90 md:rotate-0" aria-hidden="true" />
                )}
              </div>
              <EnvironmentCards
                multiple
                legend="To"
                name="target"
                envs={envs}
                value={targets.map((t) => t.id)}
                disabledIds={source ? [source.id] : []}
                disabledReason="Already the source"
                targets
                onChange={setTargetIds}
                onSaveSettings={saveSettings}
              />
            </>
          )}
        </div>
        {sync && targets.length > 1 && <p className="text-warning-600 text-sm">Sync sends to one environment: pick one.</p>}
        {transfer && (
          <fieldset className="m-0 flex min-w-0 flex-col gap-2.5 rounded-[14px] border bg-white p-5">
            <legend className="text-muted-foreground px-1.5 text-sm font-semibold tracking-wider uppercase">What to copy</legend>
            <div className="grid gap-2.5 md:grid-cols-2">
              {COPY_CHOICES.map((c) => {
                const selected = copy.kind === c.kind;
                return (
                  <label
                    key={c.kind}
                    className={cn(
                      'has-[:focus-visible]:ring-primary/50 flex cursor-pointer items-start gap-3 rounded-xl border px-4 py-3.5 has-[:focus-visible]:ring-[3px]',
                      selected ? 'border-primary bg-primary-50 border-[1.5px]' : 'hover:border-primary-300 bg-white',
                    )}
                  >
                    <input
                      type="radio"
                      name="copy"
                      value={c.kind}
                      checked={selected}
                      onChange={() => setCopy(c.kind === 'language' ? { kind: 'language', language: '' } : { kind: 'everything' })}
                      className="accent-primary m-0 mt-0.5 size-[18px] shrink-0"
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className={cn('text-[15px] break-words', selected ? 'font-semibold' : 'font-medium')}>{c.title}</span>
                      <span className="text-muted-foreground text-[13px] leading-normal">{c.hint}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            {copy.kind === 'language' &&
              (languages?.status === 'failed' ? (
                <Alert variant="danger">
                  <AlertDescription className="break-words">{`Couldn't list the languages of ${source?.name}: ${languages.error}`}</AlertDescription>
                </Alert>
              ) : (
                <label className="flex max-w-sm flex-col gap-1.5 text-sm font-medium">
                  Language
                  <select
                    value={copy.language}
                    disabled={languages?.status !== 'done'}
                    onChange={(e) => setCopy({ kind: 'language', language: e.target.value })}
                    className="focus-visible:ring-primary/50 h-10 rounded-lg border bg-white px-3 text-sm font-normal outline-none focus-visible:ring-[3px] disabled:opacity-55 pointer-coarse:h-11"
                  >
                    <option value="" disabled>
                      {languages?.status === 'done' ? 'Pick a language' : 'Loading languages…'}
                    </option>
                    {languages?.status === 'done' &&
                      languages.list.map((l) => (
                        <option key={l.code} value={l.code}>
                          {l.label}
                        </option>
                      ))}
                  </select>
                </label>
              ))}
          </fieldset>
        )}
      </main>
    );
    footer = (
      <ActionBar
        summary={
          <>
            {source && <strong className="text-foreground font-semibold break-words">{source.name}</strong>}
            {targets.length > 0 && (
              <>
                <Icon path={mdiArrowRight} className="text-primary size-[18px] shrink-0" aria-hidden="true" />
                <span className="sr-only">to</span>
                <strong className="text-foreground font-semibold break-words">{names}</strong>
                <span className="text-muted-foreground">{`· ${DATABASE}`}</span>
              </>
            )}
          </>
        }
      >
        <Button type="button" variant="outline" className={BTN} onClick={onHome}>
          Back
        </Button>
        <Button type="button" className={BTN} disabled={!routeOk || !copyOk} onClick={() => go(1)}>
          Continue
        </Button>
      </ActionBar>
    );
  } else {
    const summary = (
      <span className="break-words">
        <strong className="text-foreground font-semibold">{count}</strong>
        {` · ${current === 2 ? routeText : pair}`}
      </span>
    );
    if (current === 1) {
      body = (
        <main className={MAIN}>
          {sync ? (
            <PageHeading
              title="Newer and missing items"
              sub={`Ticked: newer on ${source!.name} or missing on ${targets[0].name}. Untick anything you don't want to send.`}
            />
          ) : (
            <PageHeading title="What should be copied?" sub={`Tick items in ${source!.name}, or paste a path. Each item can bring everything under it.`} />
          )}
          <div className="flex flex-wrap items-start gap-5">
            <div className="flex min-w-0 flex-[1_1_400px] flex-col gap-3">
              {transfer && (
                <Segmented
                  label="Pick items by"
                  value={viewing}
                  options={[{ value: 'browse', label: 'Browse' }, ...targets.map((t) => ({ value: t.id, label: `Compare with ${t.name}` }))]}
                  onChange={(v) => {
                    setView(v);
                    if (v !== 'browse') setCompared((ids) => (ids.includes(v) ? ids : [...ids, v]));
                  }}
                />
              )}
              <div hidden={viewing !== 'browse'} className={viewing === 'browse' ? 'flex flex-col' : undefined}>
                <ContentTree
                  client={client}
                  env={source!}
                  title={`Browse ${source!.name}`}
                  selectedPaths={trees.map((t) => t.itemPath)}
                  onToggle={toggle}
                />
              </div>
              {targets
                // A sync's one comparison stays mounted from the start.
                .filter((t) => sync || compared.includes(t.id))
                .map((t) => (
                  <div key={t.id} hidden={viewing !== t.id} className={viewing === t.id ? 'flex flex-col' : undefined}>
                    <CompareView
                      // Another source is another comparison.
                      key={source!.id}
                      client={client}
                      source={source!}
                      target={t}
                      // A sync starts from a site (or all content), not from whatever the list holds.
                      initialPath={sync ? undefined : trees[0]?.itemPath}
                      onAdd={(rows) => setTrees((tr) => mergeTrees(tr, rows))}
                      auto={sync}
                      // Through go, like Review transfer: Review's checks, backup and typed confirmation all still apply.
                      onTransfer={
                        sync
                          ? (rows) => {
                              // Replaces the list, so what was unticked since an earlier Transfer is left out.
                              setTrees(rows);
                              go(2);
                            }
                          : undefined
                      }
                    />
                  </div>
                ))}
            </div>
            <div className="flex min-w-0 flex-[1_1_440px] flex-col gap-3">
              {restored > 0 && trees.length > 0 && (
                <p role="status" className="text-muted-foreground flex flex-wrap items-center gap-x-1 text-sm">
                  {`Restored your unsent list (${restored} ${restored === 1 ? 'item' : 'items'}) ·`}
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="pointer-coarse:h-11"
                    onClick={() => {
                      setTrees([]);
                      setRestored(0);
                    }}
                  >
                    Discard
                  </Button>
                </p>
              )}
              <SelectionQueue
                trees={trees}
                onChange={setTrees}
                languageMode={!!copyLang}
                onSaveAs={
                  transfer
                    ? (name) =>
                        saveTransfer(client, source!, {
                          id: crypto.randomUUID().replace(/-/g, ''),
                          name,
                          at: new Date().toISOString(),
                          sourceId: source!.id,
                          sourceName: source!.name,
                          targetIds: targets.map((t) => t.id),
                          targetNames: targets.map((t) => t.name),
                          trees,
                          language: copyLang?.code,
                        })
                    : undefined
                }
              />
            </div>
          </div>
        </main>
      );
      footer = (
        <ActionBar summary={summary}>
          <Button type="button" variant="outline" className={BTN} onClick={() => go(0)}>
            Back
          </Button>
          <Button type="button" className={BTN} disabled={trees.length === 0} onClick={() => go(2)}>
            {transfer ? 'Review transfer' : 'Review export'}
          </Button>
        </ActionBar>
      );
    } else {
      body = (
        <main className={MAIN}>
          <ReviewStep
            mode={mode}
            source={source!}
            targets={targets}
            database={DATABASE}
            trees={trees}
            prodChecked={prodFor}
            onProdChecked={(t, v) => setProdFor((ids) => (v ? [...ids, t.id] : ids.filter((id) => id !== t.id)))}
            onEdit={() => go(1)}
            preflights={preflights}
            onTreesChange={setTrees}
            backup={
              transfer
                ? { targets: toBackUp.length ? toBackUp : targets, available: toBackUp.length > 0, checked: backupOn, onChange: setBackupOn }
                : undefined
            }
            publish={transfer ? { checked: publishOn, onChange: setPublishOn } : undefined}
            language={copyLang && { ...copyLang, plan: languagePlan }}
            client={client}
            drift={drift.found(preflights)}
          />
        </main>
      );
      footer = (
        <ActionBar summary={summary}>
          {reportButton}
          <Button type="button" variant="outline" className={BTN} onClick={() => go(1)}>
            Back
          </Button>
          <Button type="button" className={BTN} disabled={!canStart || drift.checking} onClick={() => void start()}>
            <Icon path={mdiArrowRight} aria-hidden="true" />
            {copyLang ? 'Start copy' : transfer ? 'Start transfer' : 'Create package'}
          </Button>
        </ActionBar>
      );
    }
  }

  return (
    <div ref={page} className="bg-muted flex min-h-screen flex-col">
      {/* No way out through the header while running (leaving would abort the run), and no Cancel or step links
          once a run exists: RunView's own buttons lead on. */}
      <AppHeader crumb={sync ? 'Sync environments' : transfer ? 'New transfer' : 'New export'} onHome={running ? undefined : onHome} onCancel={run ? undefined : onHome} />
      <Stepper steps={steps} current={current} locked={!!run} onGo={go} />
      {!run && (failed.length > 0 || startError) && (
        <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-3 px-4 pt-5 sm:px-8">
          <SettingsAlert failed={failed} onRetry={retry} />
          {startError && (
            <Alert variant="danger">
              <AlertDescription className="break-words">{startError}</AlertDescription>
            </Alert>
          )}
        </div>
      )}
      {body}
      {footer}
    </div>
  );
}
