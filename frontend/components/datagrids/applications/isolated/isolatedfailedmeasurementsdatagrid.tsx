'use client';

import React, { createContext, RefObject, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { FailedMeasurementsGridColumns, preprocessor } from '@/components/client/datagridcolumns';
import IsolatedDataGridCommons from '@/components/datagrids/isolateddatagridcommons';
import { useOrgCensusContext, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import { GridColDef, GridRowModel, useGridApiRef } from '@mui/x-data-grid';
import { FailedMeasurementsRDS } from '@/lib/db/definitions/core';
import { EditMeasurements } from '@/components/datagrids/measurementscommons';
import { Box, Button, Chip, Stack, Tooltip, Typography } from '@mui/joy';
import { failureErrorMapping } from '@/config/datagridhelpers';
import { DatePicker } from '@mui/x-date-pickers';
import moment from 'moment/moment';
import { toCalendarDayString } from '@/config/dateformats';
import { GridApiCommunity } from '@mui/x-data-grid/internals';
import { FORM_CHOICE_LISTS, FormChoiceEditCell, FormChoicesContext, formChoiceList } from '@/components/client/clientmacros';
import { ChoiceNotices } from '@/components/client/choicenotices';
import { choiceScopeForSelection, invalidateChoices } from '@/lib/query/selectOptions';
import { useSelectOptions } from '@/lib/query/useSelectOptions';
import ailogger from '@/ailogger';
import { invalidateAfter } from '@/lib/query';
import ValidationCheckModal from '@/components/client/modals/validationcheckmodal';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import { useEditPreviewFlow } from '@/app/hooks/useEditPreviewFlow';
import PreviewDialog from '@/components/editplan/previewdialog';
import UndoToast, { UndoRevertOutcome } from '@/components/editplan/undotoast';
import { buildEditableFieldsDiffWithMetaForSurface, revertEditAndRefresh } from '@/components/datagrids/measurementscommonsutils';
import { FIELD_ALIASES_BY_SURFACE, isFieldEditableOnSurface } from '@/config/editplan/fieldpolicy';
import { RowSaveFinalizationError } from '@/components/datagrids/rowsaveerror';
import { EditFlowPersistResult } from '@/config/datagridhelpers';

// The date picker reads local fields, so a stored calendar day becomes local midnight of that day.
export const dayToPickerMoment = (day: string | null) => (day ? moment(day, 'YYYY-MM-DD', true) : null);

interface IsolatedFailedMeasurementsDataGridProps {
  onRowReingested?: () => void;
}

function normalizeFailureText(value?: string | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function hasStoredCurrentIngestionFailures(row: Pick<FailedMeasurementsRDS, 'currentFailureReasons' | 'failureReasons'>): boolean {
  const storedReasons = normalizeFailureText(row.currentFailureReasons) || normalizeFailureText(row.failureReasons);
  return storedReasons !== '' && storedReasons !== 'Ready for reingestion';
}

// Must match the GROUP_CONCAT separator in buildFailedMeasurementsSelectQuery (config/measurementerrors.ts).
export const STORED_FAILURE_REASON_SEPARATOR = '; ';
export const COMPUTED_FAILURE_REASON_SEPARATOR = '|';

function splitFailureReasons(reasons: string, separator: string): string[] {
  return reasons
    .split(separator)
    .map(reason => reason.trim())
    .filter(reason => reason !== '');
}

export function listFailureReasons(row: FailedMeasurementsRDS, computeFailureReasons: (row: FailedMeasurementsRDS) => string): string[] {
  if (hasStoredCurrentIngestionFailures(row)) {
    const storedReasons = normalizeFailureText(row.currentFailureReasons) || normalizeFailureText(row.failureReasons);
    return splitFailureReasons(storedReasons, STORED_FAILURE_REASON_SEPARATOR);
  }
  return splitFailureReasons(computeFailureReasons(row), COMPUTED_FAILURE_REASON_SEPARATOR);
}

// Prefix match because the catalog text for FIELD_TOO_LONG is rewritten per field ("TreeTag exceeds maximum length of 20 characters").
function fieldsForFailureReason(reason: string): string[] {
  const matchingEntry = Object.entries(failureErrorMapping).find(([mappedReason]) => reason.startsWith(mappedReason));
  return matchingEntry ? matchingEntry[1] : [];
}

export function failureReasonForField(reasons: string[], field: string): string | null {
  return reasons.find(reason => fieldsForFailureReason(reason).includes(field)) ?? null;
}

export function isReadyForReingestion(row: FailedMeasurementsRDS, computeFailureReasons: (row: FailedMeasurementsRDS) => string): boolean {
  if (hasStoredCurrentIngestionFailures(row)) {
    return false;
  }

  return computeFailureReasons(row).length === 0;
}

export function formatDetailedFailureDescription(description?: string | null): string {
  const rawDescription = normalizeFailureText(description);
  if (!rawDescription) {
    return '';
  }

  if (rawDescription.startsWith('Measurement insert skipped: source row resolved to multiple candidate measurements')) {
    return 'Row matches two or more stems/trees.';
  }

  if (rawDescription.includes('already exists in a different quadrat')) {
    return 'Tree/stem already exists in a different quadrat for this census.';
  }

  if (rawDescription.startsWith('Stem resolution failed: no active stem matched')) {
    return 'Row could not be matched to a single stem in this census.';
  }

  if (rawDescription.startsWith('Invalid species code:')) {
    const speciesMatch = rawDescription.match(/Invalid species code: "([^"]+)"/);
    return speciesMatch ? `Species code "${speciesMatch[1]}" was not found.` : 'Species code was not found.';
  }

  if (rawDescription.startsWith('Measurement insert skipped: ')) {
    return rawDescription.replace(/^Measurement insert skipped:\s*/, '');
  }

  if (rawDescription.startsWith('Stem resolution failed: ')) {
    return rawDescription.replace(/^Stem resolution failed:\s*/, '');
  }

  return rawDescription;
}

const WAITING_FOR_CHOICES = 'Waiting for choices to check this row.';

const membershipLists = {
  spCode: 'species',
  quadrat: 'quadrats',
  codes: 'attributes'
} as const;

type MembershipField = keyof typeof membershipLists;
type Membership = Record<MembershipField, Set<string> | undefined>;

function comparable(field: MembershipField, value: string) {
  return field === 'codes' ? value.trim() : value.trim().toLowerCase();
}

function membershipSet(field: MembershipField, options: string[] | undefined) {
  return options && new Set(options.map(value => comparable(field, value)));
}

function choiceMembership(membership: Membership, field: MembershipField, value: string) {
  const available = membership[field];
  return available ? (available.has(comparable(field, value)) ? 'member' : 'absent') : 'unknown';
}

function splitFailedCodes(value?: string) {
  return (value ?? '')
    .split(';')
    .map(code => code.trim())
    .filter(Boolean);
}

function computeFailedReasons(row: FailedMeasurementsRDS, membership: Membership) {
  const reasons: string[] = [];
  let unknownField: MembershipField | undefined;
  const check = (field: MembershipField, values: string[], invalidReason: string) => {
    const checks = values.map(value => choiceMembership(membership, field, value));
    if (checks.includes('unknown')) unknownField ??= field;
    if (checks.includes('absent')) reasons.push(invalidReason);
  };

  if (row.spCode?.trim()) check('spCode', [row.spCode], 'SpCode invalid');
  else reasons.push('SpCode missing');

  if (row.quadrat?.trim()) check('quadrat', [row.quadrat], 'Quadrat invalid');
  else reasons.push('Quadrat missing');

  if (row.x == null || row.x === -1) reasons.push('Missing X');
  if (row.y == null || row.y === -1) reasons.push('Missing Y');

  const hasCodes = !!row.codes?.trim();
  const hasValidMeasurements = row.dbh != null && row.dbh > 0 && row.hom != null && row.hom > 0;
  if (!hasValidMeasurements) {
    if (!hasCodes && (row.dbh == null || row.dbh === -1)) reasons.push('Missing Codes and DBH');
    if (!hasCodes && (row.hom == null || row.hom === -1)) reasons.push('Missing Codes and HOM');
    check('codes', splitFailedCodes(row.codes), 'Invalid Codes');
  }

  const sentinel = new Date('1900-01-01');
  if (row.date && new Date(row.date).getTime() === sentinel.getTime()) reasons.push('Missing Date');

  return { reasons, unknownField };
}

function failedEditDecision(newRow: GridRowModel, oldRow: GridRowModel, membership: Membership) {
  const { diff: editableDiff, roundedNoOpFields } = buildEditableFieldsDiffWithMetaForSurface(newRow, oldRow, 'failedmeasurements');
  const effectiveRow = { ...newRow };
  if (roundedNoOpFields.length > 0) {
    const aliases = FIELD_ALIASES_BY_SURFACE.failedmeasurements;
    for (const rawKey of Object.keys(newRow)) {
      const canonicalField = aliases[rawKey] ?? rawKey;
      if (roundedNoOpFields.includes(canonicalField)) effectiveRow[rawKey] = oldRow[rawKey];
    }
  }
  const { reasons, unknownField } = computeFailedReasons(effectiveRow, membership);
  return {
    editableDiff,
    roundedNoOpFields,
    effectiveRow,
    reasons: reasons.join(COMPUTED_FAILURE_REASON_SEPARATOR),
    blocked: unknownField !== undefined && reasons.length === 0
  };
}

const currentOptions = ({ options, stale, status }: ReturnType<typeof useSelectOptions>['species']) =>
  !stale && (status === 'ready' || status === 'empty') ? options : undefined;

function useFailedMembership({ species, quadrats, attributes }: ReturnType<typeof useSelectOptions>): Membership {
  const speciesOptions = currentOptions(species);
  const quadratOptions = currentOptions(quadrats);
  const codeOptions = currentOptions(attributes);
  const spCode = useMemo(() => membershipSet('spCode', speciesOptions), [speciesOptions]);
  const quadrat = useMemo(() => membershipSet('quadrat', quadratOptions), [quadratOptions]);
  const codes = useMemo(() => membershipSet('codes', codeOptions), [codeOptions]);
  return useMemo(() => ({ spCode, quadrat, codes }), [spCode, quadrat, codes]);
}

const FailedMembershipContext = createContext<{
  membership: Membership;
  countMismatch: (field: MembershipField, change: number) => void;
}>({ membership: { spCode: undefined, quadrat: undefined, codes: undefined }, countMismatch: () => {} });

const invalidChoiceTooltips = {
  spCode: 'Species code not in species table',
  quadrat: 'Quadrat not in quadrats table',
  codes: 'Code not in attributes table'
};

function FailedReason({ row, field }: { row: FailedMeasurementsRDS; field: string }) {
  const { membership, countMismatch } = useContext(FailedMembershipContext);
  const isMembershipField = field === 'codes' || field === 'spCode' || field === 'quadrat';
  const mismatch =
    isMembershipField && membershipValues(field, String(row[field] ?? '')).some(value => choiceMembership(membership, field, value) === 'absent');
  useEffect(() => {
    if (!isMembershipField || !mismatch) return;
    countMismatch(field, 1);
    return () => countMismatch(field, -1);
  }, [field, isMembershipField, mismatch, countMismatch]);

  const decision = computeFailedReasons(row, membership);
  const reason = failureReasonForField(
    listFailureReasons(row, () => decision.reasons.join(COMPUTED_FAILURE_REASON_SEPARATOR)),
    field
  );
  return (
    <>
      {reason && (
        <Chip variant="soft" color="danger" sx={{ my: 0.5, width: '100%', fontSize: '0.75rem', whiteSpace: 'normal', minHeight: '24px', height: 'auto' }}>
          {reason}
        </Chip>
      )}
      {decision.unknownField === field && <Typography level="body-xs">{WAITING_FOR_CHOICES}</Typography>}
    </>
  );
}

function membershipValues(field: MembershipField, text: string) {
  return field === 'codes' ? splitFailedCodes(text) : text.trim() ? [text] : [];
}

function FailedChoiceValue({ value, field, row }: { value: unknown; field: string; row: FailedMeasurementsRDS }) {
  const { membership } = useContext(FailedMembershipContext);
  const isMembershipField = field === 'codes' || field === 'spCode' || field === 'quadrat';
  const text = String(value ?? '');
  const values = isMembershipField ? membershipValues(field, text) : [];
  const invalid = (item: string) => isMembershipField && choiceMembership(membership, field, item) === 'absent';
  const mismatch = values.some(invalid);

  return (
    <Stack direction="column" sx={{ flex: 1, width: '100%' }}>
      <Box sx={{ display: 'flex', flex: 1, flexWrap: 'wrap', gap: 0.5, width: '100%', my: 0.5 }}>
        {isMembershipField && (field === 'codes' || mismatch) ? (
          values.map((item, index) =>
            invalid(item) ? (
              <Tooltip key={index} title={invalidChoiceTooltips[field]} variant="soft">
                <Chip color="danger" variant="soft" startDecorator={<ErrorOutlineIcon fontSize="small" />}>
                  {item}
                </Chip>
              </Tooltip>
            ) : (
              <Chip key={index} variant="soft">
                {item}
              </Chip>
            )
          )
        ) : (
          <Typography sx={{ whiteSpace: 'normal', lineHeight: 'normal' }}>
            {field === 'date'
              ? (toCalendarDayString(value as FailedMeasurementsRDS['date']) ?? '')
              : ['dbh', 'hom', 'x', 'y'].includes(field)
                ? Number(value).toFixed(2)
                : text || 'null'}
          </Typography>
        )}
      </Box>
      <FailedReason row={row} field={field} />
    </Stack>
  );
}

const columns: GridColDef<FailedMeasurementsRDS>[] = FailedMeasurementsGridColumns.map(column => {
  const isReasonColumn = ['currentFailureReasons', 'description', 'originalFailureReasons', 'failureReasons', 'lastValidatedAt'].includes(column.field);
  const editable = column.editable !== false && isFieldEditableOnSurface('failedmeasurements', column.field);
  const numeric = ['dbh', 'hom', 'x', 'y'].includes(column.field);
  return {
    ...column,
    editable,
    renderCell: params => {
      if (isReasonColumn) {
        const displayValue = column.field === 'description' ? formatDetailedFailureDescription(params.value) : params.value;
        return <Typography sx={{ whiteSpace: 'normal', lineHeight: 'normal' }}>{String(displayValue === '' ? 'null' : (displayValue ?? 'null'))}</Typography>;
      }
      return <FailedChoiceValue row={params.row} field={column.field} value={params.value} />;
    },
    renderEditCell: params => {
      if (isReasonColumn) return null;
      if (column.field === 'date') {
        return (
          <Box sx={{ width: '100%', height: '100%' }}>
            <DatePicker
              sx={{ flex: 1 }}
              label={column.headerName}
              value={dayToPickerMoment(toCalendarDayString(params.value))}
              onChange={newValue => {
                // The picker works in local fields; save the same calendar day it displays.
                params.api.setEditCellValue({ id: params.id, field: params.field, value: newValue ? newValue.format('YYYY-MM-DD') : null });
              }}
              slotProps={{
                textField: {
                  fullWidth: true,
                  variant: 'outlined',
                  sx: {
                    marginTop: 0.5,
                    height: '100%',
                    '& .MuiInputBase-root': {
                      height: '100%'
                    },
                    '& .MuiOutlinedInput-notchedOutline': {
                      top: 0
                    }
                  }
                }
              }}
            />
          </Box>
        );
      }
      return (
        <Box sx={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
          {numeric ? <EditMeasurements params={params} /> : formChoiceList(column.field) ? <FormChoiceEditCell params={params} column={column} /> : null}
          <FailedReason row={{ ...params.row, [column.field]: params.value }} field={column.field} />
        </Box>
      );
    },
    valueFormatter: value => (numeric ? Number(value).toFixed(2) : value),
    preProcessEditCellProps: params => (numeric ? preprocessor(params) : params.props)
  };
});

export default function IsolatedFailedMeasurementsDataGrid({ onRowReingested }: IsolatedFailedMeasurementsDataGridProps = {}) {
  const [refresh, setRefresh] = useState(false);
  const [validationModalOpen, setValidationModalOpen] = useState(false);
  const [validationResults, setValidationResults] = useState<any>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [undoToastOperationID, setUndoToastOperationID] = useState<number | null>(null);
  const [editFlowError, setEditFlowError] = useState<string | null>(null);
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();
  const currentSite = useSiteContext();
  const apiRef = useGridApiRef();

  const activeCensusID = currentCensus?.dateRanges?.[0]?.censusID;

  const editFlow = useEditPreviewFlow({
    schema: currentSite?.schemaName ?? '',
    plotID: currentPlot?.plotID ?? 0,
    censusID: activeCensusID ?? 0,
    dataType: 'failedmeasurements'
  });

  const choices = useSelectOptions(currentSite, currentPlot, currentCensus, 'all');
  const membership = useFailedMembership(choices);
  const [mismatches, setMismatches] = useState({ spCode: 0, quadrat: 0, codes: 0 });
  const countMismatch = useCallback((field: MembershipField, change: number) => {
    setMismatches(counts => ({ ...counts, [field]: counts[field] + change }));
  }, []);
  const mismatchLists = (Object.keys(membershipLists) as MembershipField[]).filter(field => mismatches[field] > 0).map(field => membershipLists[field]);

  const initialFailedMeasurementsRow: FailedMeasurementsRDS = {
    id: 0,
    failedMeasurementID: 0,
    plotID: currentPlot?.plotID,
    censusID: currentCensus?.dateRanges?.[0]?.censusID,
    tag: '',
    stemTag: '',
    spCode: '',
    quadrat: '',
    x: 0,
    y: 0,
    dbh: 0,
    hom: 0,
    date: null,
    codes: '',
    description: '',
    failureReasons: '',
    originalFailureReasons: '',
    currentFailureReasons: '',
    lastValidatedAt: null
  };

  const guardRowSave = useCallback(
    (newRow: GridRowModel, oldRow: GridRowModel) => (failedEditDecision(newRow, oldRow, membership).blocked ? WAITING_FOR_CHOICES : undefined),
    [membership]
  );

  const applyEditViaPreviewFlow = useCallback(
    async (newRow: GridRowModel, oldRow: GridRowModel): Promise<EditFlowPersistResult> => {
      const failedMeasurementID = Number(newRow.failedMeasurementID ?? oldRow.failedMeasurementID);
      if (!Number.isFinite(failedMeasurementID) || failedMeasurementID <= 0) {
        throw new Error('Missing failedMeasurementID for edit');
      }

      const { editableDiff, roundedNoOpFields, effectiveRow, reasons, blocked } = failedEditDecision(newRow, oldRow, membership);
      if (blocked) throw new Error(WAITING_FOR_CHOICES);
      const reingest = reasons.length === 0;
      const choiceScope = choiceScopeForSelection(currentSite, currentPlot, currentCensus);
      const updatedRow: GridRowModel = { ...effectiveRow, failureReasons: reasons, currentFailureReasons: reasons };

      const roundedFieldsList = roundedNoOpFields.join(', ');
      const roundedExplanation = roundedNoOpFields.length > 0 ? `${roundedFieldsList} rounded to the existing value (server stores at fixed precision)` : null;
      const hasEffectiveDiff = Object.keys(editableDiff).length > 0;

      if (!hasEffectiveDiff && reasons.length > 0) {
        // Nothing to persist, and the row still fails validation: no preview/apply, no
        // reingest, no PATCH. (An empty diff with no remaining reasons is real work -
        // reingestion - and falls through to the normal flow below instead.)
        return {
          row: updatedRow,
          changed: false,
          ...(roundedExplanation ? { infoMessage: `No change saved: ${roundedExplanation}.` } : {})
        };
      }

      let editOperationID: number | null = null;
      let persistenceCompleted = false;

      if (hasEffectiveDiff) {
        try {
          const applyResult = await editFlow.beginEdit(failedMeasurementID, editableDiff);
          editOperationID = applyResult.editOperationID;
          persistenceCompleted = true;
        } catch (error: unknown) {
          const err = error instanceof Error ? error : new Error(String(error));
          ailogger.error('Failed to save row via edit preview flow:', err);
          throw err;
        }
      }

      try {
        if (reingest) {
          const reingestResponse = await fetch(`/api/reingestsinglefailure/${currentSite?.schemaName ?? ''}/${failedMeasurementID}`);
          if (!reingestResponse.ok) {
            const errorData = await reingestResponse.json().catch(() => ({ message: `HTTP ${reingestResponse.status}` }));
            throw new Error(errorData.message || `Failed to reingest row: ${reingestResponse.status}`);
          }

          // The reingest is a completed mutation the instant the server confirms it - a
          // failure in a step below (invalidation or onRowReingested)
          // is a partial save, not a plain retryable failure (see the catch block).
          persistenceCompleted = true;

          await invalidateChoices(choiceScope, ['trees', 'stems']);
          await invalidateAfter('reingest', {
            siteSchema: currentSite?.schemaName,
            plotID: currentPlot?.plotID,
            censusID: currentCensus?.dateRanges?.[0]?.censusID
          });

          if (onRowReingested) {
            onRowReingested();
          }
        } else if (editOperationID !== null) {
          setUndoToastOperationID(editOperationID);
        }

        setRefresh(true);
      } catch (error: unknown) {
        const err = error instanceof Error ? error : new Error(String(error));
        const finalError = persistenceCompleted
          ? new RowSaveFinalizationError(`Changes were saved, but ${err.message}`, updatedRow as Record<string, unknown>)
          : err;
        ailogger.error('Failed to finalize row save:', finalError);
        throw finalError;
      }

      return {
        row: updatedRow,
        changed: true,
        ...(roundedExplanation
          ? {
              infoMessage: hasEffectiveDiff
                ? `${roundedExplanation} and was not changed; other edits applied.`
                : `${roundedExplanation}; the row was resubmitted for reingestion.`
            }
          : {})
      };
    },
    [currentSite, currentPlot, currentCensus, membership, onRowReingested, editFlow]
  );

  const handleCheckIfReady = useCallback(async () => {
    if (!currentSite?.schemaName || !currentPlot?.plotID || !currentCensus?.dateRanges?.[0]?.censusID) return;
    setIsValidating(true);
    try {
      const response = await fetch(`/api/validatefailed/${currentSite.schemaName}/${currentPlot.plotID}/${currentCensus.dateRanges[0].censusID}`);
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
        throw new Error(errorData.error || `Validation check failed: ${response.status}`);
      }
      const results = await response.json();
      setValidationResults(results);
      setValidationModalOpen(true);
      setRefresh(true);
    } catch (error: any) {
      ailogger.error('Validation check failed:', error);
    } finally {
      setIsValidating(false);
    }
  }, [currentSite?.schemaName, currentPlot?.plotID, currentCensus?.dateRanges]);

  return (
    <>
      <ChoiceNotices choices={choices} lists={FORM_CHOICE_LISTS} mismatchLists={mismatchLists} />
      <FormChoicesContext.Provider value={choices}>
        <FailedMembershipContext.Provider value={{ membership, countMismatch }}>
          <IsolatedDataGridCommons
            gridType="failedmeasurements"
            gridColumns={columns}
            refresh={refresh}
            setRefresh={setRefresh}
            initialRow={initialFailedMeasurementsRow}
            fieldToFocus={'tag'}
            dynamicButtons={[
              {
                label: isValidating ? 'Checking...' : 'Check if Ready',
                onClick: handleCheckIfReady,
                tooltip: 'Recompute current validation reasons for failed measurements',
                icon: <CheckCircleOutlineIcon />
              }
            ]}
            defaultHideEmpty={false}
            apiRef={apiRef as RefObject<GridApiCommunity>}
            editFlowOverride={applyEditViaPreviewFlow}
            guardRowSave={guardRowSave}
          />
        </FailedMembershipContext.Provider>
      </FormChoicesContext.Provider>
      {editFlow.dialogState.open && editFlow.dialogState.plan && (
        <PreviewDialog
          plan={editFlow.dialogState.plan}
          busy={editFlow.dialogState.busy}
          wasRefreshed={editFlow.dialogState.wasRefreshed}
          onConfirm={editFlow.confirmDialog}
          onCancel={editFlow.cancelDialog}
        />
      )}
      {undoToastOperationID !== null && (
        <UndoToast
          editOperationID={undoToastOperationID}
          onUndo={(confirmedPlanHash?: string): Promise<UndoRevertOutcome> =>
            revertEditAndRefresh(
              {
                schema: currentSite?.schemaName ?? '',
                plotID: currentPlot?.plotID ?? 0,
                censusID: activeCensusID ?? 0,
                editOperationID: undoToastOperationID,
                confirmedPlanHash
              },
              {
                refreshAfterRevert: async () => setRefresh(true),
                notify: ({ message, severity }) => {
                  if (severity !== 'success') setEditFlowError(message);
                },
                logError: (message, error) => ailogger.error(message, error)
              }
            )
          }
          onDismiss={() => setUndoToastOperationID(null)}
        />
      )}
      {editFlowError !== null && (
        <Box sx={{ mt: 1 }}>
          <Button variant="soft" color="danger" onClick={() => setEditFlowError(null)} aria-label="Dismiss edit flow error">
            {editFlowError}
          </Button>
        </Box>
      )}
      <ValidationCheckModal open={validationModalOpen} onClose={() => setValidationModalOpen(false)} results={validationResults} />
    </>
  );
}
