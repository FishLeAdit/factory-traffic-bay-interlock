import type {
  CommandResult,
  CreateJunctionBody,
  HealthView,
  HistoryFilters,
  HistoryPage,
  JunctionView,
  OperatorCommandBody,
  SimControllerMode,
  SimResponse,
  TelemetryEventBody,
  TelemetryResult,
} from './types';

/** Mirrors the backend's `{ error: { code, message, details? } }` body. */
export class ApiError extends Error {
  constructor(
    /** HTTP status, or 0 when the request never reached the server. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export interface HttpResult<T> {
  status: number;
  data: T;
}

interface ErrorBody {
  error?: { code?: string; message?: string; details?: unknown };
}

async function send<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<HttpResult<T>> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Cannot reach the backend');
  }

  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON (e.g. a proxy error page while the backend is down); handled below.
    }
  }

  if (!res.ok) {
    const err = (json as ErrorBody | null)?.error;
    // The Vite proxy answers 500/502/504 with an empty or HTML body when the backend is down.
    if (!err && res.status >= 500) throw new ApiError(0, 'NETWORK', 'Cannot reach the backend');
    throw new ApiError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `HTTP ${res.status}`, err?.details);
  }
  return { status: res.status, data: json as T };
}

const get = async <T>(path: string): Promise<T> => (await send<T>('GET', path)).data;

function qs(params: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const api = {
  health: () => get<HealthView>('/health'),

  listJunctions: async () => (await get<{ junctions: JunctionView[] }>('/junctions')).junctions,
  getJunction: async (id: string) => (await get<{ junction: JunctionView }>(`/junctions/${encodeURIComponent(id)}`)).junction,
  createJunction: async (body: CreateJunctionBody) =>
    (await send<{ junction: JunctionView }>('POST', '/junctions', body)).data.junction,

  history: (id: string, f: HistoryFilters) =>
    get<HistoryPage>(`/junctions/${encodeURIComponent(id)}/history${qs({ ...f, limit: f.limit ?? 100 })}`),

  /** Returns the HTTP status too: the stress test shows 200 vs 202 per request. */
  sendTelemetry: (event: TelemetryEventBody) => send<TelemetryResult>('POST', '/telemetry/events', event),
  sendCommand: (id: string, command: OperatorCommandBody) =>
    send<CommandResult>('POST', `/junctions/${encodeURIComponent(id)}/commands`, command),

  controllerReply: (body: { junction_id: string; result: SimResponse; delay_ms?: number }) =>
    send<unknown>('POST', '/controller/ack', body),
  controllerMode: (body: { junction_id: string; mode: SimControllerMode }) => send<unknown>('POST', '/controller/mode', body),
};

export function streamUrl(id: string): string {
  return `/api/junctions/${encodeURIComponent(id)}/stream`;
}

/** Plain-language text for error codes an operator can hit. Falls back to the server's message. */
const FRIENDLY: Record<string, string> = {
  NETWORK: 'The backend is not reachable. Check that it is running; the console will reconnect automatically.',
  TRANSITION_IN_PROGRESS:
    'Rejected: the junction is mid-transition (yellow, all-red, or waiting for the controller to confirm). Wait for it to settle, then retry.',
  EMERGENCY_ACTIVE: 'Rejected: an emergency vehicle has priority. Manual control is unavailable until it clears.',
  JUNCTION_FAULT:
    'Rejected: the junction is in a fault state (DEGRADED / FAIL_SAFE) and held at all-red. Confirm all-red from the controller, then return to automatic.',
  SIGNALS_NOT_CONFIRMED_SAFE:
    'Rejected: the controller has not confirmed all-red yet, so automatic operation cannot resume. Send an ACK for the pending command first.',
  CONTROLLER_OFFLINE: 'The simulated controller is OFFLINE, so it cannot reply. Set the controller mode back to AUTO_ACK or MANUAL.',
  CANNOT_DIVERGE: 'Nothing to diverge from: the last two commands were both ALL-RED. Wait for a signal change, then try again.',
  UNKNOWN_PHASE: 'That phase does not exist on this junction.',
  INVALID_DURATION: 'The manual duration is out of range.',
  DIRECTION_NOT_SERVED: 'This junction has no approach in that direction.',
  JUNCTION_EXISTS: 'A junction with that id already exists.',
  INVALID_CONFIG: 'The server rejected that configuration.',
  JUNCTION_NOT_FOUND: 'That junction no longer exists.',
  CONCURRENT_MODIFICATION: 'The junction changed while your request was processed. Please retry.',
  VALIDATION_ERROR: 'The request was malformed.',
};

export function describeError(err: unknown): string {
  if (err instanceof ApiError) {
    const base = FRIENDLY[err.code] ?? err.message;
    if (err.code === 'VALIDATION_ERROR' && Array.isArray(err.details)) {
      const issues = (err.details as { path: string; message: string }[]).map((i) => `${i.path || 'body'}: ${i.message}`);
      return `${base} ${issues.join('; ')}`;
    }
    if (err.code === 'INVALID_CONFIG' && Array.isArray(err.details)) {
      return `${base} ${(err.details as unknown[]).map(String).join('; ')}.`;
    }
    return base;
  }
  return err instanceof Error ? err.message : 'Unexpected error';
}
