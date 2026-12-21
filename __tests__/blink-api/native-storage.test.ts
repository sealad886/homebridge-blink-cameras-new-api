import { NativeStorageMediaDeferred, NativeStorageOwner, type NativeStorageCatalog, type NativeStorageClipRequest,
  type NativeStorageContext, type NativeStorageOwnerOptions, type NativeStorageState,
  type NativeStorageTransport, type NativeStorageRoute, type NativeStorageRequestOptions } from '../../src/blink-api/native-storage';
import { OperationTimeoutError, type RequestOptions } from '../../src/operation-budget';
import { URL } from 'node:url';
import { BlinkHttpError } from '../../src/blink-api/http';

const { AbortController } = globalThis;

const context: NativeStorageContext = { operationId: 'event-1:catalog', accountId: 1, networkId: 2, syncModuleId: 3 };
const location = 'https://rest-u000.immedia-semi.com/api/v1/accounts/1/networks/2/sync_modules/3/local_storage/manifest/303/clip/request/404/';
const wireCatalog = () => ({ manifest_id: 303, page_size: 1000, pagination_key: '', media: [
  { id: 404, network_id: 2, device_name: 'Entry_ABC', created_at: '2026-11-09T04:00:00+00:00', media: location },
] });
const file = () => ({ reference: 'owned-native-clip-404', bytes: 1024, sha256: 'a'.repeat(64) });
const clipRequest = (): NativeStorageClipRequest => ({ manifestId: 303, clip: { clipId: 404, networkId: 2,
  deviceName: 'Entry_ABC', capturedAt: '2026-11-09T04:00:00+00:00', mediaUrl: location } });
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function fixture(overrides: Partial<NativeStorageOwnerOptions> = {}) {
  const saved: NativeStorageState[] = [];
  const transport: jest.Mocked<NativeStorageTransport> = {
    postEmpty: jest.fn<Promise<unknown>, [NativeStorageRoute, NativeStorageRequestOptions]>().mockResolvedValue({ id: 101 }),
    getJson: jest.fn<Promise<unknown>, [NativeStorageRoute, NativeStorageRequestOptions]>().mockImplementation(async route => route.base === 'root' ?
      { complete: true, status: 0, commands: [{ id: 202 }, { id: 999 }] } : wireCatalog()),
    validateMediaUrl: jest.fn((value: string) => {
      if (new URL(value).origin !== 'https://rest-u000.immedia-semi.com') throw new Error('Untrusted media host');
      return value;
    }),
    downloadMedia: jest.fn<ReturnType<NativeStorageTransport['downloadMedia']>,
      Parameters<NativeStorageTransport['downloadMedia']>>().mockImplementation(async () => file()),
  };
  const admit = jest.fn(async (work: () => Promise<unknown>) => work());
  const saveState = jest.fn(async (value: NativeStorageState) => {
    await overrides.saveState?.(value);
    saved.push(copy(value));
  });
  const delay = jest.fn<Promise<void>, [number, RequestOptions]>().mockResolvedValue(undefined);
  const options: NativeStorageOwnerOptions = { transport, admit: async <T>(work: () => Promise<T>) => await admit(work) as T,
    delay, ...overrides, saveState };
  const owner = new NativeStorageOwner(options);
  return { owner, transport, admit, saveState, delay, saved, options,
    restart: () => new NativeStorageOwner({ ...options, restoredState: saved.at(-1) }) };
}

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

it('abandons a legacy unknown command locally without probing or replaying it, then permits a distinct event', async () => {
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0 } } });
  expect(await f.owner.reconcilePending()).toBe('abandoned');
  expect(f.owner.snapshot().operation).toMatchObject({ operationId: context.operationId, phase: 'abandoned' });
  expect(f.owner.snapshot().operation?.result).toBeUndefined();
  expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.transport.getJson).not.toHaveBeenCalled();
  expect(await f.restart().readCatalog(context)).toEqual({ status: 'abandoned' });
  expect(await f.owner.readCatalog({ ...context, operationId: 'fresh-event' })).toMatchObject({ status: 'ready' });
  expect(await f.restart().readCatalog(context)).toEqual({ status: 'abandoned' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('shares an abandonment save between concurrent callers before permitting fresh work', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0 } },
    saveState: async () => pending });
  const first = f.owner.abandonExpired(), second = f.owner.abandonExpired();
  const settled = Promise.allSettled([first, second]);
  release();
  expect(await settled).toEqual([{ status: 'fulfilled', value: true }, { status: 'fulfilled', value: true }]);
  expect(f.saveState).toHaveBeenCalledTimes(1);
  expect(f.owner.snapshot().abandoned).toHaveLength(1);
  expect(f.owner.snapshot().operation?.phase).toBe('abandoned');
  expect(await f.owner.readCatalog({ ...context, operationId: 'fresh-after-abandonment' })).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('allows explicit retry after a failed abandonment save without renewing the lease', async () => {
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0 } } });
  f.saveState.mockRejectedValueOnce(new Error('temporary disk failure'));
  expect(await Promise.all([f.owner.abandonExpired(), f.owner.abandonExpired()])).toEqual([false, false]);
  expect(f.owner.snapshot().operation?.phase).toBe('abandoned');
  await f.owner.retryPersistence();
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'abandoned' });
  expect(f.owner.snapshot().operation?.expiresAt).toBeUndefined();
  expect(f.owner.snapshot().abandoned).toHaveLength(1);
  expect(await f.owner.abandonExpired()).toBe(false);
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
});

it.each(['catalog', 'clip'] as const)('rejects %s persistence recovery when its final abandonment save fails', async kind => {
  const expiresAt = Date.now() - 1;
  let failAbandonment = true;
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind, phase: 'accepted',
    commandId: 101, statusReads: 1, expiresAt, ...(kind === 'clip' ? { clip: clipRequest() } : {}) } },
  saveState: async state => {
    if (state.operation?.phase === 'abandoned' && failAbandonment) {
      failAbandonment = false; throw new Error('abandonment write failed');
    }
  } });

  await expect(f.owner.retryPersistence()).rejects.toThrow('Native storage persistence failed');
  expect(f.saved.at(-1)?.operation).toMatchObject({ phase: 'accepted', expiresAt });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'abandoned', expiresAt });
  expect(await f.owner.readCatalog({ ...context, operationId: 'while-recovery-faulted' }))
    .toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  expect(f.transport.getJson).not.toHaveBeenCalled();

  await f.owner.retryPersistence();
  expect(f.saved.at(-1)).toEqual(f.owner.snapshot());
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'abandoned', expiresAt });
  expect(await f.restart().readCatalog(context)).toEqual({ status: 'abandoned' });
  const fresh = { ...context, operationId: 'after-recovery' };
  expect(await (kind === 'catalog' ? f.owner.readCatalog(fresh) : f.owner.downloadClip(fresh, clipRequest())))
    .toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it.each(['catalog', 'clip', 'reconcile'] as const)('reports persistence failure when %s cannot save expired ownership', async kind => {
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0 } } });
  f.saveState.mockRejectedValueOnce(new Error('abandonment write failed'));
  const fresh = { ...context, operationId: 'fresh-after-failed-expiry' };
  const result = kind === 'reconcile' ? await f.owner.reconcilePending()
    : kind === 'catalog' ? await f.owner.readCatalog(fresh) : await f.owner.downloadClip(fresh, clipRequest());
  expect(result).toEqual(kind === 'reconcile' ? 'unresolved' : expect.objectContaining({ status: 'unresolved', reason: 'persistence-failed' }));
  expect(f.owner.snapshot().operation?.phase).toBe('abandoned');
  expect(f.owner.snapshot().abandoned).toHaveLength(1);
  expect(f.saved).toEqual([]);
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  await f.owner.retryPersistence();
  expect(await f.owner.readCatalog(fresh)).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('returns persistence failure when saving abandonment after an ambiguous expired POST fails', async () => {
  jest.useFakeTimers();
  let failed = false;
  const f = fixture({ saveState: async state => {
    if (!failed && state.operation?.phase === 'abandoned') { failed = true; throw new Error('abandonment write failed'); }
  } });
  f.transport.postEmpty.mockImplementationOnce(async (_route, request) => {
    await Promise.resolve(); jest.setSystemTime(request.deadline!); throw new OperationTimeoutError();
  });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(f.owner.snapshot().operation?.phase).toBe('abandoned');
  expect(f.saved.at(-1)?.operation?.phase).toBe('intent');
  await f.owner.retryPersistence();
  expect(await f.restart().readCatalog(context)).toEqual({ status: 'abandoned' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('waits for pending abandonment before retrying its persisted snapshot', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0 } },
    saveState: async () => pending });
  const abandoning = f.owner.abandonExpired(), retrying = f.owner.retryPersistence();
  release();
  await Promise.all([abandoning, retrying]);
  expect(f.saved.at(-1)?.operation?.phase).toBe('abandoned');
  expect(f.owner.snapshot().operation?.phase).toBe('abandoned');
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
});

it.each(['catalog', 'clip'] as const)('keeps completed %s durable when persistence recovery starts during its terminal save', async kind => {
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const terminalSave = new Promise<void>(resolve => { entered = resolve; });
  let writes = Promise.resolve();
  const f = fixture({ saveState: state => {
    const write = writes.then(async () => {
      if (state.operation?.phase === 'finished') { entered(); await pending; }
    });
    writes = write.catch(() => undefined);
    return write;
  } });
  const acquire = () => kind === 'catalog' ? f.owner.readCatalog(context) : f.owner.downloadClip(context, clipRequest());
  const acquisition = acquire();
  await terminalSave;
  const recovery = f.owner.retryPersistence();
  await Promise.resolve(); await Promise.resolve();
  release();
  const result = await acquisition;
  await recovery;
  expect(result).toMatchObject({ status: 'ready' });
  expect(f.saved.at(-1)).toEqual(f.owner.snapshot());
  expect(f.saved.at(-1)?.operation?.phase).toBe('finished');
  const restarted = f.restart();
  expect(restarted.snapshot().operation?.result).toEqual(result);
  if (kind === 'catalog') expect(await restarted.readCatalog(context)).toEqual(result);
  else expect(await restarted.downloadClip(context, clipRequest())).toEqual({ status: 'failed', reason: 'discarded' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('captures recovery after a pending accepted save and before later phase saves', async () => {
  let release!: () => void, entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const acceptedSave = new Promise<void>(resolve => { entered = resolve; });
  let writes = Promise.resolve();
  const f = fixture({ saveState: state => {
    const write = writes.then(async () => {
      if (state.operation?.phase === 'accepted' && state.operation.statusReads === 0) { entered(); await pending; }
    });
    writes = write.catch(() => undefined);
    return write;
  } });
  const acquisition = f.owner.readCatalog(context);
  await acceptedSave;
  const recovery = f.owner.retryPersistence();
  await Promise.resolve(); await Promise.resolve();
  release();
  expect(await acquisition).toMatchObject({ status: 'ready' });
  await recovery;
  const phases = f.saved.map(state => state.operation?.phase);
  expect(phases.slice(0, 3)).toEqual(['intent', 'accepted', 'accepted']);
  expect(f.saved.at(-1)).toEqual(f.owner.snapshot());
  expect(f.saved.at(-1)?.operation?.phase).toBe('finished');
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('keeps failed recovery faulted and allows a later explicit retry without replay', async () => {
  const f = fixture();
  const result = await f.owner.readCatalog(context);
  f.saveState.mockRejectedValueOnce(new Error('recovery disk failure'));
  await expect(f.owner.retryPersistence()).rejects.toThrow();
  expect(await f.owner.readCatalog({ ...context, operationId: 'after-failed-recovery' }))
    .toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  await f.owner.retryPersistence();
  expect(await f.restart().readCatalog(context)).toEqual(result);
  expect(f.saved.at(-1)).toEqual(f.owner.snapshot());
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it.each(['catalog', 'clip'] as const)('reports rejected %s admission after abandonment as not started', async kind => {
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0 } } });
  await f.owner.reconcilePending();
  const predecessor = f.owner.snapshot();
  const fresh = { ...context, operationId: `fresh-event:${kind}` };
  const acquire = () => kind === 'catalog' ? f.owner.readCatalog(fresh) : f.owner.downloadClip(fresh, clipRequest());
  f.admit.mockRejectedValueOnce(new OperationTimeoutError());

  expect(await acquire()).toEqual({ status: 'failed', reason: 'not-started' });
  expect(f.owner.snapshot()).toEqual(predecessor);
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  expect(f.transport.getJson).not.toHaveBeenCalled();
  expect(f.transport.downloadMedia).not.toHaveBeenCalled();

  expect(await acquire()).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('retains an exhausted known-command budget until lease expiry, then releases only local ownership', async () => {
  jest.useFakeTimers();
  const f = fixture({ maxStatusReads: 1 });
  f.transport.getJson.mockResolvedValueOnce({ complete: false, status: 0 });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'status-budget-exhausted' });
  const expiry = f.owner.snapshot().operation!.expiresAt;
  expect(await f.restart().reconcilePending()).toBe('unresolved');
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(120000);
  const next = f.restart();
  expect(await next.reconcilePending()).toBe('abandoned');
  expect(next.snapshot().operation).toMatchObject({ commandId: 101, statusReads: 1, phase: 'abandoned', expiresAt: expiry });
  expect(await next.readCatalog({ ...context, operationId: 'next-motion' })).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
});

it('ignores a late old acknowledgement after lease abandonment and a newer completed native operation', async () => {
  jest.useFakeTimers();
  let acknowledge!: (value: unknown) => void;
  const f = fixture();
  f.transport.postEmpty.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  const old = f.owner.readCatalog(context);
  while (!acknowledge) await Promise.resolve();
  await jest.advanceTimersByTimeAsync(120000);
  expect(await old).toEqual({ status: 'abandoned' });
  expect(await f.owner.readCatalog({ ...context, operationId: 'new-event' })).toMatchObject({ status: 'ready' });
  const current = f.owner.snapshot();
  acknowledge({ id: 999 }); await Promise.resolve(); await Promise.resolve();
  expect(f.owner.snapshot()).toEqual(current);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  expect(f.transport.getJson.mock.calls.some(([route]) => route.path.endsWith('/commands/999'))).toBe(false);
});

it('rechecks persistence explicitly after a failed intent without sending work while the journal is unavailable', async () => {
  const f = fixture();
  f.saveState.mockRejectedValueOnce(new Error('temporary disk failure'));
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(await f.owner.readCatalog({ ...context, operationId: 'blocked' })).toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  await f.owner.retryPersistence();
  expect(await f.owner.readCatalog({ ...context, operationId: 'fresh' })).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it.each([
  ['catalog', false], ['catalog', true], ['clip', false], ['clip', true],
] as const)('proves only the current %s intent-save failure was not dispatched (finished predecessor: %s)', async (kind, finished) => {
  const f = fixture();
  const acquire = (operationId: string, owner = f.owner) => kind === 'catalog'
    ? owner.readCatalog({ ...context, operationId }) : owner.downloadClip({ ...context, operationId }, clipRequest());
  if (finished) expect(await acquire('predecessor')).toMatchObject({ status: 'ready' });
  const previous = f.owner.snapshot(), postCount = f.transport.postEmpty.mock.calls.length;
  f.saveState.mockRejectedValueOnce(new Error('intent save failed'));

  expect(await acquire('unsent-event')).toMatchObject({ status: 'unresolved', reason: 'persistence-failed', notDispatched: true });
  expect(f.owner.snapshot()).toEqual(previous);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(postCount);
  // The same snapshot alone proves nothing about another invocation.
  expect(await acquire('while-faulted')).toEqual(expect.not.objectContaining({ notDispatched: true }));
  await f.owner.retryPersistence();
  expect(await acquire('unsent-event')).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(postCount + 1);
});

it.each(['catalog', 'clip'] as const)('does not claim no dispatch when saving the %s acknowledgement fails', async kind => {
  const f = fixture({ saveState: async state => {
    if (state.operation?.phase === 'accepted') throw new Error('accepted save failed');
  } });
  const acquire = (owner = f.owner) => kind === 'catalog' ? owner.readCatalog(context) : owner.downloadClip(context, clipRequest());
  const result = await acquire();
  expect(result).toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(result).toEqual(expect.not.objectContaining({ notDispatched: true }));
  expect(f.owner.snapshot().operation?.phase).toBe('intent');
  await f.owner.retryPersistence();
  expect(await acquire()).toMatchObject({ status: 'unresolved', reason: 'acknowledgement-unknown' });
  expect(await acquire(f.restart())).toEqual(expect.not.objectContaining({ notDispatched: true }));
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('discards a revoked prepared operation locally without catalog or media retrieval', async () => {
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'prepared',
    commandId: 101, resultCommandId: 202, statusReads: 1, expiresAt: Date.now() + 120000 } } });
  expect(await f.owner.reconcilePending()).toBe('terminal');
  expect(f.owner.snapshot().operation?.result).toEqual({ status: 'failed', reason: 'discarded' });
  expect(await f.owner.reconcilePending()).toBe('none');
  expect(f.transport.getJson).not.toHaveBeenCalled();
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  expect(f.transport.downloadMedia).not.toHaveBeenCalled();
});

it.each([0, 7])('discards a revoked accepted operation only after one verified terminal status %s', async status => {
  const f = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'clip', phase: 'accepted',
    commandId: 101, statusReads: 1, clip: clipRequest(), expiresAt: Date.now() + 120000 } } });
  f.transport.getJson.mockResolvedValue({ complete: true, status });
  expect(await f.owner.reconcilePending()).toBe('terminal');
  expect(f.owner.snapshot().operation?.result).toEqual({ status: 'failed', reason: 'discarded', remoteStatus: status });
  expect(f.transport.getJson.mock.calls.map(([route]) => route)).toEqual([
    { base: 'root', path: 'accounts/1/networks/2/commands/101' },
  ]);
  expect(f.transport.postEmpty).not.toHaveBeenCalled(); expect(f.transport.downloadMedia).not.toHaveBeenCalled();
  expect(f.admit).not.toHaveBeenCalled();
});

it('keeps revoked pending and lost-ack operations fenced without replacing commands or renewing budgets', async () => {
  const f = fixture({ maxStatusReads: 2, restoredState: { version: 1, operation: { ...context, kind: 'catalog',
    phase: 'accepted', commandId: 101, statusReads: 1, expiresAt: Date.now() + 120000 } } });
  f.transport.getJson.mockResolvedValue({ complete: false, status: 0 });
  expect(await f.owner.reconcilePending()).toBe('unresolved');
  expect(await f.restart().reconcilePending()).toBe('unresolved');
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
  const lost = fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'intent', statusReads: 0,
    expiresAt: Date.now() + 120000 } } });
  expect(await lost.owner.reconcilePending()).toBe('unresolved');
  expect(lost.transport.getJson).not.toHaveBeenCalled(); expect(lost.transport.postEmpty).not.toHaveBeenCalled();
});

it('records a definite SDK no-send refusal as not-started so it can be retried as a new job', async () => {
  const f = fixture();
  f.transport.postEmpty.mockRejectedValue(Object.assign(new Error('Canonical admission refused before dispatch'), { dispatched: false }));
  expect(await f.owner.readCatalog(context)).toEqual({ status: 'failed', reason: 'not-started' });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', result: { reason: 'not-started' } });
  f.transport.postEmpty.mockResolvedValue({ id: 101 });
  expect(await f.owner.readCatalog({ ...context, operationId: 'next-job' })).toMatchObject({ status: 'ready' });
  expect(f.transport.getJson).toHaveBeenCalledTimes(2);
});

it.each([
  ['catalog', 'no-send'], ['clip', 'no-send'], ['catalog', 'refused'], ['clip', 'refused'],
] as const)('preserves %s %s proof returned at the request deadline', async (kind, failure) => {
  jest.useFakeTimers();
  const f = fixture();
  f.transport.postEmpty.mockImplementationOnce(async (_route, request) => {
    await Promise.resolve();
    jest.setSystemTime(request.deadline!);
    throw failure === 'no-send' ? Object.assign(new OperationTimeoutError(), { dispatched: false })
      : new BlinkHttpError('Busy', 409, '', location, 'POST');
  });
  const result = kind === 'catalog' ? await f.owner.readCatalog(context) : await f.owner.downloadClip(context, clipRequest());
  expect(result).toEqual(failure === 'no-send' ? { status: 'failed', reason: 'not-started' }
    : { status: 'failed', reason: 'refused', httpStatus: 409 });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', statusReads: 0, result });
  expect(f.owner.snapshot().abandoned).toBeUndefined();
  const restarted = f.restart();
  expect(await (kind === 'catalog' ? restarted.readCatalog(context) : restarted.downloadClip(context, clipRequest()))).toEqual(result);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).not.toHaveBeenCalled();
});

it('never reposts a paused clip after its original lease expires', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(10_000);
  const f = fixture({ responseBudgetMs: 1000 });
  f.transport.downloadMedia.mockRejectedValueOnce(new NativeStorageMediaDeferred());
  expect(await f.owner.downloadClip(context, clipRequest())).toMatchObject({ status: 'media-deferred' });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'prepared', expiresAt: 11_000 });
  jest.setSystemTime(11_000);
  expect(await f.owner.downloadClip(context, clipRequest())).toEqual({ status: 'abandoned' });
  expect(await f.restart().downloadClip(context, clipRequest())).toEqual({ status: 'abandoned' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
});

it.each(['catalog', 'clip'] as const)('settles prepared %s retrieval failure at the deadline without abandonment', async kind => {
  jest.useFakeTimers();
  const f = fixture();
  const expiredResult = async (_route: unknown, request: RequestOptions) => {
    await Promise.resolve();
    jest.setSystemTime(request.deadline!);
    throw new OperationTimeoutError();
  };
  if (kind === 'catalog') f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 0, commands: [{ id: 202 }] })
    .mockImplementationOnce(expiredResult);
  else {
    f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 0 });
    f.transport.downloadMedia.mockImplementationOnce(expiredResult);
  }
  const result = kind === 'catalog' ? await f.owner.readCatalog(context) : await f.owner.downloadClip(context, clipRequest());
  expect(result).toEqual({ status: 'failed', reason: kind === 'catalog' ? 'invalid-result' : 'invalid-media' });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', commandId: 101, result });
  expect(f.owner.snapshot().abandoned).toBeUndefined();
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('preserves a ready clip receipt when its save crosses the caller deadline', async () => {
  jest.useFakeTimers();
  let release!: () => void;
  const saving = new Promise<void>(done => { release = done; });
  let readySaveStarted = false;
  const retireUnclaimedClip = jest.fn().mockResolvedValue(undefined);
  const f = fixture({ retireUnclaimedClip, saveState: async state => {
    if (state.operation?.result?.status === 'ready') { readySaveStarted = true; await saving; }
  } });
  const settled = jest.fn();
  const acquisition = f.owner.downloadClip(context, clipRequest(), { deadline: Date.now() + 1000 }).then(settled);
  await jest.advanceTimersByTimeAsync(0);
  expect(readySaveStarted).toBe(true);
  await jest.advanceTimersByTimeAsync(1000);
  const returnedAtDeadline = settled.mock.calls[0]?.[0];
  try {
    expect(retireUnclaimedClip).not.toHaveBeenCalled();
    await expect(f.owner.abandonExpired()).resolves.toBe(false);
    await expect(f.owner.readCatalog({ ...context, operationId: 'competing' }))
      .resolves.toMatchObject({ status: 'unresolved', reason: 'caller-in-progress' });
  } finally { release(); }
  await acquisition;
  await jest.advanceTimersByTimeAsync(0);

  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', result: { status: 'ready', value: file() } });
  expect(returnedAtDeadline).toMatchObject({ status: 'unresolved', reason: 'terminal-save-pending' });
  expect(f.saved.filter(state => state.operation?.phase === 'finished')).toHaveLength(1);
  expect(retireUnclaimedClip).toHaveBeenCalledTimes(1);
  expect(retireUnclaimedClip).toHaveBeenCalledWith(file());
  expect(await f.owner.downloadClip(context, clipRequest())).toEqual({ status: 'failed', reason: 'discarded' });
  expect(await f.restart().downloadClip(context, clipRequest())).toEqual({ status: 'failed', reason: 'discarded' });
  expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
});

it.each(['catalog', 'clip'] as const)('records an explicit refused %s POST without owning a nonexistent command', async kind => {
  const f = fixture();
  f.transport.postEmpty.mockRejectedValue(new BlinkHttpError('Busy', 409, '', location, 'POST'));
  const result = kind === 'catalog' ? await f.owner.readCatalog(context) : await f.owner.downloadClip(context, clipRequest());
  expect(result).toEqual({ status: 'failed', reason: 'refused', httpStatus: 409 });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).not.toHaveBeenCalled();
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', statusReads: 0 });
  expect(f.owner.snapshot().operation?.commandId).toBeUndefined();
  f.transport.postEmpty.mockResolvedValue({ id: 101 });
  await expect(f.restart().readCatalog({ ...context, operationId: 'later-event' })).resolves.toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
});

it('retains an accepted preparation when its status GET returns the same busy status', async () => {
  const f = fixture();
  f.transport.getJson.mockRejectedValue(new BlinkHttpError('Busy', 409, '', location, 'GET'));
  await expect(f.owner.readCatalog(context)).resolves.toMatchObject({ status: 'unresolved' });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'accepted', commandId: 101 });
  await expect(f.restart().readCatalog({ ...context, operationId: 'later-event' }))
    .resolves.toMatchObject({ status: 'unresolved', reason: 'operation-in-progress' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('performs no storage work or recurring timer while idle', async () => {
  jest.useFakeTimers();
  const f = fixture();
  await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  expect(f.transport.getJson).not.toHaveBeenCalled();
  expect(f.transport.downloadMedia).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

it('uses the accepted parent for status and first child for the official catalog route', async () => {
  const f = fixture();
  f.transport.postEmpty.mockImplementation(async () => {
    expect(f.saved.at(-1)?.operation).toMatchObject({ operationId: context.operationId, phase: 'intent' });
    return { id: 101 };
  });
  const result = await f.owner.readCatalog(context);
  expect(result).toEqual({ status: 'ready', value: { manifestId: 303, pageSize: 1000, paginationKey: '', clips: [
    { clipId: 404, networkId: 2, deviceName: 'Entry_ABC', capturedAt: '2026-11-09T04:00:00+00:00', mediaUrl: location },
  ] } });
  expect(f.transport.postEmpty).toHaveBeenCalledWith({ base: 'api',
    path: 'v1/accounts/1/networks/2/sync_modules/3/local_storage/manifest/request' },
  expect.objectContaining({ retry: false, maxBytes: 1024 * 1024 }));
  expect(f.transport.getJson.mock.calls.map(([route]) => route)).toEqual([
    { base: 'root', path: 'accounts/1/networks/2/commands/101' },
    { base: 'api', path: 'v1/accounts/1/networks/2/sync_modules/3/local_storage/media/202' },
  ]);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.admit).toHaveBeenCalledTimes(1);
});

it('reuses the finished durable catalog receipt without another preparation or result GET', async () => {
  const f = fixture();
  const first = await f.owner.readCatalog(context);
  expect(await f.owner.readCatalog(context)).toEqual(first);
  expect(await f.restart().readCatalog(context)).toEqual(first);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).toHaveBeenCalledTimes(2);
});

it('polls only the accepted command at the official two-second interval', async () => {
  const f = fixture();
  f.transport.getJson.mockResolvedValueOnce({ complete: false, status: 0 })
    .mockResolvedValueOnce({ complete: false, status: 0 })
    .mockResolvedValueOnce({ complete: true, status: 0, commands: [{ id: 202 }] })
    .mockResolvedValueOnce(wireCatalog());
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'ready' });
  expect(f.delay.mock.calls.map(call => call[0])).toEqual([2000, 2000]);
  expect(f.transport.getJson.mock.calls.filter(([route]) => route.base === 'root').map(([route]) => route.path))
    .toEqual(Array(3).fill('accounts/1/networks/2/commands/101'));
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('treats a complete nonzero numeric status as terminal failure without retrieving media', async () => {
  const f = fixture();
  f.transport.getJson.mockResolvedValue({ complete: true, status: 7, commands: [{ id: 202 }] });
  expect(await f.owner.readCatalog(context)).toEqual({ status: 'failed', reason: 'command-failed', remoteStatus: 7 });
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
  await f.owner.readCatalog({ ...context, operationId: 'event-2:catalog' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
});

it.each([['catalog', 307], ['clip', 520]] as const)('keeps terminal busy proof for %s code %s without replaying its POST', async (kind, statusCode) => {
  const f = fixture();
  const acquire = (owner: NativeStorageOwner) => kind === 'catalog'
    ? owner.readCatalog(context) : owner.downloadClip({ ...context, operationId: 'event-1:clip' }, clipRequest());
  f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 1, status_code: statusCode });

  const result = { status: 'failed', reason: 'command-failed', remoteStatus: 1, busy: true };
  expect(await acquire(f.owner)).toEqual(result);
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', commandId: 101, statusReads: 1, result });
  expect(await acquire(f.restart())).toEqual(result);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
  expect(f.transport.downloadMedia).not.toHaveBeenCalled();
});

it('keeps an accepted command pending when its incomplete response carries a busy code', async () => {
  const f = fixture({ maxStatusReads: 1 });
  f.transport.getJson.mockResolvedValueOnce({ complete: false, status: 1, status_code: 520 });

  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'status-budget-exhausted' });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'accepted', commandId: 101, statusReads: 1 });
  expect(f.owner.snapshot().operation?.result).toBeUndefined();
  expect(await f.restart().readCatalog({ ...context, operationId: 'next-event:catalog' }))
    .toMatchObject({ status: 'unresolved', reason: 'operation-in-progress' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
});

it.each([
  ['pending command', { phase: 'accepted' }, {}],
  ['zero status', {}, { remoteStatus: 0 }],
  ['unread command', { statusReads: 0 }, {}],
  ['discarded command', {}, { reason: 'discarded' }],
] as const)('refuses restored busy metadata for a %s', (_case, operation, result) => {
  expect(() => fixture({ restoredState: { version: 1, operation: { ...context, kind: 'catalog', phase: 'finished',
    commandId: 101, statusReads: 1, ...operation,
    result: { status: 'failed', reason: 'command-failed', remoteStatus: 1, busy: true, ...result } } } }))
    .toThrow('Invalid native storage busy receipt');
});

it.each([
  { complete: true, status: '0', commands: [{ id: 202 }] },
  { complete: 'true', status: 0, commands: [{ id: 202 }] },
  { complete: true, status: 0.5, commands: [{ id: 202 }] },
])('does not infer success from malformed completion fields %p', async status => {
  const f = fixture(); f.transport.getJson.mockResolvedValue(status);
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'invalid-command-status' });
  expect(await f.owner.readCatalog({ ...context, operationId: 'replacement' }))
    .toMatchObject({ status: 'unresolved', reason: 'operation-in-progress' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
});

it.each([undefined, [], [{ id: 0 }], [{ id: -1 }], [{ id: '202' }]])(
  'does not substitute the parent ID when the first result child is unusable: %p', async commands => {
    const f = fixture(); f.transport.getJson.mockResolvedValue({ complete: true, status: 0, commands });
    expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved' });
    expect(f.transport.getJson).toHaveBeenCalledTimes(1);
    expect(f.transport.getJson.mock.calls.some(([route]) => route.base === 'api')).toBe(false);
  });

it('preserves the fence and total status-read budget through repeated calls and restart', async () => {
  const f = fixture({ maxStatusReads: 2 });
  f.transport.getJson.mockResolvedValue({ complete: false, status: 0 });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'status-budget-exhausted' });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'status-budget-exhausted' });
  expect(await f.restart().readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'status-budget-exhausted' });
  expect(await f.restart().readCatalog({ ...context, operationId: 'replacement' }))
    .toMatchObject({ status: 'unresolved', reason: 'operation-in-progress' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).toHaveBeenCalledTimes(2);
});

it('never repeats a POST whose accepted acknowledgement may have been lost', async () => {
  const f = fixture(); f.transport.postEmpty.mockRejectedValue(new Error('Connection lost after dispatch'));
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved' });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'acknowledgement-unknown' });
  expect(await f.restart().readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'acknowledgement-unknown' });
  expect(await f.restart().readCatalog({ ...context, operationId: 'replacement' }))
    .toMatchObject({ status: 'unresolved', reason: 'operation-in-progress' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).not.toHaveBeenCalled();
});

it('rejects nonofficial acknowledgement aliases rather than creating another command', async () => {
  const f = fixture(); f.transport.postEmpty.mockResolvedValue({ command_id: 101 });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved' });
  expect(await f.restart().readCatalog(context)).toMatchObject({ status: 'unresolved' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).not.toHaveBeenCalled();
});

it.each([new Error('Catalog GET failed'), new OperationTimeoutError()])('finishes a failed prepared catalog without replay and accepts the next event: %s', async error => {
  const f = fixture();
  f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 0, commands: [{ id: 202 }] }).mockRejectedValueOnce(error);
  const result = await f.owner.readCatalog(context);
  expect(result).toEqual({ status: 'failed', reason: 'invalid-result' });
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', commandId: 101, resultCommandId: 202, statusReads: 1, result });
  expect(await f.restart().readCatalog(context)).toEqual(result);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).toHaveBeenCalledTimes(2);
  expect(await f.owner.readCatalog({ ...context, operationId: 'next-event:catalog' })).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  expect(f.transport.getJson).toHaveBeenCalledTimes(4);
});

it('preserves accepted ownership on cancellation and resumes the same known command', async () => {
  const f = fixture(); const controller = new AbortController();
  f.transport.getJson.mockImplementationOnce(() => new Promise(() => undefined));
  const pending = f.owner.readCatalog(context, { signal: controller.signal });
  for (let i = 0; i < 20 && f.transport.getJson.mock.calls.length === 0; i += 1) await Promise.resolve();
  expect(f.transport.getJson).toHaveBeenCalledTimes(1);
  controller.abort();
  expect(await pending).toMatchObject({ status: 'unresolved' });
  expect(await f.restart().readCatalog(context)).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('dispatches nothing if the durable intent cannot be saved', async () => {
  const saveState = jest.fn(async () => { throw new Error('Disk unavailable'); });
  const f = fixture({ saveState });
  expect(await f.owner.readCatalog(context)).toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(await f.owner.readCatalog({ ...context, operationId: 'replacement' }))
    .toMatchObject({ status: 'unresolved', reason: 'persistence-failed' });
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
});

it('distinguishes a valid empty catalog from malformed or wrong-network media', async () => {
  const empty = fixture();
  empty.transport.getJson.mockImplementation(async route => route.base === 'root' ?
    { complete: true, status: 0, commands: [{ id: 202 }] } : { manifest_id: null, media: [], pagination_key: null, page_size: 1000 });
  expect(await empty.owner.readCatalog(context)).toEqual({ status: 'ready', value:
    { manifestId: null, clips: [], paginationKey: null, pageSize: 1000 } });
  const invalid = fixture(); const raw = wireCatalog(); raw.media[0].network_id = 9;
  invalid.transport.getJson.mockImplementation(async route => route.base === 'root' ?
    { complete: true, status: 0, commands: [{ id: 202 }] } : raw);
  expect(await invalid.owner.readCatalog(context)).toEqual({ status: 'failed', reason: 'invalid-result' });
});

it('keeps valid siblings while excluding malformed rows, non-videos and conflicting IDs', async () => {
  const f = fixture();
  const raw = wireCatalog(), row = raw.media[0];
  const media = [row, { ...row, id: 405 }, { ...row, id: 405, network_id: 9 }, null,
    { ...row, id: 406, deleted: true }, { ...row, id: 407, type: 'image' },
    { ...row, id: 408, partial: true }, { ...row, id: 409, no_media_reason: 'expired' }];
  f.transport.getJson.mockImplementation(async route => route.base === 'root' ?
    { complete: true, status: 0, commands: [{ id: 202 }] } : { ...raw, media });
  const expected = { status: 'ready', value: { incomplete: true, clips: [{ clipId: 404 }] } };
  expect(await f.owner.readCatalog(context)).toMatchObject(expected);
  expect(await f.restart().readCatalog(context)).toMatchObject(expected);
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('enforces decoded JSON bounds and requests transport-enforced bounded bodies without retries', async () => {
  const f = fixture({ maxJsonBytes: 256 });
  f.transport.getJson.mockImplementation(async route => route.base === 'root' ?
    { complete: true, status: 0, commands: [{ id: 202 }] } : { padding: 'x'.repeat(300) });
  expect(await f.owner.readCatalog(context)).toEqual({ status: 'failed', reason: 'invalid-result' });
  for (const [, options] of [...f.transport.postEmpty.mock.calls, ...f.transport.getJson.mock.calls]) {
    expect(options).toMatchObject({ maxBytes: 256, retry: false });
  }
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('prepares a selected clip once, then downloads its validated original media location', async () => {
  const f = fixture(); const request = clipRequest(); const clipContext = { ...context, operationId: 'event-1:clip' };
  // Clip playback uses the selected catalog record's media URL, not a guessed child-result route.
  f.transport.getJson.mockResolvedValue({ complete: true, status: 0 });
  expect(await f.owner.downloadClip(clipContext, request)).toEqual({ status: 'ready', value: file() });
  expect(f.transport.postEmpty).toHaveBeenCalledWith({ base: 'api',
    path: 'v1/accounts/1/networks/2/sync_modules/3/local_storage/manifest/303/clip/request/404' }, expect.anything());
  expect(f.transport.downloadMedia).toHaveBeenCalledWith(location,
    expect.objectContaining({ maxBytes: 32 * 1024 * 1024, retry: false }));
  expect(f.transport.getJson.mock.calls.map(([route]) => route.base)).toEqual(['root']);
  expect(await f.owner.downloadClip(clipContext, request)).toEqual({ status: 'failed', reason: 'discarded' });
  const restored = f.restart();
  expect(restored.snapshot().operation?.result).toEqual({ status: 'ready', value: file() });
  expect(await restored.downloadClip(clipContext, request)).toEqual({ status: 'failed', reason: 'discarded' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
});

it.each([new Error('Media GET failed'), new OperationTimeoutError()])(
  'settles a failed prepared clip transfer locally without replaying or retaining its command: %s', async error => {
    const f = fixture(), clipContext = { ...context, operationId: 'event-1:clip' };
    f.transport.getJson.mockResolvedValueOnce({ complete: true, status: 0 });
    f.transport.downloadMedia.mockRejectedValueOnce(error);
    const result = await f.owner.downloadClip(clipContext, clipRequest());
    expect(result).toEqual({ status: 'failed', reason: 'invalid-media' });
    expect(f.owner.snapshot().operation).toMatchObject({ phase: 'finished', commandId: 101, statusReads: 1, result });
    expect(await f.restart().downloadClip(clipContext, clipRequest())).toEqual(result);
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
    expect(f.transport.getJson).toHaveBeenCalledTimes(1);
    expect(f.transport.downloadMedia).toHaveBeenCalledTimes(1);
    expect(await f.owner.readCatalog({ ...context, operationId: 'next-event:catalog' })).toMatchObject({ status: 'ready' });
    expect(f.transport.postEmpty).toHaveBeenCalledTimes(2);
  });

it('validates media destinations before preparation and rejects invalid local download receipts', async () => {
  const untrusted = fixture(); const request = clipRequest(); request.clip.mediaUrl = 'https://attacker.invalid/video';
  expect(() => untrusted.owner.downloadClip(context, request)).toThrow('Untrusted media host');
  expect(untrusted.transport.postEmpty).not.toHaveBeenCalled();
  const oversized = fixture({ maxMediaBytes: 4 });
  oversized.transport.getJson.mockResolvedValue({ complete: true, status: 0 });
  expect(await oversized.owner.downloadClip(context, clipRequest()))
    .toEqual({ status: 'failed', reason: 'invalid-media' });
  expect(oversized.transport.downloadMedia).toHaveBeenCalledWith(location, expect.objectContaining({ maxBytes: 4 }));
});

it('does not confuse a cancelled queue wait with a dispatched remote command', async () => {
  const controller = new AbortController(); controller.abort();
  const f = fixture();
  expect(await f.owner.readCatalog(context, { signal: controller.signal })).toEqual({ status: 'failed', reason: 'not-started' });
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  expect(f.saveState).not.toHaveBeenCalled();
});

it.each([
  ['catalog', 'no-send'], ['clip', 'no-send'], ['catalog', 'refused'], ['clip', 'refused'],
] as const)('does not reuse caller %s abort %s proof after preparation was invoked', async (kind, proof) => {
  const f = fixture(), controller = new AbortController();
  const unrelatedProof = proof === 'no-send'
    ? Object.assign(new Error('another request was not sent'), { dispatched: false })
    : new BlinkHttpError('another request was refused', 409, '', location, 'POST');
  let acknowledge!: (value: unknown) => void;
  f.transport.postEmpty.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
  const request = kind === 'catalog' ? f.owner.readCatalog(context, { signal: controller.signal })
    : f.owner.downloadClip(context, clipRequest(), { signal: controller.signal });
  for (let i = 0; i < 20 && !acknowledge; i++) await Promise.resolve();
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  controller.abort(unrelatedProof);

  const result = await request;
  expect(result).toMatchObject({ status: 'unresolved', reason: 'request-outcome-unknown' });
  expect(result).toEqual(expect.not.objectContaining({ notDispatched: true }));
  expect(f.owner.snapshot().operation).toMatchObject({ phase: 'intent', statusReads: 0 });
  if (proof === 'no-send') expect(Reflect.get(unrelatedProof, 'dispatched')).toBe(false);
  const restarted = f.restart();
  expect(await (kind === 'catalog' ? restarted.readCatalog(context) : restarted.downloadClip(context, clipRequest())))
    .toMatchObject({ status: 'unresolved', reason: 'acknowledgement-unknown' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
  expect(f.transport.getJson).not.toHaveBeenCalled();
  acknowledge({ id: 101 });
});

it('does not dispatch when cancellation arrives while the intent is being saved', async () => {
  let release!: () => void;
  const pendingSave = new Promise<void>(resolve => { release = resolve; });
  const controller = new AbortController();
  const saveState = jest.fn(async () => { await pendingSave; });
  const f = fixture({ saveState });
  const pending = f.owner.readCatalog(context, { signal: controller.signal });
  for (let i = 0; i < 20 && saveState.mock.calls.length === 0; i += 1) await Promise.resolve();
  controller.abort(); release();
  const result = await pending;
  expect(result).toMatchObject({ status: 'unresolved' });
  expect(result).toEqual(expect.not.objectContaining({ notDispatched: true }));
  expect(f.transport.postEmpty).not.toHaveBeenCalled();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  expect(await f.owner.readCatalog(context)).toEqual({ status: 'failed', reason: 'not-started' });
  expect(await f.restart().readCatalog(context)).toEqual({ status: 'failed', reason: 'not-started' });
});

it('keeps admission singular and rejects concurrent callers without dispatching a second operation', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ admit: async <T>(work: () => Promise<T>) => { await waiting; return work(); } });
  const first = f.owner.readCatalog(context);
  expect(await f.owner.readCatalog({ ...context, operationId: 'other' }))
    .toMatchObject({ status: 'unresolved', reason: 'caller-in-progress' });
  release(); expect(await first).toMatchObject({ status: 'ready' });
  expect(f.transport.postEmpty).toHaveBeenCalledTimes(1);
});

it('refuses malformed restored ownership and returns detached snapshots', async () => {
  expect(() => fixture({ restoredState: { version: 2 } as unknown as NativeStorageState })).toThrow();
  const f = fixture(); await f.owner.readCatalog(context);
  const detached = f.owner.snapshot();
  detached.operation!.networkId = 999;
  const result = detached.operation!.result;
  if (result?.status === 'ready') (result.value as NativeStorageCatalog).clips[0].networkId = 999;
  expect(f.owner.snapshot().operation!.networkId).toBe(2);
  detached.operation!.networkId = 2;
  expect(() => fixture({ restoredState: detached })).toThrow();
});

it.each([null, false, 0, ''])('does not interpret a corrupt persisted owner as idle: %p', operation => {
  expect(() => fixture({ restoredState: { version: 1, operation } as unknown as NativeStorageState })).toThrow();
});
