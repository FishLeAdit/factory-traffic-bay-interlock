import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { CreateJunctionBody, JunctionView, TimingOverrides } from '../api/types';
import { useApiMutation } from '../hooks/useApiMutation';
import { ModePill } from './ui';

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** Optional timing fields, in seconds. Blank = server default. The server enforces the floors. */
const TIMING_FIELDS: { key: keyof TimingOverrides; label: string; placeholder: string }[] = [
  { key: 'yellow_ms', label: 'Yellow (≥ 5 s)', placeholder: '5' },
  { key: 'all_red_ms', label: 'All-red (≥ 2 s)', placeholder: '2' },
  { key: 'min_green_ms', label: 'Min green (s)', placeholder: '10' },
  { key: 'max_green_ms', label: 'Max green (s)', placeholder: '60' },
];

type TimingInputs = Record<keyof TimingOverrides, string>;
const EMPTY_TIMINGS: TimingInputs = { yellow_ms: '', all_red_ms: '', min_green_ms: '', max_green_ms: '' };

function toTimings(inputs: TimingInputs): TimingOverrides | undefined {
  const out: TimingOverrides = {};
  for (const { key } of TIMING_FIELDS) {
    const raw = inputs[key].trim();
    if (raw !== '') out[key] = Math.round(Number(raw) * 1000);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * "+ New junction" expands an inline form: id, name, and optional timings (brief §3D:
 * create/configure). Unsafe values are deliberately not blocked here: the server rejects them
 * with 400 and the reason is shown in the error banner, which demonstrates the safety floor.
 */
export function CreateJunctionForm({ onCreated }: { onCreated: (j: JunctionView) => void }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [timings, setTimings] = useState<TimingInputs>(EMPTY_TIMINGS);
  const qc = useQueryClient();

  const create = useApiMutation(
    'Create junction',
    (body: CreateJunctionBody) => api.createJunction(body),
    (junction) => {
      // Put it in the list cache first so selecting it doesn't flicker back to the first junction.
      qc.setQueryData<JunctionView[]>(['junctions'], (old) => [...(old ?? []).filter((j) => j.id !== junction.id), junction]);
      qc.setQueryData(['junction', junction.id], junction);
      setId('');
      setName('');
      setTimings(EMPTY_TIMINGS);
      setOpen(false);
      onCreated(junction);
    },
  );

  const numbersValid = TIMING_FIELDS.every(({ key }) => timings[key].trim() === '' || Number.isFinite(Number(timings[key])));
  const idValid = ID_PATTERN.test(id.trim());
  const canSubmit = idValid && name.trim() !== '' && numbersValid && !create.isPending;

  if (!open) {
    return (
      <button type="button" className="btn-primary" onClick={() => setOpen(true)}>
        + New junction
      </button>
    );
  }

  return (
    <form
      className="create"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        const t = toTimings(timings);
        create.mutate({ id: id.trim(), name: name.trim(), ...(t ? { timings: t } : {}) });
      }}
    >
      <div className="create__row">
        <label className="field">
          <span>Junction id</span>
          <input
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="junction-b"
            aria-invalid={id !== '' && !idValid}
            title="Letters, digits, - or _, up to 64 characters"
            autoFocus
          />
        </label>
        <label className="field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Junction B" maxLength={100} />
        </label>
      </div>
      <fieldset className="create__timings">
        <legend>Timings (optional; blank = default)</legend>
        {TIMING_FIELDS.map(({ key, label, placeholder }) => (
          <label key={key} className="field">
            <span>{label}</span>
            <input
              value={timings[key]}
              onChange={(e) => setTimings((t) => ({ ...t, [key]: e.target.value }))}
              inputMode="decimal"
              placeholder={placeholder}
              aria-invalid={timings[key].trim() !== '' && !Number.isFinite(Number(timings[key]))}
            />
          </label>
        ))}
      </fieldset>
      <div className="create__row">
        <button type="submit" className="btn-primary" disabled={!canSubmit}>
          {create.isPending ? 'Creating…' : 'Create junction'}
        </button>
        <button type="button" className="btn-quiet" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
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
  if (loading && !junctions) {
    return (
      <div className="selector">
        <span className="muted">Loading junctions…</span>
      </div>
    );
  }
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
