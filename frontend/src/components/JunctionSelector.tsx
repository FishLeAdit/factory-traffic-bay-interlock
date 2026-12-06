import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { JunctionView } from '../api/types';
import { useApiMutation } from '../hooks/useApiMutation';
import { ModePill } from './ui';

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function CreateJunctionForm({ onCreated }: { onCreated: (j: JunctionView) => void }) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const qc = useQueryClient();

  const create = useApiMutation(
    'Create junction',
    (body: { id: string; name: string }) => api.createJunction(body),
    (junction) => {
      // Put it in the list cache first so selecting it doesn't flicker back to the first junction.
      qc.setQueryData<JunctionView[]>(['junctions'], (old) => [...(old ?? []).filter((j) => j.id !== junction.id), junction]);
      qc.setQueryData(['junction', junction.id], junction);
      setId('');
      setName('');
      onCreated(junction);
    },
  );

  const idValid = ID_PATTERN.test(id.trim());
  const canSubmit = idValid && name.trim() !== '' && !create.isPending;

  return (
    <form
      className="create"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) create.mutate({ id: id.trim(), name: name.trim() });
      }}
    >
      <label className="field">
        <span>New junction id</span>
        <input
          value={id}
          onChange={(e) => setId(e.target.value)}
          placeholder="junction-b"
          aria-invalid={id !== '' && !idValid}
          title="Letters, digits, - or _, up to 64 characters"
        />
      </label>
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Junction B" maxLength={100} />
      </label>
      <button type="submit" disabled={!canSubmit}>
        {create.isPending ? 'Creating…' : 'Create junction'}
      </button>
    </form>
  );
}

export function JunctionSelector({
  junctions,
  selectedId,
  loading,
  onSelect,
}: {
  junctions: JunctionView[] | undefined;
  selectedId: string | null;
  loading: boolean;
  onSelect: (id: string) => void;
}) {
  if (loading && !junctions) return <div className="selector"><span className="muted">Loading junctions…</span></div>;
  return (
    <nav className="selector" aria-label="Junctions">
      {(junctions ?? []).map((j) => (
        <button
          key={j.id}
          type="button"
          className={`tab ${j.id === selectedId ? 'tab--on' : ''}`}
          aria-current={j.id === selectedId ? 'true' : undefined}
          onClick={() => onSelect(j.id)}
        >
          <span className="tab__name">{j.name}</span>
          <span className="tab__id mono">{j.id}</span>
          <ModePill mode={j.mode} />
        </button>
      ))}
      {junctions?.length === 0 ? <span className="muted">No junctions yet. Create one →</span> : null}
    </nav>
  );
}
