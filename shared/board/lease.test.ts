import { describe, expect, it } from "vitest";
import { makeLease } from "./fixtures.ts";
import {
  formatRemaining,
  leaseIsLive,
  remainingMs,
  shortHolder,
} from "./lease.ts";

const NOW = Date.parse("2026-08-19T12:00:00.000Z");

describe("leaseIsLive", () => {
  it("is live while the expiry is in the future", () => {
    expect(
      leaseIsLive(makeLease({ expiresAt: "2026-08-19T12:00:01.000Z" }), NOW),
    ).toBe(true);
  });

  it("expires on the client without waiting for a refresh", () => {
    const stale = makeLease({
      expiresAt: "2026-08-19T11:59:59.000Z",
      live: true,
    });
    expect(leaseIsLive(stale, NOW)).toBe(false);
  });

  it("treats no lease and an empty holder as free", () => {
    expect(leaseIsLive(null, NOW)).toBe(false);
    expect(leaseIsLive(makeLease({ holder: "" }), NOW)).toBe(false);
  });

  it("defers to the server when the expiry is garbled", () => {
    expect(leaseIsLive(makeLease({ expiresAt: "soon", live: true }), NOW)).toBe(
      true,
    );
    expect(
      leaseIsLive(makeLease({ expiresAt: "soon", live: false }), NOW),
    ).toBe(false);
  });
});

describe("remainingMs", () => {
  it("counts down to the expiry", () => {
    expect(
      remainingMs(makeLease({ expiresAt: "2026-08-19T12:05:00.000Z" }), NOW),
    ).toBe(300_000);
  });

  it("reports nothing left when the expiry is unreadable", () => {
    expect(remainingMs(makeLease({ expiresAt: "soon" }), NOW)).toBe(0);
  });
});

describe("shortHolder", () => {
  it("drops the pid suffix", () => {
    expect(shortHolder("coordinator/4242")).toBe("coordinator");
  });

  it("keeps a holder that has no suffix", () => {
    expect(shortHolder("coordinator")).toBe("coordinator");
  });

  it("falls back to the raw holder rather than rendering nothing", () => {
    expect(shortHolder("/4242")).toBe("/4242");
  });
});

describe("formatRemaining", () => {
  it("uses the largest unit that fits", () => {
    expect(formatRemaining(45_000)).toBe("45s");
    expect(formatRemaining(59_999)).toBe("59s");
    expect(formatRemaining(60_000)).toBe("1m");
    expect(formatRemaining(12 * 60_000)).toBe("12m");
    expect(formatRemaining(64 * 60_000)).toBe("1h4m");
  });

  it("never shows a negative countdown", () => {
    expect(formatRemaining(-1)).toBe("0s");
    expect(formatRemaining(Number.NaN)).toBe("0s");
  });
});
