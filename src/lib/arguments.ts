/** Arguments that are edited in a form, or as JSON when `json` is set. */
export type ArgumentsDraft = {
  value: Record<string, unknown>;
  json: string | null;
};

export function parseArguments({ value, json }: ArgumentsDraft): Record<string, unknown> {
  if (json === null) return value;
  const parsed = JSON.parse(json) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Arguments must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}
