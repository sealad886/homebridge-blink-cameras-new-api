import { testResponse } from '../helpers/response';
import { Buffer } from 'node:buffer';
import { OperationTimeoutError } from '../../src/operation-budget';
import { BlinkHttp, BlinkHttpError, isBlinkPostRefusal } from '../../src/blink-api/http';
import {
  BlinkAuth,
  BlinkHostedReauthenticationRequiredError,
} from '../../src/blink-api/auth';
import { BlinkAuthStorage, BlinkConfig, BlinkLogger } from '../../src/types';
import { describeNetworkFailure } from '../../src/blink-api/network-diagnostics';

const { Response, AbortController } = globalThis;

describe('BlinkHttp', () => {
  it.each([
    ['POST', 401, 'http', true], ['POST', 409, 'http', true], ['POST', 429, 'http', true],
    ['POST', 408, 'http', false], ['POST', 500, 'http', false], ['GET', 409, 'http', false],
    ['POST', 409, 'network', false], ['POST', 409, 'response', false],
  ] as const)('classifies definite new-operation refusal for %s/%s/%s', (method, status, failure, expected) => {
    const error = new BlinkHttpError('Fixture refusal', status, '', 'https://rest-u000.immedia-semi.com/', method,
      undefined, undefined, failure);
    expect(isBlinkPostRefusal(error)).toBe(expected);
    expect(isBlinkPostRefusal(new Error(`HTTP ${status}`))).toBe(false);
  });
  const mockAuth = () => {
    const auth = {
      ensureValidToken: jest.fn().mockResolvedValue(undefined),
      refreshTokens: jest.fn().mockResolvedValue(undefined),
      login: jest.fn().mockResolvedValue(undefined),
      getAuthHeaders: jest.fn().mockReturnValue({ Authorization: 'Bearer token', 'TOKEN-AUTH': 'auth' }),
    } as unknown as BlinkAuth;
    return auth;
  };

  const mockConfig: BlinkConfig = {
    email: 'test@example.com',
    password: 'password',
    hardwareId: 'test-hw-id',
    tier: 'prod',
  };

  const response = (status: number, body: unknown = {}) => (testResponse({
    status,
    statusText: status >= 400 ? 'Bad Request' : 'OK',
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers({ 'content-type': 'application/json' }),
  }));

  beforeEach(() => {
    globalThis.fetch = jest.fn() as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resolves routing after authentication and preserves opaque query data', async () => {
    const auth = mockAuth(); let tier = 'prod';
    (auth.ensureValidToken as jest.Mock).mockImplementationOnce(async () => { tier = 'prde'; });
    const prepare = jest.fn(() => { http.setBaseUrl(`https://rest-${tier}.immedia-semi.com/api/`); });
    const http = new BlinkHttp(auth, mockConfig, undefined, prepare);
    (fetch as jest.Mock).mockResolvedValueOnce(response(200, {}));
    await http.get('accounts/1/homescreen?opaque=/clients/999');
    expect((fetch as jest.Mock).mock.calls[0][0]).toBe('https://rest-prde.immedia-semi.com/api/accounts/1/homescreen?opaque=/clients/999');
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('validates identifiers before authentication or post-auth routing preparation', async () => {
    const auth = mockAuth(), prepare = jest.fn(), http = new BlinkHttp(auth, mockConfig, undefined, prepare);
    await expect(http.get('accounts/0/homescreen')).rejects.toThrow('invalid identifier');
    expect(auth.ensureValidToken).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });

  it('recovers one transient GET 406 without replaying a POST', async () => {
    (fetch as jest.Mock).mockResolvedValueOnce(response(406)).mockResolvedValueOnce(response(200, { complete: false }));
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.get('accounts/1/networks/2/commands/3')).resolves.toEqual({ complete: false });
    expect(fetch).toHaveBeenCalledTimes(2);
    (fetch as jest.Mock).mockClear().mockResolvedValue(response(406));
    await expect(http.post('accounts/1/networks/2/cameras/3/liveview')).rejects.toMatchObject({ status: 406 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([[401, 406], [406, 401], [403, 406], [406, 403]])(
    'keeps authentication refresh and 406 recovery independent for %j', async (first, second) => {
      const auth = mockAuth(); const http = new BlinkHttp(auth, mockConfig);
      (fetch as jest.Mock).mockResolvedValueOnce(response(first)).mockResolvedValueOnce(response(second))
        .mockResolvedValueOnce(response(200, { complete: false }));
      await expect(http.get('accounts/1/networks/2/commands/3')).resolves.toEqual({ complete: false });
      expect(auth.refreshTokens).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

  it('stops after one refused GET retry', async () => {
    (fetch as jest.Mock).mockResolvedValue(response(406));
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.get('accounts/1/networks/2/commands/3')).rejects.toMatchObject({ status: 406 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending 406 retry without issuing another request', async () => {
    (fetch as jest.Mock).mockResolvedValue(response(406));
    const controller = new AbortController();
    const http = new BlinkHttp(mockAuth(), mockConfig);
    const pending = http.get('accounts/1/networks/2/commands/3', { signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retains byte ceilings for Unit completion responses', async () => {
    (fetch as jest.Mock).mockResolvedValue(new Response(Buffer.alloc(256 * 1024 + 1)));
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.post<void>('accounts/1/networks/2/commands/3/done', undefined, [],
      { responseType: 'void' })).rejects.toThrow('resource boundary');
  });

  it.each([200, 204])('accepts bodyless command completion at HTTP %s', async status => {
    (fetch as jest.Mock).mockResolvedValue(new Response(null, { status }));
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.post<void>('accounts/1/networks/2/commands/3/done', undefined, [],
      { responseType: 'void', retry: false })).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('only defers socket failures in a JSON body when requested (%s)', async deferNetworkFailure => {
    const errorLog = jest.fn();
    const http = new BlinkHttp(mockAuth(), { ...mockConfig,
      logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: errorLog } });
    const stream = new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })); },
    });
    (fetch as jest.Mock).mockResolvedValue(new Response(stream));
    await expect(http.get('accounts/1/homescreen', { deferNetworkFailure })).rejects.toMatchObject({
      failure: deferNetworkFailure ? 'network' : 'response',
    });
    expect(errorLog).toHaveBeenCalledTimes(deferNetworkFailure ? 0 : 1);
  });

  it.each([undefined, 5_000])('defers its own stalled body timeout and preserves caller deadlines (%s)', async limit => {
    jest.useFakeTimers();
    try {
      const errorLog = jest.fn();
      const http = new BlinkHttp(mockAuth(), { ...mockConfig,
        logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: errorLog } });
      (fetch as jest.Mock).mockResolvedValue(new Response(new ReadableStream()));
      const request = http.get('accounts/1/homescreen', {
        deferNetworkFailure: true, deadline: limit === undefined ? undefined : Date.now() + limit,
      });
      const failure = limit === undefined
        ? expect(request).rejects.toMatchObject({ failure: 'network', networkDiagnostic: { type: 'timeout' } })
        : expect(request).rejects.toBeInstanceOf(OperationTimeoutError);
      await jest.advanceTimersByTimeAsync(limit ?? 30_000);
      await failure;
      expect(errorLog).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  it('still rejects an empty response from a JSON endpoint', async () => {
    (fetch as jest.Mock).mockResolvedValue(new Response(null, { status: 200 }));
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.get('accounts/1/networks/2/commands/3', { deferNetworkFailure: true }))
      .rejects.toMatchObject({ failure: 'response' });
  });

  it.each(['accounts/0/homescreen', 'accounts/1/networks/01/state/arm', 'accounts/1/networks/1/cameras/NaN/liveview',
    'accounts/1/networks/1/commands/-1', 'accounts/9007199254740992/homescreen'])('rejects invalid path %s before any authentication', async path => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    await expect(http.get(path)).rejects.toThrow('invalid identifier');
    expect(auth.ensureValidToken).not.toHaveBeenCalled();
    expect(auth.getAuthHeaders).not.toHaveBeenCalled();
    expect(auth.refreshTokens).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects invalid paths without refreshing a real near-expiry authentication session', async () => {
    const storage: BlinkAuthStorage = {
      load: jest.fn(async () => ({ accessToken: 'near-expiry-access', refreshToken: 'near-expiry-refresh',
        tokenExpiry: new Date(Date.now() + 30_000).toISOString(), oauthClientId: 'android' as const })),
      save: jest.fn(async () => undefined), clear: jest.fn(async () => undefined),
    };
    const auth = new BlinkAuth({ ...mockConfig, email: '', password: '', authStorage: storage });
    const ensure = jest.spyOn(auth, 'ensureValidToken');
    const refresh = jest.spyOn(auth, 'refreshTokens');
    (fetch as jest.Mock).mockImplementation(async (url: string) => url === 'https://api.oauth.blink.com/oauth/token'
      ? response(200, { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, token_type: 'Bearer' })
      : response(200, { ok: true }));
    const http = new BlinkHttp(auth, mockConfig);
    await expect(http.post('accounts/1/networks/1/cameras/0/liveview')).rejects.toThrow('invalid identifier');
    expect(ensure).not.toHaveBeenCalled(); expect(refresh).not.toHaveBeenCalled();
    expect(storage.load).not.toHaveBeenCalled(); expect(storage.save).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    // A valid request proves this fixture actually reaches proactive refresh.
    await expect(http.get('accounts/1/homescreen')).resolves.toEqual({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not send an expired operation or replay a POST transport failure', async () => {
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.post('state/arm', undefined, [], { deadline: Date.now() - 1 })).rejects.toBeInstanceOf(OperationTimeoutError);
    expect(fetch).not.toHaveBeenCalled();
    (fetch as jest.Mock).mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }));
    await expect(http.post('state/arm')).rejects.toBeInstanceOf(BlinkHttpError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not replay an ambiguous server rejection when a stateful POST opts out', async () => {
    const http = new BlinkHttp(mockAuth(), mockConfig);
    (fetch as jest.Mock).mockResolvedValueOnce(response(500));
    await expect(http.post('v2/accounts/1/networks/2/cameras/3/config', { video_quality: 'best' }, [],
      { retry: false })).rejects.toMatchObject({ status: 500 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 406, 429, 500])('a bounded GET opts out of every replay at HTTP %s', async status => {
    const auth = mockAuth(); const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock).mockResolvedValue(response(status));
    await expect(http.get('accounts/1/networks/2/commands/3', { retry: false })).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(auth.refreshTokens).not.toHaveBeenCalled();
  });

  it('preserves an authentication error type and marks that no resource request was dispatched', async () => {
    const auth = mockAuth(); const http = new BlinkHttp(auth, mockConfig);
    const failure = new BlinkHostedReauthenticationRequiredError();
    (auth.ensureValidToken as jest.Mock).mockRejectedValue(failure);
    await expect(http.post('v1/accounts/1/networks/2/state/arm', undefined, [], { retry: false }))
      .rejects.toMatchObject({ dispatched: false });
    expect(fetch).not.toHaveBeenCalled();
    const local = await http.get('accounts/1/homescreen').catch(error => error);
    expect(local).toBeInstanceOf(BlinkHostedReauthenticationRequiredError);
    expect(local).not.toBe(failure);
    expect(local).toMatchObject({ dispatched: false, cause: failure });
    expect(Object.hasOwn(failure, 'dispatched')).toBe(false);
  });

  it.each(['error', 'frozen-error', 'dom-exception', 'operation-timeout'] as const)
  ('keeps shared %s abort metadata local to the unsent request', async kind => {
    const auth = mockAuth(), http = new BlinkHttp(auth, mockConfig), controller = new AbortController();
    const reason = kind === 'dom-exception' ? new DOMException('operator cancelled', 'AbortError')
      : kind === 'operation-timeout' ? new OperationTimeoutError() : kind === 'frozen-error' ? Object.freeze(new Error('operator cancelled')) : new Error('operator cancelled');
    let sent!: () => void;
    const dispatched = new Promise<void>(resolve => { sent = resolve; });
    (fetch as jest.Mock).mockImplementationOnce(() => { sent(); return new Promise(() => undefined); });
    const post = http.post('v1/accounts/1/networks/2/state/arm', undefined, [], { retry: false, signal: controller.signal }).catch(error => error);
    await dispatched;
    controller.abort(reason);
    const unsent = await http.get('accounts/1/homescreen', { signal: controller.signal }).catch(error => error);
    expect(unsent).not.toBe(reason);
    expect(unsent).toBeInstanceOf(kind === 'dom-exception' ? DOMException
      : kind === 'operation-timeout' ? OperationTimeoutError : Error);
    expect(unsent).toMatchObject({ dispatched: false, cause: reason });
    expect(Object.hasOwn(reason, 'dispatched')).toBe(false);
    const posted = await post;
    expect(posted).toBeInstanceOf(kind === 'dom-exception' ? DOMException : Error);
    expect((posted as Error & { dispatched?: boolean }).dispatched).not.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['inherited-no-send', 'direct-connect-code', 'caused-connect-code'] as const)
  ('does not trust %s on an already dispatched request abort reason', async kind => {
    const auth = mockAuth(), http = new BlinkHttp(auth, mockConfig), controller = new AbortController();
    const reason = Object.assign(new Error('operator cancelled'), kind === 'inherited-no-send' ? { dispatched: false }
      : kind === 'direct-connect-code' ? { code: 'UND_ERR_CONNECT_TIMEOUT' }
        : { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    let sent!: () => void;
    const dispatched = new Promise<void>(resolve => { sent = resolve; });
    (fetch as jest.Mock).mockImplementationOnce(() => { sent(); return new Promise(() => undefined); });
    const post = http.post('v1/accounts/1/networks/2/state/arm', undefined, [], { retry: false, signal: controller.signal }).catch(error => error);
    await dispatched;
    controller.abort(reason);
    const error = await post;
    expect((error as Error & { dispatched?: boolean }).dispatched).not.toBe(false);
    expect(Object.hasOwn(reason, 'dispatched')).toBe(kind === 'inherited-no-send');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each((['authentication', 'before-dispatch'] as const).flatMap(phase => [401, 409].map(status => [phase, status] as const)))
  ('does not mistake a %s error from a prior POST%s for this request refusal', async (phase, status) => {
    const auth = mockAuth(), http = new BlinkHttp(auth, mockConfig);
    const prior = new BlinkHttpError('prior request refused', status, '', 'https://example.invalid/prior', 'POST');
    if (phase === 'authentication') (auth.ensureValidToken as jest.Mock).mockRejectedValueOnce(prior);
    const error = await http.post('v1/accounts/1/networks/2/state/arm', undefined, [], { retry: false,
      ...(phase === 'before-dispatch' ? { beforeDispatch: () => { throw prior; } } : {}) }).catch(error => error);
    expect(error).toMatchObject({ dispatched: false, cause: prior });
    expect(isBlinkPostRefusal(error)).toBe(false);
    expect(Object.hasOwn(prior, 'dispatched')).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['direct', 'fetch-cause'])('marks a %s connection timeout as not dispatched without replay', async shape => {
    const connectionError = Object.assign(new Error('fixture connection timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
    const failure = shape === 'direct' ? connectionError : new TypeError('fetch failed', { cause: connectionError });
    (fetch as jest.Mock).mockRejectedValueOnce(failure);
    const http = new BlinkHttp(mockAuth(), mockConfig);
    await expect(http.post('accounts/1/networks/2/state/arm', undefined, [], { retry: false }))
      .rejects.toMatchObject({ name: 'BlinkHttpError', failure: 'network', dispatched: false,
        networkDiagnostic: { code: 'UND_ERR_CONNECT_TIMEOUT' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } }),
    new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
    new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } }),
    new TypeError('fetch failed', { cause: { code: 'ETIMEDOUT' } }),
    new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET', cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } } }),
    new TypeError('fetch failed', { cause: new AggregateError([
      Object.assign(new Error('connect failed'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      Object.assign(new Error('socket lost'), { code: 'UND_ERR_SOCKET' }),
    ]) }),
  ])('does not infer no-send proof from an ambiguous transport error %#', async failure => {
    (fetch as jest.Mock).mockRejectedValueOnce(failure);
    const http = new BlinkHttp(mockAuth(), mockConfig);
    const error = await http.post('accounts/1/networks/2/state/arm', undefined, [], { retry: false }).catch(caught => caught);
    expect(error).toBeInstanceOf(BlinkHttpError);
    expect((error as Error & { dispatched?: boolean }).dispatched).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('marks an operation that expires after successful authentication as never dispatched', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    const auth = mockAuth(); const http = new BlinkHttp(auth, mockConfig);
    (auth.ensureValidToken as jest.Mock).mockImplementation(async () => {
      await Promise.resolve();
      now.mockReturnValue(2_000);
    });
    await expect(http.post('accounts/1/networks/2/state/arm', undefined, [], { deadline: 2_000, retry: false }))
      .rejects.toMatchObject({ name: 'OperationTimeoutError', dispatched: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not infer an unstarted POST when a retry fails to connect after a server error', async () => {
    jest.useFakeTimers();
    try {
      (fetch as jest.Mock).mockResolvedValueOnce(response(500)).mockRejectedValueOnce(new TypeError('fetch failed', {
        cause: { code: 'UND_ERR_CONNECT_TIMEOUT' },
      }));
      const http = new BlinkHttp(mockAuth(), mockConfig);
      const pending = http.post('accounts/1/networks/2/state/arm').catch(error => error);
      await jest.advanceTimersByTimeAsync(500);
      const error = await pending;
      expect(error).toBeInstanceOf(BlinkHttpError);
      expect((error as Error & { dispatched?: boolean }).dispatched).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { jest.useRealTimers(); }
  });

  it('bounds binary GETs and does not include the downloaded bytes in diagnostic logs', async () => {
    const messages: unknown[][] = []; const log = (...args: unknown[]) => { messages.push(args); };
    const http = new BlinkHttp(mockAuth(), { ...mockConfig, debugAuth: true,
      logger: { info: log, debug: log, warn: log, error: log } });
    (fetch as jest.Mock).mockResolvedValueOnce(new Response('synthetic-media-secret'));
    await expect(http.getBinary('v1/example', { retry: false, maxResponseBytes: 100 }))
      .resolves.toEqual(Buffer.from('synthetic-media-secret'));
    expect(JSON.stringify(messages)).not.toContain('synthetic-media-secret');
    (fetch as jest.Mock).mockResolvedValueOnce(new Response(Buffer.alloc(11), { headers: { 'content-length': '1' } }));
    await expect(http.getBinary('v1/example', { retry: false, maxResponseBytes: 10 })).rejects.toThrow('resource boundary');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('applies the caller byte limit to catalog JSON and rejects invalid limits before authentication', async () => {
    const auth = mockAuth(); const http = new BlinkHttp(auth, mockConfig);
    await expect(http.get('v1/example', { maxResponseBytes: 0 })).rejects.toThrow('byte limit');
    expect(auth.ensureValidToken).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    (fetch as jest.Mock).mockResolvedValueOnce(response(200, { padding: 'x'.repeat(100) }));
    await expect(http.get('v1/example', { maxResponseBytes: 20, responseKind: 'native-catalog', retry: false }))
      .rejects.toMatchObject({ failure: 'response' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('includes authentication preflight and JSON parsing in the absolute deadline', async () => {
    jest.useFakeTimers();
    try {
      const auth = mockAuth();
      (auth.ensureValidToken as jest.Mock).mockImplementationOnce(() => new Promise(() => {}));
      const http = new BlinkHttp(auth, mockConfig);
      const preflight = expect(http.get('homescreen', { deadline: Date.now() + 100 })).rejects.toBeInstanceOf(OperationTimeoutError);
      await jest.advanceTimersByTimeAsync(100);
      await preflight;
      expect(fetch).not.toHaveBeenCalled();
      (fetch as jest.Mock).mockResolvedValueOnce(testResponse({ ...response(200), json: () => new Promise(() => {}) }));
      const body = expect(http.get('homescreen', { deadline: Date.now() + 100 })).rejects.toBeInstanceOf(OperationTimeoutError);
      await jest.advanceTimersByTimeAsync(100);
      await body;
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });

  it('keeps expected handled conflicts out of error banners', async () => {
    const error = jest.fn();
    const http = new BlinkHttp(mockAuth(), { ...mockConfig, logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error } });
    (fetch as jest.Mock).mockResolvedValueOnce(response(409));
    await expect(http.post('camera/enable', undefined, [409])).rejects.toMatchObject({ status: 409 });
    expect(error).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps transport and response parsing errors safe with debug=%s', async (debugAuth) => {
    const messages: unknown[][] = [];
    const record = (...args: unknown[]): void => { messages.push(args); };
    const http = new BlinkHttp(mockAuth(), { ...mockConfig, debugAuth,
      logger: { debug: record, info: record, warn: record, error: record } });
    const secret = 'secret123';
    for (const failure of ['network', 'json']) {
      if (failure === 'network') {
        (fetch as jest.Mock).mockRejectedValueOnce(new Error(secret, { cause: { token: secret } }));
      } else {
        (fetch as jest.Mock).mockResolvedValueOnce(new globalThis.Response(`${secret} invalid json`));
      }
      let caught: unknown;
      try { await http.get('v1/example'); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(BlinkHttpError);
      expect((caught as BlinkHttpError).toLogString()).toContain(`Failure: ${failure === 'network' ? 'network' : 'response'}`);
      expect(String(caught)).not.toContain(secret);
      expect(JSON.stringify(caught)).not.toContain(secret);
    }
    expect(JSON.stringify(messages)).not.toContain(secret);
    expect((fetch as jest.Mock).mock.calls[0][1].signal).toBeInstanceOf(globalThis.AbortSignal);
  });

  it.each([
    ['DNS failures', new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }), 'dns', 'ENOTFOUND'],
    ['connect timeouts', new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
      'connect-timeout', 'UND_ERR_CONNECT_TIMEOUT'],
    ['aborts', Object.assign(new Error('aborted'), { name: 'AbortError' }), 'aborted', undefined],
  ])('reports bounded transport diagnostics for %s', async (_label, rejection, type, code) => {
    const errorLog = jest.fn();
    const http = new BlinkHttp(mockAuth(), { ...mockConfig,
      logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: errorLog } });
    (fetch as jest.Mock).mockRejectedValueOnce(rejection);

    let caught: unknown;
    try { await http.get('v1/example'); } catch (error) { caught = error; }

    expect(caught).toBeInstanceOf(BlinkHttpError);
    const httpError = caught as BlinkHttpError;
    expect(httpError.networkDiagnostic).toMatchObject({
      type,
      ...(code ? { code } : {}),
      hostname: 'rest-prod.immedia-semi.com',
    });
    expect(httpError.networkDiagnostic?.elapsedMs).toEqual(expect.any(Number));
    expect(httpError.toLogString()).toContain(`Network: type=${type}`);
    expect(errorLog).toHaveBeenCalledWith(httpError.toLogString());
  });

  it('traverses aggregate causes while rejecting unknown codes and all untrusted text', () => {
    const secret = 'token=transport-secret https://private-host.example/private-path';
    const nested = Object.assign(new Error(secret), {
      code: `EVIL_${secret}`,
      address: secret,
      cause: new AggregateError([
        Object.assign(new Error(secret), { code: 'EAI_AGAIN', hostname: secret }),
      ], secret),
    });

    const diagnostic = describeNetworkFailure(nested, 'https://rest-prod.immedia-semi.com/api/v1/example', 100, 175);
    const serialized = JSON.stringify(diagnostic);

    expect(diagnostic).toEqual({
      type: 'dns',
      code: 'EAI_AGAIN',
      elapsedMs: 75,
      hostname: 'rest-prod.immedia-semi.com',
    });
    expect(serialized).not.toContain('transport-secret');
    expect(serialized).not.toContain('EVIL_');
    expect(serialized).not.toContain('private-path');
  });

  it('omits stream capabilities and ordinary provider response fields from debug logs', async () => {
    const messages: unknown[][] = [];
    const record = (...args: unknown[]): void => { messages.push(args); };
    const http = new BlinkHttp(mockAuth(), { ...mockConfig, debugAuth: true,
      logger: { debug: record, info: record, warn: record, error: record } });
    (fetch as jest.Mock).mockResolvedValueOnce(response(200, {
      server: 'immis://stream.example/session/path-secret?client_id=client-secret',
      thumbnail: 'https://rest-prod.immedia-semi.com/media/thumbnail-path-secret',
      liveview_token: 'liveview-value-secret',
      liveview_url: 'https://stream.example/https-capability-secret',
      nested: ['rtsps://user:password-secret@private-host-secret/path-secret?token=token-secret'],
      details: "{'password': 'quoted password-secret with spaces', 'safe': 'visible'}",
      message: 'See https://user:password-secret@example.com/help?access_token=token-secret#fragment-secret',
    }));
    await http.get('v1/liveview');
    const output = JSON.stringify(messages);
    for (const secret of ['path-secret', 'client-secret', 'password-secret', 'token-secret', 'fragment-secret', 'thumbnail-path-secret', 'liveview-value-secret', 'https-capability-secret', 'private-host-secret']) {
      expect(output).not.toContain(secret);
    }
    expect(output).not.toContain('visible');
  });

  it('releases retry and ignored error responses without reporting expected 404s', async () => {
    const error = jest.fn();
    const http = new BlinkHttp(mockAuth(), { ...mockConfig,
      logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error } });
    const rejectedBody = { cancel: jest.fn().mockResolvedValue(undefined) };
    const missingBody = { cancel: jest.fn().mockResolvedValue(undefined) };
    (fetch as jest.Mock)
      .mockResolvedValueOnce(testResponse({ ...response(401), body: rejectedBody }))
      .mockResolvedValueOnce(testResponse({ ...response(404), body: missingBody }));
    await expect(http.post('commands/1/done', undefined, [404])).rejects.toMatchObject({ status: 404 });
    expect(rejectedBody.cancel).toHaveBeenCalledTimes(1);
    expect(missingBody.cancel).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    (fetch as jest.Mock).mockResolvedValueOnce(response(400));
    await expect(http.post('commands/1/done', undefined, [404])).rejects.toMatchObject({ status: 400 });
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('sends requests with required headers and base URL', async () => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock).mockResolvedValue(response(200, { ok: true }));

    await http.get('v1/example');

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = (fetch as jest.Mock).mock.calls[0];
    expect(options.redirect).toBe('error');
    expect(url).toBe('https://rest-prod.immedia-semi.com/api/v1/example');
    const headers = options.headers as Record<string, string>;
    expect(headers['APP-BUILD']).toBe('ANDROID_29715642');
    expect(headers['User-Agent']).toBe('Blink/57.1 (samsung SM-G998B; Android 14)');
    expect(headers.Authorization).toBe('Bearer token');
    expect(headers['X-Blink-Time-Zone']).toBeTruthy();
    expect(auth.ensureValidToken).toHaveBeenCalled();
  });

  it('omits request headers and request/response payloads from debug logs', async () => {
    const hardwareId = 'hardwareHttpSecret_2Kq7Wy';
    const deviceIdentifier = 'deviceHttpSecret_6Pt3Nz';
    const email = 'privateHttpSecret_5Jm8Vr@example.com';
    const phone = '+353870001234';
    const entries: string[] = [];
    const record = (message: string, ...parameters: unknown[]): void => {
      entries.push([message, ...parameters.map((parameter) =>
        typeof parameter === 'string' ? parameter : JSON.stringify(parameter),
      )].join(' '));
    };
    const logger: BlinkLogger = {
      debug: record,
      info: record,
      warn: record,
      error: record,
    };
    const auth = mockAuth();
    jest.mocked(auth.getAuthHeaders).mockReturnValue({ Authorization: 'Bearer token', 'X-Payload-Canary': 'header-payload-canary' });
    const http = new BlinkHttp(auth, { ...mockConfig, debugAuth: true, logger });
    (fetch as jest.Mock).mockResolvedValue(response(200, {
      hardware_id: hardwareId,
      device_identifier: deviceIdentifier,
      email,
      phone_number: phone,
      result: 'safe-response-value',
    }));

    await http.post(
      `v1/identity-redaction?hardware_id=${encodeURIComponent(hardwareId)}&email=${encodeURIComponent(email)}&safe=safe-query-value`,
      {
      hardware_id: hardwareId,
      device_identifier: deviceIdentifier,
      email,
      phone_number: phone,
      safe: 'safe-request-value',
      status_code: 'safe-status-code',
      error_code: 'safe-error-code',
      country_code: 'safe-country-code',
      codec: 'safe-codec',
      },
    );

    const diagnostic = entries.join('\n');
    expect(diagnostic).not.toContain(hardwareId);
    expect(diagnostic).not.toContain(deviceIdentifier);
    expect(diagnostic).not.toContain(email);
    expect(diagnostic).not.toContain(phone);
    expect(diagnostic).toContain('safe-query-value');
    expect(diagnostic).toMatch(/POST .*identity-redaction/);
    expect(diagnostic).toMatch(/Response status: 200 \(\d+ms\)/);
    expect(diagnostic).not.toContain('header-payload-canary');
    expect(diagnostic).not.toContain('Request headers:');
    expect(diagnostic).not.toContain('Request body:');
    expect(diagnostic).not.toContain('Response body:');
    expect(diagnostic).not.toContain('safe-request-value');
    expect(diagnostic).not.toContain('safe-response-value');
    expect(diagnostic).not.toContain('safe-status-code');
    expect(diagnostic).not.toContain('safe-error-code');
    expect(diagnostic).not.toContain('safe-country-code');
    expect(diagnostic).not.toContain('safe-codec');
  });

  it('fully redacts stable identity values from HTTP error URLs and messages', async () => {
    const hardwareId = 'hardwareErrorUrlSecret_7Qm4Xs';
    const email = 'privateErrorUrlSecret_1Nv8Jk@example.com';
    const entries: string[] = [];
    const record = (message: string, ...parameters: unknown[]): void => {
      entries.push([message, ...parameters.map(String)].join(' '));
    };
    const http = new BlinkHttp(mockAuth(), {
      ...mockConfig,
      debugAuth: true,
      logger: { debug: record, info: record, warn: record, error: record },
    });
    (fetch as jest.Mock).mockResolvedValue(response(400));

    let caught: unknown;
    try {
      await http.get(
        `v1/fail?hardware_id=${encodeURIComponent(hardwareId)}&email=${encodeURIComponent(email)}&safe=safe-error-query`,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BlinkHttpError);
    const error = caught as BlinkHttpError;
    const diagnostic = [error.message, error.url, error.toLogString(), entries.join('\n')].join('\n');
    expect(diagnostic).not.toContain(hardwareId);
    expect(diagnostic).not.toContain(email);
    expect(diagnostic).toContain('safe-error-query');
  });

  it('refreshes tokens and retries on 401', async () => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock)
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(200, { ok: true }));

    await http.get('v1/needs-refresh');

    expect(auth.refreshTokens).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('refreshes tokens and retries on 403 without direct login', async () => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock)
      .mockResolvedValueOnce(response(403))
      .mockResolvedValueOnce(response(200, { ok: true }));

    await http.get('v1/needs-login');

    expect(auth.refreshTokens).toHaveBeenCalledTimes(1);
    expect(auth.login).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])('bounds authentication retry to one refresh for HTTP %s', async (status) => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock)
      .mockResolvedValueOnce(response(status))
      .mockResolvedValueOnce(response(status));

    await expect(http.get('v1/still-unauthorized')).rejects.toBeInstanceOf(BlinkHttpError);

    expect(auth.refreshTokens).toHaveBeenCalledTimes(1);
    expect(auth.login).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])(
    'propagates the fixed hosted reauthentication error from HTTP %s refresh',
    async (status) => {
      const auth = mockAuth();
      const reauthenticationError = new BlinkHostedReauthenticationRequiredError();
      (auth.refreshTokens as jest.Mock).mockRejectedValueOnce(reauthenticationError);
      const http = new BlinkHttp(auth, mockConfig);
      (fetch as jest.Mock).mockResolvedValueOnce(response(status));

      await expect(http.get('v1/hosted-session-expired')).rejects.toBe(reauthenticationError);

      expect(auth.refreshTokens).toHaveBeenCalledTimes(1);
      expect(auth.login).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('backs off and retries on 429', async () => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock)
      .mockResolvedValueOnce(response(429))
      .mockResolvedValueOnce(response(200, { ok: true }));

    await http.get('v1/rate-limited');

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('throws with numeric status only when request fails', async () => {
    const auth = mockAuth();
    const http = new BlinkHttp(auth, mockConfig);
    (fetch as jest.Mock).mockResolvedValue(response(400, { message: 'bad' }));

    await expect(http.get('v1/fail')).rejects.toThrow('Blink API GET v1/fail failed: 400');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not preflight a REST retry after explicit refresh with a short-lived token', async () => {
    const storage: BlinkAuthStorage = {
      load: jest.fn(async () => ({
        accessToken: 'initial-hosted-access',
        refreshToken: 'initial-hosted-refresh',
        tokenExpiry: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        oauthClientId: 'android' as const,
      })),
      save: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    };
    const auth = new BlinkAuth({
      ...mockConfig,
      email: '',
      password: '',
      authStorage: storage,
    });
    const http = new BlinkHttp(auth, mockConfig);
    let tokenRequests = 0;
    let restRequests = 0;
    (fetch as jest.Mock).mockImplementation(async (input: string) => {
      if (input === 'https://api.oauth.blink.com/oauth/token') {
        tokenRequests += 1;
        return testResponse({
          ...response(200, {
            access_token: `short-lived-access-${tokenRequests}`,
            refresh_token: `rotated-refresh-${tokenRequests}`,
            expires_in: 30,
            token_type: 'Bearer',
          }),
          headers: new Headers(),
        });
      }
      restRequests += 1;
      return restRequests === 1
        ? response(401)
        : response(200, { ok: true });
    });

    await http.get('v1/short-lived-retry');

    expect(tokenRequests).toBe(1);
    expect(restRequests).toBe(2);
    expect(storage.save).toHaveBeenCalledTimes(1);
  });

  it('does not retain untrusted HTTP status text or response-header names and values', async () => {
    const statusSecret = 'httpStatusSecret_1Un8Dw';
    const headerNameSecret = 'x-http-header-name-secret';
    const headerValueSecret = 'httpHeaderValueSecret_2Vo7Cv';
    const bodySecret = 'httpReflectedBodySecret_3Wp6Bu';
    const entries: string[] = [];
    const record = (message: string, ...parameters: unknown[]): void => {
      entries.push([message, ...parameters.map(String)].join(' '));
    };
    const logger: BlinkLogger = {
      debug: record,
      info: record,
      warn: record,
      error: record,
    };
    const auth = mockAuth();
    const http = new BlinkHttp(auth, { ...mockConfig, debugAuth: true, logger });
    (fetch as jest.Mock).mockResolvedValue(testResponse({
      ...response(400, { message: bodySecret }),
      statusText: statusSecret,
      headers: new Headers({ [headerNameSecret]: headerValueSecret }),
    }));

    let caught: unknown;
    try {
      await http.get('v1/untrusted-diagnostics');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BlinkHttpError);
    const httpError = caught as BlinkHttpError;
    const diagnostics = [
      httpError.message,
      httpError.toLogString(),
      JSON.stringify(httpError),
      entries.join('\n'),
    ].join('\n');
    expect(diagnostics).not.toContain(statusSecret);
    expect(diagnostics).not.toContain(headerNameSecret);
    expect(diagnostics).not.toContain(headerValueSecret);
    expect(diagnostics).not.toContain(bodySecret);
  });

  it('redacts secrets from HTTP error logs', () => {
    const error = new BlinkHttpError(
      'request failed',
      401,
      'statusTextSecret_3Wp6Bu',
      'https://example.com/api',
      'POST',
      JSON.stringify({
        access_token: 'secret-token',
        pin: '123456',
        nested: { refresh_token: 'refresh-secret' },
        message: 'reflectedBodySecret_6Zs3Yr',
      }),
      {
        authorization: 'Bearer secret-token',
        'set-cookie': 'session=abc123',
        'x-headerNameSecret_4Xq5At': 'headerValueSecret_5Yr4Zs',
      },
    );

    const log = error.toLogString();

    expect(log).toContain('Status: 401');
    expect(log).not.toContain('secret-token');
    expect(log).not.toContain('refresh-secret');
    expect(log).not.toContain('123456');
    expect(log).not.toContain('session=abc123');
    expect(log).not.toContain('statusTextSecret_3Wp6Bu');
    expect(log).not.toContain('headerNameSecret_4Xq5At');
    expect(log).not.toContain('headerValueSecret_5Yr4Zs');
    expect(log).not.toContain('reflectedBodySecret_6Zs3Yr');
  });
});
