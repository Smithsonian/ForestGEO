'use client';

import { Box, Collapse, LinearProgress, LinearProgressProps, Slide, SlideProps, Typography } from '@mui/material';
import React, { Dispatch, SetStateAction } from 'react';
import { GridColDef } from '@mui/x-data-grid';
import { CELL_ALIGN, HEADER_ALIGN } from '@/config/macros';
import MapperFactory from '@/config/datamapper';
import { AttributesRDS, AttributesResult } from '@/lib/db/definitions/core';
import { SpeciesRDS, SpeciesResult, StemRDS, StemResult, TreeRDS, TreeResult } from '@/lib/db/definitions/taxonomies';
import { Plot, QuadratRDS, QuadratResult, Site } from '@/lib/db/definitions/zones';
import { OrgCensus } from '@/lib/db/definitions/timekeeping';
import { Autocomplete } from '@mui/joy';

export function LinearProgressWithLabel(
  props: LinearProgressProps & {
    value?: number;
    currentlyrunningmsg?: string;
    'aria-label'?: string;
    'aria-describedby'?: string;
  }
) {
  const percentage = props.value ? Math.round(props.value) : 0;
  const progressLabel = props['aria-label'] || 'Upload progress';
  const progressText = props.value ? `${percentage}% complete. ${props.currentlyrunningmsg || ''}` : props.currentlyrunningmsg || 'Processing...';

  return (
    <Box sx={{ display: 'flex', flex: 1, alignItems: 'center', flexDirection: 'column', width: '100%' }}>
      <Box sx={{ width: '100%' }}>
        {props.value ? (
          <LinearProgress
            variant="determinate"
            sx={{ width: '100%' }}
            {...props}
            aria-label={progressLabel}
            aria-valuenow={percentage}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={progressText}
          />
        ) : (
          <LinearProgress variant="indeterminate" sx={{ width: '100%' }} {...props} aria-label={progressLabel} aria-valuetext={progressText} />
        )}
      </Box>
      <Box sx={{ minWidth: 35, display: 'flex', flex: 1, flexDirection: 'column', width: '100%', mt: 1 }} aria-live="polite" aria-atomic="true">
        {props.value ? (
          <Typography variant="body2" color="text.secondary">
            {`${percentage}% --> ${props.currentlyrunningmsg}`}
          </Typography>
        ) : (
          <Typography variant="body2" color="text.secondary">
            {`${props.currentlyrunningmsg}`}
          </Typography>
        )}
      </Box>
    </Box>
  );
}

interface SlideToggleProps {
  isOpen: boolean;
  children: React.ReactNode;
}

export function SlideToggle({ isOpen, children }: SlideToggleProps) {
  return (
    <Collapse in={isOpen}>
      <Box sx={{ overflow: 'hidden' }}>{children}</Box>
    </Collapse>
  );
}

interface TransitionComponentProps extends Omit<SlideProps, 'children'> {
  children: React.ReactElement;
}

export const TransitionComponent: React.FC<TransitionComponentProps> = ({ children, ...props }) => <Slide {...props}>{children}</Slide>;

function applyStandardSettings(col: GridColDef): GridColDef {
  return {
    ...col,
    headerClassName: 'header',
    align: CELL_ALIGN,
    headerAlign: HEADER_ALIGN,
    cellClassName: 'tw-wrap-text'
  };
}

export function standardizeGridColumns(cols: GridColDef[]): GridColDef[] {
  return cols.map(col => applyStandardSettings(col));
}

const SELECTABLE_FIELD_TO_OPTION_KEY: Record<string, string> = {
  tag: 'treeTag',
  treeTag: 'treeTag',
  stemtag: 'stemTag',
  stemTag: 'stemTag',
  quadrat: 'quadratName',
  quadratName: 'quadratName',
  spCode: 'speciesCode',
  spcode: 'speciesCode',
  speciesCode: 'speciesCode',
  codes: 'codes'
};

export function selectableOptionKeyForField(field: string): string {
  return SELECTABLE_FIELD_TO_OPTION_KEY[field] ?? field;
}

export function getSelectableOptionsForField(selectableOpts: Record<string, string[]>, field: string): string[] {
  return selectableOpts[selectableOptionKeyForField(field)] ?? [];
}

export type SpeciesOptionsStatus = 'failed' | 'empty' | 'ready';

export interface SpeciesOptionsObserver {
  onStatus: (status: SpeciesOptionsStatus) => void;
  onPublish: (options: string[]) => void;
}

function observeOptions<T>(observer: ((value: T) => void) | undefined, value: T) {
  try {
    observer?.(value);
  } catch {
    // Observation must not change the options or their publication.
  }
}

/**
 * Helper function to safely fetch and map data for selectable options
 * RDS = mapped type (what we work with in the app)
 * Result = raw API response type
 */
async function fetchAndMapOptions<RDS, Result>(
  endpoint: string,
  mapperType: string,
  extractField: (item: RDS) => string | null | undefined,
  signal?: AbortSignal,
  onStatus?: SpeciesOptionsObserver['onStatus']
): Promise<string[]> {
  let status: SpeciesOptionsStatus = 'failed';
  try {
    const response = await fetch(endpoint, { signal });
    if (!response.ok) {
      console.warn(`Failed to fetch ${mapperType}: ${response.statusText}`);
      return [];
    }
    const data: Result[] = await response.json();
    const mapper = MapperFactory.getMapper<RDS, Result>(mapperType as any);
    const mappedData: RDS[] = mapper.mapData(data);
    const values = mappedData.map(extractField).filter((code): code is string => code !== null && code !== undefined && code?.trim().length > 0);
    // Trees/stems are unique by (TreeTag, SpeciesID, CensusID), not by tag alone, so the
    // same display string can come from distinct rows. Collapse to one autocomplete option
    // per displayed string here.
    const options = Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
    status = options.length ? 'ready' : 'empty';
    return options;
  } catch (error: any) {
    // Ignore abort errors - they're expected during cleanup
    if (error.name === 'AbortError') {
      return [];
    }
    console.warn(`Error fetching ${mapperType}:`, error);
    return [];
  } finally {
    observeOptions(onStatus, status);
  }
}

/**
 * Loads selectable options for autocomplete fields with proper error handling
 * and optional AbortController support for cancellation
 */
export async function loadSelectableOptions(
  currentSite: Site | undefined,
  currentPlot: Plot | undefined,
  currentCensus: OrgCensus | undefined,
  setSelectableOpts: Dispatch<SetStateAction<any>>,
  signal?: AbortSignal,
  speciesObserver?: SpeciesOptionsObserver
) {
  // Validate required parameters
  if (!currentSite?.schemaName) {
    console.warn('loadSelectableOptions: Site not selected, skipping fetch');
    return;
  }

  const plotID = currentPlot?.plotID ?? 0;
  const censusNumber = currentCensus?.plotCensusNumber ?? 0;
  const schema = currentSite.schemaName;

  // Fetch all options in parallel with proper error handling
  const [codeOpts, tagOpts, stemOpts, quadOpts, specOpts] = await Promise.all([
    fetchAndMapOptions<AttributesRDS, AttributesResult>(
      `/api/fetchall/attributes/${plotID}/${censusNumber}?schema=${schema}`,
      'attributes',
      i => i.code,
      signal
    ),
    fetchAndMapOptions<TreeRDS, TreeResult>(`/api/fetchall/trees/${plotID}/${censusNumber}?schema=${schema}`, 'trees', i => i.treeTag, signal),
    fetchAndMapOptions<StemRDS, StemResult>(`/api/fetchall/stems/${plotID}/${censusNumber}?schema=${schema}`, 'stems', i => i.stemTag, signal),
    fetchAndMapOptions<QuadratRDS, QuadratResult>(`/api/fetchall/quadrats/${plotID}/${censusNumber}?schema=${schema}`, 'quadrats', i => i.quadratName, signal),
    fetchAndMapOptions<SpeciesRDS, SpeciesResult>(
      `/api/fetchall/species/${plotID}/${censusNumber}?schema=${schema}`,
      'species',
      i => i.speciesCode,
      signal,
      speciesObserver?.onStatus
    )
  ]);

  // Check if request was aborted before updating state
  if (signal?.aborted) {
    return;
  }

  observeOptions(speciesObserver?.onPublish, specOpts);
  setSelectableOpts((prev: any) => {
    return {
      ...prev,
      treeTag: tagOpts,
      stemTag: stemOpts,
      quadratName: quadOpts,
      speciesCode: specOpts,
      codes: codeOpts
    };
  });
}

// A real function component (not a plain JSX-returning helper) so it can hold the
// per-field state below; `selectableAutocomplete` keeps its original call signature by
// invoking this as JSX, so every existing call site is unaffected.
function SelectableAutocompleteField({ params, column, selectableOpts }: { params: any; column: GridColDef; selectableOpts: any }) {
  const isMultiple = column.field === 'codes';

  // MUI's blur handler auto-selects the highlighted option (via `autoHighlight`) even
  // when the visible text is empty, resurrecting a suggestion after an intentional
  // clear. Tracking the clear here (via `onInputChange`, ignoring the 'reset' reason it
  // fires as its own side effect) lets us disable `autoSelect` for exactly that case,
  // suppressing the resurrection at its source instead of only its onChange payload.
  const [inputWasCleared, setInputWasCleared] = React.useState(false);

  return (
    <Autocomplete
      sx={{ display: 'flex', flex: 1, width: '100%', height: '100%' }}
      multiple={isMultiple}
      variant={'soft'}
      autoSelect={isMultiple || !inputWasCleared}
      autoHighlight
      freeSolo={!isMultiple}
      clearOnBlur={false}
      isOptionEqualToValue={(option, value) => option === value}
      options={[...getSelectableOptionsForField(selectableOpts, column.field)].sort((a, b) => a.localeCompare(b))}
      value={isMultiple ? (params.value ? (params.value ?? '').split(';').filter((s: string | any[]) => s.length > 0) : []) : (params.value ?? '')}
      onInputChange={(_event, inputValue, reason) => {
        if (!isMultiple && (reason === 'input' || reason === 'clear')) {
          setInputWasCleared(inputValue === '');
        }
      }}
      onChange={(_event, value, reason) => {
        // Falsy values (clear indicator, emptied freeSolo input) must still commit as
        // '' - dropping them silently would keep the row's old value and produce a
        // false-positive empty diff on save. An explicit selection always clears the
        // marker above so a later genuine typed-freeSolo blur commit isn't disabled.
        if (reason === 'selectOption') setInputWasCleared(false);
        const nextValue = isMultiple && Array.isArray(value) ? value.join(';') : (value ?? '');
        params.api.setEditCellValue({
          id: params.id,
          field: params.field,
          value: nextValue
        });
      }}
    />
  );
}

export function selectableAutocomplete(params: any, column: GridColDef, selectableOpts: any) {
  return <SelectableAutocompleteField params={params} column={column} selectableOpts={selectableOpts} />;
}
