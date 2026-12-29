import { Flow, type FlowStart, type FlowState } from '@/components/transfer/Flow';
import { HistoryView } from '@/components/transfer/HistoryView';
import { Home, type Screen } from '@/components/transfer/Home';
import { InstallFlow } from '@/components/transfer/InstallFlow';
import { AppHeader } from '@/components/transfer/Layout';
import type { SdkClient } from '@/lib/sdk';
import { readUrlState, saveUrlState, type UrlState } from '@/lib/urlState';
import { useEnvironments } from '@/utils/hooks/useEnvironments';
import { useCallback, useEffect, useState } from 'react';

/**
 * The full-screen app: Home, or one of the flows. Going Home drops the flow, so the next open starts fresh. Where the
 * user is goes to the host's URL state, and a reload reopens it.
 */
export function App({ client }: { client: SdkClient | null }) {
  const { envs, loading, error, retry } = useEnvironments(client);
  const [screen, setScreen] = useState<Screen | 'home'>('home');
  // What the flow opens with (a saved transfer, a history entry, the URL state), and the history's environment.
  const [start, setStart] = useState<FlowStart>();
  const [historyEnv, setHistoryEnv] = useState<string>();
  // The backup file and target Restore from backup in History opens Install with.
  const [restore, setRestore] = useState<{ file: File; targetId: string }>();
  // The URL state read at startup: undefined while reading, null once applied (or when there's none).
  const [reopen, setReopen] = useState<UrlState | null>();
  useEffect(() => {
    if (client) void readUrlState(client).then(setReopen);
  }, [client]);

  const home = () => {
    setScreen('home');
    setStart(undefined);
    setRestore(undefined);
    if (client) saveUrlState(client, null);
  };
  // The flows capture their defaults when they mount, so they only mount once the environments are in.
  const ready = !!client && !loading && !error;
  // Environments reloading under an open flow: back to Home, so the flow remounts with the new list.
  if (screen !== 'home' && !ready) {
    setScreen('home');
    setRestore(undefined);
  }

  // Opens a screen; environment ids this app can no longer reach are dropped.
  const open = useCallback(
    (to: Screen, from?: FlowStart) => {
      const known = (id?: string) => !!id && envs.some((e) => e.id === id);
      setStart(from && { ...from, sourceId: known(from.sourceId) ? from.sourceId : undefined, targetIds: from.targetIds?.filter(known) });
      setScreen(to);
    },
    [envs],
  );

  // Reopens the saved screen once the environments are in, unless the user already left Home.
  useEffect(() => {
    if (!ready || !reopen) return;
    setReopen(null);
    if (screen !== 'home' || envs.length < (reopen.screen === 'transfer' ? 2 : 1)) return;
    if (reopen.screen === 'history') {
      setHistoryEnv(reopen.envId);
      setScreen('history');
    } else open(reopen.screen, { step: reopen.step, sourceId: reopen.sourceId, targetIds: reopen.targetIds });
  }, [ready, reopen, screen, envs, open]);

  const onFlowState = useCallback(
    (s: FlowState | null) => {
      if (!client || (screen !== 'transfer' && screen !== 'export')) return;
      saveUrlState(client, s && { screen, step: s.step, sourceId: s.sourceId, ...(screen === 'transfer' ? { targetIds: s.targetIds } : {}) });
    },
    [client, screen],
  );
  const onHistoryEnv = useCallback((envId: string) => client && saveUrlState(client, { screen: 'history', envId }), [client]);

  if (client && ready && screen !== 'home') {
    if (screen === 'install') return <InstallFlow client={client} envs={envs} onHome={home} initial={restore} />;
    if (screen === 'history')
      return (
        <HistoryView
          client={client}
          envs={envs}
          onHome={home}
          initialEnvId={historyEnv}
          onEnvChange={onHistoryEnv}
          onOpen={envs.length >= 2 ? (s) => open('transfer', s) : undefined}
          onRestore={(file, targetId) => {
            setRestore({ file, targetId });
            setScreen('install');
          }}
        />
      );
    return <Flow client={client} mode={screen} envs={envs} onHome={home} initial={start} onState={onFlowState} />;
  }

  return (
    <div className="bg-muted flex min-h-screen flex-col">
      {/* A chip saying "0 environments connected" would read as a success. */}
      <AppHeader envCount={ready && envs.length > 0 ? envs.length : undefined} />
      <Home
        client={ready ? client : null}
        envs={envs}
        loading={loading}
        error={error}
        onRetry={retry}
        // ponytail: a sync's URL state is saved as a plain transfer, so a reload reopens it as one; persist `sync` if that matters.
        onOpen={(s) => (s === 'sync' ? open('transfer', { sync: true }) : open(s))}
        onOpenSaved={(s) => open('transfer', s)}
      />
    </div>
  );
}
