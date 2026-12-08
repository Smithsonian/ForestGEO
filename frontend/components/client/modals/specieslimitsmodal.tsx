'use client';

import { Dispatch, SetStateAction, useEffect, useState } from 'react';
import { SpeciesLimitsRDS, SpeciesRDS } from '@/lib/db/definitions/taxonomies';
import {
  Accordion,
  AccordionDetails,
  AccordionGroup,
  AccordionSummary,
  Box,
  Button,
  Chip,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Modal,
  ModalDialog,
  Slider,
  Stack,
  Switch,
  Typography
} from '@mui/joy';
import SouthIcon from '@mui/icons-material/South';
import NorthIcon from '@mui/icons-material/North';
import { useOrgCensusContext, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import { Info } from '@mui/icons-material';
import ailogger from '@/ailogger';
import { readResponsePayload } from '@/components/uploadsystemhelpers/uploadsessionconflicts';

export type SpeciesLimitsSaveOutcome = { status: 'saved' | 'failed'; message: string };

const NEW_SPECIES_LIMIT_ID = 0;
export const SPECIES_LIMITS_SAVED_MESSAGE = 'Species limits saved.';
export const SPECIES_LIMITS_SAVE_FAILED_MESSAGE = 'Species limits could not be saved. Please try again.';

/** The write handlers return their reason as a JSON `error` or `message` string; anything else gets the fallback. */
function describeSpeciesLimitsSaveFailure(payload: unknown): string {
  if (payload !== null && typeof payload === 'object') {
    const { error, message } = payload as { error?: unknown; message?: unknown };
    if (typeof error === 'string' && error.trim() !== '') return error;
    if (typeof message === 'string' && message.trim() !== '') return message;
  }
  return SPECIES_LIMITS_SAVE_FAILED_MESSAGE;
}

export default function SpeciesLimitsModal(props: {
  openSpeciesLimitsModal: boolean;
  handleCloseSpeciesLimitsModal: () => void;
  incomingSpecies: SpeciesRDS;
  allSpeciesLimits: SpeciesLimitsRDS[];
  setRefresh: Dispatch<SetStateAction<boolean>>;
  onSaveOutcome: (outcome: SpeciesLimitsSaveOutcome) => void;
}) {
  const BUFFER = 10;
  const { openSpeciesLimitsModal, handleCloseSpeciesLimitsModal, incomingSpecies, allSpeciesLimits, setRefresh, onSaveOutcome } = props;
  const currentSite = useSiteContext();
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();
  const currentCensusID = currentCensus?.dateRanges?.[0]?.censusID;
  // Saving rewrites censusID and plotID to the current ones, so a limit from any other scope must never be edited.
  const currentScopeLimits = allSpeciesLimits.filter(limit => limit.censusID === currentCensusID && limit.plotID === currentPlot?.plotID);
  const defaultLower = currentScopeLimits.reduce((min, limit) => Math.min(min, limit.lowerBound || Infinity), 10);
  const defaultUpper = currentScopeLimits.reduce((max, limit) => Math.max(max, limit.upperBound || -Infinity), 100);
  const originalLimit = currentScopeLimits.find(limit => limit.speciesID === incomingSpecies.speciesID);
  const initialLowerBound = originalLimit?.lowerBound ?? defaultLower;
  const initialUpperBound = originalLimit?.upperBound ?? defaultUpper;
  const [newSpeciesLimit, setNewSpeciesLimit] = useState<SpeciesLimitsRDS | undefined>(originalLimit);
  const [range, setRange] = useState<{ min: number; max: number }>({
    min: Math.min(defaultLower, initialLowerBound) - BUFFER,
    max: Math.max(defaultUpper, initialUpperBound) + BUFFER
  });
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<'enable' | 'disable' | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    const lower = originalLimit?.lowerBound ?? defaultLower;
    const upper = originalLimit?.upperBound ?? defaultUpper;

    setNewSpeciesLimit(originalLimit);
    setRange(current => ({
      min: Math.min(current.min, lower - BUFFER),
      max: Math.max(current.max, upper + BUFFER)
    }));
  }, [originalLimit, defaultLower, defaultUpper]);

  function handleSliderChange(_: Event, newValue: number | number[]) {
    if (Array.isArray(newValue) && newValue.length === 2) {
      const [lower, upper] = newValue;

      setNewSpeciesLimit({ ...newSpeciesLimit, lowerBound: lower, upperBound: upper });

      const newRange = { ...range };

      if (lower <= range.min + BUFFER) {
        newRange.min = lower - BUFFER;
      }
      if (upper >= range.max - BUFFER) {
        newRange.max = upper + BUFFER;
      }

      setRange(newRange);
    }
  }

  function handleToggleSwitch(action: 'enable' | 'disable') {
    setPendingAction(action);
    setConfirmationOpen(true);
  }

  function confirmToggleAction() {
    if (pendingAction === 'enable') {
      setNewSpeciesLimit(originalLimit ?? { lowerBound: defaultLower, upperBound: defaultUpper, speciesID: incomingSpecies.speciesID });
    } else if (pendingAction === 'disable') {
      setNewSpeciesLimit(undefined);
    }
    setPendingAction(null);
    setConfirmationOpen(false);
  }

  function cancelToggleAction() {
    setPendingAction(null);
    setConfirmationOpen(false);
  }

  function handleInputChange(value: string, type: 'lower' | 'upper') {
    const parsedValue = parseFloat(value);
    if (!isNaN(parsedValue)) {
      const newLimits: [number, number] = [newSpeciesLimit?.lowerBound ?? defaultLower, newSpeciesLimit?.upperBound ?? defaultUpper];
      if (type === 'lower') {
        newLimits[0] = Math.min(parsedValue, newLimits[1] - 0.1);
        if (parsedValue < range.min) {
          setRange({ ...range, min: parsedValue });
        }
      } else {
        newLimits[1] = Math.max(parsedValue, newLimits[0] + 0.1);
        if (parsedValue > range.max) {
          setRange({ ...range, max: parsedValue });
        }
      }
      setNewSpeciesLimit({ ...newSpeciesLimit, lowerBound: newLimits[0], upperBound: newLimits[1] });
    }
  }

  async function handleSave() {
    if (isSaving) return;
    setIsSaving(true);
    try {
      await saveSpeciesLimit();
    } finally {
      setIsSaving(false);
    }
  }

  async function saveSpeciesLimit() {
    if (newSpeciesLimit === undefined && originalLimit === undefined) return closeModal();
    const submittedSpeciesLimit: SpeciesLimitsRDS = {
      ...newSpeciesLimit,
      limitType: 'DBH',
      censusID: currentCensusID,
      plotID: currentPlot?.plotID,
      speciesLimitID: originalLimit?.speciesLimitID ?? NEW_SPECIES_LIMIT_ID
    };
    const method = newSpeciesLimit !== undefined ? (originalLimit ? 'PATCH' : 'POST') : 'DELETE'; // if an original limit exists, use PATCH, otherwise use POST
    const endpoint = `/api/fixeddata/specieslimits/${currentSite?.schemaName}/speciesLimitID/${currentPlot?.plotID}/${currentCensus?.plotCensusNumber}`;
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldRow: originalLimit, newRow: newSpeciesLimit !== undefined ? submittedSpeciesLimit : originalLimit })
      });
    } catch (networkError: unknown) {
      // fetch only rejects on a network failure; the draft stays so Save can be retried.
      ailogger.error('Error saving species limits:', networkError instanceof Error ? networkError : new Error(String(networkError)));
      onSaveOutcome({ status: 'failed', message: SPECIES_LIMITS_SAVE_FAILED_MESSAGE });
      return;
    }
    if (!response.ok) {
      onSaveOutcome({ status: 'failed', message: describeSpeciesLimitsSaveFailure(await readResponsePayload(response)) });
      return;
    }
    setRefresh(true);
    onSaveOutcome({ status: 'saved', message: SPECIES_LIMITS_SAVED_MESSAGE });
    closeModal();
  }

  function closeModal() {
    setRange({
      min: Math.min(defaultLower, initialLowerBound) - BUFFER,
      max: Math.max(defaultUpper, initialUpperBound) + BUFFER
    }); // reset values in case modal's opened again
    handleCloseSpeciesLimitsModal();
  }

  return (
    <Modal open={openSpeciesLimitsModal} onClose={handleCloseSpeciesLimitsModal}>
      <ModalDialog sx={{ width: 'min(640px, calc(100vw - 32px))' }}>
        <DialogTitle>
          <Stack direction="row" spacing={2} sx={{ width: '100%', height: '100%' }}>
            <FormControl orientation="horizontal" sx={{ width: '100%', height: '100%', justifyContent: 'space-between' }}>
              <Box sx={{ display: 'flex', flex: 1, mr: 2, flexDirection: 'column' }}>
                <FormLabel>
                  <Typography level={'title-lg'}>Species Limits for {incomingSpecies.speciesName}</Typography>
                </FormLabel>
                <FormHelperText sx={{ mt: 0 }}>{newSpeciesLimit === undefined ? `Enable limits` : `Disable limits`}</FormHelperText>
              </Box>
              <Switch
                aria-label={'enable or disable species limits switch'}
                checked={newSpeciesLimit !== undefined}
                onChange={event => handleToggleSwitch(event.target.checked ? 'enable' : 'disable')}
                color={newSpeciesLimit !== undefined ? 'success' : 'neutral'}
                variant={newSpeciesLimit !== undefined ? 'solid' : 'outlined'}
                endDecorator={newSpeciesLimit !== undefined ? 'Enabled' : 'Disabled'}
                slotProps={{
                  endDecorator: {
                    sx: {
                      minWidth: 24
                    }
                  }
                }}
              />
            </FormControl>
          </Stack>
        </DialogTitle>
        <DialogContent>
          <AccordionGroup sx={{ width: '100%', height: '100%' }}>
            <Accordion expanded={newSpeciesLimit !== undefined} disabled={newSpeciesLimit === undefined}>
              <AccordionSummary>Modify Species Limit</AccordionSummary>
              <AccordionDetails>
                <FormControl sx={{ width: '100%', height: '100%', mb: 5 }}>
                  <Input aria-label={'species limits dbh input'} value={'DBH'} disabled />
                  <FormHelperText>Only DBH limits can be set!</FormHelperText>
                </FormControl>
                <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2, mb: 2 }}>
                  <FormControl id={'set-species-lower-limit'} sx={{ flex: 1, minWidth: 0 }}>
                    <FormLabel id={'set-species-lower-limit-label'} htmlFor={'set-species-lower-limit'}>
                      Lower Limit
                    </FormLabel>
                    <Input
                      aria-labelledby={'set-species-lower-limit-label'}
                      type="number"
                      value={newSpeciesLimit?.lowerBound}
                      onChange={e => handleInputChange(e.target.value, 'lower')}
                      fullWidth
                      startDecorator={<SouthIcon />}
                      endDecorator={<Typography level={'body-md'}>{currentPlot?.defaultDBHUnits}</Typography>}
                    />
                    <FormHelperText>All values BELOW this limit will be flagged!</FormHelperText>
                  </FormControl>
                  <Typography level="body-md">to</Typography>
                  <FormControl id={'set-species-upper-limit'} sx={{ flex: 1, minWidth: 0 }}>
                    <FormLabel id={'set-species-upper-limit-label'} htmlFor={'set-species-upper-limit'}>
                      Upper Limit
                    </FormLabel>
                    <Input
                      aria-labelledby={'set-species-upper-limit-label'}
                      type="number"
                      value={newSpeciesLimit?.upperBound}
                      onChange={e => handleInputChange(e.target.value, 'upper')}
                      fullWidth
                      startDecorator={<NorthIcon />}
                      endDecorator={<Typography level={'body-md'}>{currentPlot?.defaultDBHUnits}</Typography>}
                    />
                    <FormHelperText>All values ABOVE this limit will be flagged!</FormHelperText>
                  </FormControl>
                </Box>
                <Slider
                  aria-label={'species limits range slider'}
                  sx={{ display: 'flex', flex: 1, paddingX: 5 }}
                  getAriaLabel={() => 'Limits range'}
                  value={[newSpeciesLimit?.lowerBound ?? defaultLower, newSpeciesLimit?.upperBound ?? defaultUpper]}
                  onChange={handleSliderChange}
                  valueLabelDisplay="auto"
                  min={range.min}
                  max={range.max}
                  step={0.1}
                />
                <Chip variant={'soft'} startDecorator={<Info />} color={'warning'}>
                  Units of measure are fixed and can only be updated by an administrator!
                </Chip>
              </AccordionDetails>
            </Accordion>
          </AccordionGroup>
        </DialogContent>
        <DialogActions>
          <Button
            variant={'soft'}
            onClick={() => {
              setNewSpeciesLimit(originalLimit);
              closeModal();
            }}
          >
            Cancel
          </Button>
          <Button variant={'soft'} onClick={handleSave} loading={isSaving} disabled={isSaving}>
            Save
          </Button>
        </DialogActions>
        <Modal open={confirmationOpen} onClose={cancelToggleAction}>
          <ModalDialog>
            <DialogTitle>{pendingAction === 'enable' ? 'Enable Species Limits' : 'Disable Species Limits'}</DialogTitle>
            <DialogContent>
              <Typography>
                Are you sure you want to {pendingAction === 'enable' ? 'enable' : 'disable'} species limits for <strong>{incomingSpecies.speciesName}</strong>?
              </Typography>
            </DialogContent>
            <DialogActions>
              <Button variant="plain" color="neutral" onClick={cancelToggleAction}>
                Cancel
              </Button>
              <Button variant="solid" color={pendingAction === 'enable' ? 'success' : 'danger'} onClick={confirmToggleAction}>
                Confirm
              </Button>
            </DialogActions>
          </ModalDialog>
        </Modal>
      </ModalDialog>
    </Modal>
  );
}
