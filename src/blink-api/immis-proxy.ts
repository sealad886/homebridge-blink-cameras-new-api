/**
 * IMMIS Protocol Proxy Server
 *
 * Implements a private child-process stream that translates Blink's proprietary `immis://` protocol
 * to a standard MPEG-TS stream that FFmpeg consumes through stdin.
 *
 * The IMMIS protocol is a TLS-based proprietary streaming protocol used by modern Blink cameras.
 * It wraps MPEG-TS video data in custom packets with a 9-byte header.
 *
 * Protocol Reference:
 * - https://github.com/fronzbot/blinkpy/pull/1078
 * - https://github.com/jakecrowley/blink-immis-proxy
 * - https://github.com/amattu2/blink-liveview-middleware
 */

import { StreamDiagnosticBudget } from './stream-diagnostics';
import { redactDiagnosticText } from './redaction';
import { Buffer } from 'node:buffer';
import { Readable, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import * as tls from 'node:tls';
import { IMMIS_VENDOR_CA } from './immis-trust';
import { describeMediaDestination, resolveMediaDestination, MediaDestination, MediaAddress } from './media-destination';
import { URL } from 'node:url';
import { recordSecurityBoundaryEvent } from './network-diagnostics';

/** Fixed diagnostic categories; never retain a raw TLS error or endpoint. */
function tlsFailureReason(error: Error): string {
  const code = (error as Error & { code?: string }).code;
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'certificate_identity';
  if (['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED', 'CERT_REJECTED'].includes(code ?? '')) return 'certificate_trust';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ECONNRESET') return 'connection_reset';
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return 'network_unreachable';
  if (code === 'ETIMEDOUT') return 'handshake_timeout';
  return 'handshake_error';
}

export interface ImmisProxyConfig {
  /** The immis:// URL from the liveview API response */
  immisUrl: string;
  /** Camera serial number for authentication */
  serial: string;
  /** Logger function */
  log?: (message: string) => void;
  errorLog?: (message: string) => void;
  /** Debug logging enabled */
  debug?: boolean;
  /** @deprecated Ignored: upstream TLS certificate and hostname verification is mandatory. */
  verifyTls?: boolean;
  /**
   * Promise that resolves when the Blink command is ready.
   * The proxy will wait for this before connecting to the immis server.
   * This prevents connection failures when the camera hasn't finished initializing.
   */
  waitForReady?: Promise<void>;
}

type ImmisFailure = 'destination' | 'tls-negotiation' | 'closed-before-authentication' | 'authentication-interrupted' | 'remote-close' | 'media-interruption' | 'first-media-timeout';

export interface ImmisProxyEvents {
  ready: [url: string];
  data: [chunk: Buffer];
  error: [error: Error, reason?: ImmisFailure];
  close: [];
  firstMediaSilence: [];
  sessionMessage: [payload: Buffer];
}

/**
 * IMMIS Protocol message types
 */
const enum ImmisMessageType {
  /** Video stream data (MPEG-TS) */
  VIDEO = 0x00,
  AUTH_ACCEPTED = 0x06,
  TERMINATE = 0x07,
  TERMINATED = 0x08,
  /** Keep-alive packet */
  KEEPALIVE = 0x0a,
  /** Inline command (device control) */
  INLINE_COMMAND = 0x14,
  /** Accessory message */
  ACCESSORY_MESSAGE = 0x15,
  /** Session command (e.g., Start/Stop audio) */
  SESSION_COMMAND = 0x17,
  /** Session message (ACKs/updates) */
  SESSION_MESSAGE = 0x18,
}

/**
 * MPEG-TS sync byte - all MPEG-TS packets start with this
 */
const MPEGTS_SYNC_BYTE = 0x47;
const LOAS_SYNCWORD_BYTE_0 = 0x56;
const LOAS_SYNCWORD_MASK = 0xe0;
const LOAS_SYNCWORD_VALUE = 0xe0;
const LOAS_HEADER_LENGTH = 3;
const MAX_AUDIO_BUFFER_BYTES = 256 * 1024;
const IDLE_SHUTDOWN_GRACE_MS = 2000;

export interface LatmParseResult {
  frames: Buffer[];
  remainder: Buffer;
  discardedBytes: number;
}

/**
 * Extract LOAS/LATM frames from a buffer.
 *
 * LOAS header format:
 * - 11-bit syncword (0x2B7) => 0x56 + top 3 bits (0xE0)
 * - 13-bit frame length (audioMuxElement length, excludes 3-byte header)
 */
export function parseLatmFrames(buffer: Buffer): LatmParseResult {
  const frames: Buffer[] = [];
  let offset = 0;
  let discardedBytes = 0;

  const length = buffer.length;
  while (offset + LOAS_HEADER_LENGTH <= length) {
    if (
      buffer[offset] !== LOAS_SYNCWORD_BYTE_0 ||
      (buffer[offset + 1] & LOAS_SYNCWORD_MASK) !== LOAS_SYNCWORD_VALUE
    ) {
      offset += 1;
      discardedBytes += 1;
      continue;
    }

    const framePayloadLength =
      ((buffer[offset + 1] & 0x1f) << 8) | buffer[offset + 2];
    const frameLength = framePayloadLength + LOAS_HEADER_LENGTH;

    if (offset + frameLength > length) {
      break;
    }

    frames.push(Buffer.from(buffer.subarray(offset, offset + frameLength)));
    offset += frameLength;
  }

  const remainder = Buffer.from(buffer.subarray(offset));
  return { frames, remainder, discardedBytes };
}

/**
 * Auth header constants
 */
const SERIAL_MAX_LENGTH = 16;
const TOKEN_FIELD_MAX_LENGTH = 64;
const CONN_ID_MAX_LENGTH = 16;

/**
 * ImmisProxyServer owns a private MPEG-TS consumer and upstream TLS session.
 */
export class ImmisProxyServer extends EventEmitter<ImmisProxyEvents> {
  private readonly config: Required<Omit<ImmisProxyConfig, 'log' | 'errorLog' | 'debug' | 'waitForReady'>> & Pick<ImmisProxyConfig, 'log' | 'errorLog' | 'debug' | 'waitForReady'>;
  private readonly parsedUrl: URL;

  private consumer: Writable | null = null;
  private consumerCleanup: (() => void) | null = null;
  private incompleteTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private firstMediaDeadline?: number;
  private firstMediaTimer?: ReturnType<typeof globalThis.setTimeout>;
  private silenceRetryTimer?: ReturnType<typeof globalThis.setTimeout>;
  private readonly clientId: number;
  private targetSocket: tls.TLSSocket | null = null;
  private verifiedSocket: tls.TLSSocket | null = null;
  private candidates: readonly MediaAddress[] = [];
  private candidateIndex = 0;
  private reconnectChains = 0;
  private cancelHandshake: (() => void) | null = null;
  private readonly destination: MediaDestination;
  private resolving: Promise<void> | null = null;
  private resolutionController: globalThis.AbortController | null = null;
  private isRunning = false;
  private stopped: Promise<void> = Promise.resolve();
  private resolveStopped?: () => void;
  private keepAliveInterval: ReturnType<typeof globalThis.setInterval> | null = null;
  private keepAliveSequence = 0;
  private isCommandReady = false;
  private readinessFailed = false;
  private readonly closingHandles = new Set<Promise<void>>();
  private reconnectTimeout: ReturnType<typeof globalThis.setTimeout> | null = null;
  private idleShutdownTimeout: ReturnType<typeof globalThis.setTimeout> | null = null;

  /** Buffer for accumulating incoming data from the immis server */
  private receiveBuffer = Buffer.alloc(0);
  private receivedMedia = false;
  private authAccepted = false;
  private retiring = false;
  private bytesBufferedBeforeRetirement = 0;
  private receivedRetirementResponse = false;
  private retirementTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  /** Attached upstream audio source stream (LATM) */
  private audioInput: Readable | null = null;
  private audioCleanup: (() => void) | null = null;
  /** Buffer for assembling LOAS/LATM frames from audio input */
  private audioBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(config: ImmisProxyConfig) {
    super();

    this.destination = describeMediaDestination(config.immisUrl);
    if (this.destination.scheme !== 'immis:') throw new Error('Unsupported IMMIS destination');
    this.parsedUrl = new URL(config.immisUrl);
    const clientId = this.parsedUrl.searchParams.get('client_id');
    if (clientId === null || !/^(0|[1-9][0-9]*)$/.test(clientId) || Number(clientId) > 0xffffffff) {
      throw new Error('IMMIS client_id must be a canonical uint32');
    }
    this.clientId = Number(clientId);

    this.config = {
      immisUrl: config.immisUrl,
      serial: config.serial,
      log: config.log,
      errorLog: config.errorLog,
      debug: config.debug,
      waitForReady: config.waitForReady,
      verifyTls: true,
    };

    // If a waitForReady promise is provided, set up the ready state handler
    if (this.config.waitForReady) {
      this.config.waitForReady.then(() => {
        this.log('Blink command is ready, enabling immis connections');
        this.isCommandReady = true;
        // Process any pending clients that were waiting
        if (this.isRunning && this.consumer && !this.targetSocket) this.connectToImmisServer();
      }).catch(() => {
        this.readinessFailed = true;
        if (this.isRunning) this.fail('Blink command readiness failed', 'worker_failure');
      });
    } else {
      // No waitForReady provided, assume ready immediately
      this.isCommandReady = true;
    }
  }

  /**
   * Log a message if logging is enabled
   */
  private log(message: string): void {
    try { this.config.log?.(`[ImmisProxy] ${redactDiagnosticText(message).slice(0, 1024)}`); } catch { /* Logging must not crash streaming. */ }
  }

  /**
   * Log a debug message if debug logging is enabled
   */
  private logError(message: string): void {
    if (!this.diagnosticBudget.admit(true)) return;
    try { (this.config.errorLog ?? this.config.log)?.(`[ImmisProxy] ${redactDiagnosticText(message).slice(0, 1024)}`); } catch { /* Ignore logger failure. */ }
  }

  private readonly diagnosticBudget = new StreamDiagnosticBudget();

  private debug(message: string): void {
    if (this.config.debug && this.diagnosticBudget.admit()) {
      this.log(`[DEBUG] ${redactDiagnosticText(message).slice(0, 1024)}`);
    }
  }

  /**
   * Start the proxy server
   * @returns The child process stdin URL when ready
   */
  async start(): Promise<string> {
    if (this.isRunning) throw new Error('Proxy server is already running');
    if (this.readinessFailed) throw new Error('Blink command readiness failed');
    this.retiring = false;
    this.bytesBufferedBeforeRetirement = 0;
    this.receivedRetirementResponse = false;
    this.isRunning = true;
    this.stopped = new Promise<void>(resolve => { this.resolveStopped = resolve; });
    this.safeEmit('ready', 'pipe:0');
    return 'pipe:0';
  }

  /** Attach only the child process stdin owned by this session. No socket is exposed. */
  attachConsumer(consumer: Writable, firstMediaDeadline?: number): void {
    if (!this.isRunning || this.retiring) throw new Error('Proxy is not running');
    if (consumer.destroyed || consumer.writableEnded) throw new Error('Consumer is closed');
    if (this.consumer) this.blockedWriters.get(this.consumer)?.();
    this.detachConsumer();
    this.cancelIdleShutdown();
    this.consumer = consumer;
    const detach = () => { if (this.consumer === consumer) this.detachConsumer(); };
    consumer.on('close', detach);
    consumer.on('error', detach);
    this.consumerCleanup = () => { consumer.off('close', detach); consumer.off('error', detach); };
    if (firstMediaDeadline !== undefined && this.firstMediaDeadline === undefined && !this.receivedMedia) {
      this.firstMediaDeadline = firstMediaDeadline;
      this.firstMediaTimer = globalThis.setTimeout(() => {
        if (!this.isRunning || this.retiring) return;
        this.retire();
        this.safeEmit('error', new Error('IMMIS first media timed out'), 'first-media-timeout');
      }, Math.max(0, firstMediaDeadline - Date.now()));
    }
    if (this.isCommandReady && !this.targetSocket && (this.firstMediaDeadline ?? Infinity) > Date.now()) this.connectToImmisServer();
    this.resumeConsumerInput();
  }

  private clearFirstMediaWatchdog(): void {
    globalThis.clearTimeout(this.firstMediaTimer);
    globalThis.clearTimeout(this.silenceRetryTimer);
    this.firstMediaTimer = undefined;
    this.silenceRetryTimer = undefined;
    this.firstMediaDeadline = undefined;
  }

  private scheduleSilenceRecovery(): void {
    const socket = this.targetSocket;
    const silenceMs = 7000;
    const recoveryBudgetMs = 9000;
    // A replacement also needs time for bounded retirement and allocation.
    if (!socket || !this.listenerCount('firstMediaSilence') || this.receivedMedia || this.firstMediaDeadline === undefined ||
        this.firstMediaDeadline - Date.now() < silenceMs + recoveryBudgetMs) return;
    this.silenceRetryTimer = globalThis.setTimeout(() => {
      if (!this.isRunning || this.retiring || this.receivedMedia || this.targetSocket !== socket ||
          (this.firstMediaDeadline ?? 0) - Date.now() < recoveryBudgetMs) return;
      this.safeEmit('firstMediaSilence');
    }, silenceMs);
  }

  get retirementResponseReceived(): boolean {
    return this.receivedRetirementResponse;
  }

  /** The proxy can temporarily own no socket while reconnecting. */
  get whenClosed(): Promise<void> {
    return (async () => {
      await this.stopped;
      while (this.resolving || this.closingHandles.size) {
        if (this.resolving) await this.resolving;
        await Promise.all([...this.closingHandles]);
      }
    })();
  }

  private trackClosure(handle: EventEmitter): void {
    let closed!: Promise<void>;
    closed = new Promise<void>((resolve) => {
      handle.once('close', () => {
        this.closingHandles.delete(closed);
        resolve();
      });
    });
    this.closingHandles.add(closed);
  }

  detachConsumer(): void {
    if (this.consumer) this.blockedWriters.get(this.consumer)?.();
    this.consumerCleanup?.();
    this.consumerCleanup = null;
    this.consumer = null;
    this.targetSocket?.pause();
    if (this.isRunning) this.scheduleIdleShutdown();
  }

  private safeEmit(event: keyof ImmisProxyEvents, ...args: unknown[]): void {
    try { (this.emit as (...values: unknown[]) => boolean)(event, ...args); }
    catch { this.logError('IMMIS callback failed.'); }
  }

  private fail(message: string, reason: 'overflow' | 'worker_failure' = 'overflow',
    category: ImmisFailure = 'media-interruption'): void {
    recordSecurityBoundaryEvent(reason);
    this.safeEmit('error', new Error(message), category);
    this.stop();
  }

  /** Node Writable owns its queue; enforce its bound before each write. */
  private boundedWrite(writer: Writable, data: Buffer, limit: number, failure: () => void, drained?: () => void): void {
    if (writer.destroyed || writer.writableEnded || (writer.writableLength || 0) + data.length > limit) {
      failure(); return;
    }
    try {
      if (writer.write(data) === false && !this.blockedWriters.has(writer)) {
        const timer = globalThis.setTimeout(() => { cleanup(); failure(); }, 2000);
        const cleanup = () => {
          globalThis.clearTimeout(timer); writer.off('drain', onDrain); writer.off('close', cleanup);
          this.blockedWriters.delete(writer);
        };
        const onDrain = () => { cleanup(); drained?.(); };
        this.blockedWriters.set(writer, cleanup);
        writer.once('drain', onDrain); writer.once('close', cleanup);
      }
    } catch { failure(); }
  }
  private blockedWriters = new Map<Writable, () => void>();

  /** Drain retained frames before requesting more bytes from the current upstream. */
  private resumeConsumerInput(): void {
    if (!this.isRunning || !this.consumer || this.blockedWriters.has(this.consumer)) return;
    const socket = this.targetSocket;
    if (!socket || socket !== this.verifiedSocket) return;
    this.handleImmisData(Buffer.alloc(0));
    if (this.isRunning && this.targetSocket === socket && this.consumer && !this.blockedWriters.has(this.consumer)) {
      socket.resume();
    }
  }

  private writeUpstream(data: Buffer): void {
    if (this.retiring && data[0] !== ImmisMessageType.TERMINATE) return;
    if (this.isRunning && this.targetSocket && this.targetSocket === this.verifiedSocket) this.boundedWrite(this.targetSocket, data, 1024 * 1024,
      () => this.fail('IMMIS upstream writer exceeded its budget'));
  }

  /**
   * Get the local URL of the proxy server
   */
  get url(): string | null { return this.isRunning ? 'pipe:0' : null; }
  get isServing(): boolean { return this.isRunning; }

  private cancelIdleShutdown(): void {
    if (this.idleShutdownTimeout) {
      globalThis.clearTimeout(this.idleShutdownTimeout);
      this.idleShutdownTimeout = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.cancelIdleShutdown();
    this.idleShutdownTimeout = globalThis.setTimeout(() => {
      this.idleShutdownTimeout = null;
      if (!this.consumer && this.isRunning) {
        this.log('Idle reconnect grace expired, stopping proxy');
        this.stop();
      }
    }, IDLE_SHUTDOWN_GRACE_MS);
  }

  /**
   * Connect to the Blink immis server via TLS
   */
  private connectToImmisServer(): void {
    if (!this.isRunning || !this.isCommandReady || !this.consumer || this.targetSocket || this.resolving) return;
    const controller = new globalThis.AbortController();
    this.resolutionController = controller;
    const pending = (async () => {
      try {
        const destination = await resolveMediaDestination(this.destination, controller.signal);
        if (controller.signal.aborted || !this.isRunning || !this.consumer) return;
        const distinct = destination.addresses.filter((item, index, all) =>
          all.findIndex(other => other.address === item.address) === index);
        const otherFamily = distinct.find(item => item.family !== distinct[0].family);
        this.candidates = [distinct[0], ...(otherFamily ? [otherFamily] : []),
          ...distinct.filter(item => item !== distinct[0] && item !== otherFamily)].slice(0, 3);
        this.candidateIndex = 0;
        this.openImmisSocket(this.candidates[0].address, destination.servername);
      } catch {
        if (!controller.signal.aborted && this.isRunning) {
          recordSecurityBoundaryEvent('destination_rejection');
          this.safeEmit('error', new Error('IMMIS destination connection refused'), 'destination');
          this.stop();
        }
      } finally {
        if (this.resolutionController === controller) {
          this.resolutionController = null;
          this.resolving = null;
        }
      }
    })();
    this.resolving = pending;
  }

  private openImmisSocket(address: string, hostname: string): void {
    if (!this.isRunning || !this.consumer) return;
    let verified = false;
    let handshakeFailed = false;
    let socket: tls.TLSSocket;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const clearHandshake = () => {
      globalThis.clearTimeout(timer);
      if (this.cancelHandshake === clearHandshake) this.cancelHandshake = null;
    };
    const logRejection = (reason: string) => {
      this.log(`IMMIS TLS candidate rejected (reason=${reason}, family=${this.candidates[this.candidateIndex].family}, attempt=${this.candidateIndex + 1}/${this.candidates.length})`);
    };
    const refuseHandshake = (reason: string) => {
      if (handshakeFailed || verified) return;
      handshakeFailed = true;
      logRejection(reason);
      clearHandshake();
      this.cancelHandshake = clearHandshake;
      timer = globalThis.setTimeout(() => {
        if (this.isRunning && this.targetSocket === socket) {
          this.fail('IMMIS failed handshake did not close', 'worker_failure', 'tls-negotiation');
        }
      }, 2000);
      socket.destroy();
    };
    try { socket = tls.connect(
      {
        host: address,
        port: 443,
        rejectUnauthorized: true,
        // Explicit CA replaces Node defaults: preserve bundled public roots and
        // add the official vendor roots only for this admitted IMMIS socket.
        ca: [...tls.rootCertificates, ...IMMIS_VENDOR_CA],
        servername: hostname,
        minVersion: 'TLSv1.2',
      },
      () => {
        if (!this.isRunning || this.targetSocket !== socket || handshakeFailed) return;
        if (socket.authorized !== true) { refuseHandshake('certificate_trust'); return; }
        verified = true;
        this.verifiedSocket = socket;
        clearHandshake();
        this.log('TLS connection established');
        this.receivedMedia = false;
        this.authAccepted = false;
        if (this.consumer && this.blockedWriters.has(this.consumer)) socket.pause();

        // Send authentication header
        const authHeader = this.buildAuthHeader();
        this.debug(`Sending auth header (${authHeader.length} bytes)`);
        if (!this.isRunning || this.targetSocket !== socket) return;
        this.writeUpstream(authHeader);

        // Start keep-alive timer
        if (this.isRunning) this.startKeepAlive();
      },
    ); } catch {
      this.fail('IMMIS TLS connection failed', 'worker_failure', 'tls-negotiation');
      return;
    }
    this.cancelHandshake = clearHandshake;
    timer = globalThis.setTimeout(() => refuseHandshake('handshake_timeout'), 5000);
    this.targetSocket = socket;
    this.trackClosure(socket);
    socket.on('data', (data: Buffer) => {
      if (verified && this.isRunning && this.targetSocket === socket) this.handleImmisData(data);
    });

    socket.on('error', (error) => {
      if (!this.isRunning || this.targetSocket !== socket) return;
      if (this.retiring) { this.finishRetirement('closed'); return; }
      if (!verified) { refuseHandshake(tlsFailureReason(error)); return; }
      // Ignore APPLICATION_DATA_AFTER_CLOSE_NOTIFY SSL errors
      if (error.message.includes('APPLICATION_DATA_AFTER_CLOSE_NOTIFY')) {
        this.debug('Ignoring SSL close notify error');
        return;
      }
      const reason = !this.authAccepted && !this.receivedMedia ? 'authentication-interrupted' : 'media-interruption';
      this.safeEmit('error', new Error('IMMIS TLS connection failed'), reason);
    });

    socket.on('close', () => {
      clearHandshake();
      if (this.verifiedSocket === socket) this.verifiedSocket = null;
      if (this.targetSocket !== socket) return;
      globalThis.clearTimeout(this.silenceRetryTimer);
      this.silenceRetryTimer = undefined;
      this.blockedWriters.get(socket)?.();
      if (!verified && !handshakeFailed && this.isRunning) logRejection('closed_before_handshake');
      this.debug('Immis connection closed');
      if (this.keepAliveInterval) globalThis.clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
      this.receiveBuffer = Buffer.alloc(0);
      if (this.incompleteTimer) globalThis.clearTimeout(this.incompleteTimer);
      this.incompleteTimer = null;
      // Clear current socket reference
      this.targetSocket = null;
      if (this.retiring) { this.finishRetirement('closed'); return; }
      if (!verified && this.isRunning && this.consumer) {
        this.candidateIndex++;
        if (this.candidateIndex < this.candidates.length) {
          this.openImmisSocket(this.candidates[this.candidateIndex].address, hostname);
        } else {
          this.fail('IMMIS TLS candidates exhausted', 'worker_failure', 'tls-negotiation');
        }
        return;
      }
      // If clients are still connected, retry connecting after a short delay
      if (this.isRunning && this.consumer !== null) {
        const reason = !this.authAccepted && !this.receivedMedia ? 'closed-before-authentication' : 'remote-close';
        if (++this.reconnectChains > 3) {
          this.fail('IMMIS reconnect budget exhausted', 'worker_failure', reason);
          return;
        }
        this.log(`IMMIS connection closed; retrying (reason=${reason})`);
        if (this.reconnectTimeout) {
          globalThis.clearTimeout(this.reconnectTimeout);
        }
        this.reconnectTimeout = globalThis.setTimeout(() => {
          // Avoid multiple retries if a connection was established in the meantime
          if (!this.targetSocket && this.isRunning && this.consumer !== null) {
            this.log('Retrying immis connection...');
            this.connectToImmisServer();
          }
        }, 2000);
      } else if (this.isRunning) {
        this.debug(`Immis connection closed with no active clients; waiting ${IDLE_SHUTDOWN_GRACE_MS}ms for reconnect`);
        this.scheduleIdleShutdown();
      }
    });
  }

  /**
   * Build the 122-byte authentication header for the immis protocol
   */
  private buildAuthHeader(): Buffer {
    const header = Buffer.alloc(122);
    let offset = 0;

    // Magic number (4 bytes)
    header.writeUInt32BE(0x00000028, offset);
    offset += 4;

    // Device Serial field (4-byte length prefix + 16-byte serial)
    header.writeUInt32BE(SERIAL_MAX_LENGTH, offset);
    offset += 4;
    const serialBytes = Buffer.alloc(SERIAL_MAX_LENGTH);
    serialBytes.write(this.config.serial.substring(0, SERIAL_MAX_LENGTH), 'utf-8');
    serialBytes.copy(header, offset);
    offset += SERIAL_MAX_LENGTH;

    // Client ID field (4 bytes, big-endian)
    const clientId = this.clientId;
    this.debug('Client ID: <redacted>');
    header.writeUInt32BE(clientId, offset);
    offset += 4;

    // Static field (2 bytes)
    header.writeUInt8(0x01, offset);
    offset += 1;
    header.writeUInt8(0x08, offset);
    offset += 1;

    // Auth Token field (4-byte length prefix + 64 null bytes)
    header.writeUInt32BE(TOKEN_FIELD_MAX_LENGTH, offset);
    offset += 4;
    // Token bytes are already zero from Buffer.alloc
    offset += TOKEN_FIELD_MAX_LENGTH;

    // Connection ID field (4-byte length prefix + 16-byte conn_id)
    header.writeUInt32BE(CONN_ID_MAX_LENGTH, offset);
    offset += 4;
    const pathParts = this.parsedUrl.pathname.split('/');
    const fullConnId = pathParts[pathParts.length - 1]?.split('__')[0] ?? '';
    const connIdBytes = Buffer.alloc(CONN_ID_MAX_LENGTH);
    connIdBytes.write(fullConnId.substring(0, CONN_ID_MAX_LENGTH), 'utf-8');
    this.debug('Connection ID: <redacted>');
    connIdBytes.copy(header, offset);
    offset += CONN_ID_MAX_LENGTH;

    // Trailer (4 bytes)
    header.writeUInt32BE(0x00000001, offset);

    this.debug(`Auth header built: ${header.length} bytes`);
    return header;
  }

  /**
   * Handle incoming data from the immis server
   */
  private handleImmisData(data: Buffer): void {
    if (this.receiveBuffer.length + data.length > 2 * 1024 * 1024) {
      this.fail('IMMIS receive buffer exceeded its budget'); return;
    }
    // Append to receive buffer
    this.receiveBuffer = Buffer.concat([this.receiveBuffer, data]);

    // Process complete packets
    while (this.isRunning && (this.retiring || (this.consumer && !this.blockedWriters.has(this.consumer))) && this.receiveBuffer.length >= 9) {
      // Read 9-byte header
      const msgtype = this.receiveBuffer.readUInt8(0);
      const sequence = this.receiveBuffer.readUInt32BE(1);
      const payloadLength = this.receiveBuffer.readUInt32BE(5);


      if (payloadLength > 1024 * 1024) {
        this.fail('IMMIS frame exceeded its budget'); return;
      }
      // Check if we have the complete packet
      if (this.receiveBuffer.length < 9 + payloadLength) {
        // Wait for more data
        break;
      }

      // Extract payload
      const payload = this.receiveBuffer.subarray(9, 9 + payloadLength);

      // Remove processed packet from buffer
      this.receiveBuffer = this.receiveBuffer.subarray(9 + payloadLength);

      if (this.incompleteTimer) globalThis.clearTimeout(this.incompleteTimer);
      this.incompleteTimer = null;
      // Handle different message types
      if (this.retiring) {
        // Frames already buffered when retirement starts cannot acknowledge TERMINATE.
        const afterRequest = this.bytesBufferedBeforeRetirement === 0;
        this.bytesBufferedBeforeRetirement = Math.max(0, this.bytesBufferedBeforeRetirement - 9 - payloadLength);
        if (afterRequest && msgtype === ImmisMessageType.TERMINATED && payloadLength === 0) this.finishRetirement('response');
      } else if (msgtype === ImmisMessageType.VIDEO) {
        // Skip packets without valid MPEG-TS sync byte
        if (payloadLength > 0 && payload[0] === MPEGTS_SYNC_BYTE) {
          if (!this.receivedMedia) {
            this.receivedMedia = true;
            this.clearFirstMediaWatchdog();
            this.log('IMMIS first media received');
          }
          this.forwardToClients(payload);
        } else if (payloadLength > 0) {
          this.debug(`Skipping video payload missing MPEG-TS sync byte`);
        }
      } else if (msgtype === ImmisMessageType.AUTH_ACCEPTED && payloadLength === 0) {
        if (!this.authAccepted) {
          this.authAccepted = true;
          this.log('IMMIS authentication accepted');
          this.scheduleSilenceRecovery();
        }
      } else if (msgtype === ImmisMessageType.SESSION_MESSAGE) {
        // Session messages are control-plane updates/ACKs.
        // We don't parse the payload yet; log for telemetry.
        this.debug(`Received SESSION_MESSAGE (sequence=${sequence}, len=${payloadLength})`);
        this.safeEmit('sessionMessage', Buffer.from(payload));
      } else if (msgtype === ImmisMessageType.SESSION_COMMAND) {
        // Rare: server-originated session commands (mirror or multi-client scenarios)
        this.debug(`Received SESSION_COMMAND (sequence=${sequence}, len=${payloadLength})`);
      } else if (msgtype === ImmisMessageType.INLINE_COMMAND) {
        this.debug(`Received INLINE_COMMAND (sequence=${sequence}, len=${payloadLength})`);
      } else if (msgtype === ImmisMessageType.ACCESSORY_MESSAGE) {
        this.debug(`Received ACCESSORY_MESSAGE (sequence=${sequence}, len=${payloadLength})`);
      } else {
        this.debug(`Skipping non-video msgtype: ${msgtype}`);
      }
    }
    if (this.receiveBuffer.length && this.consumer && !this.blockedWriters.has(this.consumer) && !this.incompleteTimer) {
      this.incompleteTimer = globalThis.setTimeout(() => this.fail('IMMIS incomplete frame timed out'), 5000);
    }
  }

  /**
   * Forward MPEG-TS data to the private child
   */
  private forwardToClients(data: Buffer): void {
    this.safeEmit('data', data);
    const consumer = this.consumer;
    if (consumer) {
      this.boundedWrite(consumer, data, 1024 * 1024,
        () => this.fail('IMMIS consumer exceeded its budget'),
        () => { if (this.consumer === consumer) this.resumeConsumerInput(); });
      if (this.isRunning && this.consumer === consumer && this.blockedWriters.has(consumer)) this.targetSocket?.pause();
    }
  }

  /**
   * Start the keep-alive timer
   */
  private startKeepAlive(): void {
    // The native client sends its first keep-alive immediately after auth.
    // We have no decoded/presented frame statistics, so never fabricate them.
    this.sendKeepAlive();
    this.keepAliveInterval = globalThis.setInterval(() => {
      this.keepAliveSequence++;
      this.sendKeepAlive();
    }, 10_000);
  }

  /**
   * Send a keep-alive packet to the immis server
   */
  private sendKeepAlive(): void {
    if (!this.targetSocket || this.targetSocket.destroyed) {
      return;
    }

    const packet = Buffer.alloc(9);
    packet.writeUInt8(ImmisMessageType.KEEPALIVE, 0);
    packet.writeUInt32BE(this.keepAliveSequence, 1);
    packet.writeUInt32BE(0, 5); // No payload

    this.writeUpstream(packet);
  }

  /**
   * Send a SESSION_COMMAND to the immis server.
   * Note: Payload structure is not yet confirmed for Start/Stop audio; we always prefix
   * the payload with the command ID to ensure the server can route the request.
   * @param commandId Numeric command ID (e.g., 3 = StartAudio, 4 = StopAudio)
   * @param payload Optional payload buffer (default: empty)
   */
  private sendSessionCommand(commandId: number, payload?: Buffer): void {
    if (!this.targetSocket || this.targetSocket.destroyed) {
      return;
    }

    const body = payload ?? Buffer.alloc(0);
    const commandPrefix = Buffer.from([commandId & 0xff]);
    const fullPayload = body.length > 0 ? Buffer.concat([commandPrefix, body]) : commandPrefix;
    // Build 9-byte header for SESSION_COMMAND
    const packet = Buffer.alloc(9 + fullPayload.length);
    packet.writeUInt8(ImmisMessageType.SESSION_COMMAND, 0);
    // Sequence can reuse keepAliveSequence for monotonicity
    packet.writeUInt32BE(++this.keepAliveSequence, 1);
    packet.writeUInt32BE(fullPayload.length, 5);
    if (fullPayload.length) {
      fullPayload.copy(packet, 9);
    }

    this.debug(`Sending SESSION_COMMAND (id=${commandId}, len=${fullPayload.length})`);
    this.writeUpstream(packet);
  }

  /** Request to start two-way audio (scaffold). */
  startAudio(): void {
    // Known command IDs: StartAudio = 3
    // Payload structure TBD; send empty body for now and rely on device to complete via microphone request.
    this.audioBuffer = Buffer.alloc(0);
    this.sendSessionCommand(3);
  }

  /** Request to stop two-way audio (scaffold). */
  stopAudio(): void {
    // Known command IDs: StopAudio = 4
    this.sendSessionCommand(4);
    this.audioBuffer = Buffer.alloc(0);
  }

  /**
   * Attach a readable stream that provides AAC-LATM (LOAS/LATM) frames to be uplinked.
   * Chunks are re-framed into complete LOAS frames before being sent as SESSION_MESSAGE
   * payloads to preserve frame boundaries and sequencing.
   *
   * @param stream Readable stream producing LOAS/LATM frames
   */
  attachAudioInput(stream: Readable): void {
    if (!this.isRunning || this.retiring) return;
    if (this.audioInput === stream) {
      return;
    }
    this.audioCleanup?.();
    this.audioBuffer = Buffer.alloc(0);
    this.audioInput = stream;
    this.debug('Attached upstream audio input stream (LATM)');

    let totalBytes = 0;
    const onData = (chunk: Buffer) => {
      if (!this.isRunning || this.audioInput !== stream) return;
      totalBytes += chunk.length;
      if (chunk.length + this.audioBuffer.length > MAX_AUDIO_BUFFER_BYTES) {
        this.audioBuffer = Buffer.alloc(0); return;
      }
      this.audioBuffer = Buffer.concat([this.audioBuffer, chunk]);
      if (this.audioBuffer.length > MAX_AUDIO_BUFFER_BYTES) {
        this.debug(`Audio buffer exceeded ${MAX_AUDIO_BUFFER_BYTES} bytes; dropping buffered audio`);
        this.audioBuffer = Buffer.alloc(0);
      }

      const { frames, remainder, discardedBytes } = parseLatmFrames(this.audioBuffer);
      if (discardedBytes > 0) {
        this.debug(`Discarded ${discardedBytes} bytes before LOAS sync`);
      }
      this.audioBuffer = remainder;

      for (const frame of frames) {
        try {
          this.sendLatmFrame(frame);
        } catch {
          this.logError('Failed to send LATM frame.');
        }
      }
    };

    const onError = () => {
      this.logError('Audio input stream error.');
    };

    const onClose = () => {
      this.debug(`Audio input stream closed after ${totalBytes} bytes`);
      if (this.audioInput === stream) {
        this.audioInput = null;
      }
      if (this.audioBuffer.length > 0) {
        this.debug(`Dropping ${this.audioBuffer.length} buffered bytes after stream close`);
        this.audioBuffer = Buffer.alloc(0);
      }
      this.audioCleanup?.();
    };
    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('close', onClose);
    this.audioCleanup = () => {
      stream.off('data', onData); stream.off('error', onError); stream.off('close', onClose);
      this.audioCleanup = null;
    };
  }

  /**
   * Forward a single LOAS/LATM frame to the immis server.
   * NOTE: Payload structure is provisional. We encapsulate LOAS frames
   * inside a SESSION_MESSAGE (type=0x18) packet with monotonically increasing sequence numbers.
   */
  private sendLatmFrame(latm: Buffer): void {
    if (!this.targetSocket || this.targetSocket.destroyed) {
      return;
    }
    const header = Buffer.alloc(9);
    header.writeUInt8(ImmisMessageType.SESSION_MESSAGE, 0);
    header.writeUInt32BE(++this.keepAliveSequence, 1);
    header.writeUInt32BE(latm.length, 5);
    const packet = Buffer.concat([header, latm]);
    this.writeUpstream(packet);
  }

  /**
   * Cooperatively terminate a verified session before bounded local teardown.
   * Unknown Home presentation counts use the native zero-count termination flag.
   */
  retire(): void {
    if (!this.isRunning || this.retiring) return;
    this.clearFirstMediaWatchdog();
    const socket = this.targetSocket;
    if (!socket || socket !== this.verifiedSocket || !this.authAccepted || socket.destroyed) { this.stop(); return; }
    this.bytesBufferedBeforeRetirement = this.receiveBuffer.length;
    this.retiring = true;
    if (this.keepAliveInterval) globalThis.clearInterval(this.keepAliveInterval);
    this.keepAliveInterval = null;
    if (this.reconnectTimeout) globalThis.clearTimeout(this.reconnectTimeout);
    this.reconnectTimeout = null;
    this.audioCleanup?.();
    this.audioInput = null;
    this.audioBuffer = Buffer.alloc(0);
    this.detachConsumer();
    this.cancelIdleShutdown();
    if (this.incompleteTimer) globalThis.clearTimeout(this.incompleteTimer);
    this.incompleteTimer = null;
    this.retirementTimer = globalThis.setTimeout(() => this.finishRetirement('timeout'), 1000);
    const packet = Buffer.alloc(9);
    packet[0] = ImmisMessageType.TERMINATE;
    packet.writeUInt32BE(1, 1);
    this.writeUpstream(packet);
    if (this.isRunning && this.targetSocket === socket) {
      this.handleImmisData(Buffer.alloc(0));
      if (this.isRunning) socket.resume();
    }
  }

  private finishRetirement(outcome: 'response' | 'timeout' | 'closed'): void {
    if (!this.isRunning || !this.retiring) return;
    this.receivedRetirementResponse = outcome === 'response';
    this.log(`IMMIS retirement: ${outcome}`);
    this.stop();
  }

  /**
   * Stop the proxy server and clean up all connections
   */
  stop(): void {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;
    this.clearFirstMediaWatchdog();
    if (this.retirementTimer) globalThis.clearTimeout(this.retirementTimer);
    this.retirementTimer = null;
    this.resolutionController?.abort();
    this.cancelHandshake?.();
    this.candidates = [];
    this.verifiedSocket = null;
    this.log('Stopping proxy server');

    // Stop keep-alive timer
    if (this.keepAliveInterval) {
      globalThis.clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }

    // Cancel any pending reconnect
    if (this.reconnectTimeout) {
      globalThis.clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    this.cancelIdleShutdown();

    // Close target connection
    const socket = this.targetSocket;
    this.targetSocket = null;
    if (socket && !socket.destroyed) socket.destroy();

    this.detachConsumer();
    for (const cleanup of this.blockedWriters.values()) cleanup();
    if (this.incompleteTimer) globalThis.clearTimeout(this.incompleteTimer);
    this.incompleteTimer = null;
    this.audioCleanup?.();
    this.audioInput = null;
    this.audioBuffer = Buffer.alloc(0);

    this.receiveBuffer = Buffer.alloc(0);
    this.resolveStopped?.();
    this.resolveStopped = undefined;
    this.safeEmit('close');
    const suppressed = this.diagnosticBudget.takeSuppressed();
    if (suppressed) this.log(`Suppressed ${suppressed} diagnostic messages`);
    this.log('Proxy server stopped');
  }
}
