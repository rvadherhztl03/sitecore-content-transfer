import { listOf, skipReason } from '@/components/transfer/copy';
import { ChangesToggle, FieldDiff } from '@/components/transfer/FieldDiff';
import { Note } from '@/components/transfer/Preflight';
import type { LanguagePlan, ProbeState, TargetPlan } from '@/components/transfer/useLanguagePlan';
import { Button } from '@/components/ui/button';
import { Icon } from '@/lib/icon';
import { LANGUAGE_LIMIT, WIDE_NOTE, type LanguageRow } from '@/lib/language';
import type { Env, SdkClient } from '@/lib/sdk';
import { mdiChevronDown, mdiLoading } from '@mdi/js';
import { useState, type ReactNode } from 'react';

/** The language a copy writes: its code (`zh-CN`) and what the app calls it (`Chinese (zh-CN)`). */
export type CopyLanguage = { code: string; label: string };

// Each list shows this many paths until "Show all".
const SHOWN = 20;
const PATH = 'font-mono text-xs [overflow-wrap:anywhere]';
const BTN = 'h-9 rounded-lg px-3 pointer-coarse:h-11';

function Checking({ text }: { text: string }) {
  return (
    <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
      <Icon path={mdiLoading} className="size-4 animate-spin" aria-hidden="true" />
      {text}
    </p>
  );
}

/** A titled list of rows, the first 20 shown until "Show all". */
function Rows({ title, rows, item }: { title: string; rows: LanguageRow[]; item(r: LanguageRow): ReactNode }) {
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-sm font-semibold break-words">{`${title} (${rows.length})`}</h3>
      <ul aria-label={title} className="flex flex-col gap-1">
        {(all ? rows : rows.slice(0, SHOWN)).map((r) => (
          <li key={r.itemId || r.path} className="flex min-w-0 flex-col">
            {item(r)}
          </li>
        ))}
      </ul>
      {rows.length > SHOWN && (
        <Button type="button" variant="outline" size="sm" className={`${BTN} self-start`} aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${rows.length}`}
        </Button>
      )}
    </div>
  );
}

/** Says what keeps an environment's authoring API from the copy, when something does; nothing while it's checked. */
export function ProbeNote({ env, probe }: { env: Env; probe?: ProbeState }) {
  if (probe?.status === 'failed') return <Note tone="danger" title={`Couldn't check what ${env.name}'s authoring API supports: ${probe.error.replace(/\.?$/, '.')} Start stays off.`} />;
  if (probe?.status !== 'done' || !probe.gaps.length) return null;
  return <Note tone="danger" title={`${env.name}'s authoring API can't ${listOf(probe.gaps)}, so the copy can't run there. Start stays off.`} />;
}

type TargetProps = { client?: SdkClient; source: Env; target: Env; language: CopyLanguage; plan?: TargetPlan; probe?: ProbeState; many: boolean };

/** What one target gets: counts, then the versions to add and to update and the skipped items, by reason. */
export function LanguageTarget({ client, source, target, language, plan, probe, many }: TargetProps) {
  // The update rows whose field diff is open, by path.
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const toggle = (path: string) =>
    setOpened((set) => {
      const next = new Set(set);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const title = `${language.label} on ${target.name}`;
  let body: ReactNode;
  if (!plan || plan.status === 'checking') body = <Checking text={`Planning the copy to ${target.name}…`} />;
  else if (plan.status === 'failed') body = <Note tone="danger" title={`Couldn't plan the copy to ${target.name}: ${plan.error.replace(/\.?$/, '.')} Start stays off.`} />;
  else {
    const of = (action: LanguageRow['action']) => plan.rows.filter((r) => r.action === action);
    const [add, update, skip] = [of('add'), of('update'), of('skip')];
    const reasons = [...new Set(skip.map((r) => skipReason(r.reason, language.label, source.name, target.name)))];
    const path = (r: LanguageRow) => (
      <span className={PATH} title={r.path}>
        {r.path}
      </span>
    );
    body = (
      <>
        <p className="text-sm font-medium">{`${add.length} ${add.length === 1 ? 'version' : 'versions'} to add · ${update.length} to update · ${skip.length} skipped`}</p>
        {plan.wide && (
          <Note tone="warning" title={WIDE_NOTE}>
            <span>{`Items below it on ${source.name} may be left out. Copy them in another run, from that folder's children.`}</span>
          </Note>
        )}
        {plan.truncated && !plan.wide && (
          <Note
            tone="warning"
            title={`Only the first ${LANGUAGE_LIMIT.toLocaleString('en-US')} items are copied.`}
          >
            <span>{`Your list covers more than that on ${source.name}. Copy the rest in another run.`}</span>
          </Note>
        )}
        <Rows title="Versions to add" rows={add} item={path} />
        <Rows
          title="Versions to update"
          rows={update}
          item={(r) => (
            <>
              <span className="flex min-w-0 flex-wrap items-center gap-x-2.5">
                {path(r)}
                {client && <ChangesToggle open={opened.has(r.path)} itemPath={r.path} target={many ? target.name : undefined} onClick={() => toggle(r.path)} />}
              </span>
              {client && opened.has(r.path) && (
                <div className="py-1.5">
                  <FieldDiff client={client} source={source} target={target} itemPath={r.path} language={language.code} itemId={r.itemId} />
                </div>
              )}
            </>
          )}
        />
        {reasons.map((reason) => (
          <Rows key={reason} title={`Skipped: ${reason}`} rows={skip.filter((r) => skipReason(r.reason, language.label, source.name, target.name) === reason)} item={path} />
        ))}
      </>
    );
  }
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-3 rounded-[14px] border bg-white p-5">
      <h2 className="text-base font-semibold break-words">{title}</h2>
      <ProbeNote env={target} probe={probe} />
      {body}
    </section>
  );
}

const yes = (v: boolean) => (v ? 'Yes' : 'No');

/** Each environment's probe result, collapsed: what the copy found in its authoring API, for diagnosis. */
export function ApiSupport({ envs, plan }: { envs: Env[]; plan?: LanguagePlan }) {
  return (
    <details className="group rounded-[14px] border bg-white px-4">
      <summary className="flex min-h-12 cursor-pointer items-center justify-between gap-3 text-[15px] font-semibold">
        Authoring API support
        <Icon path={mdiChevronDown} className="text-muted-foreground size-5 transition-transform group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="flex flex-col gap-4 pt-1 pb-4 text-sm">
        {envs.map((env) => {
          const p = plan?.probes[env.id];
          return (
            <div key={env.id} className="flex min-w-0 flex-col gap-1.5">
              <h3 className="font-semibold break-words">{env.name}</h3>
              {p?.status === 'done' ? (
                <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
                  {(
                    [
                      ['Reads an item in a language', yes(p.api.itemLanguageArg)],
                      ["Reports an item's version", yes(p.api.itemVersionField)],
                      ['Adds a version', p.api.addVersion ? `${p.api.addVersion.name}(${p.api.addVersion.inputs.join(', ')})` : 'No mutation found'],
                      ['Deletes a version', p.api.deleteVersion ? `${p.api.deleteVersion.name}(${p.api.deleteVersion.inputs.join(', ')})` : 'No mutation found'],
                      ['updateItem inputs', p.api.updateInputs.join(', ') || 'None found'],
                      ['Item field fields', p.api.itemFieldFields.join(', ') || 'None found'],
                      ['Missing', p.gaps.length ? listOf(p.gaps) : 'Nothing'],
                    ] as const
                  ).map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted-foreground">{k}</dt>
                      <dd className="[overflow-wrap:anywhere]">{v}</dd>
                    </div>
                  ))}
                </dl>
              ) : p?.status === 'failed' ? (
                <p className="text-danger-700 break-words">{`Couldn't check: ${p.error}`}</p>
              ) : (
                <p className="text-muted-foreground">Checking…</p>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}
