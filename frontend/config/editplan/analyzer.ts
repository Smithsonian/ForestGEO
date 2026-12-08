import ConnectionManager from '@/lib/db/connectionmanager';
import ailogger from '@/ailogger';
import type { UserAuthRoles } from '@/config/macros';
import {
  EditPlan,
  EditPlanDataType,
  Effect,
  FieldChange,
  PreviewError,
  RoleForbiddenFieldPreviewError,
  SEVERITY_RANK,
  Severity,
  SpeciesCorrectionSummary
} from './types';
import { applySpeciesRules } from './rules/species';
import { applyTreeStemRules } from './rules/treestem';
import { applyCoordinateRules } from './rules/coordinates';
import { applyAttributeRules, hasSameCodes } from './rules/attributes';
import type { AttributeLinkChange } from './rules/context';
import { assertNonNegativeFields, canonicalizeEditPayload, rejectDisallowedFields, EditSurface, isFieldEditableByRole } from './fieldpolicy';
import { hashPlan } from './planhash';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';
import { DecimalPrecisionMode, fieldChanged } from './storedfieldcomparison';

export class DisallowedFieldError extends Error {
  constructor(public fields: string[]) {
    super(`Disallowed fields: ${fields.join(',')}`);
    this.name = 'DisallowedFieldError';
  }
}

export class TargetNotFoundError extends Error {
  constructor(public targetID: number) {
    super(`target not found in requested plot/census: ${targetID}`);
    this.name = 'TargetNotFoundError';
  }
}

export { TargetNotFoundError as TargetScopeError };

const SURFACE_BY_DATATYPE: Record<EditPlanDataType, EditSurface> = {
  measurementssummary: 'measurementssummary',
  failedmeasurements: 'failedmeasurements'
};

export class RoleForbiddenFieldError extends Error {
  constructor(
    public fields: string[],
    public role: UserAuthRoles | 'unknown'
  ) {
    super(`role ${role} cannot edit fields: ${fields.join(',')}`);
    this.name = 'RoleForbiddenFieldError';
  }
}

export class EditPlanUnapplicableError extends Error {
  constructor(public readonly blockingErrors: PreviewError[]) {
    super(`Edit plan has ${blockingErrors.length} blocking error(s)`);
    this.name = 'EditPlanUnapplicableError';
  }
}

export interface AnalyzeEditOptions {
  role?: UserAuthRoles | null;
  /** Decimals a numeric field is compared and hashed at. Hand edits use the default `grid`; Revisions pass `stored`. */
  decimalPrecision?: DecimalPrecisionMode;
  /** Set only by an undo of a code edit: the exact cmattributes codes it puts back. */
  restoredAttributeCodes?: readonly string[];
}

function roleLabel(role: UserAuthRoles | null | undefined): UserAuthRoles | 'unknown' {
  return role ?? 'unknown';
}

function buildRoleForbiddenError(field: string, role: UserAuthRoles | null | undefined): PreviewError {
  const label = roleLabel(role);
  return {
    kind: 'RoleForbiddenField',
    field,
    role: label,
    message: `${field} can only be edited by global or db admin users.`,
    severity: 'destructive',
    blocking: true
  };
}

function buildRoleForbiddenEffect(error: PreviewError): Effect {
  return {
    id: `AUTH_ROLE_FORBIDDEN_FIELD_${error.field}`,
    severity: 'destructive',
    category: 'validation',
    title: 'Field restricted by role',
    detail: error.message,
    affectedTable: 'authorization',
    affectedRowCount: 1
  };
}

export function isRoleForbiddenPreviewError(error: PreviewError): error is RoleForbiddenFieldPreviewError {
  return error.kind === 'RoleForbiddenField';
}

export function assertEditPlanCanApply(plan: EditPlan): void {
  const roleErrors = (plan.errors ?? []).filter(isRoleForbiddenPreviewError).filter(error => error.blocking);
  if (roleErrors.length > 0) {
    throw new RoleForbiddenFieldError(
      roleErrors.map(e => e.field),
      roleErrors[0].role
    );
  }
  if (plan.canApply === false) {
    throw new EditPlanUnapplicableError((plan.errors ?? []).filter(e => e.blocking));
  }
}

export async function analyzeEdit(
  cm: ConnectionManager,
  schema: string,
  dataType: EditPlanDataType,
  plotID: number,
  censusID: number,
  targetID: number,
  rawNewRow: Record<string, unknown>,
  transactionID?: string,
  options: AnalyzeEditOptions = {}
): Promise<EditPlan> {
  const surface = SURFACE_BY_DATATYPE[dataType];
  const newRow = canonicalizeEditPayload(surface, rawNewRow);
  assertNonNegativeFields(newRow);
  const disallowed = rejectDisallowedFields(surface, newRow);
  if (disallowed) throw new DisallowedFieldError(disallowed);

  const tLoadStart = performance.now();
  const oldRow = await loadCurrentRow(cm, schema, dataType, plotID, censusID, targetID, transactionID);
  const loadCurrentRowMs = Math.round(performance.now() - tLoadStart);

  const changedFields = new Set<string>();
  const fieldChanges: FieldChange[] = [];
  for (const [field, to] of Object.entries(newRow)) {
    const from = (oldRow as Record<string, unknown>)[field];
    if (fieldChanged(field, from, to, options.decimalPrecision)) {
      changedFields.add(field);
      fieldChanges.push({ field, from, to });
    }
  }

  let attributeLinkChange: AttributeLinkChange | undefined;
  if (options.restoredAttributeCodes) {
    const currentCodes = await loadAttributeLinkCodes(cm, schema, targetID, transactionID);
    attributeLinkChange = { currentCodes, restoredCodes: options.restoredAttributeCodes };
    // The text can already match while the links do not; the writer only restores links for a changed Attributes field.
    if (!changedFields.has('Attributes') && !hasSameCodes(new Set(currentCodes), new Set(options.restoredAttributeCodes))) {
      changedFields.add('Attributes');
      fieldChanges.push({ field: 'Attributes', from: oldRow.Attributes, to: newRow.Attributes });
    }
  }

  const roleErrors = fieldChanges
    .filter(change => !isFieldEditableByRole(change.field, options.role))
    .map(change => buildRoleForbiddenError(change.field, options.role));
  const roleForbiddenEffects = roleErrors.map(buildRoleForbiddenEffect);
  const errors: PreviewError[] = [...roleErrors];

  const ctx = { cm, schema, transactionID, dataType, plotID, censusID, oldRow, newRow, changedFields, attributeLinkChange };
  const effects: Effect[] = [...roleForbiddenEffects];

  let speciesRulesMs = 0;
  let treeStemRulesMs = 0;
  let coordinateRulesMs = 0;
  let attributeRulesMs = 0;
  let speciesCorrection: SpeciesCorrectionSummary | undefined;

  // Measurement rules (R1a, R2, R3, R4, R5) surface cross-row and identity
  // ramifications on fully-resolved coremeasurements rows. Failed measurements
  // (StemGUID IS NULL) carry no species/tree/stem/cmattributes linkage, so the
  // rule triggers (SpeciesCode / TreeTag / StemTag / QuadratName / StemLocalX /
  // StemLocalY / Attributes) do not appear on the failed-row surface at all.
  // Their edits are genuinely row-local: a failed-row change writes only to
  // coremeasurements raw columns via writeFailedMeasurements. Skip the rule
  // dispatch entirely so the contract is explicit, rather than relying on every
  // rule to silently return [] for a data shape it was never designed to see.
  if (dataType === 'measurementssummary' && roleErrors.length === 0) {
    let s = performance.now();
    const speciesResult = await applySpeciesRules(ctx);
    speciesRulesMs = Math.round(performance.now() - s);
    effects.push(...speciesResult.effects);
    errors.push(...speciesResult.errors);
    speciesCorrection = speciesResult.speciesCorrection;

    s = performance.now();
    const treeStem = await applyTreeStemRules(ctx);
    treeStemRulesMs = Math.round(performance.now() - s);
    effects.push(...treeStem.effects);
    errors.push(...treeStem.errors);

    s = performance.now();
    effects.push(...(await applyCoordinateRules(ctx)));
    coordinateRulesMs = Math.round(performance.now() - s);

    s = performance.now();
    effects.push(...(await applyAttributeRules(ctx)));
    attributeRulesMs = Math.round(performance.now() - s);
  }

  ailogger.info('analyzeEdit-timing', {
    dataType,
    targetID,
    changedFields: [...changedFields],
    loadCurrentRowMs,
    speciesRulesMs,
    treeStemRulesMs,
    coordinateRulesMs,
    attributeRulesMs
  });

  const effectSeverity = effects.reduce<Severity>((max, e) => (SEVERITY_RANK[e.severity] > SEVERITY_RANK[max] ? e.severity : max), 'info');
  const errorSeverity = errors.reduce<Severity>((max, e) => (SEVERITY_RANK[e.severity] > SEVERITY_RANK[max] ? e.severity : max), 'info');
  const maxSeverity: Severity = SEVERITY_RANK[errorSeverity] > SEVERITY_RANK[effectSeverity] ? errorSeverity : effectSeverity;

  const plan: EditPlan = {
    dataType,
    targetID,
    fieldChanges,
    effects,
    errors,
    canApply: errors.length === 0,
    maxSeverity,
    planHash: '',
    generatedAt: new Date().toISOString(),
    ...(speciesCorrection ? { speciesCorrection } : {})
  };
  plan.planHash = hashPlan(plan, options.decimalPrecision);
  return plan;
}

async function loadAttributeLinkCodes(cm: ConnectionManager, schema: string, coreMeasurementID: number, transactionID?: string): Promise<string[]> {
  const rows: Array<{ Code: string }> = await cm.executeQuery(
    safeFormatQuery(schema, `SELECT Code FROM ??.cmattributes WHERE CoreMeasurementID = ? ORDER BY CMAID`),
    [coreMeasurementID],
    transactionID
  );
  return rows.map(row => row.Code);
}

async function loadCurrentRow(
  cm: ConnectionManager,
  schema: string,
  dataType: EditPlanDataType,
  plotID: number,
  censusID: number,
  targetID: number,
  transactionID?: string
): Promise<Record<string, unknown>> {
  if (dataType === 'failedmeasurements') {
    const rows = await cm.executeQuery(
      safeFormatQuery(
        schema,
        `SELECT
           cm.CoreMeasurementID,
           cm.CensusID,
           c.PlotID,
           cm.RawTreeTag AS Tag,
           cm.RawStemTag AS StemTag,
           cm.RawSpCode AS SpCode,
           cm.RawQuadrat AS Quadrat,
           cm.RawX AS X,
           cm.RawY AS Y,
           cm.MeasuredDBH AS DBH,
           cm.MeasuredHOM AS HOM,
           cm.MeasurementDate AS Date,
           cm.RawCodes AS Codes,
           cm.RawComments AS Comments
         FROM ??.coremeasurements cm
         JOIN ??.census c ON c.CensusID = cm.CensusID
         WHERE cm.CoreMeasurementID = ? AND cm.CensusID = ? AND c.PlotID = ? AND cm.StemGUID IS NULL AND cm.IsActive = 1
         LIMIT 1`
      ),
      [targetID, censusID, plotID],
      transactionID
    );
    if (!rows.length) throw new TargetNotFoundError(targetID);
    return rows[0];
  }

  const rows = await cm.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT
         cm.CoreMeasurementID,
         cm.CensusID,
         c.PlotID,
         cm.MeasurementDate,
         cm.MeasuredDBH,
         cm.MeasuredHOM,
         cm.Description,
         cm.RawCodes AS Attributes,
         t.TreeTag,
         t.TreeID,
         sp.SpeciesCode,
         sp.SpeciesID,
         s.StemTag,
         s.StemGUID,
         s.LocalX AS StemLocalX,
         s.LocalY AS StemLocalY,
         COALESCE(cm.RawPlotX, s.PlotX) AS StemPlotX,
         COALESCE(cm.RawPlotY, s.PlotY) AS StemPlotY,
         q.QuadratName
       FROM ??.coremeasurements cm
       JOIN ??.census c ON c.CensusID = cm.CensusID
       LEFT JOIN ??.stems s ON s.StemGUID = cm.StemGUID
       LEFT JOIN ??.trees t ON t.TreeID = s.TreeID
       LEFT JOIN ??.species sp ON sp.SpeciesID = t.SpeciesID
       LEFT JOIN ??.quadrats q ON q.QuadratID = s.QuadratID
       WHERE cm.CoreMeasurementID = ? AND cm.CensusID = ? AND c.PlotID = ? AND cm.StemGUID IS NOT NULL AND cm.IsActive = 1
       LIMIT 1`
    ),
    [targetID, censusID, plotID],
    transactionID
  );
  if (!rows.length) throw new TargetNotFoundError(targetID);
  return rows[0];
}
