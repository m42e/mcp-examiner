import { AlertTriangle } from "lucide-react";
import type { ErrorReport } from "../../contracts";
import { errorReport } from "../../lib/errors";
import { ErrorMessage } from "./ErrorMessage";

export function ProblemBanner({ title, message }: { title: string; message: string | ErrorReport }) {
  return (
    <div className="problem-banner" role="status">
      <AlertTriangle size={15} />
      <div>
        <strong>{title}</strong>
        <ErrorMessage error={errorReport(message)} />
      </div>
    </div>
  );
}
