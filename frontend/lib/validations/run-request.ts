import { z } from 'zod';
import { isValidSchema } from '@/lib/db/sqlsecurity';
import { VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH } from '@/config/validation-runner-utils';
import type { ValidationRunUpdate } from '@/lib/validations/run-records';

const MYSQL_SIGNED_INT_MAX = 2_147_483_647;

const schemaName = z.string().refine(isValidSchema);
const rowID = z.number().int().positive().max(MYSQL_SIGNED_INT_MAX);
const stepCount = z.number().int().nonnegative().max(MYSQL_SIGNED_INT_MAX);

const CreateRunBody = z
  .object({
    schema: schemaName,
    plotID: rowID,
    censusID: rowID,
    totalSteps: stepCount.optional(),
    heartbeat: z.literal(true).optional()
  })
  .strict();

const HeartbeatBody = z.object({ schema: schemaName, runID: rowID, heartbeat: z.literal(true) }).strict();

const UpdateBody = z
  .object({
    schema: schemaName,
    runID: rowID,
    currentStep: z.string().max(VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH).optional(),
    completedSteps: stepCount.optional(),
    failedSteps: stepCount.optional(),
    errorMessages: z.array(z.string()).optional(),
    status: z.enum(['completed', 'failed', 'cancelled']).optional()
  })
  .strict();

export interface CreateRunRequest {
  schema: string;
  plotID: number;
  censusID: number;
  totalSteps: number;
  declaresHeartbeat: boolean;
}

export type RunPatchRequest =
  | { kind: 'heartbeat'; schema: string; runID: number }
  | { kind: 'update'; schema: string; runID: number; update: ValidationRunUpdate };

export type RunRequestParseResult<T> = { ok: true; data: T } | { ok: false };

const REFUSED = { ok: false } as const;

/** Shapes accepted by POST /api/validations/run. Anything else is refused before any statement on validation_runs. */
export function parseCreateRunBody(raw: unknown): RunRequestParseResult<CreateRunRequest> {
  const parsed = CreateRunBody.safeParse(raw);
  if (!parsed.success) return REFUSED;
  const { schema, plotID, censusID, totalSteps, heartbeat } = parsed.data;
  return { ok: true, data: { schema, plotID, censusID, totalSteps: totalSteps ?? 0, declaresHeartbeat: heartbeat === true } };
}

/** A PATCH is either a heartbeat and nothing else, or an update with at least one field and no heartbeat. */
export function parseRunPatchBody(raw: unknown): RunRequestParseResult<RunPatchRequest> {
  const heartbeat = HeartbeatBody.safeParse(raw);
  if (heartbeat.success) return { ok: true, data: { kind: 'heartbeat', schema: heartbeat.data.schema, runID: heartbeat.data.runID } };

  const parsed = UpdateBody.safeParse(raw);
  if (!parsed.success) return REFUSED;
  const { schema, runID, ...update } = parsed.data;
  if (Object.keys(update).length === 0) return REFUSED;
  return { ok: true, data: { kind: 'update', schema, runID, update } };
}
