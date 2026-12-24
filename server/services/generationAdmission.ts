export type AdmissionRelease = () => void;

type Waiter = {
  owner: string;
  resolve: (release: AdmissionRelease | null) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
};

type JobLease = {
  owner: string;
  expiresAt: number;
  release: AdmissionRelease;
  timer: ReturnType<typeof setTimeout>;
};

export type GenerationAdmissionLimits = {
  maxActive: number;
  maxActivePerOwner: number;
  maxQueued: number;
  maxQueuedPerOwner: number;
  waitMs: number;
};

/**
 * A bounded, process-local fair admission gate for MaxCore generation work.
 * Async job permits remain active until terminal polling or lease expiry.
 * Requests retain FIFO order per owner; owners take turns when slots open.
 */
export class GenerationAdmission {
  private readonly limits: GenerationAdmissionLimits;
  private active = 0;
  private readonly activeByOwner = new Map<string, number>();
  private readonly queues = new Map<string, Waiter[]>();
  private readonly jobLeases = new Map<string, JobLease>();
  private ownerOrder: string[] = [];
  private queued = 0;

  constructor(limits: GenerationAdmissionLimits) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isInteger(value) || value < 1) {
        throw new TypeError(`Generation admission ${name} must be a positive integer`);
      }
    }
    if (limits.maxActivePerOwner > limits.maxActive ||
        limits.maxQueuedPerOwner > limits.maxQueued) {
      throw new TypeError("Per-owner generation admission limits cannot exceed global limits");
    }
    this.limits = { ...limits };
  }

  acquire(ownerId: string | undefined): Promise<AdmissionRelease | null> {
    this.expireJobLeases();
    const owner = ownerId && /^[A-Za-z0-9_-]{1,256}$/.test(ownerId)
      ? ownerId
      : "system";
    const ownerQueue = this.queues.get(owner) ?? [];
    if (
      this.queued >= this.limits.maxQueued ||
      ownerQueue.length >= this.limits.maxQueuedPerOwner
    ) {
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      const waiter: Waiter = {
        owner,
        resolve,
        settled: false,
        timer: setTimeout(() => this.expire(waiter), this.limits.waitMs),
      };
      if (!this.queues.has(owner)) {
        this.queues.set(owner, ownerQueue);
        this.ownerOrder.push(owner);
      }
      ownerQueue.push(waiter);
      this.queued += 1;
      this.pump();
    });
  }

  retainForJob(
    ownerId: string | undefined,
    jobId: string,
    release: AdmissionRelease,
    leaseTtlMs: number,
  ): boolean {
    this.expireJobLeases();
    if (
      !ownerId ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(ownerId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(jobId) ||
      !Number.isInteger(leaseTtlMs) ||
      leaseTtlMs < 1
    ) return false;

    const existing = this.jobLeases.get(jobId);
    if (existing) {
      if (existing.owner !== ownerId) return false;
      release();
      return true;
    }

    const timer = setTimeout(
      () => this.releaseJob(ownerId, jobId),
      leaseTtlMs,
    );
    (timer as NodeJS.Timeout).unref?.();
    this.jobLeases.set(jobId, {
      owner: ownerId,
      expiresAt: Date.now() + leaseTtlMs,
      release,
      timer,
    });
    return true;
  }

  releaseJob(ownerId: string | undefined, jobId: string): boolean {
    const lease = this.jobLeases.get(jobId);
    if (!lease || !ownerId || lease.owner !== ownerId) return false;
    this.jobLeases.delete(jobId);
    clearTimeout(lease.timer);
    lease.release();
    return true;
  }

  stats(): {
    active: number;
    queued: number;
    ownersActive: number;
    ownersQueued: number;
  } {
    this.expireJobLeases();
    return {
      active: this.active,
      queued: this.queued,
      ownersActive: this.activeByOwner.size,
      ownersQueued: this.queues.size,
    };
  }

  private expireJobLeases(): void {
    const now = Date.now();
    for (const [jobId, lease] of this.jobLeases) {
      if (lease.expiresAt <= now) {
        this.jobLeases.delete(jobId);
        clearTimeout(lease.timer);
        lease.release();
      }
    }
  }

  private expire(waiter: Waiter): void {
    if (waiter.settled) return;
    const queue = this.queues.get(waiter.owner);
    const index = queue?.indexOf(waiter) ?? -1;
    if (index < 0) return;
    queue!.splice(index, 1);
    this.queued -= 1;
    waiter.settled = true;
    waiter.resolve(null);
    this.removeEmptyOwner(waiter.owner);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.limits.maxActive && this.ownerOrder.length > 0) {
      const ownerCount = this.ownerOrder.length;
      let granted = false;
      for (let index = 0; index < ownerCount; index += 1) {
        const owner = this.ownerOrder.shift()!;
        const queue = this.queues.get(owner);
        if (!queue?.length) {
          this.removeEmptyOwner(owner);
          continue;
        }

        this.ownerOrder.push(owner);
        if ((this.activeByOwner.get(owner) ?? 0) >= this.limits.maxActivePerOwner) {
          continue;
        }

        const waiter = queue.shift()!;
        this.queued -= 1;
        if (waiter.settled) continue;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        this.active += 1;
        this.activeByOwner.set(owner, (this.activeByOwner.get(owner) ?? 0) + 1);
        waiter.resolve(this.makeRelease(owner));
        this.removeEmptyOwner(owner);
        granted = true;
        break;
      }
      if (!granted) return;
    }
  }

  private makeRelease(owner: string): AdmissionRelease {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const ownerActive = this.activeByOwner.get(owner) ?? 0;
      if (ownerActive <= 1) this.activeByOwner.delete(owner);
      else this.activeByOwner.set(owner, ownerActive - 1);
      this.pump();
    };
  }

  private removeEmptyOwner(owner: string): void {
    if (this.queues.get(owner)?.length) return;
    this.queues.delete(owner);
    this.ownerOrder = this.ownerOrder.filter((queuedOwner) => queuedOwner !== owner);
  }
}
