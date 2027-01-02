import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { startPostgres } from '../../tests/support/postgres.js';
import { migrate } from '../../packages/storage-postgres/src/index.js';

test('rolling back the report migration restores the sole original function and grants without replaying data', async () => {
  const pg = await startPostgres();
  try {
    const sql = (input: string) =>
      execFileSync(join(pg.bin, 'psql'), [pg.url, '-XqAt', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
        input,
        encoding: 'utf8',
        stdio: 'pipe',
      }).trim();
    const prepare = readFileSync('ops/production/prepare-query-rollback.sql', 'utf8');
    const state =
      "SELECT pg_get_functiondef(oid),proacl,proowner FROM pg_proc WHERE pronamespace='telemetry'::regnamespace AND proname='find_events_tx';";
    await migrate(pg.url);
    expect(() => sql(prepare)).toThrow();
    const args = sql(
      "SELECT string_agg(arg, ', ' ORDER BY n) FROM pg_proc, unnest(string_to_array(pg_get_function_arguments(oid), ', ')) WITH ORDINALITY a(arg,n) WHERE proname='find_events_tx' AND n<=38;",
    );
    sql(`SET ROLE telemetry_owner;
      DROP FUNCTION telemetry.find_events_tx;
      DROP INDEX telemetry.telemetry_early_occurrence_idx;
      CREATE FUNCTION telemetry.find_events_tx(${args}) RETURNS int LANGUAGE sql AS 'SELECT 17';
      REVOKE ALL ON FUNCTION telemetry.find_events_tx FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION telemetry.find_events_tx TO telemetry_query;`);
    const previous = sql(state);
    const undo = sql(prepare);
    await migrate(pg.url);
    await migrate(pg.url);
    expect(sql("SELECT pronargs FROM pg_proc WHERE proname='find_events_tx'")).toBe('42');
    sql(
      'CREATE TABLE public.durable(id integer); INSERT INTO public.durable VALUES (7); GRANT EXECUTE ON FUNCTION telemetry.find_events_tx TO PUBLIC;',
    );
    const changed = sql(state);
    expect(() => sql(undo)).toThrow();
    expect(sql(state)).toBe(changed);
    sql('REVOKE EXECUTE ON FUNCTION telemetry.find_events_tx FROM PUBLIC;');
    sql(undo);
    expect(sql(state)).toBe(previous);
    expect(sql("SELECT to_regclass('telemetry.telemetry_early_occurrence_idx') IS NULL")).toBe('t');
    expect(() => sql(undo)).toThrow();
    await migrate(pg.url);
    expect(sql("SELECT pronargs FROM pg_proc WHERE proname='find_events_tx'")).toBe('42');
    expect(sql('TABLE public.durable')).toBe('7');
  } finally {
    await pg.stop();
  }
});
