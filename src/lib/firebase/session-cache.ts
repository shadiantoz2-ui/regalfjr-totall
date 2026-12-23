import type { QueryClient } from "@tanstack/react-query";
import type { StaffRole } from "./domain";

export interface CachedCallerProfile {
  uid: string;
  email: string;
  name: string;
  username: string;
  role: StaffRole;
  isPrimaryAdmin: boolean;
  mosqueId: string | null;
}

const PROFILE_CACHE_TTL_MS = 10 * 60_000;

let cachedProfile: { fetchedAt: number; profile: CachedCallerProfile } | null = null;
let clientQueryClient: QueryClient | null = null;

export function primeCallerProfileCache(profile: CachedCallerProfile): void {
  cachedProfile = { fetchedAt: Date.now(), profile };
}

export function getCachedCallerProfile(uid: string): CachedCallerProfile | null {
  if (!cachedProfile || cachedProfile.profile.uid !== uid) return null;
  if (Date.now() - cachedProfile.fetchedAt >= PROFILE_CACHE_TTL_MS) {
    cachedProfile = null;
    return null;
  }
  return cachedProfile.profile;
}

export function clearCallerProfileCache(): void {
  cachedProfile = null;
}

export function registerClientQueryClient(qc: QueryClient): void {
  if (typeof window === "undefined") return;
  clientQueryClient = qc;
}

export function getClientQueryClient(): QueryClient | null {
  return typeof window === "undefined" ? null : clientQueryClient;
}
