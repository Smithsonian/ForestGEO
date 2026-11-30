import type { PreconditionFailure } from '@/lib/ctfs-export/precondition';

export const SHORTFALL_KIND = 'insufficient-exportable-rows' satisfies PreconditionFailure['kind'];

/** Query param a real publish sets once the operator has confirmed the shortfall (#545). */
export const SHORTFALL_ACKNOWLEDGED_PARAM = 'acknowledgeShortfall';
export const SHORTFALL_ACKNOWLEDGED_VALUE = 'true';

export const SHORTFALL_CONFIRMATION_REQUIRED_ERROR = 'Most of this census would not be published. Confirm the shortfall to continue.';

/** The 409 body the export route returns for an unacknowledged shortfall. */
export interface ShortfallConfirmationBody {
  error: string;
  confirmationRequired: typeof SHORTFALL_KIND;
  exportableCount: number;
  totalActiveCount: number;
  reasons: PreconditionFailure[];
}

export function isShortfallConfirmationBody(body: unknown): body is ShortfallConfirmationBody {
  if (typeof body !== 'object' || body === null) return false;
  const candidate = body as Partial<ShortfallConfirmationBody>;
  return candidate.confirmationRequired === SHORTFALL_KIND && typeof candidate.exportableCount === 'number' && typeof candidate.totalActiveCount === 'number';
}

export function shortfallConfirmationLabel(exportableCount: number, totalActiveCount: number): string {
  return `I understand only ${exportableCount} of ${totalActiveCount} measurements will be published`;
}

/** The shortfall first, so it is the first thing read; other warnings keep their order. */
export function orderShortfallFirst<T extends { kind: string }>(warnings: readonly T[]): T[] {
  return [...warnings.filter(warning => warning.kind === SHORTFALL_KIND), ...warnings.filter(warning => warning.kind !== SHORTFALL_KIND)];
}
