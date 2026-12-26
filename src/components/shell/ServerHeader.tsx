import { ChevronDown, LoaderCircle, LogIn, Pencil, PlugZap, RefreshCw, Trash2, Unplug, X } from "lucide-react";
import type { AppInfo, ConnectionSnapshot, ServerProfile } from "../../contracts";
import { CancelButton } from "../primitives/CancelButton";
import { endpointLabel, isUnsupported, protocolValue } from "../../lib/profile";

export type ServerHeaderProps = {
  profile: ServerProfile;
  connection: ConnectionSnapshot | null;
  canConnect: boolean;
  connecting: boolean;
  oauthRequired: boolean;
  oauthDynamicFallback: boolean;
  oauthLoggingIn: boolean;
  protocolVersions: AppInfo["protocolVersions"];
  onEdit: () => void;
  onRemove: () => void;
  onProtocolChange: (value: string) => void;
  onOAuthLogin: () => void;
  onOAuthDynamicFallback: () => void;
  onOAuthCancel: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
};

export function ServerHeader({
  profile,
  connection,
  canConnect,
  connecting,
  oauthRequired,
  oauthDynamicFallback,
  oauthLoggingIn,
  protocolVersions,
  onEdit,
  onRemove,
  onProtocolChange,
  onOAuthLogin,
  onOAuthDynamicFallback,
  onOAuthCancel,
  onConnect,
  onDisconnect,
}: ServerHeaderProps) {
  return (
    <section className="server-header">
      <div className="server-identity">
        <span className="eyebrow">
          {connection
            ? `Connected / ${connection.protocolVersion}`
            : connecting
              ? "Connecting"
              : "Disconnected"}
        </span>
        <h1>{profile.name}</h1>
        <p>{endpointLabel(profile.transport)}</p>
      </div>
      <div className="server-actions">
        <button
          className="icon-button"
          type="button"
          aria-label="Edit MCP server"
          title={connection ? "Disconnect before editing" : "Edit MCP server"}
          disabled={Boolean(connection) || connecting}
          onClick={onEdit}
        >
          <Pencil size={15} />
        </button>
        <button
          className="icon-button"
          type="button"
          aria-label="Remove MCP server"
          title={connection ? "Disconnect before removing" : "Remove MCP server"}
          disabled={Boolean(connection) || connecting}
          onClick={onRemove}
        >
          <Trash2 size={15} />
        </button>
        <label className="protocol-select">
          <span>Protocol</span>
          <select
            value={protocolValue(profile.protocol)}
            onChange={(event) => onProtocolChange(event.currentTarget.value)}
            disabled={Boolean(connection)}
          >
            <option value="auto">Auto negotiate</option>
            {protocolVersions.map((version) => (
              <option key={version} value={`exact:${version}`}>
                {version}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden="true" />
        </label>
        {oauthRequired && !connection && (
          oauthLoggingIn ? (
            <button
              className="secondary-button"
              type="button"
              onClick={onOAuthCancel}
              disabled={!canConnect}
            >
              <X size={16} /> Cancel login
            </button>
          ) : oauthDynamicFallback ? (
            <button
              className="secondary-button"
              type="button"
              onClick={onOAuthDynamicFallback}
              disabled={!canConnect || connecting}
            >
              <RefreshCw size={16} /> Retry with DCR
            </button>
          ) : (
            <button
              className="secondary-button"
              type="button"
              onClick={onOAuthLogin}
              disabled={!canConnect || connecting}
            >
              <LogIn size={16} /> Log in
            </button>
          )
        )}
        {connecting && !oauthLoggingIn && <CancelButton serverName={profile.name} />}
        {connection ? (
          <button
            className="secondary-button"
            type="button"
            onClick={onDisconnect}
          >
            <Unplug size={16} /> Disconnect
          </button>
        ) : (
          <button
            className="primary-button"
            type="button"
            onClick={onConnect}
            disabled={!canConnect || connecting || isUnsupported(profile.transport.type)}
          >
            {connecting ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              <PlugZap size={16} />
            )}
            {connecting ? "Connecting" : "Connect"}
          </button>
        )}
      </div>
    </section>
  );
}
