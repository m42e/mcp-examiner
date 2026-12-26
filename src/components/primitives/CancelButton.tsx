import { X } from "lucide-react";
import { cancelRequests } from "../../lib/requests";

export function CancelButton({ serverName, label = "Cancel" }: { serverName: string; label?: string }) {
  return (
    <button className="secondary-button" type="button" onClick={() => void cancelRequests(serverName)}>
      <X size={15} /> {label}
    </button>
  );
}
