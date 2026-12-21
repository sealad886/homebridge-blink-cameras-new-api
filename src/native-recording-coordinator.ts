import { randomUUID } from 'node:crypto';
import { isRemoteOperationLeaseActive, REMOTE_OPERATION_LEASE_MS } from './operation-budget';

/** Blink-origin motion, independent of HomeKit's held MotionDetected boolean. */
export interface NativeRecordingObservation {
  source: 'provider';
  kind: 'motion-start';
  eventId: string;
  moduleId: string;
  cameraId: string;
  occurredAt: number;
}

export interface NativeRecordingJob {
  observation: NativeRecordingObservation;
  eligibleAt: number;
  deadline?: number;
  scanStartedAt?: number;
  latestAlertAt?: number;
  attempts: number;
  cameraGeneration: number;
  cancelled?: boolean;
}

export interface NativeRecordingOperation {
  operationId: string;
  jobKey: string;
  startedAt: number;
  status: 'active' | 'unresolved';
}

export interface NativeRecordingState {
  version: 1;
  rememberedEvents: string[];
  queue: NativeRecordingJob[];
  operation?: NativeRecordingOperation;
}

export interface NativeRecordingAcquisition {
  operationId: string;
  expiresAt: number;
  moduleId: string;
  observation: NativeRecordingObservation;
  /** Newest alert covered by this scan. */
  latestAlertAt: number;
  /** One-based availability attempt. */
  attempt: number;
  /** Combine this fence with current HomeKit permission before local delivery. */
  cameraGeneration: number;
}

export type NativeRecordingTerminalResult =
  | { status: 'missing' }
  | { status: 'skipped' }
  /** One catalog has more work for this wake. Give other ready cameras a turn. */
  | { status: 'continue'; eligibleAt: number; scanStartedAt?: number }
  | { status: 'retrieved' | 'empty' };

/** Local abandonment is distinct from verified provider completion. */
export type NativeRecordingAcquisitionResult = NativeRecordingTerminalResult | { status: 'unresolved' } | { status: 'abandoned' }
  /** The unfinished provider stage is proven unsent; retain the event and its attempt budget. */
  | { status: 'deferred' };

export interface NativeRecordingJobResult {
  observation: NativeRecordingObservation;
  attempts: number;
  outcome: 'retrieved' | 'empty' | 'coalesced' | 'exhausted' | 'cancelled' | 'expired' | 'abandoned';
}

export interface NativeRecordingCoordinatorOptions {
  moduleIds: readonly string[];
  /** Use the API client's existing account command admission, not another lock. */
  acquire: (request: NativeRecordingAcquisition, signal: globalThis.AbortSignal) => Promise<NativeRecordingAcquisitionResult>;
  /** Resolve only after an atomic, durable write; failure stops new acquisition. */
  saveState: (state: NativeRecordingState) => Promise<void>;
  /** Local reporting only. HSV delivery belongs outside provider ownership. */
  onJobFinished: (result: NativeRecordingJobResult) => void;
  onError: (error: Error) => void;
  restoredState?: NativeRecordingState;
  initialDelayMs?: number;
  retryIntervalMs?: number;
  maxRetries?: number;
  maxQueuedJobs?: number;
  maxRememberedEvents?: number;
  maxJobAgeMs?: number;
  /** Local readiness/cooldown only; must not send provider requests. */
  earliestAcquisitionAt?: (observation: NativeRecordingObservation) => number;
  /** A shared listing may cover just one of two otherwise eligible alerts. */
  canCoalesce?: (first: NativeRecordingObservation, other: NativeRecordingObservation) => boolean;
  /** Local receipt cleanup only; no provider requests or retries. */
  onOperationAbandoned?: () => Promise<void>;
}

export type NativeRecordingObservationResult = 'accepted' | 'duplicate' | 'unknown-module' | 'capacity' | 'invalid' | 'stopped' | 'cancelled';

const MAX_QUEUED_JOBS = 10_000;
const eventKey = (event: NativeRecordingObservation): string => JSON.stringify([event.moduleId, event.cameraId, event.eventId]);
const cloneObservation = (event: NativeRecordingObservation): NativeRecordingObservation => ({ ...event });
const asError = (error: unknown): Error => error instanceof Error ? error : new Error(String(error));

/** One durable ready FIFO with a finite local ownership lease. */
export class NativeRecordingCoordinator {
  private readonly moduleIds: Set<string>;
  private readonly queue: NativeRecordingJob[] = [];
  private readonly remembered = new Set<string>();
  private readonly cameraGenerations = new Map<string, number>();
  private readonly initialDelayMs: number;
  private readonly retryIntervalMs: number;
  private readonly maxRetries: number;
  private readonly maxQueuedJobs: number;
  private readonly maxRememberedEvents: number;
  private readonly maxJobAgeMs: number;
  private operation?: NativeRecordingOperation;
  private operationDispatched = false;
  private timer?: ReturnType<typeof globalThis.setTimeout>;
  private controller?: globalThis.AbortController;
  private writes: Promise<void> = Promise.resolve();
  private storageError?: Error;
  private stopped = false;
  private abandoning = false;

  constructor(private readonly options: NativeRecordingCoordinatorOptions) {
    this.initialDelayMs = this.limit(options.initialDelayMs ?? 60_000, 0, 86_400_000);
    this.retryIntervalMs = this.limit(options.retryIntervalMs ?? 5_000, 1, 3_600_000);
    this.maxRetries = this.limit(options.maxRetries ?? 10, 0, 100);
    this.maxQueuedJobs = this.limit(options.maxQueuedJobs ?? 128, 1, MAX_QUEUED_JOBS);
    this.maxRememberedEvents = this.limit(options.maxRememberedEvents ?? 2_048, 1, 65_536);
    this.maxJobAgeMs = this.limit(options.maxJobAgeMs ?? 900_000, 1, 86_400_000);
    this.moduleIds = new Set(options.moduleIds);
    if (this.moduleIds.size !== options.moduleIds.length || [...this.moduleIds].some(id => !this.identifier(id))) {
      throw new Error('Native recording module IDs must be unique nonempty strings');
    }
    if (options.restoredState) {
      this.restore(options.restoredState);
    }
    this.schedule();
  }

  async observe(event: NativeRecordingObservation, capturedGeneration?: number): Promise<NativeRecordingObservationResult> {
    if (this.stopped) {
      return 'stopped';
    }
    this.assertStorage();
    if (!this.validObservation(event)) {
      return 'invalid';
    }
    if (!this.moduleIds.has(event.moduleId)) {
      return 'unknown-module';
    }
    const cameraGeneration = this.cameraGeneration(event.moduleId, event.cameraId);
    if (capturedGeneration !== undefined && capturedGeneration !== cameraGeneration) {
      return 'cancelled';
    }
    const key = eventKey(event);
    if (this.remembered.has(key) || this.queue.some(job => eventKey(job.observation) === key)) {
      return 'duplicate';
    }
    if (this.queue.length >= this.maxQueuedJobs) {
      return 'capacity';
    }
    this.queue.push({ observation: cloneObservation(event), eligibleAt: Math.max(Date.now(), event.occurredAt + this.initialDelayMs),
      attempts: 0, cameraGeneration, deadline: event.occurredAt + this.maxJobAgeMs });
    this.remember(key);
    await this.persist();
    this.schedule();
    return 'accepted';
  }

  cameraGeneration(moduleId: string, cameraId: string): number {
    return this.cameraGenerations.get(JSON.stringify([moduleId, cameraId])) ?? 0;
  }

  isCameraGenerationCurrent(moduleId: string, cameraId: string, generation: number): boolean {
    return !this.stopped && !this.storageError && this.moduleIds.has(moduleId) && this.identifier(cameraId)
      && Number.isSafeInteger(generation) && generation >= 0 && this.cameraGeneration(moduleId, cameraId) === generation;
  }

  /** Revoke queued delivery without claiming that an active remote command ended. */
  async cancelCamera(moduleId: string, cameraId: string): Promise<number> {
    this.assertStorage();
    if (!this.moduleIds.has(moduleId) || !this.identifier(cameraId)) return 0;
    const key = JSON.stringify([moduleId, cameraId]);
    this.cameraGenerations.set(key, this.cameraGeneration(moduleId, cameraId) + 1);
    const cancelled: NativeRecordingJob[] = [];
    for (let index = 0; index < this.queue.length;) {
      const job = this.queue[index];
      if (job.observation.moduleId !== moduleId || job.observation.cameraId !== cameraId) {
        index++;
        continue;
      }
      if (!job.cancelled) cancelled.push(job);
      if (index === 0 && this.operation && this.operationDispatched) {
        job.cancelled = true;
        this.operation.status = 'unresolved';
        this.controller?.abort();
        index++;
      } else {
        if (index === 0 && this.operation) {
          // The intent was durable, but acquire has not been invoked.
          this.operation = undefined;
          this.controller?.abort();
        }
        this.queue.splice(index, 1);
      }
    }
    await this.persist();
    for (const job of cancelled) {
      this.options.onJobFinished({ observation: cloneObservation(job.observation), attempts: job.attempts, outcome: 'cancelled' });
    }
    this.schedule();
    return cancelled.length;
  }

  /** Keep explicit local abandonment distinct from verified provider results. */
  async resolveOperation(resolution: {
    moduleId: string;
    operationId: string;
    status: 'verified-terminal' | 'locally-abandoned';
    result: NativeRecordingTerminalResult;
  }): Promise<boolean> {
    if (this.stopped) {
      return false;
    }
    this.assertStorage();
    if (!['verified-terminal', 'locally-abandoned'].includes(resolution.status) || this.operation?.status !== 'unresolved'
      || this.operation.operationId !== resolution.operationId || this.queue[0]?.observation.moduleId !== resolution.moduleId) {
      return false;
    }
    await this.finishAttempt(resolution.status === 'locally-abandoned' ? { status: 'abandoned' } : resolution.result);
    this.schedule();
    return true;
  }

  snapshot(): NativeRecordingState {
    return {
      version: 1,
      rememberedEvents: [...this.remembered],
      queue: this.queue.map(job => ({ ...job, observation: cloneObservation(job.observation) })),
      ...(this.operation ? { operation: { ...this.operation } } : {}),
    };
  }

  async retryPersistence(): Promise<void> {
    await this.persist(true);
    this.schedule();
  }

  /** Stop local scheduling; preserve the queue and any uncertain remote owner. */
  async stop(): Promise<void> {
    if (this.stopped) {
      await this.writes;
      return;
    }
    this.stopped = true;
    this.suspend();
    await this.persist();
  }

  private schedule(): void {
    if (this.timer) {
      globalThis.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.stopped || this.storageError || this.abandoning || !this.queue.length) {
      return;
    }
    this.timer = globalThis.setTimeout(() => {
      this.timer = undefined;
      void this.run().catch(error => this.options.onError(asError(error)));
    }, Math.min(2_147_483_647, Math.max(0, (this.operation ? this.operationExpiry() : Math.min(...this.queue.map(job =>
      Math.min(this.eligibleAt(job), this.deadline(job))))) - Date.now())));
  }

  private deadline(job: NativeRecordingJob): number {
    return Math.min(job.deadline ?? Infinity, (job.latestAlertAt ?? job.observation.occurredAt) + this.maxJobAgeMs);
  }

  private operationExpiry(now = Date.now()): number {
    const expiry = Math.min(this.operation!.startedAt + REMOTE_OPERATION_LEASE_MS,
      this.deadline(this.queue[0]));
    return isRemoteOperationLeaseActive(expiry, now) ? expiry : now;
  }

  private async run(): Promise<void> {
    if (this.stopped || this.storageError || this.abandoning || !this.queue.length) {
      return;
    }
    if (this.operation) {
      const now = Date.now();
      if (now < this.operationExpiry(now)) { this.schedule(); return; }
      this.controller?.abort();
      // Invalidate identity before async cleanup so late acquisition cannot publish.
      const abandoned = this.operation;
      this.abandoning = true;
      this.operation = undefined;
      this.operationDispatched = false;
      const [job] = this.queue.splice(0, 1);
      try {
        try { await this.options.onOperationAbandoned?.(); }
        catch (error) { this.options.onError(asError(error)); }
        await this.persist();
        if (!job.cancelled) this.options.onJobFinished({ observation: cloneObservation(job.observation), attempts: job.attempts, outcome: 'abandoned' });
        this.options.onError(new Error(`Native recording operation ${abandoned.operationId} was locally abandoned after its availability lease.`));
      } finally { this.abandoning = false; this.schedule(); }
      return;
    }
    const expiredIndex = this.queue.findIndex(job => Date.now() >= this.deadline(job));
    if (expiredIndex !== -1) {
      const [job] = this.queue.splice(expiredIndex, 1);
      await this.persist();
      this.options.onJobFinished({ observation: cloneObservation(job.observation), attempts: job.attempts, outcome: 'expired' });
      this.schedule();
      return;
    }
    const readyIndex = this.queue.findIndex(job => this.eligibleAt(job) <= Date.now());
    if (readyIndex === -1) {
      this.schedule();
      return;
    }
    const candidate = this.queue[readyIndex];
    // Keep the first alert's maturity as the fixed batch anchor on every wake.
    // Busy cameras cannot extend this hold by continuing to send alerts.
    const holdUntil = Math.min(candidate.observation.occurredAt + this.initialDelayMs + Math.min(this.retryIntervalMs, 3000),
      this.deadline(candidate) - 1);
    if (this.initialDelayMs && holdUntil > Date.now() && !candidate.attempts
      && candidate.scanStartedAt === undefined && candidate.latestAlertAt === undefined) {
      const nextMaturity = this.queue.reduce((max, other) => {
        if (!this.canCoalesce(candidate, other)) return max;
        const readyAt = this.eligibleAt(other);
        return readyAt <= holdUntil ? Math.max(max, readyAt) : max;
      }, candidate.eligibleAt);
      if (nextMaturity > Date.now()) {
        candidate.eligibleAt = nextMaturity;
        await this.persist();
        this.schedule();
        return;
      }
    }
    // Select the first ready job, keeping an active or uncertain owner at index
    // zero. A camera waiting for a local retry cannot hold other ready cameras.
    const [job] = this.queue.splice(readyIndex, 1);
    this.queue.unshift(job);
    // A lower retry setting on restart must not grant another attempt.
    if (job.attempts > this.maxRetries) {
      this.queue.shift();
      await this.persist();
      this.options.onJobFinished({ observation: cloneObservation(job.observation), attempts: job.attempts, outcome: 'exhausted' });
      this.schedule();
      return;
    }
    // Once grouped, even deferral cannot reopen the group and extend its deadline.
    const coalesced: NativeRecordingJob[] = [];
    if (!job.attempts && job.scanStartedAt === undefined && job.latestAlertAt === undefined) {
      for (let i = this.queue.length - 1; i > 0; --i) {
        const other = this.queue[i];
        if (this.eligibleAt(other) <= Date.now() && this.canCoalesce(job, other)) {
          // The shared scan still owes the later alert its original availability window.
          job.deadline = Math.max(this.deadline(job), this.deadline(other));
          job.latestAlertAt = Math.max(job.latestAlertAt ?? job.observation.occurredAt, other.latestAlertAt ?? other.observation.occurredAt);
          coalesced.push(...this.queue.splice(i, 1));
        }
      }
    }
    job.attempts++;
    const operation: NativeRecordingOperation = {
      operationId: randomUUID(), jobKey: eventKey(job.observation), startedAt: Date.now(), status: 'active',
    };
    this.operation = operation;
    this.operationDispatched = false;
    const controller = new globalThis.AbortController();
    this.controller = controller;
    try {
      // Persist before dispatch, including before a potentially lost acknowledgement.
      await this.persist();
      for (const other of coalesced) {
        this.options.onJobFinished({ observation: other.observation, attempts: 0, outcome: 'coalesced' });
      }
      if (this.stopped || this.storageError || this.operation !== operation || job.cancelled) {
        return;
      }
      this.operationDispatched = true;
      this.schedule();
      const result = await this.options.acquire({
        operationId: operation.operationId, expiresAt: this.operationExpiry(), moduleId: job.observation.moduleId,
        observation: cloneObservation(job.observation), attempt: job.attempts,
        latestAlertAt: job.latestAlertAt ?? job.observation.occurredAt,
        cameraGeneration: job.cameraGeneration,
      }, controller.signal);
      if (!this.stopped && this.operation === operation && (result.status === 'deferred' || !this.storageError)) {
        if (result.status === 'deferred' && !job.cancelled) {
          this.operation = undefined;
          this.operationDispatched = false;
          job.attempts--;
          job.eligibleAt = Date.now() + this.retryIntervalMs;
          await this.persist();
        } else if (result.status === 'unresolved') {
          operation.status = 'unresolved';
          await this.persist();
        } else {
          await this.finishAttempt(result.status === 'deferred' ? { status: 'skipped' } : result);
        }
      }
    } catch (error) {
      if (this.operation === operation) {
        operation.status = 'unresolved';
        if (!this.storageError) {
          await this.persist();
        }
      }
      this.options.onError(asError(error));
    } finally {
      if (this.controller === controller) {
        this.controller = undefined;
      }
      this.schedule();
    }
  }

  private async finishAttempt(result: NativeRecordingTerminalResult | { status: 'abandoned' }): Promise<void> {
    const job = this.queue[0];
    if (!['missing', 'retrieved', 'empty', 'continue', 'skipped', 'abandoned'].includes(result.status)) {
      throw new Error('A verified terminal acquisition result is required');
    }
    this.operation = undefined;
    this.operationDispatched = false;
    const finished: NativeRecordingJobResult[] = [];
    if (job.cancelled) {
      // Cancellation was already reported; only remote ownership remained.
      this.queue.shift();
    } else if (result.status === 'continue') {
      this.queue.shift();
      job.eligibleAt = Math.max(Date.now(), result.eligibleAt);
      job.scanStartedAt = result.scanStartedAt;
      job.attempts--;
      this.queue.push(job);
    } else if (result.status === 'missing' && job.attempts <= this.maxRetries) {
      this.queue.shift();
      const multiplier = 2 ** Math.min(job.attempts - 1, 4);
      const retryDelay = Math.max(this.retryIntervalMs, Math.min(300_000, this.retryIntervalMs * multiplier));
      job.eligibleAt = Date.now() + retryDelay;
      this.queue.push(job);
    } else {
      this.queue.shift();
      finished.push({ observation: cloneObservation(job.observation), attempts: job.attempts,
        outcome: result.status === 'skipped' ? 'cancelled' : result.status === 'missing' ? 'exhausted' : result.status });
    }
    await this.persist();
    for (const completion of finished) {
      this.options.onJobFinished(completion);
    }
  }

  private canCoalesce(job: NativeRecordingJob, other: NativeRecordingJob): boolean {
    return job !== other && !other.attempts && other.scanStartedAt === undefined && other.latestAlertAt === undefined
      && other.observation.cameraId === job.observation.cameraId && other.observation.moduleId === job.observation.moduleId
      && other.cameraGeneration === job.cameraGeneration
      && (this.options.canCoalesce?.(job.observation, other.observation) ?? true);
  }

  private async persist(retry = false): Promise<void> {
    const write = this.writes.then(async () => {
      try {
        if (!retry) this.assertStorage();
        if (retry && this.operation && !this.operationDispatched) {
          this.operation = undefined;
          this.queue[0].attempts--;
        }
        await this.options.saveState(this.snapshot());
        if (retry) this.storageError = undefined;
      } catch (error) {
        if (!this.storageError) {
          this.storageError = asError(error);
          this.suspend();
        }
        throw retry ? asError(error) : this.storageError;
      }
    });
    this.writes = write.catch(() => undefined);
    await write;
  }

  private suspend(): void {
    if (this.timer) {
      globalThis.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.operation) {
      this.operation.status = 'unresolved';
    }
    this.controller?.abort();
  }

  private restore(saved: NativeRecordingState): void {
    // Restore older jobs and the exact unresolved owner before applying the
    // currently configured limit to new admissions.
    if (saved.version !== 1 || !Array.isArray(saved.queue) || saved.queue.length > MAX_QUEUED_JOBS || !Array.isArray(saved.rememberedEvents)) {
      throw new Error('Invalid native recording state');
    }
    for (const key of saved.rememberedEvents.slice(-this.maxRememberedEvents)) {
      if (typeof key !== 'string') {
        throw new Error('Invalid native recording event identity');
      }
      this.remember(key);
    }
    const restored = new Set<string>();
    for (const job of saved.queue) {
      if (!this.validObservation(job.observation) || !this.moduleIds.has(job.observation.moduleId)
        || (job.deadline !== undefined && (!Number.isFinite(job.deadline) || job.deadline <= job.observation.occurredAt))
        || (job.latestAlertAt !== undefined && (!Number.isFinite(job.latestAlertAt) || job.latestAlertAt < job.observation.occurredAt
          || (job.deadline !== undefined && job.latestAlertAt >= job.deadline)))
        || (job.scanStartedAt !== undefined && (!Number.isSafeInteger(job.scanStartedAt) || job.scanStartedAt < 0))
        || !Number.isFinite(job.eligibleAt) || !Number.isInteger(job.attempts) || job.attempts < 0 || job.attempts > 101
        || !Number.isSafeInteger(job.cameraGeneration) || job.cameraGeneration < 0
        || (job.cancelled !== undefined && typeof job.cancelled !== 'boolean')
        || restored.has(eventKey(job.observation))) {
        throw new Error('Invalid native recording job');
      }
      restored.add(eventKey(job.observation));
      this.queue.push({ ...job, observation: cloneObservation(job.observation) });
      const key = JSON.stringify([job.observation.moduleId, job.observation.cameraId]);
      const generation = job.cameraGeneration + (job.cancelled ? 1 : 0);
      this.cameraGenerations.set(key, Math.max(generation, this.cameraGeneration(job.observation.moduleId, job.observation.cameraId)));
    }
    if (this.queue.some((job, index) => job.cancelled && (index !== 0 || !saved.operation))) {
      throw new Error('A cancelled native owner requires its unresolved operation');
    }
    if (saved.operation !== undefined) {
      const operation = saved.operation;
      if (!operation || typeof operation !== 'object' || !this.identifier(operation.operationId) || !Number.isFinite(operation.startedAt)
        || !['active', 'unresolved'].includes(operation.status) || !this.queue[0]?.attempts
        || operation.jobKey !== eventKey(this.queue[0].observation)) {
        throw new Error('Invalid native recording operation');
      }
      this.operation = { ...operation, status: 'unresolved' };
      this.operationDispatched = true;
    }
  }

  private remember(key: string): void {
    this.remembered.add(key);
    while (this.remembered.size > this.maxRememberedEvents) {
      this.remembered.delete(this.remembered.values().next().value!);
    }
  }

  private eligibleAt(job: NativeRecordingJob): number {
    if (job.eligibleAt > Date.now()) return job.eligibleAt;
    const local = this.options.earliestAcquisitionAt?.(cloneObservation(job.observation)) ?? 0;
    if (!Number.isSafeInteger(local) || local < 0) throw new Error('Invalid local acquisition readiness');
    return Math.max(job.eligibleAt, local);
  }

  private validObservation(event: NativeRecordingObservation): boolean {
    return !!event && event.source === 'provider' && event.kind === 'motion-start'
      && this.identifier(event.eventId) && this.identifier(event.moduleId) && this.identifier(event.cameraId)
      && Number.isFinite(event.occurredAt) && event.occurredAt >= 0;
  }

  private identifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 256;
  }

  private limit(value: number, min: number, max: number): number {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Native recording limit must be an integer between ${min} and ${max}`);
    }
    return value;
  }

  private assertStorage(): void {
    if (this.storageError) {
      throw this.storageError;
    }
  }
}
