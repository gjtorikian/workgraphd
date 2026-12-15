import { it, expect, vi, afterEach } from "vitest";
import os from "node:os";
import { performance } from "node:perf_hooks";
import {
  TaskCapacity,
  cpuUsage,
  maxWorkers,
  pressure,
  sampleMs,
} from "./taskCapacity.ts";

afterEach(() => vi.restoreAllMocks());
it("sizes the host dynamically, including small and many-core machines", () => {
  expect(maxWorkers(1)).toBe(1);
  expect(maxWorkers(4)).toBe(3);
  expect(maxWorkers(14)).toBe(11);
  expect(maxWorkers(64)).toBe(51);
  expect(
    cpuUsage(
      { idle: 30, total: 45, at: 0 },
      { idle: 65, total: 145, at: 1000 },
    ),
  ).toBe(65);
  expect(
    cpuUsage({ idle: 30, total: 45, at: 0 }, { idle: 30, total: 45, at: 1 }),
  ).toBeUndefined();
});
it("waits for each overloaded resource to recover, without oscillating at the high watermark", () => {
  const a = pressure({ cpu: 80, memory: 79 }, new Set());
  expect([...a]).toEqual(["cpu"]);
  const b = pressure({ cpu: 74, memory: 85 }, a);
  expect([...b]).toEqual(["cpu", "memory"]);
  const c = pressure({ cpu: 70, memory: 79 }, b);
  expect([...c]).toEqual(["memory"]);
  expect(pressure({ cpu: 55, memory: 69 }, c).size).toBe(0);
});
it("samples the actual system, paces dispatch and automatically recovers from pressure", () => {
  let time = 0,
    user = 0,
    idle = 0,
    free = 350;
  vi.spyOn(performance, "now").mockImplementation(() => time);
  vi.spyOn(os, "cpus").mockImplementation(() => [
    { model: "mock", speed: 1, times: { user, idle, nice: 0, sys: 0, irq: 0 } },
  ]);
  vi.spyOn(os, "totalmem").mockReturnValue(1000);
  vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
  vi.spyOn(process, "availableMemory").mockImplementation(() => free);
  const monitor = new TaskCapacity();
  const tick = (busy: number, available: number) => {
    time += sampleMs;
    user += busy;
    idle += 100 - busy;
    free = available;
    return monitor.delay();
  };
  expect(monitor.delay()).toBeGreaterThan(0);
  expect(tick(25, 350)).toBe(0);
  time++;
  monitor.starting();
  expect(monitor.delay()).toBe(sampleMs);
  time += sampleMs - 5;
  monitor.observe();
  expect(monitor.delay()).toBe(5);
  time -= sampleMs - 5;
  expect(tick(81, 350)).toBeGreaterThan(0);
  expect(monitor.observe().pausedFor).toEqual(["cpu"]);
  expect(tick(71, 150)).toBeGreaterThan(0);
  expect(tick(60, 250)).toBeGreaterThan(0);
  expect(monitor.observe().pausedFor).toEqual(["memory"]);
  expect(tick(35, 310)).toBe(0);
  time += 20_000;
  expect(tick(12, 330)).toBeGreaterThan(0);
  expect(tick(34, 300)).toBe(0);
});
