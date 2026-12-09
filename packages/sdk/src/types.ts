import type {
  DeviceType,
  ErrorData,
  ErrorFrame,
  EventContext,
  Mechanism,
  PolicyMode,
  PropertyValue,
  TelemetryEvent,
} from '../../protocol/src/types.js';

export type TrackProperties = Readonly<Record<string, PropertyValue | undefined>>;
export type BrowserPersistence = 'localStorage' | 'memory';
export interface BrowserIdentity {
  deviceId?: string;
  sessionId: string;
  userId?: string;
}
export interface ResetOptions {
  resetDevice?: boolean;
}

export type CaptureEvent = Readonly<Omit<TelemetryEvent, 'properties' | 'context' | 'error'>> & {
  readonly properties: Readonly<Record<string, PropertyValue>>;
  readonly context?: Readonly<EventContext>;
  readonly error?: Readonly<Omit<ErrorData, 'frames'>> & {
    readonly frames: readonly Readonly<ErrorFrame>[];
  };
};

export interface PropertyRule {
  type: 'string' | 'number' | 'boolean';
  nullable?: boolean;
  enum?: readonly PropertyValue[];
  minimum?: number;
  maximum?: number;
  maxBytes?: number;
}
export type PropertyDefinitions = Readonly<Record<string, PropertyRule>>;
export interface CaptureContext {
  requestId?: string;
  traceId?: string;
  spanId?: string;
  userId?: string;
  sessionId?: string;
  deviceId?: string;
  route?: string;
  platform?: string;
  deviceType?: DeviceType;
  os?: string;
  browser?: string;
  referrerHost?: string;
  locale?: string;
  viewport?: string;
  operation?: string;
  handled?: boolean;
}
export interface Limits {
  queueCapacity: number;
  queueBytes: number;
  errorReserve: number;
  batchSize: number;
  batchBytes: number;
  flushIntervalMs: number;
  maxAttempts: number;
  retryBudgetMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
  requestTimeoutMs: number;
  dedupeWindowMs: number;
  maxDeduplicatedErrors: number;
}
export interface CommonOptions {
  dsn?: string;
  endpoint?: string;
  endpoints?: readonly string[];
  environment?: string;
  service?: string;
  release?: string;
  buildId?: string;
  projectId?: string;
  mode?: PolicyMode;
  captureStackFrames?: boolean;
  captureSafeMessage?: boolean;
  redactKeys?: readonly string[];
  events?: Readonly<Record<string, PropertyDefinitions>>;
  errorProperties?: PropertyDefinitions;
  errorCodes?: readonly string[];
  safeMessages?: Readonly<Record<string, string>>;
  sampleRate?: { event?: number; error?: number };
  eventFilter?: (this: void, event: CaptureEvent) => boolean;
  limits?: Partial<Limits>;
  transport?: typeof fetch;
}
export interface BrowserOptions extends CommonOptions {
  projectKey?: string;
  captureGlobalErrors?: boolean;
  persistence?: BrowserPersistence;
  autoContext?: boolean;
  autoPageView?: boolean;
  platform?: string;
  sessionTimeoutMs?: number;
}
export interface ServerOptions extends CommonOptions {
  writeToken?: string;
}
export interface FlushOptions {
  timeoutMs?: number;
}
export interface FlushResult {
  acknowledgedIds: string[];
  pendingIds: string[];
  droppedCount: number;
  timedOut: boolean;
}
export interface Diagnostics {
  dropped: Readonly<Record<string, number>>;
  queuedEvents: number;
  queuedBytes: number;
  state: 'active' | 'flushing' | 'closing' | 'closed';
}
export interface TelemetryClient {
  track(
    this: void,
    name: string,
    properties?: TrackProperties,
    context?: CaptureContext,
  ): string | null;
  captureError(this: void, error: unknown, context?: CaptureContext): string | null;
  flush(this: void, options?: FlushOptions): Promise<FlushResult>;
  close(this: void, options?: FlushOptions): Promise<FlushResult>;
  getDiagnostics(this: void): Diagnostics;
  setEnabled(this: void, enabled: boolean): void;
  isEnabled(this: void): boolean;
}
export interface BrowserClient extends TelemetryClient {
  identify(this: void, id: string | null): void;
  reset(this: void, options?: ResetOptions): void;
  getIdentity(this: void): BrowserIdentity;
}
export interface DefaultTelemetry extends BrowserClient {
  init(this: void, options: BrowserOptions): BrowserClient;
  getClient(this: void): BrowserClient | null;
}
export interface InternalClient extends TelemetryClient {
  captureWithMechanism(
    this: void,
    error: unknown,
    context: CaptureContext | undefined,
    mechanism: Mechanism,
    handled: boolean,
  ): string | null;
  setBrowserContext(
    this: void,
    userId: string | undefined,
    sessionId: string,
    deviceId?: string,
  ): void;
  setContextProvider(this: void, provider: (() => Partial<CaptureContext>) | undefined): void;
  onClose(this: void, cleanup: () => void): void;
  supplementWithBeacon(this: void, send: (endpoint: string, body: string) => boolean): void;
}
