import { useCallback, useSyncExternalStore } from "react";
import type { ErrorReport } from "../contracts";

/** Drafts are what the user entered. Results belong to one connection. */
type Scope = "draft" | "result";

const values = new Map<string, unknown>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function store(key: string, value: unknown) {
  if (value === undefined) values.delete(key);
  else values.set(key, value);
  listeners.forEach((listener) => listener());
}

/**
 * State that outlives the component, so that it is still there after switching
 * tabs or servers. A request that ends in the meantime can store its result.
 * Setting `undefined` restores the initial value.
 */
export function useKept<T>(scope: Scope, serverName: string, path: string[], initial: T) {
  const key = JSON.stringify([serverName, scope, ...path]);
  const stored = useSyncExternalStore(subscribe, () => values.get(key)) as T | undefined;
  const set = useCallback((value: T | undefined) => store(key, value), [key]);
  return [stored === undefined ? initial : stored, set] as const;
}

export function forgetKept(serverName: string, scope?: Scope) {
  for (const key of [...values.keys()]) {
    const [server, keyScope] = JSON.parse(key) as string[];
    if (server === serverName && (!scope || scope === keyScope)) values.delete(key);
  }
  listeners.forEach((listener) => listener());
}

/** State of the latest request for a tool, a prompt, or a resource. */
export type Outcome = {
  isRunning: boolean;
  result: unknown | null;
  error: ErrorReport | null;
};

export const noOutcome: Outcome = { isRunning: false, result: null, error: null };
export const runningOutcome: Outcome = { isRunning: true, result: null, error: null };
