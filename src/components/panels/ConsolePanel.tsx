import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, TerminalSquare, X } from "lucide-react";
import type { ConsoleLine, ErrorReport, ServerProfile } from "../../contracts";
import { isTauriRuntime } from "../../lib/tauri";
import { ErrorMessage } from "../primitives/ErrorMessage";
import { errorText } from "../../lib/errors";

const refreshIntervalMs = 1000;

export function ConsolePanel({
  profile,
  connected,
  connectionError,
  onClearError,
}: {
  profile: ServerProfile;
  connected: boolean;
  connectionError: ErrorReport | null;
  onClearError: () => void;
}) {
  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  // Follow new output unless the user scrolled up to read.
  const followsOutput = useRef(true);
  const isLocal = profile.transport.type === "stdio";
  const lastSequence = lines.length > 0 ? lines[lines.length - 1].sequence : 0;

  useEffect(() => {
    if (!isTauriRuntime() || !isLocal) return;
    let active = true;
    async function refresh() {
      try {
        const next = await invoke<ConsoleLine[]>("server_console", {
          request: { serverName: profile.name },
        });
        if (!active) return;
        setLines(next);
        setRefreshError(null);
      } catch (error) {
        if (active) setRefreshError(errorText(error));
      }
    }
    setLines([]);
    followsOutput.current = true;
    void refresh();
    const interval = window.setInterval(() => void refresh(), refreshIntervalMs);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [profile.name, isLocal]);

  useEffect(() => {
    const output = outputRef.current;
    if (output && followsOutput.current) output.scrollTop = output.scrollHeight;
  }, [lastSequence]);

  return (
    <div className="protocol-panel console-panel">
      <div className="panel-heading-row">
        <div>
          <span className="eyebrow">Standard error of the server</span>
          <h2>Console</h2>
        </div>
        {connectionError && (
          <button className="secondary-button" type="button" onClick={onClearError}>
            <X size={15} /> Clear error
          </button>
        )}
      </div>
      {connectionError && (
        <div className="console-error" role="alert">
          <div className="console-error-heading">
            <AlertTriangle size={15} />
            <strong>Could not connect</strong>
            <span>{profile.name}</span>
          </div>
          <ErrorMessage error={connectionError} />
        </div>
      )}
      {refreshError && <p className="automation-error"><AlertTriangle size={14} /> {refreshError}</p>}
      {lines.length > 0 ? (
        <div
          className="console-output"
          ref={outputRef}
          role="log"
          aria-label="Server output"
          tabIndex={0}
          onScroll={(event) => {
            const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
            followsOutput.current = scrollHeight - scrollTop - clientHeight < 24;
          }}
        >
          {lines[0].sequence > 1 && (
            <div className="console-process">{lines[0].sequence - 1} earlier lines were discarded</div>
          )}
          {lines.map((line) => (
            <div key={line.sequence} className={`console-${line.source}`}>
              <small>{line.elapsedMs} ms</small>
              <span>{line.text}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="disconnected-panel compact">
          <TerminalSquare size={26} />
          <span>
            {!isLocal
              ? "Remote servers have no process output. See the Network tab for their HTTP traffic."
              : connected
                ? "The server has not printed anything to standard error"
                : "No output. The server has not been started yet or printed nothing."}
          </span>
        </div>
      )}
    </div>
  );
}
