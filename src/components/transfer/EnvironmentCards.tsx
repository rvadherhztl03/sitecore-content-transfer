import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/lib/icon';
import type { Env, EnvKind } from '@/lib/sdk';
import { envKind, envLabel } from '@/lib/sdk';
import { SETTINGS_PATH, type EnvSettings } from '@/lib/settings';
import { cn } from '@/lib/utils';
import { mdiDotsVertical } from '@mdi/js';
import { useState } from 'react';

/** The environment's own type (Prod, Staging, QA, Dev, ...); production keeps the warning tone, every other type is neutral. */
export function EnvBadge({ env }: { env: Env }) {
  const label = envLabel(env);
  if (!label) return null;
  const tone = envKind(env) === 'prod' ? 'bg-warning-50 text-warning-600' : 'bg-neutral-bg text-neutral-fg';
  return <span className={cn('inline-flex shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold', tone)}>{label}</span>;
}

/** Why an environment configured `blockAsTarget` can't be picked where the cards pick targets. */
export const BLOCKED_REASON = "Blocked as a target in this environment's settings";

const ROLE_NAMES: Record<EnvKind, string> = { prod: 'production', test: 'test', dev: 'dev' };

/** What a settings change says, in the menu and in its confirmation. */
const changeText = (env: Env, change: Partial<EnvSettings>) =>
  change.blockAsTarget !== undefined
    ? change.blockAsTarget
      ? `Block ${env.name} as a target`
      : `Allow ${env.name} as a target`
    : `Mark ${env.name} as ${ROLE_NAMES[change.role!]}`;

type SettingsProps = { env: Env; onSave(env: Env, change: Partial<EnvSettings>): Promise<void> };

/**
 * The card's settings menu: mark the environment as production, test or dev, or block it as a target. Saving writes to
 * that environment, so it asks first, and changes only that one setting there. Off until its settings have been read.
 */
function SettingsMenu({ env, onSave }: SettingsProps) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Partial<EnvSettings>>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  // ponytail: an environment with no role yet keeps its guess (or dev) when only blocking it: settings need a role.
  const block = { blockAsTarget: !env.blockAsTarget };
  const choices: Partial<EnvSettings>[] = [
    ...(['prod', 'test', 'dev'] as const).filter((r) => r !== env.role).map((r) => ({ role: r })),
    env.role ? block : { role: envKind(env) ?? 'dev', ...block },
  ];
  const save = async () => {
    setSaving(true);
    setError(undefined);
    try {
      await onSave(env, pending!);
      setPending(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Settings for ${env.name}`}
        aria-expanded={open || !!pending}
        disabled={!!env.settings && env.settings !== 'done'}
        className="shrink-0 pointer-coarse:size-11"
        onClick={() => {
          setOpen(!open && !pending);
          setPending(undefined);
        }}
      >
        <Icon path={mdiDotsVertical} className="size-[18px]" aria-hidden="true" />
      </Button>
      {(open || pending) && (
        <div className="basis-full rounded-lg border bg-white p-2 text-sm">
          {pending ? (
            <div role="group" aria-label={changeText(env, pending)} className="flex flex-col gap-2 p-1">
              <span className="font-semibold break-words">{`${changeText(env, pending)}?`}</span>
              <span className="text-muted-foreground text-[13px] leading-normal break-words">
                {`This writes to ${env.name}: the setting is saved as an item at ${SETTINGS_PATH} in its master database.`}
              </span>
              {error && (
                <span role="alert" className="text-danger-600 break-words">{`Couldn't save: ${error}`}</span>
              )}
              <span className="flex gap-2">
                <Button type="button" size="sm" disabled={saving} onClick={save}>
                  {saving ? 'Saving…' : `Save to ${env.name}`}
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => setPending(undefined)}>
                  Cancel
                </Button>
              </span>
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col p-0">
              {choices.map((c) => (
                <li key={changeText(env, c)}>
                  <button
                    type="button"
                    className="hover:bg-neutral-bg focus-visible:ring-primary/50 w-full cursor-pointer rounded-md px-3 py-2 text-left outline-none focus-visible:ring-[3px] pointer-coarse:min-h-11"
                    onClick={() => {
                      setOpen(false);
                      setPending(c);
                    }}
                  >
                    {changeText(env, c).replace(` ${env.name}`, '')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

type Props = {
  legend: string;
  name: string;
  envs: Env[];
  /** Shown but not pickable, with `disabledReason` under the name. */
  disabledIds?: string[];
  disabledReason?: string;
  /** These cards pick where to write: an environment configured `blockAsTarget` isn't pickable. */
  targets?: boolean;
  /** Adds a settings menu to each card (mark as production, test or dev; block as a target), saving to that environment. */
  onSaveSettings?(env: Env, change: Partial<EnvSettings>): Promise<void>;
} & (
  | { multiple?: false; value?: string; onChange(id: string): void }
  /** Checkboxes: any number, kept in the order they were picked. */
  | { multiple: true; value: string[]; onChange(ids: string[]): void }
);

/**
 * Says which environments' settings couldn't be read, with Retry. Until they are, writing to one needs its name typed.
 * `failed`: as useEnvSettings gives it.
 */
export function SettingsAlert({ failed, onRetry }: { failed: { env: Env; error: string }[]; onRetry(): void }) {
  if (!failed.length) return null;
  return (
    <Alert variant="danger">
      <AlertDescription className="flex flex-wrap items-center gap-x-2 break-words">
        {failed.map(({ env, error }) => (
          <span key={env.id} className="basis-full">{`Couldn't read the settings of ${env.name}: ${error}`}</span>
        ))}
        <span>Until they&apos;re read, writing to one needs its name typed.</span>
        <Button type="button" variant="link" size="xs" className="pointer-coarse:h-11" onClick={onRetry}>
          Retry
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** A card of radio options (or checkboxes, with `multiple`), one per environment. Place it in a `flex flex-wrap` row: it grows from a 340px basis. */
export function EnvironmentCards(props: Props) {
  const { legend, name, envs, disabledIds = [], disabledReason, targets, onSaveSettings } = props;
  const picked = props.multiple ? props.value : props.value ? [props.value] : [];
  const pick = (id: string) => {
    if (!props.multiple) return props.onChange(id);
    props.onChange(picked.includes(id) ? picked.filter((p) => p !== id) : [...picked, id]);
  };
  return (
    <fieldset className="m-0 flex min-w-0 flex-[1_1_340px] flex-col gap-2.5 rounded-[14px] border bg-white p-5">
      <legend className="text-muted-foreground px-1.5 text-sm font-semibold tracking-wider uppercase">{legend}</legend>
      {envs.map((env) => {
        const blocked = !!targets && !!env.blockAsTarget;
        const disabled = blocked || disabledIds.includes(env.id);
        const reason = blocked ? BLOCKED_REASON : disabledReason;
        const selected = !disabled && picked.includes(env.id);
        return (
          <div key={env.id} className="flex flex-wrap items-center gap-1.5">
            <label
              className={cn(
                'has-[:focus-visible]:ring-primary/50 flex min-w-0 flex-1 items-center gap-3 rounded-xl border px-4 py-3.5 has-[:focus-visible]:ring-[3px]',
                disabled ? 'cursor-not-allowed opacity-55' : 'cursor-pointer',
                selected ? 'border-primary bg-primary-50 border-[1.5px]' : cn('bg-white', !disabled && 'hover:border-primary-300'),
              )}
            >
              <input
                type={props.multiple ? 'checkbox' : 'radio'}
                name={name}
                value={env.id}
                checked={selected}
                disabled={disabled}
                onChange={() => pick(env.id)}
                className="accent-primary m-0 size-[18px] shrink-0"
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className={cn('text-[15px] break-words', selected ? 'font-semibold' : 'font-medium')} title={env.name}>
                  {env.name}
                </span>
                {disabled && reason ? (
                  <span className="text-muted-foreground text-xs">{reason}</span>
                ) : (
                  env.tenantName && (
                    <span className="text-muted-foreground font-mono text-xs break-all" title={env.tenantName}>
                      {env.tenantName}
                    </span>
                  )
                )}
              </span>
              <EnvBadge env={env} />
            </label>
            {onSaveSettings && <SettingsMenu env={env} onSave={onSaveSettings} />}
          </div>
        );
      })}
    </fieldset>
  );
}
