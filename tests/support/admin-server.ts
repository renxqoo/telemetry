import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adminFixture, seedTelemetry } from './admin.js';
import { buildAdmin } from '../../apps/admin/build.js';

const [directory, mode, port, scenario] = process.argv.slice(2);
if (!directory || !['development', 'production'].includes(mode))
  throw new Error('Expected a test output directory and mode');
await buildAdmin(directory, mode);
const { origin, login, password, projectId, client, close } = await adminFixture(
  join(directory, 'apps/admin/bundle.json'),
  Number(port),
);
async function stop() {
  await close();
  process.exit(0);
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
try {
  await seedTelemetry(client, projectId, 1200);
  if (scenario === 'pages') {
    await client.query(
      `INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
 SELECT $1,'test','web','browser',now(),gen_random_uuid()::text,'event',now()-n*interval '1 second','1','web',name,props::jsonb,
 jsonb_build_object('user_id','reader','session_id','s1','page_key','model','content_id','a','tab_id','a0000000-0000-4000-8000-000000000000','page_view_id','b0000000-0000-4000-8000-000000000000'),'v1',now()+interval '1 day'
 FROM (VALUES(120,'page_viewed','{}'),(115,'submitted','{}'),(90,'page_leave','{"duration_ms":20000,"leave_reason":"pagehide"}')) v(n,name,props)`,
      [projectId],
    );
  }
  if (scenario === 'operations') {
    await client.query(
      `INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
    SELECT $1,'test','web','browser',now()-interval '1 minute',gen_random_uuid()::text,'event',now()-n*interval '1 minute','1','web','smoke_event','{}',
      jsonb_strip_nulls(jsonb_build_object('user_id',uid,'country',country,'region',region,'city',city,'geo_resolution',resolution)),'v1',now()+interval '1 day'
    FROM (VALUES (4,'geo-reader','CN','GD','Shenzhen','mmdb'),(3,'geo-reader','CN','GD','Shenzhen','mmdb'),(2,'geo-reader','CN','SH','Shanghai','proxy'),(1,'geo-unknown',null,null,null,'missing_ip')) v(n,uid,country,region,city,resolution)`,
      [projectId],
    );
    await client.query(
      `INSERT INTO telemetry.telemetry_events(project_id,environment,service,source,received_at,event_id,kind,occurred_at,release,build_id,name,properties,context,policy_version,retain_until)
    SELECT $1,'test','api','server',now()-n*interval '1 minute',gen_random_uuid()::text,'event',now()-n*interval '1 minute','1','api',name,'{}',jsonb_build_object('user_id',uid),'v1',now()+interval '1 day'
    FROM (VALUES (18,'new-a','user_registered'), (17,'new-b','user_registered'), (16,'new-c','user_registered'),
      (15,'new-a','api_key_created'), (14,'new-a','api_request_received'), (13,'new-b','api_request_received'),
      (12,'new-a','recharge_entry_clicked'),(11,'new-a','recharge_amount_selected'),(10,'new-a','payment_method_selected'),(9,'new-a','checkout_started'),(8,'new-a','recharge_credited'),
      (7,'new-b','recharge_entry_clicked'),(6,'new-b','recharge_amount_selected')) v(n,uid,name)`,
      [projectId],
    );
  }
  await writeFile(join(directory, 'session.json'), JSON.stringify({ origin, login, password }), {
    mode: 0o600,
  });
  process.stdout.write(origin + '/admin/\n');
} catch (err) {
  await close();
  throw err;
}
