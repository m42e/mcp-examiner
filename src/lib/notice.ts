import type { ImportDiagnostic } from "../contracts";

/** A message that is not part of the current view. */
export type Notice = {
  level: "error" | "warning";
  title: string;
  message?: string;
  items?: string[];
  /** Server whose console has the details. */
  serverName?: string;
};

export function diagnosticText(diagnostic: ImportDiagnostic) {
  return diagnostic.server
    ? `${diagnostic.server}: ${diagnostic.message}`
    : diagnostic.message;
}

/** Tells which parts of an opened configuration were not taken over. */
export function importNotice(path: string, diagnostics: ImportDiagnostic[]): Notice | null {
  if (diagnostics.length === 0) return null;
  const fileName = path.split(/[\\/]/).pop() || path;
  const rejected = diagnostics.filter((diagnostic) => diagnostic.level === "error").length;
  return {
    level: rejected > 0 ? "error" : "warning",
    title: rejected > 0
      ? `${rejected} ${rejected === 1 ? "server" : "servers"} in ${fileName} could not be loaded`
      : `${fileName} was loaded with warnings`,
    items: diagnostics.map(diagnosticText),
  };
}
