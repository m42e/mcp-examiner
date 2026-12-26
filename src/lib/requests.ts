import { invoke } from "@tauri-apps/api/core";

/** Cancels the connection attempt, requests, or test run of a server. */
export async function cancelRequests(serverName: string) {
  await invoke("cancel_requests", { request: { serverName } });
}

export function isCancelled(error: unknown) {
  return String(error) === "cancelled";
}
