export interface PostgresStoreOptions {
  connectionString: string;
  profile: 'development' | 'ha';
  role: 'collector' | 'query' | 'worker';
  instanceId: string;
  nodeId: string;
  cleanupConnectionString?: string;
  physicalNodes?: { id: string; connectionString: string; cleanupConnectionString: string }[];
  maxConnections?: number;
  maxCleanupConnections?: number;
  poolWaitMs?: number;
  initialPoolWaitMs?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  commitTimeoutMs?: number;
  responseReserveMs?: number;
  cleanupTimeoutMs?: number;
  maxPendingCleanup?: number;
  requireTls?: boolean;
  onIncident?: (incident: { code: string; nodeId: string; pending: number }) => void;
}

export interface MigrationOptions {
  initialPoolWaitMs?: number;
  requireTls?: boolean;
}

export interface PartitionTiers {
  hotDays: number;
  hotTablespace: string;
  coldTablespace: string;
  maxPartitions: number;
  mode: 'preview' | 'balance' | 'restore';
}
export interface MaintenanceOptions extends MigrationOptions {
  partitionTiers?: PartitionTiers;
  prebuildDays?: number;
  batchSize?: number;
  deadlineAtMs?: number;
  lockTimeoutMs?: number;
}

export interface MaintenanceResult {
  acquired: boolean;
  partitionsCreated: number;
  partitionsDropped: number;
  tiers?: { candidates: number; moved: string[] };
  eventsDeleted: number;
  spansDeleted: number;
  replaysDeleted?: number;
  spanReceiptsDeleted: number;
  receiptsDeleted: number;
  auditsDeleted: number;
  traceAuditsDeleted: number;
  rollupsCompacted?: number;
  rollupsDeleted?: number;
  identityHistoryDeleted?: number;
  sourceMapsDeleted?: number;
  alertDeliveriesDeleted?: number;
}

export function positiveInteger(value: number, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new Error(`Invalid ${name}`);
  return value;
}
