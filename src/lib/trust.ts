import type { ServerProfile } from "../contracts";

const storageKey = "mcp-examiner.approved-servers";
const maxApprovals = 200;

/**
 * Identifies what an approval covers. It changes with the command, the
 * address, or anything else that decides what a connection does.
 */
async function fingerprint(profile: ServerProfile) {
  const content = JSON.stringify([profile.source.path, profile.name, profile.transport]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function readApprovals(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

export async function isApproved(profile: ServerProfile) {
  return readApprovals().includes(await fingerprint(profile));
}

export async function rememberApproval(profile: ServerProfile) {
  const approval = await fingerprint(profile);
  const others = readApprovals().filter((entry) => entry !== approval);
  try {
    localStorage.setItem(storageKey, JSON.stringify([approval, ...others].slice(0, maxApprovals)));
  } catch {
    // The approval then only lasts until the app is closed.
  }
}
