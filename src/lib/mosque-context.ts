import { useSyncExternalStore } from "react";

const STORAGE_KEY = "rijal_active_mosque_id";
let memoryMosqueId: string | null = null;
const listeners = new Set<() => void>();

function readInitialMosqueId(): string | null {
  if (memoryMosqueId) return memoryMosqueId;
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored && stored.trim()) {
      memoryMosqueId = stored.trim();
      return memoryMosqueId;
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

export function getActiveMosqueId(): string | null {
  return readInitialMosqueId();
}

export function setActiveMosqueId(mosqueId: string | null): void {
  const clean = mosqueId && mosqueId.trim() ? mosqueId.trim() : null;
  if (clean === memoryMosqueId && (typeof window === "undefined" || clean !== null)) {
    // Still sync localStorage if needed
  }
  memoryMosqueId = clean;
  if (typeof window !== "undefined") {
    try {
      if (clean) {
        window.localStorage.setItem(STORAGE_KEY, clean);
      } else {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      /* ignore storage errors */
    }
  }
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeActiveMosqueId(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useActiveMosqueId(): string | null {
  return useSyncExternalStore(
    subscribeActiveMosqueId,
    () => readInitialMosqueId(),
    () => null,
  );
}
