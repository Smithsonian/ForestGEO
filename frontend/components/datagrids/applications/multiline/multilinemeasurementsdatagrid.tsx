'use client';

// multiline measurements datagrid
import React, { useEffect, useMemo, useState } from 'react';
import IsolatedMultilineDataGridCommons from '@/components/datagrids/isolatedmultilinedatagridcommons';
import { MeasurementsFormGridColumns } from '@/components/client/formcolumns';
import { DataGridSignals, FormType } from '@/config/macros/formdetails';
import { Box } from '@mui/joy';
import RenderFormExplanations from '@/components/client/renderformexplanations';
import { useOrgCensusContext, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import { GridColDef } from '@mui/x-data-grid';
import { DatePicker } from '@mui/x-date-pickers';
import moment from 'moment';
import CircularProgress from '@mui/joy/CircularProgress';
import { getSelectableOptionsForField, loadSelectableOptions, selectableAutocomplete, selectableOptionKeyForField } from '@/components/client/clientmacros';
import ailogger from '@/ailogger';

export default function MultilineMeasurementsDataGrid(props: DataGridSignals) {
  const { setChangesSubmitted, setIsSubmittingChanges } = props;
  const initialMeasurementsFormRow = {
    id: 0,
    tag: '',
    stemtag: '',
    spcode: '',
    quadrat: '',
    lx: 0,
    ly: 0,
    dbh: 0,
    hom: 0,
    date: null,
    codes: '',
    description: ''
  };
  const [refresh, setRefresh] = useState(false);
  const currentSite = useSiteContext();
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();
  const [selectableOpts, setSelectableOpts] = useState<{ [optName: string]: string[] }>({
    treeTag: [],
    stemTag: [],
    quadratName: [],
    speciesCode: [],
    codes: []
  });

  useEffect(() => {
    loadSelectableOptions(currentSite, currentPlot, currentCensus, setSelectableOpts).catch(ailogger.error);
  }, [currentSite, currentPlot, currentCensus]);

  const gridColumns: GridColDef[] = useMemo(() => {
    return [
      ...MeasurementsFormGridColumns.map((column: GridColDef) => {
        const hasPickList = Object.prototype.hasOwnProperty.call(selectableOpts, selectableOptionKeyForField(column.field));
        if (!hasPickList && column.field !== 'date') return column;
        return {
          ...column,
          renderEditCell: (params: any) => {
            if (hasPickList) {
              return (
                <Box sx={{ display: 'flex', flex: 1, flexDirection: 'column', width: '100%', height: '100%' }}>
                  {selectableAutocomplete(params, column, selectableOpts)}
                </Box>
              );
            } else if (column.field === 'date') {
              return (
                <DatePicker
                  sx={{ my: 1 }}
                  label={column.headerName}
                  value={moment(params.value, 'YYYY-MM-DD')}
                  onChange={newValue => {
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
              );
            }
          }
        };
      })
    ];
  }, [selectableOpts]);

  return Object.keys(selectableOpts)
    .filter(i => !['treeTag', 'stemTag'].includes(i))
    .every(key => selectableOpts[key].length > 0) ? (
    <Box
      sx={{
        '& .MuiDataGrid-columnHeaderTitle': { whiteSpace: 'normal', lineHeight: 1.25 },
        '& .MuiDataGrid-editInputCell input': { px: '6px' },
        '& .MuiDataGrid-columnHeader--sorted, & .MuiDataGrid-columnHeader--filtered': {
          '& .MuiDataGrid-iconButtonContainer': { position: 'absolute', bottom: 1, right: 0, width: 'auto' },
          '& .MuiDataGrid-iconButtonContainer:has(.MuiDataGrid-filterIcon)': { right: 'auto', left: 0 },
          '& .MuiDataGrid-iconButtonContainer button': { minWidth: 0, minHeight: 0, width: 14, height: 14, p: 0 },
          '& .MuiDataGrid-iconButtonContainer svg': { fontSize: 14 }
        }
      }}
    >
      {RenderFormExplanations(FormType.measurements)}
      <IsolatedMultilineDataGridCommons
        gridType="measurements"
        gridColumns={gridColumns}
        refresh={refresh}
        setRefresh={setRefresh}
        initialRow={initialMeasurementsFormRow}
        setChangesSubmitted={setChangesSubmitted}
        setIsSubmittingChanges={setIsSubmittingChanges}
      />
    </Box>
  ) : (
    <CircularProgress />
  );
}
