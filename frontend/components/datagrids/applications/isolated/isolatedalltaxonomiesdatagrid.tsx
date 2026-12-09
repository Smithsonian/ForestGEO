// alltaxonomiesview datagrid
'use client';
import { GridRenderEditCellParams } from '@mui/x-data-grid';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Button, Snackbar, Typography } from '@mui/joy';
import UploadParentModal from '@/components/uploadsystemhelpers/uploadparentmodal';
import { FormType } from '@/config/macros/formdetails';
import { AllTaxonomiesViewRDS } from '@/lib/db/definitions/views';
import { AllTaxonomiesViewGridColumns, formatHeader } from '@/components/client/datagridcolumns';
import { SpeciesLimitsRDS, SpeciesRDS } from '@/lib/db/definitions/taxonomies';
import IsolatedDataGridCommons from '@/components/datagrids/isolateddatagridcommons';
import MultilineModal from '@/components/datagrids/applications/multiline/multilinemodal';
import CheckCircleOutlineIcon from '@mui/icons-material/CheckCircleOutline';
import HighlightOffIcon from '@mui/icons-material/HighlightOff';
import { AssignmentOutlined, UploadFileOutlined } from '@mui/icons-material';
import SpeciesLimitsModal, { type SpeciesLimitsSaveOutcome } from '@/components/client/modals/specieslimitsmodal';
import { useOrgCensusContext, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import ailogger from '@/ailogger';

const SPECIES_LIMITS_NOTICE_AUTO_HIDE_MS = 4000;
const NO_SPECIES_LIMITS: SpeciesLimitsRDS[] = [];

export default function IsolatedAllTaxonomiesViewDataGrid() {
  const initialAllTaxonomiesViewRDSRow: AllTaxonomiesViewRDS = {
    id: 0,
    familyID: 0,
    genusID: 0,
    speciesID: 0,
    family: '',
    genus: '',
    genusAuthority: '',
    speciesCode: '',
    speciesName: '',
    subspeciesName: '',
    idLevel: '',
    speciesAuthority: '',
    subspeciesAuthority: '',
    validCode: '',
    fieldFamily: '',
    description: ''
  };
  const [refresh, setRefresh] = useState(false);
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [isManualEntryFormOpen, setIsManualEntryFormOpen] = useState(false);
  const [isSpeciesLimitsDialogOpen, setIsSpeciesLimitsDialogOpen] = useState(false);
  const [selectedSpeciesRow, setSelectedSpeciesRow] = useState<SpeciesRDS | null>(null);
  const [loadedSpeciesLimits, setLoadedSpeciesLimits] = useState<{ scopeKey: string; reloadCount: number; limits: SpeciesLimitsRDS[] }>({
    scopeKey: '',
    reloadCount: 0,
    limits: []
  });
  const [speciesLimitsReloadCount, setSpeciesLimitsReloadCount] = useState(0);
  const [speciesLimitsNotice, setSpeciesLimitsNotice] = useState<{ open: boolean; message: string; color: 'success' | 'danger' }>({
    open: false,
    message: '',
    color: 'success'
  });
  const currentSite = useSiteContext();
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();

  const plotID = currentPlot?.plotID;
  const plotCensusNumber = currentCensus?.plotCensusNumber;
  const schemaName = currentSite?.schemaName;
  const speciesLimitsScopeKey = `${schemaName}/${plotID}/${plotCensusNumber}`;
  const allSpeciesLimits = loadedSpeciesLimits.scopeKey === speciesLimitsScopeKey ? loadedSpeciesLimits.limits : NO_SPECIES_LIMITS;
  // Offering "Add" before the current answer arrives would let a species that already has a limit get a second one.
  const areSpeciesLimitsCurrent = loadedSpeciesLimits.scopeKey === speciesLimitsScopeKey && loadedSpeciesLimits.reloadCount === speciesLimitsReloadCount;

  useEffect(() => {
    if (!plotID || !plotCensusNumber || !schemaName) return;
    let isCurrentScope = true;

    async function fetchLimits() {
      const response = await fetch(`/api/specieslimits/${plotID}/${plotCensusNumber}?schema=${schemaName}`, { method: 'GET' });
      if (!response.ok) throw new Error(`Species limits request failed with status ${response.status}`);
      const limits: SpeciesLimitsRDS[] = await response.json();
      if (isCurrentScope) setLoadedSpeciesLimits({ scopeKey: speciesLimitsScopeKey, reloadCount: speciesLimitsReloadCount, limits });
    }

    fetchLimits().catch(ailogger.error);
    return () => {
      isCurrentScope = false;
    };
  }, [plotID, plotCensusNumber, schemaName, speciesLimitsScopeKey, speciesLimitsReloadCount]);

  useEffect(() => {
    if (refresh) setSpeciesLimitsReloadCount(count => count + 1);
  }, [refresh]);

  const reloadSpeciesLimits = useCallback(() => setSpeciesLimitsReloadCount(count => count + 1), []);

  const handleOpenSpeciesLimitsModal = useCallback((speciesRow: SpeciesRDS) => {
    setSelectedSpeciesRow(speciesRow);
    setIsSpeciesLimitsDialogOpen(true);
  }, []);

  const handleSpeciesLimitsSaveOutcome = useCallback((outcome: SpeciesLimitsSaveOutcome) => {
    setSpeciesLimitsNotice({ open: true, message: outcome.message, color: outcome.status === 'saved' ? 'success' : 'danger' });
  }, []);

  const handleCloseSpeciesLimitsModal = () => {
    setIsSpeciesLimitsDialogOpen(false);
    setSelectedSpeciesRow(null);
  };

  const renderSpeciesLimitsCell = useCallback(
    (params: GridRenderEditCellParams) => {
      const speciesLimits = allSpeciesLimits.find(limit => limit.speciesID === params.row.speciesID);
      const hasLimits = speciesLimits !== undefined && speciesLimits.upperBound !== undefined && speciesLimits.lowerBound !== undefined;
      return (
        <Box sx={{ height: '100%', width: '100%' }}>
          <Button
            variant={'plain'}
            startDecorator={hasLimits ? <CheckCircleOutlineIcon color="success" /> : <HighlightOffIcon color="warning" />}
            disabled={!areSpeciesLimitsCurrent}
            onClick={() => handleOpenSpeciesLimitsModal(params.row as SpeciesRDS)}
            sx={{
              display: 'flex',
              justifyContent: 'flex-start',
              gap: 1,
              padding: '0.5em 1em',
              textTransform: 'none',
              width: '100%'
            }}
          >
            <Box sx={{ display: 'flex', flex: 1, flexDirection: 'column', alignItems: 'center' }}>
              {hasLimits ? formatHeader('Modify', 'Species Limits') : formatHeader('Add', 'Species Limits')}
            </Box>
          </Button>
        </Box>
      );
    },
    [allSpeciesLimits, areSpeciesLimitsCurrent, handleOpenSpeciesLimitsModal]
  );

  const columns = useMemo(() => {
    return [
      ...AllTaxonomiesViewGridColumns,
      {
        field: 'speciesLimits',
        headerName: 'Species Limits',
        renderHeader: () => formatHeader('Species', 'Limits'),
        flex: 1,
        renderCell: renderSpeciesLimitsCell,
        editable: false,
        sortable: false,
        filterable: false
      }
    ];
  }, [renderSpeciesLimitsCell]);

  return (
    <>
      <UploadParentModal
        isUploadModalOpen={isUploadModalOpen}
        handleCloseUploadModal={() => {
          setIsUploadModalOpen(false);
          setRefresh(true);
        }}
        formType={FormType.species}
      />

      <MultilineModal
        isManualEntryFormOpen={isManualEntryFormOpen}
        handleCloseManualEntryForm={() => {
          setIsManualEntryFormOpen(false);
          setRefresh(true);
        }}
        formType={'species'}
      />

      <IsolatedDataGridCommons
        defaultHideEmpty
        gridType="alltaxonomiesview"
        gridColumns={columns}
        refresh={refresh}
        setRefresh={setRefresh}
        initialRow={initialAllTaxonomiesViewRDSRow}
        fieldToFocus={'speciesCode'}
        clusters={{
          Family: ['family'],
          Genus: ['genus', 'genusAuthority'],
          Species: ['speciesCode', 'speciesName', 'idLevel', 'speciesAuthority', 'fieldFamily', 'validCode', 'description'],
          Subspecies: ['subspeciesName', 'subspeciesAuthority']
        }}
        dynamicButtons={[
          {
            label: 'Manual Entry Form',
            onClick: () => setIsManualEntryFormOpen(true),
            tooltip: 'Submit data by filling out a form',
            icon: <AssignmentOutlined />
          },
          { label: 'Upload', onClick: () => setIsUploadModalOpen(true), tooltip: 'Submit data by uploading a CSV file', icon: <UploadFileOutlined /> }
        ]}
      />
      {selectedSpeciesRow && (
        <SpeciesLimitsModal
          openSpeciesLimitsModal={isSpeciesLimitsDialogOpen}
          handleCloseSpeciesLimitsModal={handleCloseSpeciesLimitsModal}
          incomingSpecies={selectedSpeciesRow}
          allSpeciesLimits={allSpeciesLimits}
          setRefresh={reloadSpeciesLimits}
          onSaveOutcome={handleSpeciesLimitsSaveOutcome}
        />
      )}
      <Snackbar
        open={speciesLimitsNotice.open}
        autoHideDuration={SPECIES_LIMITS_NOTICE_AUTO_HIDE_MS}
        onClose={() => setSpeciesLimitsNotice(previous => ({ ...previous, open: false }))}
        color={speciesLimitsNotice.color}
        variant="soft"
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      >
        <Typography level="body-md">{speciesLimitsNotice.message}</Typography>
      </Snackbar>
    </>
  );
}
