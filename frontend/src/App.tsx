import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiError, api } from './api/client';
import { AuditLog } from './components/AuditLog';
import { ErrorBanner } from './components/ErrorBanner';
import { IntersectionView } from './components/IntersectionView';
import { CreateJunctionForm, JunctionSelector } from './components/JunctionSelector';
import { SimulationPanel } from './components/SimulationPanel';
import { StatusPanel } from './components/StatusPanel';
import { StressTestButton } from './components/StressTestButton';
import { Panel, PanelSkeleton, Skeleton } from './components/ui';
import { useJunctionStream } from './hooks/useJunctionStream';
import { useServerNow } from './hooks/useServerClock';

export default function App() {
  const [selected, setSelected] = useState<string | null>(null);

  const health = useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 3000, retry: false });
  const list = useQuery({ queryKey: ['junctions'], queryFn: api.listJunctions, refetchInterval: 3000, retry: false });

  // Fall back to the first junction when nothing (or something that no longer exists) is selected.
  const known = list.data;
  const activeId = selected && (!known || known.some((j) => j.id === selected)) ? selected : (known?.[0]?.id ?? null);

  const stream = useJunctionStream(activeId);
  const now = useServerNow(stream.junction, stream.receivedAt);
  const junction = stream.junction;

  const backendDown =
    health.isError || (stream.error instanceof ApiError && stream.error.isNetwork) || (list.isError && list.error instanceof ApiError && list.error.isNetwork);
  const waiting = activeId === null ? list.isPending : stream.isPending;

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>Bay Interlock Operator Console</h1>
          <p className="muted small">Factory traffic &amp; bay interlock: simulation and monitoring</p>
        </div>
        <div className="topbar__status" aria-live="polite">
          <span className={`dot ${health.isError ? 'dot--offline' : health.isPending ? 'dot--unknown' : 'dot--online'}`} />
          {health.isError ? 'API offline' : health.isPending ? 'Checking API…' : 'API online'}
          <span className={`dot ${stream.offline ? 'dot--offline' : 'dot--online'}`} />
          {stream.offline ? 'polling' : 'live (SSE)'}
        </div>
      </header>

      <ErrorBanner backendDown={backendDown} streamOffline={!backendDown && activeId !== null && stream.offline} />

      <div className="selector-row">
        <JunctionSelector junctions={list.data} selectedId={activeId} loading={list.isPending} onSelect={setSelected} />
        <CreateJunctionForm onCreated={(j) => setSelected(j.id)} />
      </div>

      {!junction ? (
        <div className="grid">
          <Panel title={waiting ? 'Loading junction…' : 'No junction'} className="panel--wide">
            {waiting ? (
              <>
                <Skeleton height={260} />
                <PanelSkeleton rows={6} />
              </>
            ) : (
              <p className="muted">{backendDown ? 'Waiting for the backend…' : 'Select or create a junction to begin.'}</p>
            )}
          </Panel>
        </div>
      ) : (
        <>
          <div className="grid">
            <div className="col">
              <Panel title={`${junction.name} (${junction.id})`}>
                <IntersectionView junction={junction} />
              </Panel>
              <Panel title="Status">
                <StatusPanel junction={junction} now={now} />
              </Panel>
              <Panel title="Stress test">
                <StressTestButton key={junction.id} junction={junction} />
              </Panel>
            </div>
            <div className="col">
              <Panel title="Simulation">
                <SimulationPanel key={junction.id} junction={junction} />
              </Panel>
            </div>
          </div>
          <Panel title="Audit log (append-only)" className="panel--wide">
            <AuditLog key={junction.id} junctionId={junction.id} offline={stream.offline} />
          </Panel>
        </>
      )}
    </div>
  );
}
