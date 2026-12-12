import type { OperationOptions, ProductAccess } from './index.js';
import type { Properties } from '../../protocol/src/types.js';

export type Alias = { namespace: string; external_id: string };
export type AccountChange =
  | {
      action: 'bind';
      links: (Alias & {
        project_id?: string;
        account_id: string | null;
        expected_account_id: string | null;
      })[];
    }
  | { action: 'merge'; source: string; target: string }
  | { action: 'undo'; change_id: string }
  | {
      action: 'organization';
      organization_id: string;
      properties: Properties;
      members: string[];
      expected_version: number;
    }
  | { action: 'forget'; account_id: string };
export type AccountRead =
  | ({ action: 'resolve'; as_of?: string } & Alias)
  | { action: 'history'; account_id: string }
  | { action: 'profile'; user_id: string; version?: number; as_of?: string }
  | { action: 'behavior'; property?: string; account_id: string; from: string; to: string }
  | { action: 'organization'; organization_id: string }
  | { action: 'erasure'; job_id: string };
export interface AccountStore {
  manage(
    scopes: { projectId: string; environment: string }[],
    actor: string,
    input: AccountChange,
    op: OperationOptions,
  ): Promise<Record<string, unknown>>;
  read(
    access: ProductAccess,
    input: AccountRead,
    op: OperationOptions,
  ): Promise<Record<string, unknown>>;
}
