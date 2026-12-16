"use client";

import { useSyncExternalStore } from "react";

/**
 * Shared cache-invalidation counters for server state that more than one
 * mounted component displays. The API client bumps a resource's version
 * after a successful mutation; every component showing that resource
 * subscribes with `useDataVersion` and refetches when the version moves.
 *
 * This exists for state that is *not* lifted into the Dashboard (AI
 * settings, the product catalog): those owners fetch on mount only, and
 * when a sibling component — or a background AI run — writes the same
 * rows, nothing else would ever tell them. Lifted state (goals, weight,
 * favorites) already flows through Dashboard callbacks and needs no entry
 * here.
 */
export type DataResource = "aiSettings" | "products";

const versions: Record<DataResource, number> = {
  aiSettings: 0,
  products: 0,
};

const listeners = new Set<() => void>();

export function bumpDataVersion(resource: DataResource): void {
  versions[resource] += 1;
  for (const listener of listeners) listener();
}

function subscribeToVersions(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

/** The current version of a resource; changes identity (value) on every write. */
export function useDataVersion(resource: DataResource): number {
  return useSyncExternalStore(
    subscribeToVersions,
    () => versions[resource],
    () => versions[resource],
  );
}
