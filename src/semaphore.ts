import { ValetError } from "./errors.ts";

export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private maxConcurrent: number;
  private maxQueued: number;

  constructor(maxConcurrent = 1, maxQueued = 16) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxQueued = Math.max(0, maxQueued);
  }

  updateLimits(maxConcurrent: number, maxQueued: number): void {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxQueued = Math.max(0, maxQueued);
    this.drain();
  }

  acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(() => this.release());
    }
    if (this.waiters.length >= this.maxQueued) {
      return Promise.reject(new ValetError("MCP_BUSY", "MCP busy"));
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active += 1;
        resolve(() => this.release());
      });
    });
  }

  private release(): void {
    this.active -= 1;
    this.drain();
  }

  private drain(): void {
    while (this.active < this.maxConcurrent && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      next();
    }
  }
}
