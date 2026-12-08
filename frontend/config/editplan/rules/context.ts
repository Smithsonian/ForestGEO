import ConnectionManager from '@/lib/db/connectionmanager';
import { EditPlanDataType } from '../types';

export interface AttributeLinkChange {
  currentCodes: readonly string[];
  restoredCodes: readonly string[];
}

export interface RuleContext {
  cm: ConnectionManager;
  schema: string;
  transactionID?: string;
  dataType: EditPlanDataType;
  plotID: number;
  censusID: number;
  oldRow: Record<string, unknown>;
  newRow: Record<string, unknown>;
  changedFields: Set<string>;
  /** Set only by an undo: the stored links now and the links it restores, which can differ from what the code text says. */
  attributeLinkChange?: AttributeLinkChange;
}

export class SpeciesNotFoundError extends Error {
  constructor(public code: string) {
    super(`Species not found: ${code}`);
    this.name = 'SpeciesNotFoundError';
  }
}
