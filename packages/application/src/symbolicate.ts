import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import type { StoredEvent } from '../../protocol/src/types.js';
import type { OperationOptions, SourceMapStore } from '../../storage-contract/src/index.js';

const unzip = promisify(gunzip);
const maxMapBytes = 16 * 1024 * 1024;

export async function symbolicateStoredEvents(
  events: StoredEvent[],
  sourcemaps: SourceMapStore | undefined,
  operation: OperationOptions,
): Promise<StoredEvent[]> {
  if (!sourcemaps || !events.length) return events;
  const groups = new Map<
    string,
    {
      projectId: string;
      service: string;
      release: string;
      buildId: string;
      files: Set<string>;
      events: StoredEvent[];
    }
  >();
  const cloned = events.map((event) => structuredClone(event));
  for (const event of cloned) {
    if (!event.error || !event.error.frames.length) continue;
    const key = `${event.project_id}\0${event.service}\0${event.release}\0${event.build_id}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        projectId: event.project_id,
        service: event.service,
        release: event.release,
        buildId: event.build_id,
        files: new Set(),
        events: [],
      };
      groups.set(key, group);
    }
    for (const frame of event.error.frames) {
      if (frame.line !== undefined && frame.column !== undefined) group.files.add(frame.file);
    }
    group.events.push(event);
  }

  for (const group of groups.values()) {
    if (!group.files.size) continue;
    const rawMaps = await sourcemaps.getMapsForBuild(
      group.projectId,
      group.service,
      group.release,
      group.buildId,
      [...group.files],
      operation,
    );
    if (!rawMaps.size) continue;
    const parsedMaps = new Map<string, TraceMap>();
    for (const [filePath, gzBytes] of rawMaps) {
      try {
        const plain = await unzip(gzBytes, { maxOutputLength: maxMapBytes });
        const json = JSON.parse(plain.toString('utf8')) as ConstructorParameters<
          typeof TraceMap
        >[0];
        parsedMaps.set(filePath, new TraceMap(json));
      } catch {
        continue;
      }
    }
    for (const event of group.events) {
      if (!event.error) continue;
      for (const frame of event.error.frames) {
        if (frame.line === undefined || frame.column === undefined) continue;
        const map = parsedMaps.get(frame.file);
        if (!map) continue;
        const resolved = originalPositionFor(map, { line: frame.line, column: frame.column });
        if (resolved.source !== null && resolved.line !== null && resolved.column !== null) {
          frame.file = resolved.source;
          frame.line = resolved.line;
          frame.column = resolved.column;
          if (resolved.name) frame.function = resolved.name;
        }
      }
    }
  }
  return cloned;
}
