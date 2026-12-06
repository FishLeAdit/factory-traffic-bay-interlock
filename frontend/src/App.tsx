import { useQuery } from '@tanstack/react-query';

type Health = { status: string; time: string };

async function fetchHealth(): Promise<Health> {
  const res = await fetch('/api/health');
  if (!res.ok) throw new Error(`Health check failed: HTTP ${res.status}`);
  return (await res.json()) as Health;
}

export default function App() {
  const health = useQuery({ queryKey: ['health'], queryFn: fetchHealth, refetchInterval: 5000 });

  return (
    <main className="app">
      <h1>Bay Interlock Operator Console</h1>
      <p>
        Backend:{' '}
        {health.isPending ? (
          <span className="muted">checking…</span>
        ) : health.isError ? (
          <span className="bad">offline ({health.error.message})</span>
        ) : (
          <span className="good">{health.data.status}</span>
        )}
      </p>
    </main>
  );
}
