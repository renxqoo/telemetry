import { it, expect } from 'vitest';
import { createConfigManager } from '../config.js';
import { createTestConfiguration } from '../../../../tests/support/config.js';
it('rejects unsupported schema 1 configurations', () => {
  const original = createTestConfiguration().configuration;
  expect(() => createConfigManager({ ...original, schema_version: '1' })).toThrow();
});
it('rejects unsafe trace policies and atomically preserves the active config', () => {
  const fixture = createTestConfiguration();
  const manager = createConfigManager(fixture.configuration);
  for (const rule of [
    { type: 'string' },
    { type: 'array' },
    { type: 'int', min: '9223372036854775808' },
    { type: 'double', min: 3, max: 2 },
    { type: 'kvlist' },
    { type: 'bool', max_bytes: 16 },
    { type: 'string', max_bytes: 16, finite: true },
    { type: 'int', values: ['not-an-int'] },
  ]) {
    const changed = structuredClone(fixture.configuration);
    changed.revision++;
    Object.assign(changed.projects[0].trace_policy.span, { bad: rule });
    expect(() => manager.update(changed)).toThrow();
    expect(manager.status().active_revision).toBe(1);
  }
  const mixed = structuredClone(fixture.configuration);
  mixed.projects[0].service_accounts[0].permissions.push('read:traces');
  expect(() => createConfigManager(mixed)).toThrow();
});
