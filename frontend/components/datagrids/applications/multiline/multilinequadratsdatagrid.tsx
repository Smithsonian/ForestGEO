'use client';

import React, { useState } from 'react';
import IsolatedMultilineDataGridCommons from '@/components/datagrids/isolatedmultilinedatagridcommons';
import { QuadratsFormGridColumns } from '@/components/client/formcolumns';
import { DataGridSignals, FormType } from '@/config/macros/formdetails';
import { Box } from '@mui/joy';
import RenderFormExplanations from '@/components/client/renderformexplanations';

export default function MultilineQuadratsDataGrid(props: DataGridSignals) {
  const { setChangesSubmitted, setIsSubmittingChanges, onRowsSavedFormStaysOpen } = props;
  const initialQuadratsRow = {
    id: 0,
    quadrat: '',
    startx: null,
    starty: null,
    dimx: 0,
    dimy: 0,
    area: null,
    quadratshape: ''
  };
  const [refresh, setRefresh] = useState(false);

  return (
    <Box>
      {RenderFormExplanations(FormType.quadrats)}
      <IsolatedMultilineDataGridCommons
        gridType="quadrats"
        gridColumns={QuadratsFormGridColumns}
        refresh={refresh}
        setRefresh={setRefresh}
        initialRow={initialQuadratsRow}
        setChangesSubmitted={setChangesSubmitted}
        setIsSubmittingChanges={setIsSubmittingChanges}
        onRowsSavedFormStaysOpen={onRowsSavedFormStaysOpen}
      />
    </Box>
  );
}
