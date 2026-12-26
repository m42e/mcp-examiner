import { AlertTriangle, X } from "lucide-react";
import type { Notice } from "../../lib/notice";

export function NoticeToast({
  notice,
  onShowDetails,
  onDismiss,
}: {
  notice: Notice;
  onShowDetails: (serverName: string) => void;
  onDismiss: () => void;
}) {
  const { serverName } = notice;
  return (
    <div className={`notice-toast notice-${notice.level}`} role="alert">
      <AlertTriangle size={16} />
      <div className="notice-copy">
        <strong>{notice.title}</strong>
        {notice.message && <p>{notice.message}</p>}
        {notice.items && (
          <ul>{notice.items.map((item, index) => <li key={index}>{item}</li>)}</ul>
        )}
        {serverName !== undefined && (
          <button className="text-button" type="button" onClick={() => onShowDetails(serverName)}>
            Show details
          </button>
        )}
      </div>
      <button className="icon-button" type="button" aria-label="Dismiss message" onClick={onDismiss}>
        <X size={15} />
      </button>
    </div>
  );
}
