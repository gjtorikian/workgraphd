import os from "node:os";
import { performance } from "node:perf_hooks";

// Admission control for host tasks only. Existing processes (including
// project builds and desktop applications) count towards system load.
export const budgetPercent = 80;
export const resumePercent = 70;
export const sampleMs = 500;

type Usage = { cpu: number; memory: number };
type CpuSample = { idle: number; total: number; at: number };
export function cpuSample(): CpuSample {
  let idle = 0,
    total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total, at: performance.now() };
}
export function cpuUsage(before: CpuSample, after: CpuSample) {
  const total = after.total - before.total,
    idle = after.idle - before.idle;
  if (total <= 0 || idle < 0 || idle > total) return undefined;
  return ((total - idle) * 100) / total;
}

export function maxWorkers(cores = os.availableParallelism()) {
  return Math.max(1, Math.floor((cores * budgetPercent) / 100));
}

export function pressure(usage: Usage, previous: ReadonlySet<keyof Usage>) {
  const blocked = new Set<keyof Usage>();
  for (const key of ["cpu", "memory"] as const) {
    if (
      usage[key] >= budgetPercent ||
      (previous.has(key) && usage[key] > resumePercent)
    )
      blocked.add(key);
  }
  return blocked;
}

function usedMemory() {
  const limit = process.constrainedMemory();
  const total = limit > 0 ? Math.min(limit, os.totalmem()) : os.totalmem();
  // availableMemory includes reclaimable pages on macOS. Counting only
  // completely free pages can leave an otherwise idle Mac blocked all day.
  return total > 0
    ? 100 * Math.max(0, 1 - process.availableMemory() / total)
    : 0;
}

export class TaskCapacity {
  readonly maximum = maxWorkers();
  private sample = cpuSample();
  private blocked = new Set<keyof Usage>();
  private last: Usage | undefined;
  private sampled = false;
  observe() {
    const now = performance.now();
    if (now - this.sample.at >= sampleMs) {
      const next = cpuSample();
      const cpu = cpuUsage(this.sample, next);
      // A long idle period leaves only an average over stale history. Allow
      // reporting it, but take one fresh interval before dispatching again.
      this.sampled = next.at - this.sample.at <= 15000;
      this.sample = next;
      this.last = {
        cpu:
          cpu ??
          Math.min(100, (100 * os.loadavg()[0]!) / os.availableParallelism()),
        memory: usedMemory(),
      };
      if (this.sampled) this.blocked = pressure(this.last, this.blocked);
    }
    const current = this.last;
    return {
      maximum: this.maximum,
      budgetPercent,
      resumePercent,
      ...(current
        ? {
            cpuPercent: Math.round(current.cpu),
            memoryPercent: Math.round(current.memory),
          }
        : {}),
      ...(this.blocked.size ? { pausedFor: [...this.blocked] } : {}),
    };
  }
  // Start at most one worker per sample. Give the OS a chance to account
  // for the previous launch before admitting another one.
  delay() {
    this.observe();
    if (this.blocked.size) return 2500;
    if (!this.sampled)
      return Math.max(
        1,
        Math.ceil(sampleMs - (performance.now() - this.sample.at)),
      );
    return 0;
  }
  starting() {
    // Begin a full new interval here, independent of when a status request
    // last sampled the host. Polling the Inbox must not postpone dispatch.
    this.sample = cpuSample();
    this.sampled = false;
  }
}
