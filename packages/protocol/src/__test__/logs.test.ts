import { expect, it } from 'vitest';
import { parseEnvelopeWithCanonicals, validateEvent } from '../index.js';

const item = {
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'log',
  name: 'job.finished',
  occurred_at: '2026-12-12T01:02:03.004Z',
  properties: { duration: 10 },
};
const batch = {
  schema_version: '1',
  environment: 'test',
  service: 'jobs',
  release: '1',
  build_id: 'v1',
};

it('includes severity in the canonical receipt identity for each log level', () => {
  const encodings = new Set<string>();
  for (const level of ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']) {
    const log = { ...item, level };
    const { envelope, eventCanonicals } = parseEnvelopeWithCanonicals(
      { ...batch, events: [log] },
      'server',
    );
    expect(envelope.events).toEqual([log]);
    expect(eventCanonicals[0]).toBe(
      `{"id":"00000000-0000-4000-8000-000000000001","kind":"log","level":"${level}","name":"job.finished","occurred_at":"2026-12-12T01:02:03.004Z","properties":{"duration":10}}`,
    );
    encodings.add(eventCanonicals[0]!);
  }
  expect(encodings.size).toBe(6);
});

it('rejects missing, unknown and misplaced levels and mixed retention classes', () => {
  expect(() => validateEvent(item)).toThrow('invalid_event');
  expect(() => validateEvent({ ...item, level: 'NOTICE' })).toThrow('invalid_event');
  expect(() => validateEvent({ ...item, kind: 'event', level: 'WARN' })).toThrow('invalid_event');
  const log = { ...item, level: 'ERROR' };
  const event = { ...item, kind: 'event', id: '00000000-0000-4000-8000-000000000002' };
  for (const events of [
    [log, event],
    [event, log],
  ]) {
    expect(() => parseEnvelopeWithCanonicals({ ...batch, events }, 'server')).toThrow(
      'invalid_event',
    );
  }
});
