import type { ErrorReport } from "../contracts";

/** Commands reject with a report or a text, and the frontend throws errors. */
export function errorReport(error: unknown): ErrorReport {
  if (typeof error === "object" && error !== null && "kind" in error && "summary" in error) {
    return error as ErrorReport;
  }
  return {
    kind: "other",
    summary: error instanceof Error ? error.message : String(error),
    hint: null,
    details: null,
  };
}

/** Short text for places that cannot show the details. */
export function errorText(error: unknown) {
  const { summary, hint } = errorReport(error);
  return hint ? `${summary}. ${hint}` : summary;
}

export function isCancelled(error: unknown) {
  return errorReport(error).kind === "cancelled";
}

export function isAuthorizationRequired(error: unknown) {
  return errorReport(error).kind === "authorizationRequired";
}
