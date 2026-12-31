import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { samples, arb, forAllAsync } from '../../tests/support/property.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

async function scenario(options: {
  observe: boolean;
  fault?: string;
  recover?: string;
  loseOnRecovery?: boolean;
  holdOutput?: boolean;
  confirmed?: number;
  members?: string[];
  target?: string;
  missingFault?: number[];
  missingRecovery?: number[];
  outputHolders?: number;
  commandTimeout?: number;
  confirmedSpans?: number;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'oneaster-ha-gate-'));
  directories.push(directory);
  const state = join(directory, 'state.json');
  const marker = join(directory, 'fault-started');
  const descendant = join(directory, 'descendant-pid');
  const members = options.members ?? ['a', 'b', 'c'];
  const target = options.target ?? 'a';
  const remaining = members.filter((name) => name !== target);
  await writeFile(state, 'healthy');
  const commandFile = join(directory, 'command.mjs');
  await writeFile(
    commandFile,
    `import {readFileSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const state=${JSON.stringify(state)};
if(process.argv[2]==='observe') {
 const holders=[];
 for(let index=0;index<${options.outputHolders ?? Number(Boolean(options.holdOutput))};index++) {
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','ignore']});
  holders.push(child.pid);
  child.unref();
 }
 if(holders.length)writeFileSync(${JSON.stringify(descendant)},JSON.stringify(holders));
 const phase=readFileSync(state,'utf8');
 const lost=phase==='faulted';
 const target=${JSON.stringify(target)};
 const primary=phase==='healthy'?target:${JSON.stringify(remaining[0])};
 process.stdout.write(JSON.stringify({members:${JSON.stringify(members)}.map(id=>({id,fault_domain:'zone-'+id,state:lost&&id===target?'unreachable':'running',role:lost&&id===target?'unknown':id===primary?'primary':'replica',synchronous:id===${JSON.stringify(remaining[1])}}))}));
} else {
 if(process.argv[2]==='fault') writeFileSync(${JSON.stringify(marker)},'started');
 const next=process.argv[3];
 if(next!=='noop') writeFileSync(state,next);
}
`,
  );
  const loader = join(directory, 'network.mjs');
  await writeFile(
    loader,
    `import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
const events=new Map();
const spans=new Map();
globalThis.fetch=async(input,init)=>{
 const url=new URL(input instanceof Request?input.url:input);
 if(init?.method==='POST'&&url.pathname==='/v1/traces') {
  const payload=JSON.parse(init.body);
  for(const rs of payload.resourceSpans) for(const ss of rs.scopeSpans) for(const span of ss.spans) spans.set(span.traceId,{trace_id:span.traceId,span_id:span.spanId,service:'api'});
  return Response.json({});
 }
 if(init?.method==='POST') {
  const batch=JSON.parse(init.body);
  const received_at='2026-11-01T00:00:00.000Z', retain_until='2026-12-01T00:00:00.000Z';
  for(const event of batch.events) events.set(event.id,{...event,project_id:'873f33a6-02cf-4110-96bd-fde46f4a63a3',environment:batch.environment,service:batch.service,source:'server',release:batch.release,build_id:batch.build_id,received_at,retain_until,policy_version:'1',clock_skew_ms:0});
  return Response.json({request_id:randomUUID(),project_id:'873f33a6-02cf-4110-96bd-fde46f4a63a3',environment:batch.environment,service:batch.service,source:'server',acknowledged:batch.events.map(event=>({id:event.id,status:'stored',received_at,retain_until}))});
 }
 if(url.pathname.startsWith('/v1/traces/')) {
  const tid=url.pathname.split('/').at(-1);
  const item=spans.get(tid);
  return Response.json({items:item?[item]:[]});
 }
 const phase=readFileSync(${JSON.stringify(state)},'utf8');
 const id=url.pathname.split('/').at(-1);
 const index=[...events.keys()].indexOf(id);
 if(phase==='recovered'&&(${Boolean(options.loseOnRecovery)}||${JSON.stringify(options.missingRecovery ?? [])}.includes(index)))return Response.json({}, {status:404});
 if(phase==='faulted'&&${JSON.stringify(options.missingFault ?? [])}.includes(index))return Response.json({}, {status:404});
 const event=events.get(id);
 return Response.json(event??{}, {status:event?200:404});
};
`,
  );
  const configuration = {
    collector_endpoints: ['https://collector-a.example', 'https://collector-b.example'],
    query_endpoints: ['https://query-a.example', 'https://query-b.example'],
    project_id: '873f33a6-02cf-4110-96bd-fde46f4a63a3',
    environment: 'test',
    service: 'api',
    release: 'v1',
    build_id: 'ha-test',
    event_name: 'availability_probe',
    event_properties: {},
    fault_domains: members.map((name) => `zone-${name}`),
    fault: { binary: process.execPath, args: [commandFile, 'fault', options.fault ?? 'noop'] },
    recover: {
      binary: process.execPath,
      args: [commandFile, 'recover', options.recover ?? 'recovered'],
    },
    recovery_budget_ms: 400,
    command_timeout_ms: options.commandTimeout ?? (options.holdOutput ? 100 : 1000),
    confirmed_events: options.confirmed ?? 20,
    ...(options.confirmedSpans ? { confirmed_spans: options.confirmedSpans } : {}),
    ...(options.observe
      ? {
          observe: { binary: process.execPath, args: [commandFile, 'observe'] },
          fault_target_domain: `zone-${target}`,
        }
      : {}),
  };
  const input = join(directory, 'configuration.json');
  const report = join(directory, 'report.json');
  await writeFile(input, JSON.stringify(configuration));
  const result = spawnSync(
    process.execPath,
    ['--preload', loader, resolve('scripts/ha.ts'), input, '--execute-faults', report],
    {
      env: {
        ...process.env,
        TELEMETRY_HA_WRITE_TOKEN: `writer.${'w'.repeat(32)}`,
        TELEMETRY_HA_READ_TOKEN: `reader.${'r'.repeat(32)}`,
      },
      timeout: 5000,
      encoding: 'utf8',
    },
  );
  const descendants = await readFile(descendant, 'utf8').then(
    (value) => JSON.parse(value) as number[],
    () => [],
  );
  const alive = (pid: number) => {
    const observation = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
    return observation.status === 0 && !observation.stdout.trim().startsWith('Z');
  };
  try {
    if (descendants.length)
      await vi.waitFor(() => expect(descendants.some(alive)).toBe(false), { timeout: 1000 });
  } finally {
    for (const pid of descendants) if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
  const output = await readFile(report, 'utf8').then(
    (text) =>
      JSON.parse(text) as {
        passed: boolean;
        observations?: Record<string, unknown>;
        confirmed_ids: string[];
        missing_ids: string[];
      },
    () => undefined,
  );
  return {
    result,
    output,
    descendants: descendants.length,
    faultStarted: await stat(marker).then(
      () => true,
      () => false,
    ),
  };
}

test('regression: an HA drill without independent topology observations cannot execute faults or pass', async () => {
  const { result, faultStarted } = await scenario({ observe: false });
  expect(result.status).not.toBe(0);
  expect(faultStarted).toBe(false);
});

test('a no-op fault cannot pass while the observed topology remains healthy', async () => {
  const { result, output, faultStarted } = await scenario({ observe: true });
  expect(result.status).not.toBe(0);
  expect(faultStarted).toBe(true);
  expect(output?.passed).toBe(false);
  expect(output?.observations).toHaveProperty('fault');
});

test('a no-op recovery cannot pass while a fault domain remains unavailable', async () => {
  const { result, output } = await scenario({ observe: true, fault: 'faulted', recover: 'noop' });
  expect(result.status).not.toBe(0);
  expect(output?.passed).toBe(false);
  expect(output?.observations).toHaveProperty('recovered');
});

test('an observed failover verifies every confirmed ID and the restored redundant topology', async () => {
  const { result, output } = await scenario({ observe: true, fault: 'faulted' });
  expect(result.status).toBe(0);
  expect(output?.passed).toBe(true);
  expect(Object.keys(output?.observations ?? {})).toEqual(['before', 'fault', 'recovered']);
  expect(output).toMatchObject({
    production_ha_verified: false,
    fencing_verified: false,
    n_minus_one_capacity_verified: false,
    missing_confirmed_ids: 0,
  });
  expect(output).toHaveProperty('confirmed_ids');
});

test('regression: restored topology cannot hide confirmed data lost by recovery', async () => {
  const { result, output } = await scenario({
    observe: true,
    fault: 'faulted',
    loseOnRecovery: true,
  });
  expect(result.status).not.toBe(0);
  expect(output?.passed).toBe(false);
  expect(output).toMatchObject({ missing_after_recovery: 21 });
});

test('regression: a command descendant holding stdout cannot keep the HA process alive past its deadline', async () => {
  const { result, output, faultStarted } = await scenario({
    observe: true,
    fault: 'faulted',
    holdOutput: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(output?.passed).toBe(false);
  expect(faultStarted).toBe(false);
});

test('property: the independently observed topology decides whether any fault and recovery counts as complete', async () => {
  for (const outcome of ['unobserved', 'noop-fault', 'noop-recovery', 'complete'] as const)
    await forAllAsync(
      arb.record({ target: arb.constantFrom('a', 'b', 'c'), confirmed: arb.int(20, 26) }),
      async ({ target, confirmed }, rng) => {
        const members = rng.shuffle(['a', 'b', 'c']);
        const result = await scenario({
          observe: outcome !== 'unobserved',
          members,
          target,
          confirmed,
          fault: outcome === 'noop-fault' ? 'noop' : 'faulted',
          recover: outcome === 'noop-recovery' ? 'noop' : 'recovered',
        });
        expect(result.result.status === 0).toBe(outcome === 'complete');
        expect(result.faultStarted).toBe(outcome !== 'unobserved');
        if (outcome === 'unobserved') {
          expect(result.output).toBeUndefined();
        } else {
          expect(Object.keys(result.output?.observations ?? {})).toEqual([
            'before',
            'fault',
            'recovered',
          ]);
          expect(result.output?.passed).toBe(outcome === 'complete');
          expect(result.output?.confirmed_ids).toHaveLength(
            confirmed + Number(outcome !== 'noop-fault'),
          );
        }
      },
      { seed: 711, runs: 3 },
    );
});

test('property: missing acknowledged IDs are counted by phase and once in the union', async () => {
  await forAllAsync(
    arb.record({
      confirmed: arb.int(20, 30),
      fault: arb.int(1, 5),
      overlap: arb.int(0, 3),
      recovery: arb.int(1, 5),
    }),
    async ({ confirmed, fault, overlap, recovery }, rng) => {
      const ids = rng.shuffle(Array.from({ length: confirmed + 1 }, (_, index) => index));
      const missingFault = ids.slice(0, fault);
      const missingRecovery = [
        ...missingFault.slice(0, overlap),
        ...ids.slice(fault, fault + recovery),
      ];
      const { result, output } = await scenario({
        observe: true,
        fault: 'faulted',
        confirmed,
        missingFault,
        missingRecovery,
      });
      expect(result.status).not.toBe(0);
      const union = [...new Set([...missingFault, ...missingRecovery])];
      expect(output).toMatchObject({
        passed: false,
        missing_after_fault: missingFault.length,
        missing_after_recovery: missingRecovery.length,
        missing_confirmed_ids: union.length,
      });
      expect(output?.confirmed_ids).toHaveLength(confirmed + 1);
      expect(output?.missing_ids.sort()).toEqual(
        union.map((index) => output!.confirmed_ids[index]!).sort(),
      );
    },
    { seed: 712, runs: 8 },
  );
});

test('property: cleanup stops every process in a group that inherited the observer output', async () => {
  for (const outputHolders of [1, 2, 3]) {
    const { result, output, descendants, faultStarted } = await scenario({
      observe: true,
      outputHolders,
      commandTimeout: 180 + 20 * outputHolders,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(output?.passed).toBe(false);
    expect(descendants).toBe(outputHolders);
    expect(faultStarted).toBe(false);
  }
});

test('regression: HA script rejects non-root endpoints, preserves original fault failure message, and verifies traces when configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oneaster-ha-reg-'));
  directories.push(dir);
  for (const path of ['prefix', ...samples(7083, 3, arb.string('abc123/', 2, 10))]) {
    const badConfig = {
      collector_endpoints: ['https://collector-a.example/' + path, 'https://collector-b.example'],
      query_endpoints: ['https://query-a.example', 'https://query-b.example'],
      project_id: '873f33a6-02cf-4110-96bd-fde46f4a63a3',
      environment: 'test',
      service: 'api',
      release: 'v1',
      build_id: 'ha-test',
      event_name: 'availability_probe',
      event_properties: {},
      fault_domains: ['zone-a', 'zone-b', 'zone-c'],
      fault: { binary: process.execPath, args: ['-e', ''] },
      recover: { binary: process.execPath, args: ['-e', ''] },
      observe: { binary: process.execPath, args: ['-e', ''] },
      fault_target_domain: 'zone-a',
      recovery_budget_ms: 400,
      command_timeout_ms: 1000,
      confirmed_events: 20,
    };
    const badPath = join(dir, 'bad.json');
    await writeFile(badPath, JSON.stringify(badConfig));
    const badRes = spawnSync(
      process.execPath,
      [resolve('scripts/ha.ts'), badPath, '--execute-faults', join(dir, 'bad-report.json')],
      {
        env: {
          ...process.env,
          TELEMETRY_HA_WRITE_TOKEN: `writer.${'w'.repeat(32)}`,
          TELEMETRY_HA_READ_TOKEN: `reader.${'r'.repeat(32)}`,
        },
        timeout: 5000,
        encoding: 'utf8',
      },
    );
    expect(badRes.status).not.toBe(0);
    expect(badRes.stderr).toContain('HTTPS');
  }

  const bothFail = await scenario({
    observe: true,
    fault: 'faulted',
    recover: 'noop',
    missingFault: [0],
  });
  expect(bothFail.result.status).not.toBe(0);
  expect((bothFail.output as { failure?: string } | undefined)?.failure).toContain(
    'Acknowledged events missing after fault',
  );

  const withTraces = await scenario({
    observe: true,
    fault: 'faulted',
    confirmedSpans: 2,
  });
  expect(withTraces.result.status).toBe(0);
  expect(withTraces.output).toMatchObject({
    passed: true,
    missing_confirmed_spans: 0,
    missing_spans_after_fault: 0,
    missing_spans_after_recovery: 0,
  });
});
