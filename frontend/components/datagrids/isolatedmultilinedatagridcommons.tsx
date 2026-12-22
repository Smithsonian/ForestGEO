'use client';

import React, { Dispatch, SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DataGridProps,
  GridActionsCellItem,
  GridCellModes,
  GridCellModesModel,
  gridClasses,
  GridColDef,
  GridRowId,
  GridRowsProp,
  GridValidRowModel,
  useGridApiRef
} from '@mui/x-data-grid';
import { Alert, Box, Button, Stack, Typography } from '@mui/joy';
import SaveIcon from '@mui/icons-material/Save';
import RestoreIcon from '@mui/icons-material/Restore';
import { randomId } from '@mui/x-data-grid-generator';
import DeleteIcon from '@mui/icons-material/DeleteOutlined';
import { darken } from '@mui/system';
import { StyledDataGrid } from '@/config/styleddatagrid';
import { Add } from '@mui/icons-material';
import { getColumnVisibilityModel } from '@/config/datagridhelpers';
import { getGridTypeLabel } from '@/config/macros/siteconfigs';
import { useOrgCensusContext, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import { FileRow, FileRowSet, FormType, RequiredTableHeadersByFormType } from '@/config/macros/formdetails';
import { validateAttributesRow } from '@/lib/db/definitions/core';
import { describeBulkcrudSubmitFailure } from '@/components/datagrids/bulkcrudsubmitfailure';
import { readResponsePayload } from '@/components/uploadsystemhelpers/uploadsessionconflicts';
import { invalidateChoices, type ChoiceList } from '@/lib/query/selectOptions';
import ailogger from '@/ailogger';
import {
  BULKCRUD_SAVE_UNCONFIRMED_MESSAGE,
  BULKCRUD_SUCCESS_MESSAGE,
  EDIT_EXISTING_ENTRIES_SENTENCE,
  describeSkippedRows,
  readBulkcrudSubmitOutcome,
  reportsSkippedRows,
  type BulkcrudSubmitOutcome
} from '@/lib/bulkcrud/submit-outcome';

export interface IsolatedDataGridCommonProps {
  gridType: string;
  gridColumns: GridColDef[];
  refresh: boolean;
  setRefresh: (refresh: boolean) => void;
  setChangesSubmitted: Dispatch<SetStateAction<boolean>>;
  setIsSubmittingChanges: Dispatch<SetStateAction<boolean>>;
  initialRow?: GridValidRowModel;
  locked?: boolean;
  clusters?: Record<string, string[]>;
  onRowsSavedFormStaysOpen?: () => void;
}

function isSameFileRow(first: FileRow | undefined, second: FileRow | undefined): boolean {
  if (!first || !second) return false;
  const fields = new Set([...Object.keys(first), ...Object.keys(second)]);
  return [...fields].every(field => first[field] === second[field]);
}

export default function IsolatedMultilineDataGridCommons(props: Readonly<IsolatedDataGridCommonProps>) {
  const {
    gridColumns,
    gridType,
    refresh: _refresh,
    setRefresh: _setRefresh,
    initialRow,
    setChangesSubmitted,
    setIsSubmittingChanges,
    onRowsSavedFormStaysOpen
  } = props;
  const apiRef = useGridApiRef();

  const [rows, setRows] = useState<GridRowsProp>([]);
  const [hasUnsavedRows, setHasUnsavedRows] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formMessage, setFormMessage] = useState('');
  const [cellModesModel, setCellModesModel] = useState<GridCellModesModel>({});
  const [submitReport, setSubmitReport] = useState<{ outcome: BulkcrudSubmitOutcome; submittedRowCount: number } | null>(null);
  // submitChanges is async: after its fetch it still holds the cell modes of the render in which Finalize was clicked.
  const latestCellModesModelRef = useRef<GridCellModesModel>(cellModesModel);
  latestCellModesModelRef.current = cellModesModel;

  const currentSite = useSiteContext();
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();

  const unsavedChangesRef = useRef<{
    unsavedRows: Record<GridRowId, GridValidRowModel>;
    rowsBeforeChange: Record<GridRowId, GridValidRowModel>;
  }>({
    unsavedRows: {},
    rowsBeforeChange: {}
  });

  const columns = useMemo<GridColDef[]>(() => {
    const baseColumns: GridColDef[] = [
      {
        field: 'actions',
        headerName: 'Actions',
        type: 'actions',
        getActions: ({ id, row }) => {
          return [
            <GridActionsCellItem
              icon={<RestoreIcon />}
              label="Discard changes"
              key={'discard'}
              disabled={unsavedChangesRef.current.unsavedRows[id] === undefined}
              onClick={() => {
                const rowBeforeChange = unsavedChangesRef.current.rowsBeforeChange[id];
                if (rowBeforeChange) setRows(previousRows => previousRows.map(previousRow => (previousRow.id === id ? rowBeforeChange : previousRow)));
                delete unsavedChangesRef.current.rowsBeforeChange[id];
                delete unsavedChangesRef.current.unsavedRows[id];
                setHasUnsavedRows(Object.keys(unsavedChangesRef.current.unsavedRows).length > 0);
              }}
            />,
            <GridActionsCellItem
              icon={<DeleteIcon />}
              label="Delete"
              key={'delete'}
              onClick={() => {
                unsavedChangesRef.current.unsavedRows[id] = {
                  ...row,
                  _action: 'delete'
                };
                if (!unsavedChangesRef.current.rowsBeforeChange[id]) {
                  unsavedChangesRef.current.rowsBeforeChange[id] = row;
                }
                setHasUnsavedRows(true);
                apiRef.current?.updateRows([row]);
              }}
            />
          ];
        }
      },
      ...gridColumns
    ];

    return baseColumns;
  }, [gridColumns, apiRef]);

  const processRowUpdate = useCallback<NonNullable<DataGridProps['processRowUpdate']>>((newRow, oldRow) => {
    const rowId = newRow.id;

    newRow._error = false;
    unsavedChangesRef.current.unsavedRows[rowId] = newRow;

    if (!unsavedChangesRef.current.rowsBeforeChange[rowId]) {
      unsavedChangesRef.current.rowsBeforeChange[rowId] = oldRow;
    }
    setHasUnsavedRows(true);
    // The grid re-reads the rows prop whenever it changes (New Row, Save), so the edit must live there too (#510).
    setRows(previousRows => previousRows.map(row => (row.id === rowId ? newRow : row)));

    return newRow;
  }, []);

  const discardChanges = useCallback(async () => {
    // MUI applies the blur-triggered processRowUpdate result in a microtask.
    // Let that commit finish before removing rows so it cannot reinsert them.
    await Promise.resolve();
    setHasUnsavedRows(false);
    const newRowIds = new Set(
      Object.values(unsavedChangesRef.current.unsavedRows)
        .filter(row => row.isNew)
        .map(row => row.id)
    );
    const rowsBeforeChange = unsavedChangesRef.current.rowsBeforeChange;
    // Blurring a new row records a snapshot too, but the filter drops new rows before any snapshot is restored.
    setRows(previousRows => previousRows.filter(row => !newRowIds.has(row.id)).map(row => rowsBeforeChange[row.id] ?? row));
    unsavedChangesRef.current = {
      unsavedRows: {},
      rowsBeforeChange: {}
    };
  }, []);

  const saveChanges = useCallback(async () => {
    try {
      setIsSaving(true);

      const rowsToDelete = Object.values(unsavedChangesRef.current.unsavedRows).filter(row => row._action === 'delete');
      const rowsToSave = Object.values(unsavedChangesRef.current.unsavedRows).filter(row => row._action !== 'delete');

      const filteredRows = rows.filter(row => !rowsToDelete.some(deletedRow => deletedRow.id === row.id));
      const savedRows = filteredRows.map(row => {
        const updatedRow = rowsToSave.find(editedRow => editedRow.id === row.id);
        const nextRow = updatedRow ? { ...row, ...updatedRow } : row;
        return { ...nextRow, isNew: false, _error: !validateRow(nextRow, gridType) };
      });
      setRows(savedRows);

      unsavedChangesRef.current.unsavedRows = {};
      unsavedChangesRef.current.rowsBeforeChange = {};

      setHasUnsavedRows(false);
      setFormMessage(
        savedRows.some(row => row._error)
          ? 'Some rows are missing required values. Complete the red rows before finalizing.'
          : 'Rows saved and ready to finalize.'
      );
      setIsSaving(false);
    } catch {
      setIsSaving(false);
    }
  }, [gridType, rows]);

  const getRowClassName = useCallback<NonNullable<DataGridProps['getRowClassName']>>(({ id, row }) => {
    const unsavedRow = unsavedChangesRef.current.unsavedRows[id];

    if (unsavedRow) {
      if (unsavedRow._action === 'delete') {
        return 'row--removed';
      }
      if (unsavedRow._error) {
        return 'row--invalid';
      }
      return 'row--edited';
    }

    if (row._error) {
      return 'row--invalid';
    }

    return '';
  }, []);

  const handleAddNewRow = useCallback(() => {
    const newId = randomId();
    const firstEditableField = gridColumns.find(column => column.field !== 'actions' && column.editable !== false)?.field;
    const newRow = { ...initialRow, id: newId, isNew: true };

    unsavedChangesRef.current.unsavedRows[newId] = newRow;
    setHasUnsavedRows(true);

    setRows(prevRows => {
      const rowIndex = prevRows.length;
      requestAnimationFrame(() => {
        apiRef.current?.scrollToIndexes({ rowIndex, colIndex: firstEditableField ? 1 : 0 });
        if (firstEditableField) {
          apiRef.current?.setCellFocus(newId, firstEditableField);
        }
      });
      return [...prevRows, newRow];
    });
    if (firstEditableField) {
      setCellModesModel(previousModel => ({ ...previousModel, [newId]: { [firstEditableField]: { mode: GridCellModes.Edit } } }));
    }
    setFormMessage('New row added. Enter data in the highlighted first cell, then use Save before finalizing.');
  }, [apiRef, gridColumns, initialRow]);

  // Removed problematic refresh effect that caused infinite rerender
  // The refresh pattern should be handled by parent component if needed

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.altKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        handleAddNewRow();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleAddNewRow]);

  function convertRowsToFileRowSet(rows: GridRowsProp): FileRowSet {
    const fileRowSet: FileRowSet = {};

    rows.forEach(row => {
      const fileRow: FileRow = {};

      // Iterate over each field in the row and map it to the FileRow, ignoring the 'id' field
      Object.keys(row).forEach(header => {
        if (header !== 'id') {
          const value = row[header as keyof typeof row];
          // String(null) would store the text "null" instead of a blank value.
          fileRow[header] = value === null || value === undefined ? null : String(value);
        }
      });

      // Use the row ID as the key for each row in the FileRowSet but exclude it from the FileRow
      fileRowSet[row.id as string] = fileRow;
    });

    return fileRowSet;
  }

  const validateRow = (row: GridValidRowModel, gridType: string): boolean => {
    const requiredFields = RequiredTableHeadersByFormType[gridType as FormType]?.map(header => header.label) ?? [];
    const hasRequiredValues = requiredFields.every(field => {
      const value = row[field];
      return value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length > 0);
    });
    if (!hasRequiredValues) return false;

    switch (gridType) {
      case 'attributes':
        return validateAttributesRow(row as FileRow) === null;
    }
    return true;
  };

  const canFinalize = rows.length > 0 && !hasUnsavedRows && rows.every(row => validateRow(row, gridType));

  async function submitChanges() {
    if (hasUnsavedRows) {
      setFormMessage('Save your row edits before finalizing.');
      return;
    }
    if (rows.length === 0) {
      setFormMessage('Add at least one row before finalizing.');
      return;
    }
    let hasErrors = false;

    setRows(
      rows.map(row => {
        row._error = !validateRow(row, gridType);
        hasErrors = hasErrors || row._error;
        return row;
      })
    );

    if (hasErrors) {
      setFormMessage('Some rows are missing required values. Complete the red rows before finalizing.');
      return;
    }

    const fileRowSet: FileRowSet = convertRowsToFileRowSet(rows);
    const scope = { siteSchema: currentSite?.schemaName, plotID: currentPlot?.plotID, censusID: currentCensus?.dateRanges?.[0]?.censusID };
    const refreshChoices = (lists: ChoiceList[]) =>
      void invalidateChoices(scope, lists).catch(error => ailogger.error('Manual entry choices refresh failed:', error));
    setSubmitReport(null);
    setFormMessage('');
    markSubmitting(true);
    try {
      let response: Response;
      try {
        response = await fetch(`/api/bulkcrud`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            gridType: gridType,
            schema: currentSite?.schemaName,
            plot: currentPlot,
            census: currentCensus,
            fileRowSet: fileRowSet
          })
        });
      } catch (error: unknown) {
        if (!(error instanceof TypeError)) throw error;
        setFormMessage(BULKCRUD_SAVE_UNCONFIRMED_MESSAGE);
        onRowsSavedFormStaysOpen?.();
        return;
      }
      if (!response.ok) {
        setFormMessage(await describeBulkcrudSubmitFailure(response));
        return;
      }
      if (!reportsSkippedRows(gridType)) {
        if (gridType === FormType.species) {
          const outcome = readBulkcrudSubmitOutcome(await readResponsePayload(response), Object.keys(fileRowSet));
          if (outcome && outcome.savedRowCount > 0) refreshChoices(['species']);
        } else if (gridType === FormType.measurements) {
          const payload = await readResponsePayload(response);
          if (payload && typeof payload === 'object' && 'message' in payload && payload.message === BULKCRUD_SUCCESS_MESSAGE) {
            refreshChoices(['trees', 'stems']);
          }
        }
        setChangesSubmitted(true);
        return;
      }
      const submittedRowIDs = Object.keys(fileRowSet);
      const outcome = readBulkcrudSubmitOutcome(await readResponsePayload(response), submittedRowIDs);
      if (outcome === null) {
        setFormMessage(BULKCRUD_SAVE_UNCONFIRMED_MESSAGE);
        onRowsSavedFormStaysOpen?.();
        return;
      }
      if (outcome.savedRowCount > 0 && (gridType === FormType.attributes || gridType === FormType.quadrats)) refreshChoices([gridType]);
      if (outcome.skippedRows.length === 0 && outcome.overlapSummary === null) {
        setChangesSubmitted(true);
        return;
      }
      const skippedRowIDs = new Set(outcome.skippedRows.map(skipped => skipped.rowID));
      const isSavedAndUntouched = (row: GridValidRowModel): boolean => {
        const rowID = String(row.id);
        return (
          rowID in fileRowSet &&
          !skippedRowIDs.has(rowID) &&
          isSameFileRow(convertRowsToFileRowSet([row])[rowID], fileRowSet[rowID]) &&
          unsavedChangesRef.current.unsavedRows[row.id] === undefined &&
          latestCellModesModelRef.current[row.id] === undefined
        );
      };
      setSubmitReport({ outcome, submittedRowCount: submittedRowIDs.length });
      setFormMessage('');
      setRows(currentRows => currentRows.filter(row => !isSavedAndUntouched(row)));
      onRowsSavedFormStaysOpen?.();
    } finally {
      markSubmitting(false);
    }
  }

  function markSubmitting(submitting: boolean) {
    setIsSubmitting(submitting);
    setIsSubmittingChanges(submitting);
  }

  return (
    <Box style={{ width: '100%' }}>
      <Stack spacing={1} sx={{ mb: 2 }}>
        <Typography level="body-sm">Add a row, edit its cells, choose Save, and then finalize the completed rows.</Typography>
        {formMessage && (
          <Alert color={formMessage.startsWith('New row') ? 'primary' : 'warning'} aria-live="polite">
            {formMessage}
          </Alert>
        )}
        {submitReport && (
          <Alert color="warning" aria-live="polite" data-testid="manual-entry-submit-report">
            <Stack spacing={0.5}>
              <Typography level="body-sm">{`Saved ${submitReport.outcome.savedRowCount} of ${submitReport.submittedRowCount} rows.`}</Typography>
              {submitReport.outcome.skippedRows.length > 0 && (
                <Typography level="body-sm">{describeSkippedRows(gridType, submitReport.outcome.skippedRows)}</Typography>
              )}
              {submitReport.outcome.overlapSummary && (
                <>
                  <Typography level="body-sm">These quadrats were saved and overlap other quadrats:</Typography>
                  {submitReport.outcome.overlapSummary.pairs.map((pair, pairIndex) => (
                    <Typography level="body-sm" key={`${pairIndex}-${pair.message}`}>
                      {pair.message}
                    </Typography>
                  ))}
                  {submitReport.outcome.overlapSummary.truncated && (
                    <Typography level="body-sm">
                      {`Showing ${submitReport.outcome.overlapSummary.pairs.length} of at least ${submitReport.outcome.overlapSummary.minimumPairCount} overlapping pairs.`}
                    </Typography>
                  )}
                </>
              )}
              <Typography level="body-sm">{EDIT_EXISTING_ENTRIES_SENTENCE}</Typography>
            </Stack>
          </Alert>
        )}
      </Stack>
      <Box style={{ marginBottom: 8 }}>
        <Button sx={{ marginX: 2 }} disabled={!hasUnsavedRows} loading={isSaving} onClick={saveChanges} startDecorator={<SaveIcon />} loadingPosition={'start'}>
          Save
        </Button>
        <Button sx={{ marginX: 2 }} disabled={!hasUnsavedRows || isSaving} onClick={discardChanges} startDecorator={<RestoreIcon />}>
          Discard all changes
        </Button>
        <Button sx={{ marginX: 2 }} onClick={handleAddNewRow} startDecorator={<Add />}>
          New Row
        </Button>
      </Box>
      <Box sx={{ display: 'flex', flex: 1, height: '100%', width: '100%', maxHeight: '80vh', overflowY: 'auto' }}>
        <StyledDataGrid
          aria-label={getGridTypeLabel(gridType)}
          rows={rows}
          columns={columns}
          apiRef={apiRef}
          disableRowSelectionOnClick
          processRowUpdate={processRowUpdate}
          cellModesModel={cellModesModel}
          onCellModesModelChange={setCellModesModel}
          ignoreValueFormatterDuringExport
          initialState={{
            columns: {
              columnVisibilityModel: getColumnVisibilityModel(gridType)
            }
          }}
          sx={{
            [`& .${gridClasses.row}.row--removed`]: {
              backgroundColor: (theme: any) => (theme.palette.mode === 'light' ? 'rgba(255, 170, 170, 0.3)' : darken('rgba(255, 170, 170, 1)', 0.7))
            },
            [`& .${gridClasses.row}.row--edited`]: {
              backgroundColor: (theme: any) => (theme.palette.mode === 'light' ? 'rgba(255, 254, 176, 0.3)' : darken('rgba(255, 254, 176, 1)', 0.6))
            },
            [`& .${gridClasses.row}.row--invalid`]: {
              backgroundColor: (theme: any) => (theme.palette.mode === 'light' ? 'rgba(255, 0, 0, 0.3)' : darken('rgba(255,0,0,0.6)', 0.6))
            }
          }}
          loading={isSaving}
          getRowClassName={getRowClassName}
          getRowHeight={() => 'auto'}
        />
      </Box>
      <Button sx={{ marginTop: 8 }} onClick={submitChanges} color={'primary'} size={'lg'} disabled={!canFinalize || isSaving} loading={isSubmitting}>
        Finalize Changes
      </Button>
    </Box>
  );
}
