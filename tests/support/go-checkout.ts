import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { emptyTracePolicy } from '../../packages/protocol/src/traces/types.js';
import { createTestConfiguration } from './config.js';

export function createCheckoutFixture(origin?: string) {
  const fixture = createTestConfiguration(origin);
  const project = fixture.configuration.projects[0]!;
  project.logs = {
    'checkout.stage': { step: { type: 'string', nullable: false, required: true } },
  };
  project.error_policy = {
    properties: {
      step: { type: 'string', nullable: false },
    },
    codes: ['expected_failure'],
    safe_messages: ['Controlled test error'],
  };
  project.service_accounts[0]!.permissions = ['write:server', 'write:traces', 'write:logs'];
  project.service_accounts[1]!.permissions = [
    'read:events',
    'read:errors',
    'read:traces',
    'read:logs',
  ];
  project.trace_policy = {
    ...structuredClone(emptyTracePolicy),
    span_names: ['ts.gateway.call', 'POST /go/checkout', 'go.db.query', 'GET /go/panic'],
    scope_names: ['oneaster.manual'],
    scope_versions: ['1'],
    span: {
      'http.request.method': { type: 'string', max_bytes: 16 },
      'http.route': { type: 'string', max_bytes: 64 },
      'http.response.status_code': { type: 'int' },
      'go.stage': { type: 'string', max_bytes: 32 },
    },
    tracestate_rules: {
      vendor: { safe_values: ['ok'], max_value_bytes: 16 },
    },
    safe_messages: ['panic'],
  };
  return fixture;
}
export async function runGoCheckout(
  collectorUrl: string,
  fixture: ReturnType<typeof createTestConfiguration>,
  headers: { traceparent?: string; tracestate?: string },
  requestId: string,
) {
  const result = await promisify(execFile)(
    'go',
    ['test', '-race', '-count=1', '-v', '-run', '^TestLiveCollectorClosedLoop$', '.'],
    {
      cwd: resolve('sdk/go'),
      env: {
        ...process.env,
        TELEMETRY_GO_INTEGRATION_COLLECTOR: collectorUrl,
        TELEMETRY_GO_INTEGRATION_TOKEN: fixture.writeToken,
        TELEMETRY_GO_INTEGRATION_PROJECT_ID: fixture.projectId,
        TELEMETRY_GO_INTEGRATION_TRACEPARENT: headers.traceparent!,
        TELEMETRY_GO_INTEGRATION_TRACESTATE: headers.tracestate ?? '',
        TELEMETRY_GO_INTEGRATION_REQUEST_ID: requestId,
      },
      timeout: 30000,
    },
  ).catch((error: unknown) => {
    const execError = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `${execError.message ?? 'go test failed'}\n${execError.stdout ?? ''}${execError.stderr ?? ''}`,
    );
  });
  if (!result.stdout.includes('--- PASS: TestLiveCollectorClosedLoop '))
    throw new Error('Go checkout did not run');
}
