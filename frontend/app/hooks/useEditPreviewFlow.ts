'use client';

import { useCallback, useRef, useState } from 'react';
import { ApplyResult, EditPlan, EditPlanDataType } from '@/config/editplan/types';
import { HTTPResponses } from '@/config/macros';
import { LOCAL_TIMING_HEADER, LOCAL_TIMING_HEADER_VALUE } from '@/lib/telemetry/edit-server-timing';
import type { InteractionHandle, InteractionWrite } from '@/lib/telemetry/interaction';

const PREVIEW_ENDPOINT = '/api/edits/preview';
const APPLY_ENDPOINT = '/api/edits/apply';
const HASH_DRIFT_STATUS = HTTPResponses.CONFLICT;
const REJECTED_APPLY_STATUSES: ReadonlySet<number> = new Set([
  HTTPResponses.BAD_REQUEST,
  HTTPResponses.UNAUTHORIZED,
  HTTPResponses.FORBIDDEN,
  HTTPResponses.NOT_FOUND,
  HTTPResponses.CONFLICT,
  HTTPResponses.UNPROCESSABLE_ENTITY,
  HTTPResponses.LOCKED
]);

interface ApplyTimingObservation {
  handle: InteractionHandle | undefined;
  explicit: boolean;
  onWrite: (write: InteractionWrite, planOmitsSpecies?: boolean) => void;
}

export interface EditTimingObserver {
  handle: () => InteractionHandle | undefined;
  onReview: () => void;
  onApply: (gesture: boolean) => ApplyTimingObservation;
  onCancel: () => void;
}

export interface UseEditPreviewFlowArgs {
  schema: string;
  plotID: number;
  censusID: number;
  dataType: EditPlanDataType;
  onSuccess?: (result: ApplyResult, plan: EditPlan) => void;
  onError?: (error: Error) => void;
  onBlockingBusyChange?: (busy: boolean) => void;
}

export interface BeginEditOptions {
  // Per-call override for dataType. Required when a single grid mixes
  // measurementssummary and failedmeasurements rows (e.g. ErrorsExplorer).
  // When omitted, the hook falls back to the dataType passed at hook init.
  dataType?: EditPlanDataType;
  /** The row's own physical census; defaults to the census the hook was created with. */
  censusID?: number;
  timing?: EditTimingObserver;
  includeAppliedFields?: boolean;
}

export type EditApplyResult = ApplyResult & { appliedFields?: Record<string, unknown> };

function withAppliedFields(result: ApplyResult, plan: EditPlan, include?: boolean): EditApplyResult {
  return include ? { ...result, appliedFields: Object.fromEntries(plan.fieldChanges.map(({ field, to }) => [field, to])) } : result;
}

/** What cancelPendingOperation found: nothing, an operation it cancelled before any apply, or an apply it could only detach. */
export type CancelPendingOperationResult = 'none' | 'cancelled-before-apply' | 'detached-apply';

export interface UseEditPreviewFlowReturn {
  beginEdit: (targetID: number, newRow: Record<string, unknown>, options?: BeginEditOptions) => Promise<EditApplyResult>;
  dialogState: DialogState;
  cancelDialog: () => void;
  confirmDialog: () => Promise<void>;
  cancelPendingOperation: () => CancelPendingOperationResult;
}

export interface DialogState {
  open: boolean;
  plan: EditPlan | null;
  busy: boolean;
  // True when the dialog is showing a fresh plan that replaced an earlier
  // one because of a 409 hash-drift response. Resets to false on each new
  // beginEdit. PreviewDialog uses this to render a banner and reset the
  // typed-confirm input.
  wasRefreshed: boolean;
  timing?: EditTimingObserver;
}

export class PreviewRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'PreviewRequestError';
  }
}

export class ApplyRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'ApplyRequestError';
  }
}

export class EditOperationCancelledError extends Error {
  constructor() {
    super('The edit was cancelled before it was applied');
    this.name = 'EditOperationCancelledError';
  }
}

const CLOSED_DIALOG_STATE: DialogState = { open: false, plan: null, busy: false, wasRefreshed: false };

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function editHeaders(observed: boolean): Record<string, string> {
  return { 'Content-Type': 'application/json', ...(observed ? { [LOCAL_TIMING_HEADER]: LOCAL_TIMING_HEADER_VALUE } : {}) };
}

function isExactEditResponse(response: Response, endpoint: string) {
  return !response.redirected && response.url === window.location.origin + endpoint;
}

async function postPreview(body: Record<string, unknown>, signal: AbortSignal, handle?: InteractionHandle): Promise<EditPlan> {
  const request = handle?.startRequest('preview');
  let response: Response;
  try {
    response = await fetch(PREVIEW_ENDPOINT, {
      method: 'POST',
      headers: editHeaders(!!request),
      body: JSON.stringify(body),
      signal
    });
    if (request) {
      request.response(
        isExactEditResponse(response, PREVIEW_ENDPOINT)
          ? response
          : {
              status: response.status,
              headers: response.headers,
              redirected: true
            }
      );
    }
  } finally {
    request?.error();
  }
  if (!response.ok) {
    const text = await response.text().catch(() => response.statusText);
    throw new PreviewRequestError(response.status, text || `preview failed (${response.status})`);
  }
  const plan = (await response.json()) as EditPlan;
  if (handle) observeAffectedCount(handle, plan, 'previewAffectedCount');
  return plan;
}

interface ApplyResponseSuccess {
  kind: 'ok';
  result: ApplyResult;
}

interface ApplyResponseConflict {
  kind: 'conflict';
  freshPlan: EditPlan;
}

function observeAffectedCount(handle: InteractionHandle, plan: EditPlan, field: 'previewAffectedCount' | 'appliedAffectedCount') {
  const measurements = plan?.speciesCorrection?.measurements;
  if (Array.isArray(measurements)) handle.update({ [field]: measurements.length });
}

async function postApply(
  body: Record<string, unknown>,
  plan: EditPlan,
  timing?: ApplyTimingObservation
): Promise<ApplyResponseSuccess | ApplyResponseConflict> {
  const request = timing?.handle?.startRequest('apply');
  const serializedBody = JSON.stringify(body);
  let response: Response;
  try {
    timing?.onWrite('unknown');
    response = await fetch(APPLY_ENDPOINT, {
      method: 'POST',
      headers: editHeaders(!!request),
      body: serializedBody
    });
    if (request && timing?.handle) {
      const exact = isExactEditResponse(response, APPLY_ENDPOINT);
      request.response(exact ? response : { status: response.status, headers: response.headers, redirected: true });
      // Leave the response mark available for the first explicit Apply after an automatic conflict.
      if (timing.explicit || response.status !== HASH_DRIFT_STATUS) timing.handle.mark('applyResponse');
      if (exact && response.status === HTTPResponses.OK) {
        const changes = plan.fieldChanges;
        const planOmitsSpecies =
          Array.isArray(changes) &&
          changes.length > 0 &&
          changes.every(
            change =>
              typeof change?.field === 'string' &&
              change.field.length > 0 &&
              change.field !== 'SpeciesCode' &&
              Object.hasOwn(change, 'from') &&
              Object.hasOwn(change, 'to')
          );
        timing.onWrite('confirmed', planOmitsSpecies);
        observeAffectedCount(timing.handle, plan, 'appliedAffectedCount');
      } else if (exact && REJECTED_APPLY_STATUSES.has(response.status)) {
        timing.onWrite('none');
      }
    }
  } finally {
    request?.error();
  }
  if (response.status === HASH_DRIFT_STATUS) {
    const payload = (await response.json().catch(() => null)) as { freshPlan?: EditPlan } | null;
    if (!payload?.freshPlan) {
      throw new ApplyRequestError(response.status, 'plan hash mismatch without fresh plan');
    }
    return { kind: 'conflict', freshPlan: payload.freshPlan };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => response.statusText);
    throw new ApplyRequestError(response.status, text || `apply failed (${response.status})`);
  }
  const result = (await response.json()) as ApplyResult;
  return { kind: 'ok', result };
}

interface PendingEditRef {
  targetID: number;
  newRow: Record<string, unknown>;
  dataType: EditPlanDataType;
  censusID: number;
  /** The operation generation it belongs to; a later cancelPendingOperation() advances the current one. */
  generation: number;
  timing?: EditTimingObserver;
  includeAppliedFields?: boolean;
  resolve: (result: ApplyResult) => void;
  reject: (err: Error) => void;
}

export function useEditPreviewFlow(args: UseEditPreviewFlowArgs): UseEditPreviewFlowReturn {
  const { schema, plotID, censusID, dataType, onSuccess, onError, onBlockingBusyChange } = args;
  const [dialogState, setDialogState] = useState<DialogState>(CLOSED_DIALOG_STATE);
  const pendingRef = useRef<PendingEditRef | null>(null);
  const beginEditInFlightRef = useRef(false);
  const generationRef = useRef(0);
  const previewControllerRef = useRef<AbortController | null>(null);
  const applyInFlightRef = useRef(false);

  const buildRequestBody = useCallback(
    (targetID: number, newRow: Record<string, unknown>, callDataType: EditPlanDataType, callCensusID: number, planHash?: string) => ({
      schema,
      plotID,
      censusID: callCensusID,
      dataType: callDataType,
      targetID,
      newRow,
      ...(planHash ? { planHash } : {})
    }),
    [schema, plotID]
  );

  const executeApply = useCallback(
    async (
      plan: EditPlan,
      targetID: number,
      newRow: Record<string, unknown>,
      callDataType: EditPlanDataType,
      callCensusID: number,
      timing?: ApplyTimingObservation
    ) => {
      applyInFlightRef.current = true;
      try {
        return await postApply(buildRequestBody(targetID, newRow, callDataType, callCensusID, plan.planHash), plan, timing);
      } finally {
        applyInFlightRef.current = false;
      }
    },
    [buildRequestBody]
  );

  const releasePending = useCallback((pending: PendingEditRef) => {
    if (pendingRef.current === pending) pendingRef.current = null;
  }, []);

  const cancelDialog = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    setDialogState(CLOSED_DIALOG_STATE);
    if (pending) {
      pending.timing?.onCancel();
      pending.reject(new Error('cancelled'));
    }
  }, []);

  const cancelPendingOperation = useCallback((): CancelPendingOperationResult => {
    if (applyInFlightRef.current) {
      // The apply can't be recalled: detach the UI only. pendingRef (a confirmed apply) or
      // beginEditInFlightRef (an auto-apply) stays set as the guard until the response arrives.
      generationRef.current += 1;
      setDialogState(CLOSED_DIALOG_STATE);
      return 'detached-apply';
    }
    const pending = pendingRef.current;
    const previewController = previewControllerRef.current;
    if (!pending && !previewController) return 'none';
    generationRef.current += 1;
    if (previewController) {
      previewControllerRef.current = null;
      previewController.abort();
    }
    if (pending) {
      pendingRef.current = null;
      setDialogState(CLOSED_DIALOG_STATE);
      pending.reject(new EditOperationCancelledError());
    }
    return 'cancelled-before-apply';
  }, []);

  const confirmDialog = useCallback(async () => {
    const pending = pendingRef.current;
    const currentPlan = dialogState.plan;
    if (!pending || !currentPlan) return;
    if (currentPlan.canApply === false) return;

    setDialogState(prev => ({ ...prev, busy: true }));
    try {
      const applyResponse = await executeApply(
        currentPlan,
        pending.targetID,
        pending.newRow,
        pending.dataType,
        pending.censusID,
        pending.timing?.onApply(true)
      );
      const detached = pending.generation !== generationRef.current;
      if (applyResponse.kind === 'conflict') {
        if (detached) {
          releasePending(pending);
          pending.reject(new EditOperationCancelledError());
          return;
        }
        const handle = pending.timing?.handle();
        if (handle) observeAffectedCount(handle, applyResponse.freshPlan, 'previewAffectedCount');
        pending.timing?.onReview();
        setDialogState({ open: true, plan: applyResponse.freshPlan, busy: false, wasRefreshed: true, ...(pending.timing ? { timing: pending.timing } : {}) });
        return;
      }

      releasePending(pending);
      if (!detached) {
        setDialogState(CLOSED_DIALOG_STATE);
        if (onSuccess) onSuccess(applyResponse.result, currentPlan);
      }
      pending.resolve(withAppliedFields(applyResponse.result, currentPlan, pending.includeAppliedFields));
    } catch (err) {
      const error = toError(err);
      const detached = pending.generation !== generationRef.current;
      releasePending(pending);
      if (!detached) {
        setDialogState(CLOSED_DIALOG_STATE);
        if (onError) onError(error);
      }
      pending.reject(error);
    }
  }, [dialogState.plan, executeApply, onError, onSuccess, releasePending]);

  const beginEdit = useCallback(
    async (targetID: number, newRow: Record<string, unknown>, options?: BeginEditOptions): Promise<ApplyResult> => {
      if (pendingRef.current || beginEditInFlightRef.current) {
        throw new Error('an edit is already pending');
      }
      beginEditInFlightRef.current = true;

      const generation = generationRef.current;
      const isDetached = () => generation !== generationRef.current;
      const callDataType: EditPlanDataType = options?.dataType ?? dataType;
      const callCensusID = options?.censusID ?? censusID;
      const timing = options?.timing;
      const pendingEdit = { targetID, newRow, dataType: callDataType, censusID: callCensusID, generation, timing };
      let blockingBusy = false;
      const setBlockingBusy = (busy: boolean) => {
        if (blockingBusy === busy) return;
        blockingBusy = busy;
        onBlockingBusyChange?.(busy);
      };
      const finishBlockingPhase = () => {
        beginEditInFlightRef.current = false;
        setBlockingBusy(false);
      };

      let plan: EditPlan;
      const previewController = new AbortController();
      previewControllerRef.current = previewController;
      try {
        setBlockingBusy(true);
        plan = await postPreview(buildRequestBody(targetID, newRow, callDataType, callCensusID), previewController.signal, timing?.handle());
      } catch (err) {
        finishBlockingPhase();
        if (isDetached()) throw new EditOperationCancelledError();
        const error = toError(err);
        if (onError) onError(error);
        throw error;
      } finally {
        if (previewControllerRef.current === previewController) previewControllerRef.current = null;
      }
      if (isDetached()) {
        finishBlockingPhase();
        throw new EditOperationCancelledError();
      }

      if (plan.maxSeverity === 'info' && plan.canApply !== false) {
        let applyResponse: ApplyResponseSuccess | ApplyResponseConflict;
        try {
          applyResponse = await executeApply(plan, targetID, newRow, callDataType, callCensusID, timing?.onApply(false));
        } catch (err) {
          finishBlockingPhase();
          const error = toError(err);
          if (!isDetached() && onError) onError(error);
          throw error;
        }
        finishBlockingPhase();
        if (applyResponse.kind === 'conflict') {
          if (isDetached()) throw new EditOperationCancelledError();
          const freshPlan = applyResponse.freshPlan;
          return new Promise<ApplyResult>((resolve, reject) => {
            pendingRef.current = { ...pendingEdit, includeAppliedFields: options?.includeAppliedFields, resolve, reject };
            const handle = timing?.handle();
            if (handle) observeAffectedCount(handle, freshPlan, 'previewAffectedCount');
            timing?.onReview();
            setDialogState({ open: true, plan: freshPlan, busy: false, wasRefreshed: true, ...(timing ? { timing } : {}) });
          });
        }
        if (!isDetached() && onSuccess) onSuccess(applyResponse.result, plan);
        return withAppliedFields(applyResponse.result, plan, options?.includeAppliedFields);
      }

      finishBlockingPhase();
      return new Promise<ApplyResult>((resolve, reject) => {
        pendingRef.current = { ...pendingEdit, includeAppliedFields: options?.includeAppliedFields, resolve, reject };
        timing?.onReview();
        setDialogState({ open: true, plan, busy: false, wasRefreshed: false, ...(timing ? { timing } : {}) });
      });
    },
    [buildRequestBody, censusID, dataType, executeApply, onBlockingBusyChange, onError, onSuccess]
  );

  return { beginEdit, dialogState, cancelDialog, confirmDialog, cancelPendingOperation };
}
