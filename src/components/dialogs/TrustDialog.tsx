import { useEffect } from "react";
import { ShieldCheck, X } from "lucide-react";
import type { ServerProfile } from "../../contracts";
import { endpointLabel } from "../../lib/profile";

/** Shows what a connection does before an imported server is used. */
export function TrustDialog({
  profile,
  onTrust,
  onClose,
}: {
  profile: ServerProfile;
  onTrust: () => void;
  onClose: () => void;
}) {
  const { transport } = profile;
  const isLocal = transport.type === "stdio";
  const details = (isLocal
    ? [
        ["Command", endpointLabel(transport)],
        ["Working directory", transport.cwd],
        ["Environment", Object.keys(transport.env).join(", ")],
        ["Environment file", transport.envFile],
      ]
    : [
        ["URL", endpointLabel(transport)],
        ["Headers", Object.keys(transport.headers).join(", ")],
      ]
  ).concat([["Configuration", profile.source.path]]).filter(([, value]) => value);

  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <div className="dialog-backdrop" role="presentation">
      <section className="resolution-dialog" role="dialog" aria-modal="true" aria-labelledby="trust-title">
        <header className="dialog-header">
          <div>
            <span className="eyebrow">First connection</span>
            <h2 id="trust-title">Trust {profile.name}?</h2>
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </header>
        <div className="trust-details">
          <p>
            {isLocal
              ? "Connecting starts this program on your computer, with your permissions. Only continue if you know where it comes from."
              : "Connecting sends requests with the configured headers and credentials to this address."}
          </p>
          <dl>
            {details.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <small>You are asked again when this configuration changes.</small>
        </div>
        <footer className="dialog-footer">
          <button className="text-button" type="button" autoFocus onClick={onClose}>Cancel</button>
          <button className="primary-button" type="button" onClick={onTrust}>
            <ShieldCheck size={16} /> Trust and connect
          </button>
        </footer>
      </section>
    </div>
  );
}
