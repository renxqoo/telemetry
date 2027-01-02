import { isTrafficType, supportsTrafficType } from '../../protocol/src/traffic.js';
import { visualSignal } from './visual-rules.js';
import { matches, transform } from './event-transform.js';
import { permitsProperty, type Mapping } from './event-catalog.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  canonicalize,
  validateEvent,
  redactProperties,
  redactText,
  sanitizeFrameFile,
  utf8Bytes,
} from '../../protocol/src/index.js';
import type {
  Envelope,
  Properties,
  PropertyValue,
  Source,
  TelemetryEvent,
} from '../../protocol/src/types.js';
import {
  compileConfig,
  type CompiledAccount,
  type Configuration,
  type ProjectConfiguration,
  type PropertyRule,
} from './config.js';
import { HttpError } from './errors.js';

interface BunHasher {
  update(data: string | Uint8Array): unknown;
  digest(): Uint8Array;
  digest(encoding: 'hex'): string;
}
const bunCryptoHasher = (
  globalThis as { Bun?: { CryptoHasher?: new (algorithm: string) => BunHasher } }
).Bun?.CryptoHasher;
const dummyDigest = Buffer.alloc(32);
const bearerTokenPattern = /^Bearer ([A-Za-z0-9_-]{1,64})\.([^\s]+)$/;
const standardCodePattern = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

export function sha256Hex(input: string | Uint8Array): string {
  if (bunCryptoHasher) {
    const hasher = new bunCryptoHasher('sha256');
    hasher.update(input);
    return hasher.digest('hex');
  }
  return createHash('sha256').update(input).digest('hex');
}

function sha256Bytes(input: string): Buffer {
  if (bunCryptoHasher) {
    const hasher = new bunCryptoHasher('sha256');
    hasher.update(input);
    const raw = hasher.digest();
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return createHash('sha256').update(input).digest();
}

function quotaState(rate: number, burst: number, at: bigint) {
  const [significand = '', exponent = '0'] = rate.toString().split('e');
  const [integer = '', fraction = ''] = significand.split('.');
  const shift = Number(exponent) - fraction.length;
  const refillPerNanosecond = BigInt(integer + fraction) * 10n ** BigInt(Math.max(0, shift));
  const unitsPerToken = 10n ** BigInt(9 + Math.max(0, -shift));
  const capacity = BigInt(burst) * unitsPerToken;
  return { at, capacity, refillPerNanosecond, tokens: capacity, unitsPerToken };
}

export function createTokenBucket(now = () => process.hrtime.bigint(), maxEntries?: number) {
  const revisions = new WeakMap<Configuration, Map<string, ReturnType<typeof quotaState>>>();
  return function consume(
    configuration: Configuration,
    key: string,
    cost: number,
    rate: number,
    burst: number,
  ) {
    let buckets = revisions.get(configuration);
    if (!buckets) {
      buckets = new Map();
      revisions.set(configuration, buckets);
    }
    const time = now();
    let bucket = buckets.get(key);
    if (!bucket) {
      if (maxEntries !== undefined && maxEntries > 0 && buckets.size >= maxEntries) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      bucket = quotaState(rate, burst, time);
      buckets.set(key, bucket);
    } else if (maxEntries !== undefined && maxEntries > 0) {
      buckets.delete(key);
      buckets.set(key, bucket);
    }
    if (time > bucket.at) {
      const available = bucket.tokens + (time - bucket.at) * bucket.refillPerNanosecond;
      bucket.tokens = available > bucket.capacity ? bucket.capacity : available;
      bucket.at = time;
    }
    const charge = BigInt(cost) * bucket.unitsPerToken;
    if (bucket.tokens < charge) {
      const deficit = charge - bucket.tokens;
      const refillPerMillisecond = bucket.refillPerNanosecond * 1000000n;
      const delay = (deficit + refillPerMillisecond - 1n) / refillPerMillisecond;
      throw new HttpError(
        'quota_exceeded',
        'not_committed',
        undefined,
        Math.min(Number.MAX_SAFE_INTEGER, Number(delay)),
      );
    }
    bucket.tokens -= charge;
  };
}

export function hash(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

export function authenticateAccount(
  configuration: Configuration,
  authorization: string | undefined,
): CompiledAccount {
  const token = bearerTokenPattern.exec(authorization ?? '');
  const secret = token?.[2] ?? '';
  const actual = sha256Bytes(secret);
  const compiled = compileConfig(configuration);
  const entry = token ? compiled.serviceAccountsByKeyId.get(token[1]!) : undefined;
  const equal = timingSafeEqual(actual, entry ? entry.secretDigest : dummyDigest);
  if (!entry || !equal || utf8Bytes(secret) < 32) throw new HttpError('unauthenticated');
  return entry;
}

function propertyFailure(
  properties: Properties,
  rules: Record<string, PropertyRule> | undefined,
  standard: boolean,
  kind: TelemetryEvent['kind'],
) {
  const invalid = 'unregistered_event_or_property';
  const marked = supportsTrafficType(kind) && Object.hasOwn(properties, 'traffic_type');
  if (marked && !isTrafficType(properties.traffic_type)) return invalid;
  if (!rules) return standard ? undefined : invalid;
  for (const key in properties) {
    if (!Object.hasOwn(properties, key)) continue;
    if (Object.hasOwn(rules, key)) {
      if (!permitsProperty(properties[key], rules[key]!)) return invalid;
    } else if (!standard && !(marked && key === 'traffic_type')) return invalid;
  }
  for (const key in rules) {
    if (Object.hasOwn(rules, key) && rules[key]!.required && !Object.hasOwn(properties, key))
      return 'missing_required_property';
  }
  return undefined;
}

function compileMappings(rules: ProjectConfiguration['event_mappings']) {
  if (!rules?.length) return undefined;
  type Entry = { rule: Mapping; conditions: [string, PropertyValue][] };
  const index = { browser: new Map<string, Entry[]>(), server: new Map<string, Entry[]>() };
  for (const rule of rules) {
    const { source, from, match } = rule;
    const entries = index[source].get(from) ?? [];
    entries.push({ rule, conditions: Object.entries(match ?? {}) });
    index[source].set(from, entries);
  }
  return index;
}

const projectPolicyCache = new WeakMap<
  ProjectConfiguration,
  {
    codes: Set<string>;
    safeMessages: Set<string>;
    redactKeys: Set<string>;
    mappings: ReturnType<typeof compileMappings>;
  }
>();

export function compiledProjectPolicy(project: ProjectConfiguration) {
  const frozen = Object.isFrozen(project);
  if (frozen) {
    const cached = projectPolicyCache.get(project);
    if (cached) return cached;
  }
  const compiled = {
    codes: new Set(project.error_policy.codes),
    mappings: compileMappings(project.event_mappings),
    safeMessages: new Set(project.error_policy.safe_messages),
    redactKeys: new Set((project.redact_keys ?? []).map((key) => key.toLowerCase())),
  };
  if (frozen) projectPolicyCache.set(project, compiled);
  return compiled;
}

export function catalogFailure(
  project: ProjectConfiguration,
  name: string,
  properties: Properties,
) {
  const metadata = project.event_metadata?.[name];
  if (metadata?.retired) return 'retired_event';
  if (
    metadata?.compatible_versions &&
    (typeof properties.event_version !== 'number' ||
      !metadata.compatible_versions.includes(properties.event_version))
  )
    return 'incompatible_event_version';
  const rules = Object.hasOwn(project.events, name) ? project.events[name] : undefined;
  return propertyFailure(properties, rules, project.policy_mode === 'standard', 'event');
}

export function projectBusinessEvent(
  raw: TelemetryEvent,
  project: ProjectConfiguration,
  source: Source,
  policy = compiledProjectPolicy(project),
): TelemetryEvent | string {
  const settings = project.event_governance;
  if (settings?.virtual_events?.some((definition) => definition.name === raw.name))
    return 'virtual_event';
  const visual = raw.name === 'visual_signal' && project.visual_rules;
  let event = raw;
  if (raw.name === 'visual_signal' && !visual) return 'invalid_visual_signal';
  if (visual) {
    const signal = source === 'browser' ? visualSignal(project.id, visual, raw) : undefined;
    if (!signal) return 'invalid_visual_signal';
    if (signal.name === 'visual_signal') return signal;
    event = signal;
  }
  const defaults = settings?.common_properties;
  const properties = defaults ? { ...defaults, ...event.properties } : event.properties;
  const failure = catalogFailure(project, event.name, properties);
  if (failure) return failure;
  const mappings = visual ? undefined : policy.mappings?.[source].get(event.name);
  const shouldClean = project.policy_mode === 'standard' || !!visual || !!defaults;
  let cleaned =
    shouldClean || mappings ? redactProperties(properties, policy.redactKeys) : undefined;
  const matchProperties = cleaned?.properties ?? properties;
  const rule = mappings?.find(
    ({ conditions, rule }) =>
      (!rule.versions ||
        (typeof properties.event_version === 'number' &&
          rule.versions.includes(properties.event_version))) &&
      matches(matchProperties, conditions),
  )?.rule;
  const name = rule?.to ?? event.name;
  const changes = rule && (rule.transforms || rule.compute || rule.target_version !== undefined);
  if (rule) {
    const output = changes ? transform(properties, rule) : properties;
    if (!output) return 'invalid_transformation';
    if (changes) cleaned = redactProperties(output, policy.redactKeys);
    const reason =
      catalogFailure(project, name, output) ??
      (cleaned?.redacted || cleaned?.truncated
        ? catalogFailure(project, name, cleaned.properties)
        : undefined);
    if (reason) return reason;
  }
  if (!shouldClean && !rule) cleaned = undefined;
  const result = {
    ...event,
    name,
    properties: cleaned?.properties ?? { ...properties },
    ...(cleaned?.truncated ? { truncated: true } : {}),
    ...(event.context ? { context: { ...event.context } } : {}),
  };
  if (defaults || changes || visual) {
    try {
      return validateEvent(result);
    } catch {
      return 'invalid_transformation';
    }
  }
  return result;
}

export function projectEvents(
  envelope: Envelope,
  project: ProjectConfiguration,
  source: Source,
): TelemetryEvent[] {
  const policy = compiledProjectPolicy(project);
  const standardMode = project.policy_mode === 'standard';
  const failures: { index: number; id: string; reason: string }[] = [];
  const rawEvents = envelope.events;
  const result: TelemetryEvent[] = [];
  for (let index = 0; index < rawEvents.length; index += 1) {
    const event = rawEvents[index]!;
    if (
      supportsTrafficType(event.kind) &&
      policy.redactKeys.has('traffic_type') &&
      Object.hasOwn(event.properties, 'traffic_type')
    ) {
      failures.push({ index, id: event.id, reason: 'unregistered_event_or_property' });
      continue;
    }
    if (event.kind === 'event') {
      const projected = projectBusinessEvent(event, project, source, policy);
      if (typeof projected === 'string') failures.push({ index, id: event.id, reason: projected });
      else result.push(projected);
      continue;
    }
    const rules =
      event.kind === 'error'
        ? project.error_policy.properties
        : project.logs && Object.hasOwn(project.logs, event.name)
          ? project.logs[event.name]
          : undefined;
    let failure = propertyFailure(event.properties, rules, standardMode, event.kind);
    if (
      event.error?.code !== undefined &&
      !(standardMode
        ? standardCodePattern.test(event.error.code)
        : policy.codes.has(event.error.code))
    ) {
      failure ??= 'unregistered_event_or_property';
    }
    if (failure) {
      failures.push({ index, id: event.id, reason: failure });
      continue;
    }
    const cleaned =
      standardMode || event.kind === 'log'
        ? redactProperties(event.properties, policy.redactKeys)
        : undefined;
    const projectedProperties = cleaned?.properties ?? { ...event.properties };
    let truncated = cleaned?.truncated || event.truncated;
    if (!event.error) {
      result.push({
        ...event,
        properties: projectedProperties,
        ...(truncated !== undefined ? { truncated } : {}),
        ...(event.context ? { context: { ...event.context } } : {}),
      });
      continue;
    }
    const frames: TelemetryEvent['error'] extends infer E
      ? E extends { frames: infer F }
        ? F
        : never
      : never = [];
    for (let i = 0; i < event.error.frames.length; i += 1) {
      const frame = event.error.frames[i]!;
      const file = sanitizeFrameFile(frame.file);
      if (file) frames.push({ ...frame, file });
    }
    let safeMessage: string | undefined;
    if (event.error.safe_message !== undefined) {
      if (standardMode) {
        const cleaned = redactText(event.error.safe_message, 256);
        safeMessage = cleaned.value;
        if (cleaned.truncated) truncated = true;
      } else if (policy.safeMessages.has(event.error.safe_message)) {
        safeMessage = event.error.safe_message;
      }
    }
    const projectedError: NonNullable<TelemetryEvent['error']> = {
      type: event.error.type,
      ...(event.error.code !== undefined ? { code: event.error.code } : {}),
      ...(safeMessage !== undefined ? { safe_message: safeMessage } : {}),
      handled: event.error.handled,
      mechanism: event.error.mechanism,
      frames,
    };
    result.push({
      ...event,
      properties: projectedProperties,
      ...(truncated !== undefined ? { truncated } : {}),
      ...(event.context ? { context: { ...event.context } } : {}),
      error: projectedError,
    });
  }
  if (failures.length) throw new HttpError('invalid_event', 'not_committed', failures);
  return result;
}

export function fingerprint(
  projectId: string,
  envelope: Envelope,
  source: Source,
  event: TelemetryEvent,
): string | undefined {
  if (!event.error) return undefined;
  return `v2:${hash({ project_id: projectId, environment: envelope.environment, service: envelope.service, source, type: event.error.type, code: event.error.code ?? null, frames: event.error.frames.slice(0, 3) })}`;
}
