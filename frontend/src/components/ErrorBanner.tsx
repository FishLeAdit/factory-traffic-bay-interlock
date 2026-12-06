import { useErrors } from '../hooks/useErrors';

export function ErrorBanner({ backendDown, streamOffline }: { backendDown: boolean; streamOffline: boolean }) {
  const { errors, dismiss } = useErrors();
  return (
    <div className="banners">
      {backendDown ? (
        <div className="banner banner--danger" role="alert">
          <strong>Backend offline.</strong> Cannot reach the API on :3001. Showing the last known state; retrying every few seconds. Nothing
          sent from here will take effect until it is back.
        </div>
      ) : streamOffline ? (
        <div className="banner banner--warn" role="status">
          <strong>Live stream lost, retrying.</strong> Falling back to polling once a second until it reconnects.
        </div>
      ) : null}
      {errors.map((e) => (
        <div key={e.id} className="banner banner--error" role="alert">
          <div>
            <strong>{e.title}:</strong> {e.text} <span className="mono muted small">[{e.code}]</span>
          </div>
          <button type="button" className="banner__close" aria-label="Dismiss" onClick={() => dismiss(e.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
