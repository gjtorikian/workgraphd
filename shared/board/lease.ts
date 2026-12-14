import type { Lease } from "../types.ts";

/**
 * Re-derive liveness in the browser. The server stamps `live` when it refreshes,
 * so a lease that expires between refreshes has to stop counting as held without
 * waiting for a push. An unparseable expiry keeps the server's answer, because
 * treating a garbled lease as held is the safe direction (the server 409s too).
 */
export function leaseIsLive(
  lease: Lease | null | undefined,
  now: number,
): boolean {
  if (!lease || !lease.holder) return false;
  const expires = Date.parse(lease.expiresAt);
  if (!Number.isFinite(expires)) return lease.live;
  return expires > now;
}

/** Milliseconds left on a lease; 0 when the expiry cannot be read. */
export function remainingMs(lease: Lease, now: number): number {
  const expires = Date.parse(lease.expiresAt);
  return Number.isFinite(expires) ? expires - now : 0;
}

/** Holders look like `coordinator/12345`; the badge only has room for the name. */
export function shortHolder(holder: string): string {
  const [head] = holder.split("/");
  return head?.trim() || holder;
}

/** Compact countdown for the lease badge: `45s`, `12m`, `1h4m`. */
export function formatRemaining(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}
