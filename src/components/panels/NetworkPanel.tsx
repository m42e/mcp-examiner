import { useEffect, useState } from "react";
import { AlertTriangle, Network, RefreshCw } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../../lib/errors";
import type { HttpObservation } from "../../contracts";

export function NetworkPanel({
  serverName,
  connected,
}: {
  serverName: string;
  connected: boolean;
}) {
  const [observations, setObservations] = useState<HttpObservation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function refresh() {
    setLoading(true);
    setError(null);
    try {
      setObservations(await invoke<HttpObservation[]>("http_observations", {
        request: { serverName },
      }));
    } catch (refreshError) {
      setError(errorText(refreshError));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [serverName, connected]);

  return (
    <div className="protocol-panel">
      <div className="panel-heading-row">
        <div>
          <span className="eyebrow">Streamable HTTP</span>
          <h2>Network observations</h2>
        </div>
        <button className="secondary-button" type="button" onClick={refresh} disabled={loading}>
          <RefreshCw className={loading ? "spin" : ""} size={15} /> Refresh
        </button>
      </div>
      {error && <p className="automation-error"><AlertTriangle size={14} /> {error}</p>}
      {observations.length > 0 ? (
        <div className="protocol-events">
          {observations.map((event) => (
            <details key={event.sequence}>
              <summary>
                <span>#{event.sequence}</span>
                <small>{event.elapsedMs} ms</small>
                <b>{event.method}</b>
                <code className={event.error ? "network-failed" : ""}>
                  {event.status ?? event.responseKind ?? "error"}{event.error && event.status != null && " failed"} / {event.url}
                </code>
              </summary>
              <div className="network-evidence">
                <section>
                  <h3>Request</h3>
                  <details className="network-headers">
                    <summary>Headers</summary>
                    <pre>{JSON.stringify(event.requestHeaders, null, 2)}</pre>
                  </details>
                  <pre>{JSON.stringify({ body: event.requestBody }, null, 2)}</pre>
                </section>
                <section>
                  <h3>
                    Response
                    {event.status != null && ` / HTTP ${event.status}`}
                    {event.durationMs != null && ` / ${event.durationMs} ms`}
                  </h3>
                  <details className="network-headers">
                    <summary>Headers</summary>
                    <pre>{JSON.stringify(event.responseHeaders, null, 2)}</pre>
                  </details>
                  <pre>{JSON.stringify({ body: event.responseBody ?? null, sessionId: event.sessionId, error: event.error }, null, 2)}</pre>
                </section>
              </div>
            </details>
          ))}
        </div>
      ) : (
        <div className="disconnected-panel compact">
          <Network size={26} />
          <span>{connected ? "No HTTP observations recorded" : "No retained HTTP history"}</span>
        </div>
      )}
    </div>
  );
}
