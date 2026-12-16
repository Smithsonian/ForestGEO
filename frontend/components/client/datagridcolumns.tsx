import { HEADER_ALIGN } from '@/config/macros';
import { Autocomplete, Box, Chip, IconButton, Stack, Typography } from '@mui/joy';
import { GridColDef, GridPreProcessEditCellProps, GridRenderEditCellParams } from '@mui/x-data-grid';
import React, { useState } from 'react';
import { AttributeStatusEditorOptions } from '@/lib/db/definitions/core';
import { renderAttributeStatusCell } from '@/components/client/attributestatuscell';
import { standardizeGridColumns } from '@/components/client/clientmacros';
import { customNumericOperators } from '@/components/datagrids/filtrationsystem';
import { formatMeasurementForDisplay } from '@/config/measurementdisplay';
import CloseIcon from '@mui/icons-material/Close';
import { parseInstant } from '@/config/dateformats';
import { FIELD_ALIASES_BY_SURFACE, isNegativeForNonNegativeField } from '@/config/editplan/fieldpolicy';

export const formatHeader = (word1: string, word2: string) => (
  <Stack direction={'column'} sx={{ width: '100%', alignItems: 'center', justifyContent: 'center' }}>
    <Typography level="body-sm" fontWeight={'bold'}>
      {word1}
    </Typography>
    <Typography level="body-xs">{word2}</Typography>
  </Stack>
);

export const QuadratGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratID',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratName',
    headerName: 'Quadrat Name',
    renderHeader: () => formatHeader('Quadrat', 'Name'),
    flex: 0.75,
    type: 'string',
    editable: true
  },
  {
    field: 'startX',
    headerName: 'X',
    flex: 0.5,
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    editable: true
  },
  {
    field: 'startY',
    headerName: 'Y',
    flex: 0.5,
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    editable: true,
    filterOperators: customNumericOperators
  },
  {
    field: 'area',
    headerName: 'Area',
    flex: 0.75,
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    editable: true,
    filterOperators: customNumericOperators
  },
  {
    field: 'dimensionX',
    headerName: 'DimX',
    flex: 1,
    renderHeader: () => formatHeader('Dimension', 'X'),
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      const parsedValue = Number(value ?? 0);
      return isNaN(parsedValue) ? '0.00' : parsedValue.toFixed(2);
    },
    editable: true,
    filterOperators: customNumericOperators
  },
  {
    field: 'dimensionY',
    headerName: 'DimY',
    flex: 1,
    renderHeader: () => formatHeader('Dimension', 'Y'),
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      const parsedValue = Number(value ?? 0);
      return isNaN(parsedValue) ? '0.00' : parsedValue.toFixed(2);
    },
    editable: true,
    filterOperators: customNumericOperators
  },
  {
    field: 'quadratShape',
    headerName: 'Quadrat Shape',
    flex: 1,
    renderHeader: () => formatHeader('Quadrat', 'Shape'),
    type: 'string',
    editable: true
  }
]);

export const AttributeGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  { field: 'code', headerName: 'Code', headerClassName: 'header', minWidth: 150, flex: 1, editable: true }, // all unique ID columns need to be tagged 'id'
  {
    field: 'description',
    headerName: 'Description',
    minWidth: 250,
    flex: 1,
    editable: true
  },
  {
    field: 'status',
    headerName: 'Status',
    minWidth: 150,
    flex: 1,
    editable: true,
    type: 'singleSelect',
    valueOptions: AttributeStatusEditorOptions,
    // Export a blank status as blank, not the editor's label.
    valueFormatter: (value: string | null) => value ?? '',
    renderCell: renderAttributeStatusCell
  }
]);

export const FailedMeasurementsGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'failedMeasurementID',
    headerName: 'FailedMeasurementID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'plotID',
    headerName: 'PlotID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'censusID',
    headerName: 'CensusID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'tag',
    headerName: 'Tree Tag',
    flex: 1,
    type: 'string',
    editable: true,
    filterable: false
  },
  {
    field: 'stemTag',
    headerName: 'Stem Tag',
    flex: 1,
    type: 'string',
    editable: true,
    filterable: false
  },
  {
    field: 'spCode',
    headerName: 'Species Code',
    flex: 1,
    type: 'string',
    editable: true,
    filterable: false
  },
  {
    field: 'quadrat',
    headerName: 'Quadrat',
    flex: 1,
    type: 'string',
    editable: true,
    filterable: false
  },
  {
    field: 'x',
    headerName: 'X',
    flex: 1,
    type: 'number',
    editable: true,
    filterable: false
  },
  {
    field: 'y',
    headerName: 'Y',
    flex: 1,
    type: 'number',
    editable: true,
    filterable: false
  },
  {
    field: 'dbh',
    headerName: 'DBH',
    flex: 1,
    type: 'number',
    editable: true,
    filterable: false
  },
  {
    field: 'hom',
    headerName: 'HOM',
    flex: 1,
    type: 'number',
    editable: true,
    filterable: false
  },
  {
    field: 'date',
    headerName: 'Date',
    flex: 1,
    type: 'date',
    editable: true,
    filterable: false
  },
  {
    field: 'codes',
    headerName: 'Codes',
    flex: 1,
    type: 'string',
    editable: true,
    filterable: false
  },
  {
    field: 'currentFailureReasons',
    headerName: 'Current Reasons',
    flex: 2,
    type: 'string',
    editable: false,
    filterable: false
  },
  {
    field: 'description',
    headerName: 'Detailed Reason',
    flex: 3,
    type: 'string',
    editable: false,
    filterable: false
  },
  {
    field: 'originalFailureReasons',
    headerName: 'Original Reasons',
    flex: 2,
    type: 'string',
    editable: false,
    filterable: false
  },
  {
    field: 'lastValidatedAt',
    headerName: 'Last Validated',
    flex: 1,
    type: 'dateTime',
    // An instant: the grid's dateTime type needs a Date, and a zone-less "YYYY-MM-DD HH:mm:ss"
    // string must be read as UTC (pool timezone) before the grid shows it in local time.
    valueGetter: (value: unknown) => parseInstant(value as string | Date | null | undefined) ?? null,
    editable: false,
    filterable: false
  }
]);

export const PersonnelGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'personnelID',
    headerName: 'PersonnelID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'censusID',
    headerName: 'Census ID',
    flex: 1,
    editable: true,
    filterable: false
  },
  {
    field: 'firstName',
    headerName: 'First Name',
    flex: 1,
    editable: true
  },
  {
    field: 'lastName',
    headerName: 'Last Name',
    flex: 1,
    editable: true
  }
]);

export const StemTaxonomiesViewGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'stemGUID',
    headerName: '#',
    flex: 0.1,
    headerClassName: 'header',
    align: 'left',
    headerAlign: HEADER_ALIGN,
    filterable: false
  },
  { field: 'stemTag', headerName: 'Stem Tag', flex: 1, headerClassName: 'header', align: 'left', headerAlign: HEADER_ALIGN },
  {
    field: 'treeID',
    headerName: 'Tree ID',
    flex: 1,
    headerClassName: 'header',
    align: 'left',
    headerAlign: HEADER_ALIGN,
    filterable: false
  },
  { field: 'treeTag', headerName: 'Tree Tag', flex: 1, headerClassName: 'header', align: 'left', headerAlign: HEADER_ALIGN },
  {
    field: 'speciesID',
    headerName: 'Species ID',
    flex: 1,
    headerClassName: 'header',
    align: 'left',
    headerAlign: HEADER_ALIGN,
    filterable: false
  },
  {
    field: 'speciesCode',
    headerName: 'Species Code',
    renderHeader: () => formatHeader('Species', 'Code'),
    flex: 1
  },
  {
    field: 'familyID',
    headerName: 'Family ID',
    flex: 1,
    headerClassName: 'header',
    align: 'left',
    headerAlign: HEADER_ALIGN,
    filterable: false
  },
  { field: 'family', headerName: 'Family', flex: 1, headerClassName: 'header', align: 'left', headerAlign: HEADER_ALIGN },
  {
    field: 'genusID',
    headerName: 'Genus ID',
    flex: 1,
    headerClassName: 'header',
    align: 'left',
    headerAlign: HEADER_ALIGN,
    filterable: false
  },
  { field: 'genus', headerName: 'Genus', flex: 1, headerClassName: 'header', align: 'left', headerAlign: HEADER_ALIGN },
  { field: 'speciesName', headerName: 'Species', flex: 1, headerClassName: 'header', align: 'left', headerAlign: HEADER_ALIGN },
  { field: 'subspeciesName', headerName: 'Subspecies', flex: 1, headerClassName: 'header', align: 'left', headerAlign: HEADER_ALIGN },
  {
    field: 'genusAuthority',
    headerName: 'Genus Authority',
    renderHeader: () => formatHeader('Genus', 'Authority'),
    flex: 1
  },
  {
    field: 'speciesAuthority',
    headerName: 'Species Authority',
    renderHeader: () => formatHeader('Species', 'Authority'),
    flex: 1
  },
  {
    field: 'subspeciesAuthority',
    headerName: 'Subspecies Authority',
    renderHeader: () => formatHeader('Subspecies', 'Authority'),
    flex: 1
  },
  {
    field: 'idLevel',
    headerName: 'Species ID Level',
    renderHeader: () => formatHeader('Species', 'ID Level'),
    flex: 1
  },
  {
    field: 'fieldFamily',
    headerName: 'Species Field Family',
    renderHeader: () => formatHeader('Species', 'Field Family'),
    flex: 1
  }
]);

// note --> originally attempted to use GridValueFormatterParams, but this isn't exported by MUI X DataGrid anymore. replaced with <any> for now.

// const renderValueCell = (params: any, valueKey: string, unitKey: string) => {
//   const value = params.row[valueKey] ? Number(params.row[valueKey]).toFixed(2) : 'null';
//   const units = params.row[unitKey] ? (params.row[valueKey] !== null ? params.row[unitKey] : '') : '';
//
//   return (
//     <Box sx={{ display: 'flex', flexDirection: 'row', gap: '0.5em', alignItems: 'center' }}>
//       {value && <Typography level="body-sm">{value}</Typography>}
//       {units && <Typography level="body-sm">{units}</Typography>}
//     </Box>
//   );
// };
//
// const renderEditValueCell = (params: any, valueKey: string, unitKey: string, placeholder: string) => {
//   const apiRef = useGridApiContext();
//   const { id, row } = params;
//   const [error, setError] = useState(false);
//   const [value, setValue] = useState(row[valueKey]);
//
//   const handleValueChange = (event: any) => {
//     const inputValue = event.target.value;
//     const isValid = /^\d*\.?\d{0,2}$/.test(inputValue);
//     setError(!isValid);
//     if (isValid) {
//       setValue(inputValue);
//     }
//   };
//
//   const handleValueBlur = () => {
//     const truncatedValue = Number(value).toFixed(2);
//     apiRef.current.setEditCellValue({ id, field: valueKey, value: truncatedValue });
//   };
//
//   const handleUnitsChange = (_event: any, newValue: any) => {
//     if (newValue !== null) {
//       apiRef.current.setEditCellValue({ id, field: unitKey, value: newValue });
//     }
//   };
//
//   useEffect(() => {
//     setValue(row[valueKey]);
//   }, [row[valueKey]]);
//
//   return (
//     <Box sx={{ display: 'flex', flexDirection: 'row', gap: '0.5em', alignItems: 'center' }}>
//       <Stack direction="column">
//         <Input
//           value={value}
//           onChange={handleValueChange}
//           onBlur={handleValueBlur}
//           error={error}
//           placeholder={placeholder}
//           required
//           slotProps={{
//             input: {
//               'aria-invalid': error
//             }
//           }}
//         />
//         {error && (
//           <FormHelperText>
//             <Typography color="danger">Only numbers with up to 2 decimal places accepted!</Typography>
//           </FormHelperText>
//         )}
//       </Stack>
//       <Select value={row[unitKey]} onChange={handleUnitsChange} placeholder={'Units'} required>
//         {unitSelectionOptions.map(option => (
//           <Option key={option} value={option}>
//             {option}
//           </Option>
//         ))}
//       </Select>
//     </Box>
//   );
// };
//
// export const renderDBHCell = (params: any) => renderValueCell(params, 'measuredDBH', '');
// export const renderEditDBHCell = (params: any) => renderEditValueCell(params, 'measuredDBH', '', 'Diameter at breast height (DBH)');
// export const renderHOMCell = (params: any) => renderValueCell(params, 'measuredHOM', '');
// export const renderEditHOMCell = (params: any) => renderEditValueCell(params, 'measuredHOM', '', 'Height of Measure (HOM)');
// export const renderStemXCell = (params: any) => renderValueCell(params, 'localStemX', '');
// export const renderEditStemXCell = (params: any) => renderEditValueCell(params, 'localStemX', '', 'Stem Local X Coordinates');
// export const renderStemYCell = (params: any) => renderValueCell(params, 'localStemY', '');
// export const renderEditStemYCell = (params: any) => renderEditValueCell(params, 'localStemY', '', 'Stem Local Y Coordinates');\

export function InputChip({ params, selectable }: { params: GridRenderEditCellParams; selectable: string[] }) {
  const [selectedValues, setSelectedValues] = useState<string[]>(params.value?.replace(/\s+/g, '').split(';') ?? []);

  const handleDelete = (valueToRemove: string) => {
    const updatedValues = selectedValues.filter(value => value !== valueToRemove);
    setSelectedValues(updatedValues);
    params.api.setEditCellValue({ id: params.id, field: 'attributes', value: updatedValues.join(';') });
  };

  return (
    <Box sx={{ width: '100%', minHeight: '32px' }}>
      <Autocomplete
        multiple
        size="sm"
        options={selectable}
        autoHighlight
        autoComplete
        value={selectedValues}
        filterSelectedOptions
        onChange={(_, newValues, reason) => {
          if (reason === 'selectOption' && newValues.some(value => !selectedValues.includes(value) && !selectable.includes(value))) return;
          setSelectedValues(newValues);
          params.api.setEditCellValue({ id: params.id, field: 'attributes', value: newValues.join(';') });
        }}
        onKeyDown={event => {
          // Enter picks the highlighted option only while the list is open; otherwise it belongs to the grid's Enter navigation.
          const isOptionListOpen = (event.target as HTMLElement).getAttribute('aria-expanded') === 'true';
          if (event.key === 'Tab' || (event.key === 'Enter' && isOptionListOpen)) {
            event.stopPropagation();
          }
        }}
        sx={{ width: '100%' }}
        renderTags={(values, getTagProps) =>
          values.map((option, index) => (
            <Chip
              {...getTagProps({ index })}
              key={index}
              size="sm"
              endDecorator={
                <IconButton onClick={() => handleDelete(option)} size="sm" sx={{ padding: 0 }}>
                  <CloseIcon fontSize="small" />
                </IconButton>
              }
            >
              {option}
            </Chip>
          ))
        }
      />
    </Box>
  );
}

// MUI does not pass the column field to preProcessEditCellProps, so columns that need
// field-specific validation (DBH) pass their own field name.
export function preprocessor(params: GridPreProcessEditCellProps, field?: string) {
  const { props } = params;
  let newValue = props.value;

  if (typeof newValue === 'string' && newValue.trim() !== '') {
    const parsedValue = parseFloat(newValue);
    if (!isNaN(parsedValue)) {
      newValue = parseFloat(parsedValue.toFixed(2));
    }
  }

  // Flag a negative DBH as a cell error: MUI keeps the row in edit mode while any cell is errored,
  // so the invalid value is surfaced instead of being normalized away or persisted.
  const aliasedField = field ? (FIELD_ALIASES_BY_SURFACE.measurementssummary[field] ?? field) : undefined;
  const negativeError = aliasedField !== undefined && isNegativeForNonNegativeField(aliasedField, newValue);

  // MUI carries the previous preprocessing result (including `error`) into the next call. For a
  // field this function validates, the error is recomputed from the current value so a corrected
  // DBH is not latched as invalid; for other fields the incoming error is left untouched.
  return { ...props, value: newValue, error: aliasedField !== undefined ? negativeError : props.error };
}

export const MeasurementsSummaryViewGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: 'ID',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'coreMeasurementID',
    headerName: '#',
    flex: 0.4,
    editable: false,
    filterable: false
  },
  {
    field: 'plotID',
    headerName: 'Plot ID',
    flex: 0.4,
    editable: false,
    filterable: false
  },
  {
    field: 'censusID',
    headerName: 'Census ID',
    flex: 0.4,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratID',
    headerName: 'Quadrat ID',
    flex: 0.4,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratName',
    headerName: 'Quadrat',
    renderHeader: () => formatHeader('Quadrat', 'Name'),
    flex: 0.6,
    editable: true
  },
  {
    field: 'speciesID',
    headerName: 'Species ID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'speciesCode',
    headerName: 'Species Code',
    renderHeader: () => formatHeader('Species', 'Code'),
    flex: 0.7,
    editable: true
  },
  {
    field: 'speciesName',
    headerName: 'Species Name',
    renderHeader: () => formatHeader('Species', 'Name'),
    flex: 0.7,
    editable: false
  },
  {
    field: 'subspeciesName',
    headerName: 'Subspecies Name',
    renderHeader: () => formatHeader('Subspecies', 'Name'),
    flex: 0.7,
    editable: false
  },
  {
    field: 'treeID',
    headerName: 'Tree ID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'treeTag',
    headerName: 'Tree',
    renderHeader: () => formatHeader('Tree', 'Tag'),
    flex: 0.7,
    editable: true
  },
  {
    field: 'stemGUID',
    headerName: 'Stem ID',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'stemTag',
    headerName: 'Stem',
    renderHeader: () => formatHeader('Stem', 'Tag'),
    flex: 0.7,
    editable: true
  },
  {
    field: 'stemLocalX',
    headerName: 'X',
    renderHeader: () => formatHeader('X', 'Stem'),
    flex: 0.7,
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    maxWidth: 100,
    editable: true,
    type: 'number',
    filterOperators: customNumericOperators,
    preProcessEditCellProps: params => preprocessor(params)
  },
  {
    field: 'stemLocalY',
    headerName: 'Y',
    renderHeader: () => formatHeader('Y', 'Stem'),
    flex: 0.7,
    type: 'number',
    maxWidth: 100,
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    editable: true,
    filterOperators: customNumericOperators,
    preProcessEditCellProps: params => preprocessor(params)
  },
  {
    field: 'stemPlotX',
    headerName: 'Plot X',
    renderHeader: () => formatHeader('X', 'Plot'),
    flex: 0.7,
    valueFormatter: (value: number | null | undefined) => {
      return value == null ? '' : Number(value).toFixed(2);
    },
    maxWidth: 100,
    editable: true,
    type: 'number',
    filterOperators: customNumericOperators,
    preProcessEditCellProps: params => preprocessor(params)
  },
  {
    field: 'stemPlotY',
    headerName: 'Plot Y',
    renderHeader: () => formatHeader('Y', 'Plot'),
    flex: 0.7,
    type: 'number',
    maxWidth: 100,
    valueFormatter: (value: number | null | undefined) => {
      return value == null ? '' : Number(value).toFixed(2);
    },
    editable: true,
    filterOperators: customNumericOperators,
    preProcessEditCellProps: params => preprocessor(params)
  },
  {
    field: 'measuredDBH',
    headerName: 'DBH',
    flex: 0.5,
    editable: true,
    type: 'number',
    filterOperators: customNumericOperators,
    valueFormatter: (value: number | null | undefined) => formatMeasurementForDisplay(value ?? 0),
    preProcessEditCellProps: params => preprocessor(params, 'measuredDBH')
  },
  {
    field: 'measuredHOM',
    headerName: 'HOM',
    flex: 0.5,
    editable: true,
    type: 'number',
    filterOperators: customNumericOperators,
    valueFormatter: (value: number | null | undefined) => formatMeasurementForDisplay(value ?? 0),
    preProcessEditCellProps: params => preprocessor(params)
  },
  {
    field: 'description',
    headerName: 'Description',
    flex: 0.6,
    editable: true
  },
  { field: 'attributes', headerName: 'Attributes', flex: 0.7, editable: true }
]);

export const StemGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  {
    field: 'stemTag',
    headerName: 'Stem Tag',
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'localX',
    headerName: 'Plot X',
    flex: 1,
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    editable: true
  },
  {
    field: 'localY',
    headerName: 'Plot Y',
    flex: 1,
    type: 'number',
    valueFormatter: (value: number | null | undefined) => {
      return Number(value ?? 0).toFixed(2);
    },
    editable: true
  },
  {
    field: 'moved',
    headerName: 'Moved',
    flex: 1,
    type: 'boolean',
    editable: true
  },
  {
    field: 'stemDescription',
    headerName: 'StemDescription',
    flex: 1,
    type: 'string',
    editable: true
  }
]);

export const SpeciesLimitsGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false
  },
  {
    field: 'speciesLimitID',
    headerName: '#',
    flex: 0.3,
    editable: false
  },
  {
    field: 'speciesID',
    headerName: 'SpeciesID',
    flex: 0.3,
    editable: false
  },
  {
    field: 'limitType',
    headerName: 'LimitType',
    renderHeader: () => formatHeader('Limit', 'Type'),
    flex: 0.5,
    type: 'singleSelect',
    valueOptions: ['DBH', 'HOM'],
    editable: true
  },
  {
    field: 'lowerBound',
    headerName: 'LowerBound',
    renderHeader: () => formatHeader('Lower', 'Limit'),
    flex: 0.5,
    type: 'number',
    editable: true
  },
  {
    field: 'upperBound',
    headerName: 'UpperBound',
    renderHeader: () => formatHeader('Upper', 'Limit'),
    flex: 0.5,
    type: 'number',
    editable: true
  }
]);

export const RolesGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false,
    filterable: false
  },
  { field: 'roleName', headerName: 'Role', flex: 1, editable: true },
  {
    field: 'roleDescription',
    headerName: 'Description',
    flex: 1,
    editable: true
  }
]);

// Per-type width presets for the 53-column "All Historical Data" archive grid.
// Replaces the former uniform `flex: 0.3`, which starved every header down to one
// or two visible characters. minWidth guarantees each header renders legibly even
// when flex distribution would otherwise shrink it below readability.
export const VIEW_FULL_TABLE_COLUMN_WIDTHS = {
  tag: { minWidth: 110, flex: 0.5 },
  code: { minWidth: 90, flex: 0.4 },
  measurement: { minWidth: 120, flex: 0.5 },
  date: { minWidth: 140, flex: 0.5 },
  name: { minWidth: 160, flex: 0.8 },
  description: { minWidth: 220, flex: 1.2 }
} as const;

const formatStoredMeasurementOrBlank = (value: unknown): string => (value == null || value === '' ? '' : formatMeasurementForDisplay(value));

export const ViewFullTableGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'coreMeasurementID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'measuredDBH',
    headerName: 'MeasuredDBH',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    valueFormatter: formatStoredMeasurementOrBlank,
    editable: false,
    filterable: false
  },
  {
    field: 'measuredHOM',
    headerName: 'MeasuredHOM',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    valueFormatter: formatStoredMeasurementOrBlank,
    editable: false,
    filterable: false
  },
  {
    field: 'description',
    headerName: 'Description',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.description,
    editable: false,
    filterable: false
  },
  {
    field: 'plotID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'plotName',
    headerName: 'PlotName',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'locationName',
    headerName: 'LocationName',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'countryName',
    headerName: 'CountryName',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'dimensionX',
    headerName: 'DimensionX',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'dimensionY',
    headerName: 'DimensionY',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'plotArea',
    headerName: 'PlotArea',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'plotGlobalX',
    headerName: 'PlotGlobalX',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'plotGlobalY',
    headerName: 'PlotGlobalY',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'plotGlobalZ',
    headerName: 'PlotGlobalZ',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'plotGlobalCoordinatesEPSG',
    headerName: 'PlotGlobalCoordinatesEPSG',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'plotShape',
    headerName: 'PlotShape',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'plotDescription',
    headerName: 'PlotDescription',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.description,
    editable: false,
    filterable: false
  },
  {
    field: 'plotDefaultDimensionUnits',
    headerName: 'PlotDefaultDimensionUnits',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'plotDefaultCoordinateUnits',
    headerName: 'PlotDefaultCoordinateUnits',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'plotDefaultAreaUnits',
    headerName: 'PlotDefaultAreaUnits',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'plotDefaultDBHUnits',
    headerName: 'PlotDefaultDBHUnits',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'plotDefaultHOMUnits',
    headerName: 'PlotDefaultHOMUnits',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'censusID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'censusStartDate',
    headerName: 'CensusStartDate',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.date,
    editable: false,
    filterable: false
  },
  {
    field: 'censusEndDate',
    headerName: 'CensusEndDate',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.date,
    editable: false,
    filterable: false
  },
  {
    field: 'censusDescription',
    headerName: 'CensusDescription',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.description,
    editable: false,
    filterable: false
  },
  {
    field: 'plotCensusNumber',
    headerName: 'PlotCensusNumber',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratName',
    headerName: 'QuadratName',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratDimensionX',
    headerName: 'QuadratDimensionX',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratDimensionY',
    headerName: 'QuadratDimensionY',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratArea',
    headerName: 'QuadratArea',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratStartX',
    headerName: 'QuadratStartX',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratStartY',
    headerName: 'QuadratStartY',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'quadratShape',
    headerName: 'QuadratShape',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'treeID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'treeTag',
    headerName: 'TreeTag',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.tag,
    editable: false,
    filterable: false
  },
  {
    field: 'stemGUID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'stemTag',
    headerName: 'StemTag',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.tag,
    editable: false,
    filterable: false
  },
  {
    field: 'stemLocalX',
    headerName: 'StemLocalX',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'stemLocalY',
    headerName: 'StemLocalY',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'stemPlotX',
    headerName: 'StemPlotX',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'stemPlotY',
    headerName: 'StemPlotY',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.measurement,
    editable: false,
    filterable: false
  },
  {
    field: 'speciesID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'speciesCode',
    headerName: 'SpeciesCode',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'speciesName',
    headerName: 'SpeciesName',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'subspeciesName',
    headerName: 'SubspeciesName',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'subspeciesAuthority',
    headerName: 'SubspeciesAuthority',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'speciesIDLevel',
    headerName: 'SpeciesIDLevel',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'genusID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'genus',
    headerName: 'Genus',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'genusAuthority',
    headerName: 'GenusAuthority',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'familyID',
    headerName: '#',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.code,
    editable: false,
    filterable: false
  },
  {
    field: 'family',
    headerName: 'Family',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.name,
    editable: false,
    filterable: false
  },
  {
    field: 'attributes',
    headerName: 'Attributes',
    ...VIEW_FULL_TABLE_COLUMN_WIDTHS.description,
    editable: false,
    filterable: false
  }
]);

export const UnifiedChangelogGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'changeID',
    headerName: '#',
    flex: 1,
    editable: false,
    filterable: false
  },
  {
    field: 'tableName',
    headerName: 'Table',
    flex: 0.5,
    editable: false
  },
  {
    field: 'recordID',
    headerName: 'Record',
    flex: 0.5,
    editable: false,
    filterable: false
  },
  {
    field: 'operation',
    headerName: 'Op',
    flex: 0.3,
    editable: false
  },
  {
    field: 'oldRowState',
    headerName: 'Old',
    flex: 1,
    editable: false
  },
  {
    field: 'newRowState',
    headerName: 'New',
    flex: 1,
    editable: false
  },
  {
    field: 'changeTimestamp',
    headerName: 'Change Time',
    flex: 0.5,
    editable: false
  },
  {
    field: 'changedBy',
    headerName: 'Changed By',
    flex: 0.5,
    editable: false
  }
]);

export const AllTaxonomiesViewGridColumns: GridColDef[] = standardizeGridColumns([
  {
    field: 'id',
    headerName: '#',
    flex: 0.3,
    editable: false
  },
  {
    field: 'speciesID',
    headerName: '#',
    flex: 0.5,
    type: 'number',
    editable: false
  },
  {
    field: 'speciesCode',
    headerName: 'Species Code',
    renderHeader: () => formatHeader('Species', 'Code'),
    flex: 0.5,
    type: 'string',
    editable: true
  },
  {
    field: 'familyID',
    headerName: 'Family ID',
    flex: 0,
    type: 'number',
    editable: false
  },
  {
    field: 'family',
    headerName: 'Family',
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'genusID',
    headerName: 'Genus ID',
    flex: 1,
    type: 'number',
    editable: false
  },
  {
    field: 'genus',
    headerName: 'Genus',
    flex: 0.75,
    type: 'string',
    editable: true
  },
  {
    field: 'genusAuthority',
    headerName: 'Genus Auth',
    renderHeader: () => formatHeader('Genus', 'Authority'),
    flex: 0.75,
    type: 'string',
    editable: true
  },
  {
    field: 'speciesName',
    headerName: 'Species',
    renderHeader: () => formatHeader('Species', 'Name'),
    flex: 0.75,
    type: 'string',
    editable: true
  },
  {
    field: 'subspeciesName',
    headerName: 'Subspecies',
    renderHeader: () => formatHeader('Subspecies', 'Name'),
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'idLevel',
    headerName: 'Species ID Level',
    renderHeader: () => formatHeader('Species', 'ID Level'),
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'speciesAuthority',
    headerName: 'Species Auth',
    renderHeader: () => formatHeader('Species', 'Authority'),
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'subspeciesAuthority',
    headerName: 'Subspecies Auth',
    renderHeader: () => formatHeader('Subspecies', 'Authority'),
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'fieldFamily',
    headerName: 'Field Family',
    renderHeader: () => formatHeader('Field', 'Family'),
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'validCode',
    headerName: 'Valid Code',
    renderHeader: () => formatHeader('Valid', 'Code'),
    flex: 1,
    type: 'string',
    editable: true
  },
  {
    field: 'description',
    headerName: 'Species Description',
    renderHeader: () => formatHeader('Species', 'Description'),
    flex: 1,
    type: 'string',
    editable: true
  }
]);
