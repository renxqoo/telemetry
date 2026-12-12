import { positiveInteger, type PartitionTiers } from './options.js';

type Query = (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, any>[] }>;
interface Move {
  name: string;
  space: string;
  destination: string;
}
function validSpace(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(value) && value !== 'pg_global';
}
export function validateTiers(value: PartitionTiers) {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).some(
      (key) =>
        !['hotDays', 'hotTablespace', 'coldTablespace', 'maxPartitions', 'mode'].includes(key),
    ) ||
    !validSpace(value.hotTablespace) ||
    !validSpace(value.coldTablespace) ||
    value.coldTablespace === value.hotTablespace ||
    !['balance', 'preview', 'restore'].includes(value.mode)
  )
    throw new Error('Invalid partition tier policy');
  positiveInteger(value.hotDays, 'hotDays', 3660);
  positiveInteger(value.maxPartitions, 'maxPartitions', 100);
}
function identifier(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

const inventory = `SELECT c.relname AS name,s.spcname AS space,i.inhparent='telemetry.telemetry_events'::regclass AS events
 FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid
 JOIN pg_database d ON d.datname=current_database()
 JOIN pg_tablespace s ON s.oid=coalesce(nullif(c.reltablespace,0),d.dattablespace)
 WHERE i.inhparent IN ('telemetry.telemetry_events'::regclass,'telemetry.trace_spans'::regclass)
 AND NOT i.inhdetachpending AND c.relnamespace='telemetry'::regnamespace AND c.relowner=current_user::regrole`;

export async function tierPlan(query: Query, policy: PartitionTiers, day: Date) {
  const spaces = [policy.hotTablespace, policy.coldTablespace];
  const checked = await query(
    `SELECT s.spcname FROM pg_tablespace s JOIN pg_database d ON d.datname=current_database()
  WHERE s.spcname=ANY($1) AND (s.oid=d.dattablespace OR has_tablespace_privilege(s.oid,'CREATE'))`,
    [spaces],
  );
  if (checked.rows.length !== 2) throw new Error('Missing tablespace or CREATE privilege');
  const rows = (await query(inventory + ' ORDER BY right(c.relname,8),c.relname')).rows;
  const cutoff = day.getTime() - policy.hotDays * 86400000;
  const moves: Move[] = [];
  for (const { name, space, events } of rows) {
    if (!(events ? /^events_[0-9]{8}$/ : /^spans_[0-9]{8}$/).test(name))
      throw new Error('Unexpected partition name');
    if (!spaces.includes(space))
      throw new Error('Partition outside configured tablespaces: ' + name);
    const stamp = name.slice(-8);
    const start = Date.parse(
      stamp.slice(0, 4) + '-' + stamp.slice(4, 6) + '-' + stamp.slice(6, 8) + 'T00:00:00Z',
    );
    if (!Number.isFinite(start)) throw new Error('Invalid partition date');
    const destination =
      policy.mode === 'restore' || start >= cutoff ? policy.hotTablespace : policy.coldTablespace;
    if (space !== destination) moves.push({ name, space, destination });
  }
  return moves;
}

export async function movePartition(query: Query, move: Move) {
  const table = 'telemetry.' + identifier(move.name);
  await query('LOCK TABLE ONLY ' + table + ' IN ACCESS EXCLUSIVE MODE NOWAIT');
  const check = await query(inventory + ' AND c.relname=$1 AND s.spcname=$2', [
    move.name,
    move.space,
  ]);
  if (check.rows.length !== 1) throw new Error('Partition changed during maintenance');
  const indexes = await query(
    `SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    JOIN pg_database d ON d.datname=current_database()
    JOIN pg_tablespace s ON s.oid=coalesce(nullif(c.reltablespace,0),d.dattablespace)
    WHERE i.indrelid=$1::regclass AND s.spcname=$2 ORDER BY c.relname`,
    [table, move.space],
  );
  const dest = ' SET TABLESPACE ' + identifier(move.destination);
  await query('ALTER TABLE ' + table + dest);
  for (const { name } of indexes.rows)
    await query('ALTER INDEX telemetry.' + identifier(name) + dest);
}
