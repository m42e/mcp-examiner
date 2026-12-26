import type { ErrorReport } from "../../contracts";

/** What went wrong, what to do about it, and the evidence. */
export function ErrorMessage({ error }: { error: ErrorReport }) {
  return (
    <div className="error-message">
      <p>{error.summary}</p>
      {error.hint && <p className="error-hint">{error.hint}</p>}
      {error.details && <pre aria-label="Error details">{error.details}</pre>}
    </div>
  );
}
