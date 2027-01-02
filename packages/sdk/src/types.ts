import type {
  BrowserInfo,
  DeviceType,
  ErrorData,
  ErrorFrame,
  EventContext,
  LogLevel,
  Mechanism,
  PolicyMode,
  PropertyValue,
  TelemetryEvent,
} from '../../protocol/src/types.js';
import type { TrafficType } from '../../protocol/src/traffic.js';

export type { LogLevel };
export type TrackProperties = Readonly<Record<string, PropertyValue | undefined>>;
export type SuperPropertyValue = PropertyValue | undefined | (() => PropertyValue | undefined);
export type SuperProperties = Readonly<Record<string, SuperPropertyValue>>;
export type DebugMode = boolean | 'dry_run';
export type Compression = 'gzip' | 'none';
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
  required?: boolean;
  nullable?: boolean;
  enum?: readonly PropertyValue[];
  minimum?: number;
  maximum?: number;
  maxBytes?: number;
}
export type PropertyDefinitions = Readonly<Record<string, PropertyRule>>;
export interface PageDescriptor {
  pageKey: string;
  route: string;
  contentId?: string;
}
export interface CaptureContext {
  pageKey?: string;
  contentId?: string;
  pageUrl?: string;
  pageTitle?: string;
  pageViewId?: string;
  tabId?: string;
  tabSeq?: number;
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
  browserInfo?: BrowserInfo;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  country?: string;
  region?: string;
  city?: string;
  operation?: string;
  handled?: boolean;
  eventId?: string;
  occurredAt?: string | Date;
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
  trafficType?: TrafficType;
  dsn?: string;
  endpoint?: string;
  endpoints?: readonly string[];
  environment?: string;
  service?: string;
  release?: string;
  buildId?: string;
  projectId?: string;
  mode?: PolicyMode;
  debug?: DebugMode;
  captureStackFrames?: boolean;
  captureSafeMessage?: boolean;
  redactKeys?: readonly string[];
  events?: Readonly<Record<string, PropertyDefinitions>>;
  logs?: Readonly<Record<string, PropertyDefinitions>>;
  logLevel?: LogLevel;
  logSampleRate?: number;
  errorProperties?: PropertyDefinitions;
  errorCodes?: readonly string[];
  safeMessages?: Readonly<Record<string, string>>;
  sampleRate?: { event?: number; error?: number };
  eventFilter?: (this: void, event: CaptureEvent) => boolean;
  compression?: Compression;
  limits?: Partial<Limits>;
  transport?: typeof fetch;
}
export interface BrowserOptions extends CommonOptions {
  projectKey?: string;
  captureGlobalErrors?: boolean;
  persistence?: BrowserPersistence;
  autoContext?: boolean;
  browserDetails?: () => boolean;
  autoJourney?: boolean;
  initialUserId?: string;
  autoPageView?: boolean;
  resolvePage?: (pathname: string) => PageDescriptor | undefined;
  manualPages?: boolean;
  checkpointOnHide?: boolean;
  autoPageLeave?: boolean;
  offlineQueue?: boolean;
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
export type LogMethods = Record<
  Lowercase<LogLevel>,
  (
    this: void,
    name: string,
    properties?: TrackProperties,
    context?: CaptureContext,
  ) => string | null
>;
export interface TelemetryClient extends LogMethods {
  track(
    this: void,
    name: string,
    properties?: TrackProperties,
    context?: CaptureContext,
  ): string | null;
  captureError(this: void, error: unknown, context?: CaptureContext): string | null;
  registerProperties(this: void, properties: SuperProperties): void;
  unregisterProperty(this: void, key: string): void;
  getRegisteredProperties(this: void): Record<string, PropertyValue>;
  trackTimerStart(this: void, eventName: string): void;
  trackTimerPause(this: void, eventName: string): void;
  trackTimerResume(this: void, eventName: string): void;
  trackTimerEnd(
    this: void,
    eventName: string,
    properties?: TrackProperties,
    context?: CaptureContext,
  ): string | null;
  flush(this: void, options?: FlushOptions): Promise<FlushResult>;
  close(this: void, options?: FlushOptions): Promise<FlushResult>;
  getDiagnostics(this: void): Diagnostics;
  setEnabled(this: void, enabled: boolean): void;
  isEnabled(this: void): boolean;
}
export interface ServerClient extends TelemetryClient {
  bindDevice(
    this: void,
    userId: string,
    deviceId: string,
    idempotencyKey?: string,
  ): Promise<boolean>;
  unlinkDevice(
    this: void,
    userId: string,
    deviceId: string,
    idempotencyKey?: string,
  ): Promise<boolean>;
  profileSet(this: void, userId: string, properties: TrackProperties): Promise<boolean>;
  profileSetOnce(this: void, userId: string, properties: TrackProperties): Promise<boolean>;
  profileIncrement(
    this: void,
    userId: string,
    deltas: Readonly<Record<string, number>>,
  ): Promise<boolean>;
  profileUnset(this: void, userId: string, keys: readonly string[]): Promise<boolean>;
}
export interface BrowserClient extends TelemetryClient {
  viewPage(this: void, page: PageDescriptor): string | null;
  journeyFetch(this: void, input: string | URL, init?: RequestInit): Promise<Response>;
  logout(this: void): void;
  identify(this: void, id: string | null): void;
  reset(this: void, options?: ResetOptions): void;
  getIdentity(this: void): BrowserIdentity;
}
export type StoredEvent = TelemetryEvent & {
  pendingDetails?: true;
  retry?: { attempts: number; expiresAt: number; readyAt: number };
};
export interface QueuePersistenceAdapter {
  load(): StoredEvent[];
  snapshot(): readonly StoredEvent[];
  get(id: string): StoredEvent | 'removed' | undefined;
  save(events: readonly StoredEvent[]): ReadonlySet<string> | undefined;
  clear(): void;
}
export interface DefaultTelemetry extends BrowserClient {
  init(this: void, options: BrowserOptions): BrowserClient;
  getClient(this: void): BrowserClient | null;
}
export interface InternalClient extends TelemetryClient {
  browserSession?: {
    config: Pick<
      import('./config.js').Configuration,
      'limits' | 'debug' | 'endpoints' | 'transport' | 'envelope' | 'trafficType'
    >;
    notify?: (reason?: 'closed' | 'disabled') => void;
    controls?: import('./browser/controls.js').Controls;
    plugins: Map<string, () => void>;
    track(this: void, name: string, properties: TrackProperties): string | null;
  };
  captureInteraction(this: void, name: string, properties: TrackProperties): string | null;
  captureWithMechanism(
    this: void,
    error: unknown,
    context: CaptureContext | undefined,
    mechanism: Mechanism,
    handled: boolean,
  ): string | null;
  setContextProvider(
    this: void,
    provider: ((interaction: boolean) => Partial<CaptureContext>) | undefined,
  ): void;
  onClose(this: void, cleanup: () => void): void;
  supplementWithKeepalive(this: void): void;
}
