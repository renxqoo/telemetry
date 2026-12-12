import { redactText, type Properties } from '../../protocol/src/index.js';
import { StoreError, type CanonicalBatch } from '../../storage-contract/src/index.js';
import type { Budget, Connection } from './connections.js';
import type { ProductStoreRuntime } from './product.js';

type Update = {
  user_id: string;
  latest: Properties;
  first: Properties;
  increments: Record<string, number>;
  additions: Record<string, string[]>;
};
export async function applyAutoProfiles(
  runtime: ProductStoreRuntime,
  connection: Connection,
  budget: Budget,
  batch: CanonicalBatch,
  fresh?: Set<string>,
) {
  const { scope, autoProfiles } = batch;
  if (!autoProfiles || scope.source !== 'server') return;
  const updates = new Map<string, Update>();
  for (const { payload: e } of batch.events) {
    const user = e.context?.user_id;
    if (!user || e.kind !== 'event' || (fresh && !fresh.has(e.id))) continue;
    for (const rule of autoProfiles.rules) {
      if (rule.service !== scope.service || rule.event !== e.name) continue;
      const raw =
        rule.property && Object.hasOwn(e.properties, rule.property)
          ? e.properties[rule.property]
          : null;
      if (rule.op !== 'count' && raw == null) continue;
      const value =
        typeof raw === 'string' ? redactText(raw, rule.op === 'add' ? 128 : 256).value : raw;
      if (rule.op === 'add' && (typeof value !== 'string' || !value)) continue;
      let patch = updates.get(user);
      if (!patch) {
        patch = { user_id: user, latest: {}, first: {}, increments: {}, additions: {} };
        updates.set(user, patch);
      }
      const field = rule.field;
      if (rule.op === 'count')
        patch.increments[field] =
          (Object.hasOwn(patch.increments, field) ? patch.increments[field]! : 0) + 1;
      else if (rule.op === 'first' && !Object.hasOwn(patch.first, field))
        patch.first[field] = value!;
      else if (rule.op === 'last') patch.latest[field] = value!;
      else if (rule.op === 'add' && typeof value === 'string') {
        if (!Object.hasOwn(patch.additions, field)) patch.additions[field] = [];
        patch.additions[field]!.push(value);
      }
    }
  }
  if (!updates.size) return;
  try {
    const result = await runtime.query(
      connection,
      `WITH updates AS MATERIALIZED (
 SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(user_id text,latest jsonb,first jsonb,increments jsonb,additions jsonb)
 ORDER BY user_id COLLATE "C"
 )
 SELECT profile.out_user_id FROM updates u CROSS JOIN LATERAL telemetry.mutate_user_profile_tx(
 $1,$2,u.user_id,NULL,u.latest,u.first,u.increments,NULL,clock_timestamp(),$4,false,
 jsonb_build_object('actor',$5::text,'add',u.additions)) profile`,
      [
        scope.projectId,
        scope.environment,
        JSON.stringify([...updates.values()]),
        runtime.requireHa,
        'auto:' + autoProfiles.actor,
      ],
      budget,
    );
    if (result.rowCount !== updates.size) throw new StoreError('storage_integrity_error');
  } catch (error) {
    if (error instanceof Error && error.message.includes('profile_limit_exceeded'))
      throw new StoreError('payload_too_large');
    if (error instanceof Error && error.message.includes('profile_field_conflict'))
      throw new StoreError('invalid_request');
    throw error;
  }
}
