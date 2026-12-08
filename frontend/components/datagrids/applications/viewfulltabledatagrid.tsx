// viewfulltable view datagrid
'use client';

import React, { useRef, useState } from 'react';
import { ViewFullTableGridColumns } from '@/components/client/datagridcolumns';
import { ViewFullTableRDS } from '@/lib/db/definitions/views';
import { useOrgCensusContext, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import { useLoading } from '@/app/contexts/loadingprovider';
import IsolatedDataGridCommons, { IsolatedDataGridCommonsHandle } from '@/components/datagrids/isolateddatagridcommons';
import { CachedOutlined } from '@mui/icons-material';
import ailogger from '@/ailogger';

const RESET_VIEW_LOADING_MESSAGE = 'Refreshing Historical Data View...';
const RESET_VIEW_FAILURE_MESSAGE = 'Reset View failed. The view was not rebuilt; please try again.';

export default function ViewFullTableDataGrid() {
  const initialViewFullTable: ViewFullTableRDS = {
    // datagrid
    id: 0,

    // IDs
    coreMeasurementID: 0,
    plotID: 0,
    censusID: 0,
    quadratID: 0,
    treeID: 0,
    stemGUID: 0,
    speciesID: 0,
    genusID: 0,
    familyID: 0,

    // coremeasurements
    measurementDate: undefined,
    measuredDBH: 0,
    measuredHOM: 0,
    description: '',
    isValidated: false,

    // plots
    plotName: '',
    locationName: '',
    countryName: '',
    dimensionX: 0,
    dimensionY: 0,
    plotArea: 0,
    plotGlobalX: 0,
    plotGlobalY: 0,
    plotGlobalZ: 0,
    plotGlobalCoordinatesEPSG: 0,
    plotShape: '',
    plotDescription: '',
    plotDefaultDimensionUnits: '',
    plotDefaultCoordinateUnits: '',
    plotDefaultAreaUnits: '',
    plotDefaultDBHUnits: '',
    plotDefaultHOMUnits: '',

    // census
    censusStartDate: undefined,
    censusEndDate: undefined,
    censusDescription: '',
    plotCensusNumber: 0,

    // quadrats
    quadratName: '',
    quadratDimensionX: 0,
    quadratDimensionY: 0,
    quadratArea: 0,
    quadratStartX: 0,
    quadratStartY: 0,
    quadratShape: '',

    // trees
    treeTag: '',

    // stems
    stemTag: '',
    stemLocalX: 0,
    stemLocalY: 0,

    // species
    speciesCode: '',
    speciesName: '',
    subspeciesName: '',
    subspeciesAuthority: '',
    speciesIDLevel: '',

    // genus
    genus: '',
    genusAuthority: '',

    // family
    family: '',

    // attributes
    attributes: '',
    userDefinedFields: ''
  };

  const [refresh, setRefresh] = useState(false);
  const dataGridRef = useRef<IsolatedDataGridCommonsHandle>(null);
  const currentSite = useSiteContext();
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();
  const { setLoading } = useLoading();

  async function reloadVFT() {
    try {
      setLoading(true, RESET_VIEW_LOADING_MESSAGE);
      const censusID = currentCensus?.dateRanges?.[0]?.censusID;
      const body = currentPlot?.plotID != null && censusID != null ? JSON.stringify({ plotID: currentPlot.plotID, censusID }) : undefined;
      const response = await fetch(`/api/refreshviews/viewfulltable/${currentSite?.schemaName ?? ''}`, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body
      });
      if (!response.ok) throw new Error(`Historical Data view refresh answered HTTP ${response.status}`);
      setRefresh(true);
    } catch (error: unknown) {
      ailogger.error('Historical Data view refresh failed', error instanceof Error ? error : new Error(String(error)));
      dataGridRef.current?.showSnackbar(RESET_VIEW_FAILURE_MESSAGE, 'error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <IsolatedDataGridCommons
      ref={dataGridRef}
      initialRow={initialViewFullTable}
      gridType={'viewfulltable'}
      gridColumns={ViewFullTableGridColumns}
      refresh={refresh}
      setRefresh={setRefresh}
      dynamicButtons={[{ label: 'Reset View', onClick: async () => await reloadVFT(), tooltip: 'Manually reload the view', icon: <CachedOutlined /> }]}
      enablePageJump
      enableInfiniteScroll
    />
  );
}
