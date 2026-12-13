import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { createConfigManager, createQueryApi } from '../../packages/application/src/index.js';
import { hashPassword, staffPermissions } from '../../packages/application/src/staff.js';
import { migrate, createPostgresStore } from '../../packages/storage-postgres/src/index.js';
import { createTestConfiguration } from './config.js';
import { startPostgres, freePort } from './postgres.js';

export async function adminFixture(bundle?: string, port = 0) {
  const db = await startPostgres({ passwordAuthentication: true });
  const fixture = createTestConfiguration();
  const { configuration, projectId } = fixture;
  const project = configuration.projects[0]!;
  project.name = 'Telemetry Lab';
  project.event_metadata = { smoke_event: { display_name: '接入验证', owner: '测试组' } };
  const serverPort = port || (await freePort());
  const origin = 'http://127.0.0.1:' + serverPort;
  const reader = createPostgresStore({
    connectionString: db.url,
    profile: 'development',
    role: 'query',
    instanceId: 'admin',
    nodeId: 'local',
  });
  const config = createConfigManager(configuration);
  const op = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 10000 });
  const app = createQueryApi({
    store: reader,
    config,
    cursorKeys: [{ id: 'cursor', secret: fixture.cursorSecret }],
    console: {
      bundle,
      source: 'database',
      origin,
      probes: [{ name: 'Query API', role: 'query', url: origin }],
    },
  });
  const client = new Client({ connectionString: db.url });
  async function close() {
    try {
      await app.close();
      await client.end();
    } finally {
      await db.stop();
    }
  }
  try {
    await migrate(db.url);
    await client.connect();
    await reader.control!.seedIfEmpty({ ...configuration }, 'fixture', op());
    const login = 'operator',
      password = randomBytes(24).toString('base64url');
    const member = await reader.console!.create(
      {
        display_name: '值班管理员',
        login,
        digest: await hashPassword(password),
        grants: [
          {
            project_id: projectId,
            environments: project.environments,
            services: project.services,
            permissions: [...staffPermissions],
          },
        ],
        disabled: false,
        platform: true,
        can_audit: true,
      },
      null,
      op(),
    );
    await app.listen({ host: '127.0.0.1', port: serverPort });
    return {
      origin,
      client,
      reader,
      config,
      close,
      member,
      login,
      password,
      projectId,
      fixture,
      databaseUrl: db.url,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
export async function seedTelemetry(client: Client, projectId: string, points: number) {
  await client.query(
    `WITH stream AS (SELECT n,now()-(1+(n*17+n/37)%120)*interval '26 seconds' AS ts FROM generate_series(1,$2::int) n)
 INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,error,fingerprint,level,policy_version,retain_until)
 SELECT $1,'test',CASE WHEN n%3=0 THEN 'web' ELSE 'api' END,'server',ts,gen_random_uuid()::text,
 CASE WHEN n%5=0 THEN 'error' WHEN n%2=0 THEN 'log' ELSE 'event' END,ts,'1.0.'||(n%3),'lab',
 CASE WHEN n%5=0 THEN 'CheckoutError' WHEN n%2=0 THEN 'payment' ELSE 'smoke_event' END,'{}',
 jsonb_build_object('user_id','visitor-'||(n%7),'trace_id',lpad(to_hex(n),32,'0')),
 CASE WHEN n%5=0 THEN '{"type":"CheckoutError","code":"timeout","frames":[]}'::jsonb END,
 CASE WHEN n%5=0 THEN 'v2:'||repeat(CASE WHEN n%3=0 THEN 'b' ELSE 'a' END,64) END,
 CASE WHEN n%2=0 AND n%5<>0 THEN (ARRAY['INFO','WARN','ERROR','DEBUG','INFO','INFO','INFO'])[1+n%7] END,'v1',ts+interval '1 day' FROM stream`,
    [projectId, points],
  );
  await client.query(
    `WITH s AS (SELECT n,now()-(1+(n*17+n/37)%120)*interval '26 seconds' AS ts,((n%79)+1)*1000000::bigint AS d FROM generate_series(1,$2::int) n)
 INSERT INTO telemetry.trace_spans(project_id,environment,trace_id,span_id,service,received_at,retain_until,policy_version,name,kind,flags,status_message,start_ns,end_ns,status_code,duration_ns,safe_payload,safe_payload_bytes,parent_span_id)
 SELECT $1,'test',lpad(to_hex(n),32,'0'),repeat(j::text,16),CASE j WHEN 1 THEN 'web' ELSE 'api' END,ts,ts+interval '1 day','v1',CASE j WHEN 1 THEN 'GET /checkout' ELSE 'POST /payments' END,2,1,'',
 (extract(epoch FROM ts)*1e9)::bigint,(extract(epoch FROM ts)*1e9)::bigint+d/j,CASE WHEN n%17=0 THEN 2 ELSE 1 END,d/j,'{}',2,CASE j WHEN 2 THEN repeat('1',16) END FROM s CROSS JOIN generate_series(1,2) j`,
    [projectId, points],
  );
  await client.query(
    `WITH enriched AS (
 SELECT trace_id,span_id,jsonb_build_object('name',name,'trace_id',trace_id,'span_id',span_id,'parent_span_id',parent_span_id,'duration_ns',duration_ns::text,'status',jsonb_build_object('code',status_code,'message',''),'start_time_unix_nano',start_ns::text,'end_time_unix_nano',end_ns::text) AS p
 FROM telemetry.trace_spans WHERE project_id=$1)
 UPDATE telemetry.trace_spans t SET safe_payload=e.p,safe_payload_bytes=octet_length(e.p::text) FROM enriched e WHERE e.span_id=t.span_id AND e.trace_id=t.trace_id AND t.project_id=$1`,
    [projectId],
  );
  await client.query(
    `INSERT INTO telemetry.error_issues(project_id,environment,fingerprint,service,error_type,error_code,status,first_seen_at,last_seen_at,last_event_id,last_release,last_source,updated_at)
 SELECT project_id,environment,fingerprint,service,max(name),'timeout','open',min(received_at),max(received_at),max(event_id),max(release),'server',now() FROM telemetry.telemetry_events
 WHERE project_id=$1 AND kind='error' GROUP BY project_id,environment,fingerprint,service`,
    [projectId],
  );
  await client.query(
    `WITH recording AS (INSERT INTO telemetry.replay_recordings(project_id,environment,service,replay_id,session_id,received_at,started_at,expires_at,duration_ms,chunk_count,frame_count,ended)
 VALUES($1,'test','web',gen_random_uuid(),gen_random_uuid(),now(),now(),now()+interval '1 day',5000,1,4,true) RETURNING *)
 INSERT INTO telemetry.replay_chunks(project_id,environment,service,replay_id,seq,frames)
 SELECT project_id,environment,service,replay_id,0,$2::jsonb FROM recording`,
    [
      projectId,
      JSON.stringify([
        {
          type: 'layout',
          t: 0,
          width: 800,
          height: 600,
          scroll_x: 0,
          scroll_y: 0,
          boxes: [{ kind: 'button', x: 300, y: 300, w: 200, h: 60 }],
        },
        { type: 'move', t: 1000, x: 150, y: 250 },
        { type: 'click', t: 3000, x: 400, y: 320 },
        { type: 'end', t: 5000 },
      ]),
    ],
  );
  await client.query(
    `INSERT INTO telemetry.alert_deliveries(id,rule_id,project_id,environment,dedupe_key,channel_type,status,attempts,payload,cooldown_until,created_at,retain_until,outbox_id,service,is_test)
 SELECT gen_random_uuid(),gen_random_uuid(),$1,'test','test:'||n,'webhook',case n when 1 then 'failed' else 'sent' end,1,'{}',now(),now()-n*interval '3 minutes',now()+interval '1 day',gen_random_uuid(),'api',true FROM generate_series(1,4) n`,
    [projectId],
  );
}
