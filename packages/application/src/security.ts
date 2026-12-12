import { createHash, timingSafeEqual } from 'node:crypto';
import {
  canonicalize,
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

function permitted(value: unknown, rule: PropertyRule): boolean {
  if (value === null) return rule.nullable;
  if (typeof value !== rule.type) return false;
  if (rule.values && !rule.values.includes(value as never)) return false;
  return (
    typeof value !== 'number' ||
    ((rule.min === undefined || value >= rule.min) && (rule.max === undefined || value <= rule.max))
  );
}

function propertyFailure(
  properties: Properties,
  rules: Record<string, PropertyRule> | undefined,
  standard: boolean,
) {
  const invalid = 'unregistered_event_or_property';
  if (!rules) return standard ? undefined : invalid;
  for (const key in properties) {
    if (!Object.hasOwn(properties, key)) continue;
    if (Object.hasOwn(rules, key)) {
      if (!permitted(properties[key], rules[key]!)) return invalid;
    } else if (!standard) return invalid;
  }
  for (const key in rules) {
    if (Object.hasOwn(rules, key) && rules[key]!.required && !Object.hasOwn(properties, key))
      return 'missing_required_property';
  }
  return undefined;
}

function compileMappings(rules: ProjectConfiguration['event_mappings']) {
  if (!rules?.length) return undefined;
  type Mapping = { to: string; conditions: [string, PropertyValue][] };
  const index = { browser: new Map<string, Mapping[]>(), server: new Map<string, Mapping[]>() };
  for (const { source, from, to, match } of rules) {
    const entries = index[source].get(from) ?? [];
    entries.push({ to, conditions: Object.entries(match ?? {}) });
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
    const definitions = event.kind === 'log' ? project.logs : project.events;
    const rules =
      event.kind === 'error'
        ? project.error_policy.properties
        : definitions && Object.hasOwn(definitions, event.name)
          ? definitions[event.name]
          : undefined;
    let failure = propertyFailure(event.properties, rules, standardMode);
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
    const mappings = event.kind === 'event' ? policy.mappings?.[source].get(event.name) : undefined;
    const sanitized =
      standardMode || event.kind === 'log' || mappings
        ? redactProperties(event.properties, policy.redactKeys)
        : undefined;
    const matchProperties = sanitized?.properties ?? event.properties;
    const mapping = mappings?.find(({ conditions }) =>
      conditions.every(
        ([key, value]) => Object.hasOwn(matchProperties, key) && matchProperties[key] === value,
      ),
    );
    const cleaned = standardMode || event.kind === 'log' || mapping ? sanitized : undefined;
    const projectedProperties = cleaned?.properties ?? { ...event.properties };
    let truncated = cleaned?.truncated || event.truncated;
    if (mapping) {
      const target = project.events[mapping.to];
      const reason =
        propertyFailure(event.properties, target, standardMode) ??
        (cleaned?.redacted || cleaned?.truncated
          ? propertyFailure(projectedProperties, target, standardMode)
          : undefined);
      if (reason) {
        failures.push({ index, id: event.id, reason });
        continue;
      }
    }
    if (!event.error) {
      result.push({
        ...event,
        name: mapping?.to ?? event.name,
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
