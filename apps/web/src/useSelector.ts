import type { KaishaClient, State } from "@kaisha/client";
import { useRef, useSyncExternalStore } from "react";

/**
 * Subscribes to a slice of client state. The component re-renders only when
 * the selected value changes (shallowly), not on every state change.
 */
export function useSelector<T>(client: KaishaClient, selector: (s: State) => T): T {
  const cache = useRef<{ state: State; selector: (s: State) => T; value: T } | null>(null);
  const getSnapshot = (): T => {
    const state = client.getState();
    const prev = cache.current;
    if (prev && prev.state === state && prev.selector === selector) return prev.value;
    const value = selector(state);
    const stable = prev && shallowEqual(prev.value, value) ? prev.value : value;
    cache.current = { state, selector, value: stable };
    return stable;
  };
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
