/**
 * Unit tests for PublishCensusButton.
 *
 * The button is the operator-facing surface for /api/export/ctfs-sql.
 * Tests use fetch mocks rather than spinning up a real route so the
 * UI behavior is exercised in isolation.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import PublishCensusButton from './publishcensusbutton';
import { HTTPResponses } from '@/config/macros';
import {
  SHORTFALL_ACKNOWLEDGED_PARAM,
  SHORTFALL_ACKNOWLEDGED_VALUE,
  SHORTFALL_CONFIRMATION_REQUIRED_ERROR,
  shortfallConfirmationLabel
} from '@/config/publishcensus';

vi.mock('@/ailogger', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }
}));

const SCHEMA = 'forestgeo_test';
const APP_PLOT_ID = 7;
const APP_CENSUS_ID = 42;
const PLOT_CENSUS_NUMBER = '2024';
const previewWarningsHeading = 'Dry run: warnings';
const previewBlockersHeading = 'Dry run: these would block a real publish';
const publishedWarningsHeading = 'Published with these warnings';
const notValidated = { kind: 'not-validated', message: '2 rows not yet validated', coreMeasurementIds: [10, 11] };
const previewBlocker = { kind: 'unknown-attribute-code', message: 'A linked code is unknown', coreMeasurementIds: [21], blocking: true };

const artifactResponse = (warnings: unknown[]) =>
  new Response(new Blob(['-- sql --']), {
    status: HTTPResponses.OK,
    headers: { 'Content-Disposition': 'attachment; filename=x.sql', 'X-CTFS-Precondition-Warnings': JSON.stringify(warnings) }
  });

interface RenderOpts {
  canReload?: boolean;
  disabled?: boolean;
}

function renderButton(opts: RenderOpts = {}) {
  return render(
    <PublishCensusButton
      schema={SCHEMA}
      appPlotId={APP_PLOT_ID}
      appCensusId={APP_CENSUS_ID}
      plotCensusNumber={PLOT_CENSUS_NUMBER}
      canReload={opts.canReload ?? false}
      disabled={opts.disabled}
    />
  );
}

describe('PublishCensusButton', () => {
  let originalCreateObjectURL: typeof URL.createObjectURL;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL;
  let createObjectUrlSpy: ReturnType<typeof vi.fn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    createObjectUrlSpy = vi.fn(() => 'blob:mock');
    revokeObjectUrlSpy = vi.fn();
    URL.createObjectURL = createObjectUrlSpy as any;
    URL.revokeObjectURL = revokeObjectUrlSpy as any;
    global.fetch = vi.fn() as any;
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
    cleanup();
  });

  it('renders a button labeled "Publish census"', () => {
    renderButton();
    expect(screen.getByRole('button', { name: /publish census/i })).toBeTruthy();
  });

  it('opens the dialog and shows context for the current census', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    expect(await screen.findByText(/Publish census to the Smithsonian database/i)).toBeTruthy();
    expect(screen.getByText(SCHEMA)).toBeTruthy();
    expect(screen.getByText(String(APP_PLOT_ID))).toBeTruthy();
    expect(screen.getByText(String(APP_CENSUS_ID))).toBeTruthy();
  });

  it('defaults destinationPlotID to "1" (most CTFS sites use 1)', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    const input = (await screen.findByPlaceholderText('1')) as HTMLInputElement;
    expect(input.value).toBe('1');
  });

  it('hides reload checkboxes when canReload is false', async () => {
    renderButton({ canReload: false });
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    await screen.findByText(/Publish census to the Smithsonian database/i);
    expect(screen.queryByLabelText(/Allow reload/i)).toBeNull();
    expect(screen.queryByLabelText(/Dry run/i)).toBeNull();
  });

  it('shows reload checkboxes when canReload is true', async () => {
    renderButton({ canReload: true });
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    await screen.findByText(/Publish census to the Smithsonian database/i);
    expect(screen.getByLabelText(/Allow reload/i)).toBeTruthy();
    expect(screen.getByLabelText(/Dry run/i)).toBeTruthy();
  });

  it('issues GET /api/export/ctfs-sql/... with destinationPlotID query param', async () => {
    const blob = new Blob(['-- generated sql --'], { type: 'application/sql' });
    (global.fetch as any).mockResolvedValue(
      new Response(blob, {
        status: 200,
        headers: { 'Content-Disposition': 'attachment; filename=smithsonian-export-1-2024-12345.sql' }
      })
    );

    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Download SQL artifact/i }));

    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    const url = (global.fetch as any).mock.calls[0][0] as string;
    expect(url).toContain(`/api/export/ctfs-sql/${SCHEMA}/${APP_PLOT_ID}/${APP_CENSUS_ID}`);
    expect(url).toContain('destinationPlotID=1');
    expect(url).not.toContain('allowReload=');
    expect(url).not.toContain('reloadDryRun=');
  });

  it('appends allowReload=true to the URL when the operator opts in and has permission', async () => {
    (global.fetch as any).mockResolvedValue(
      new Response(new Blob(['-- sql --']), { status: 200, headers: { 'Content-Disposition': 'attachment; filename=x.sql' } })
    );
    renderButton({ canReload: true });
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    fireEvent.click(await screen.findByLabelText(/Allow reload/i));
    fireEvent.click(screen.getByRole('button', { name: /Download SQL artifact/i }));

    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    const url = (global.fetch as any).mock.calls[0][0] as string;
    expect(url).toContain('allowReload=true');
  });

  it('renders precondition failure reasons including CoreMeasurementID lists', async () => {
    const errorBody = {
      error: 'Census is not finished',
      reasons: [
        { kind: 'not-validated', message: '2 rows not yet validated', coreMeasurementIds: [10, 11] },
        { kind: 'no-stem-guid', message: '1 row lacks StemGUID', coreMeasurementIds: [50] }
      ]
    };
    (global.fetch as any).mockResolvedValue(new Response(JSON.stringify(errorBody), { status: 400, headers: { 'Content-Type': 'application/json' } }));

    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Download SQL artifact/i }));

    await screen.findByText(/Census is not finished/i);
    expect(screen.getByText(/not-validated/)).toBeTruthy();
    expect(screen.getByText(/no-stem-guid/)).toBeTruthy();
    expect(screen.getByText(/CoreMeasurementIDs: 10, 11/)).toBeTruthy();
    expect(screen.getByText(/CoreMeasurementIDs: 50/)).toBeTruthy();
  });

  it('rejects a non-numeric destination plot id without calling fetch', async () => {
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    const input = (await screen.findByPlaceholderText('1')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: /Download SQL artifact/i }));

    await screen.findByText(/non-negative integer/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('triggers a blob download via a synthesized anchor on success', async () => {
    (global.fetch as any).mockResolvedValue(
      new Response(new Blob(['-- sql --']), {
        status: 200,
        headers: { 'Content-Disposition': 'attachment; filename=download.sql' }
      })
    );

    renderButton();
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Download SQL artifact/i }));

    await waitFor(() => expect(createObjectUrlSpy).toHaveBeenCalled());
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock');
    expect(await screen.findByText(/Artifact downloaded/i)).toBeTruthy();
  });

  async function openPublishDialog() {
    renderButton({ canReload: true });
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    return screen.findByRole('checkbox', { name: /dry run/i });
  }

  it.each([
    { dryRun: true, heading: previewWarningsHeading },
    { dryRun: false, heading: publishedWarningsHeading }
  ])('downloads with omission examples and the "$heading" heading', async ({ dryRun, heading }) => {
    const ids = Array.from({ length: 50 }, (_, i) => 1001 + i);
    const warning = {
      kind: 'omitted-stem-codes',
      message: 'Unrecognized stem codes are omitted. 120 measurements are published without codes that lack a matching link. Valid linked codes are retained.',
      coreMeasurementIds: ids
    };
    const otherIds = ids.map(id => id + 1000);
    vi.mocked(fetch).mockResolvedValueOnce(
      artifactResponse([warning, { ...notValidated, message: '55 rows not yet validated', coreMeasurementIds: otherIds }])
    );

    const checkbox = await openPublishDialog();
    if (dryRun) fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: dryRun ? /download dry-run artifact/i : /download SQL artifact/i }));

    expect(await screen.findByText(/Artifact downloaded/i)).toBeTruthy();
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    const url = new URL(String(vi.mocked(fetch).mock.calls[0][0]), 'http://localhost');
    expect(url.searchParams.get('reloadDryRun')).toBe(dryRun ? 'true' : null);
    expect(url.searchParams.has(SHORTFALL_ACKNOWLEDGED_PARAM)).toBe(false);
    expect(screen.queryByRole('checkbox', { name: /Only .* measurements will be published/i })).toBeNull();
    expect(screen.getByText(heading)).toBeTruthy();
    expect(screen.queryByText(previewBlockersHeading)).toBeNull();
    expect(screen.getByText(`omitted-stem-codes: ${warning.message}`)).toBeTruthy();
    expect(screen.getByText(`Example CoreMeasurementIDs: ${ids.slice(0, 20).join(', ')}`)).toBeTruthy();
    expect(screen.getByText(`CoreMeasurementIDs: ${otherIds.slice(0, 20).join(', ')} (+30 more)`)).toBeTruthy();
  });

  it('shows only the blocker section for a blocker-only preview and retains its IDs', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(artifactResponse([previewBlocker]));
    fireEvent.click(await openPublishDialog());
    fireEvent.click(screen.getByRole('button', { name: /download dry-run artifact/i }));

    expect(await screen.findByText(previewBlockersHeading)).toBeTruthy();
    expect(screen.queryByText(previewWarningsHeading)).toBeNull();
    expect(screen.getByText('unknown-attribute-code: A linked code is unknown')).toBeTruthy();
    expect(screen.getByText('CoreMeasurementIDs: 21')).toBeTruthy();
  });

  it('groups blockers and warnings using the completed request mode and clears the result on close', async () => {
    let respond!: (response: Response) => void;
    const response = new Promise<Response>(resolve => {
      respond = resolve;
    });
    vi.mocked(fetch).mockReturnValueOnce(response);
    const dryRun = await openPublishDialog();
    fireEvent.click(dryRun);
    fireEvent.click(screen.getByRole('button', { name: /download dry-run artifact/i }));
    fireEvent.click(dryRun);
    respond(artifactResponse([previewBlocker, notValidated]));

    await screen.findByText(/Artifact downloaded/i);
    expect(screen.queryByText(publishedWarningsHeading)).toBeNull();
    const headingsAndReasons = screen
      .getAllByText(/^(Dry run:|unknown-attribute-code:|not-validated:)/)
      .map(node => node.textContent)
      .join('\n');
    expect(headingsAndReasons).toContain(`${previewBlockersHeading}\nunknown-attribute-code: A linked code is unknown`);
    expect(headingsAndReasons).toContain(`${previewWarningsHeading}\nnot-validated: 2 rows not yet validated`);
    expect(screen.getByText('CoreMeasurementIDs: 10, 11')).toBeTruthy();
    expect(screen.getByText('CoreMeasurementIDs: 21')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));
    fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
    const download = await screen.findByRole('button', { name: /download SQL artifact/i });
    expect(download).toHaveProperty('disabled', false);
    expect(screen.queryByText(/Artifact downloaded/i)).toBeNull();
    expect(screen.queryByText(previewWarningsHeading)).toBeNull();
    expect(screen.queryByText(previewBlockersHeading)).toBeNull();
    expect(screen.queryByText(/CoreMeasurementIDs:/)).toBeNull();
  });
  describe('#545 shortfall confirmation', () => {
    const EXPORTABLE = 156;
    const TOTAL_ACTIVE = 55567;
    const shortfall = {
      kind: 'insufficient-exportable-rows',
      message: `Only ${EXPORTABLE} of ${TOTAL_ACTIVE} active measurements are exportable (0.3%)`,
      coreMeasurementIds: []
    };
    const confirmationBody = {
      error: SHORTFALL_CONFIRMATION_REQUIRED_ERROR,
      confirmationRequired: 'insufficient-exportable-rows',
      exportableCount: EXPORTABLE,
      totalActiveCount: TOTAL_ACTIVE,
      reasons: [shortfall]
    };
    const confirmationResponse = () =>
      new Response(JSON.stringify(confirmationBody), { status: HTTPResponses.CONFLICT, headers: { 'Content-Type': 'application/json' } });
    const fetchedUrls = () => (global.fetch as any).mock.calls.map((call: unknown[]) => String(call[0])) as string[];

    async function requestPublish() {
      renderButton();
      fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Download SQL artifact/i }));
    }

    it('downloads a dry run without acknowledgment and lists the shortfall first under warnings', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(artifactResponse([notValidated, shortfall]));

      fireEvent.click(await openPublishDialog());
      fireEvent.click(screen.getByRole('button', { name: /download dry-run artifact/i }));

      expect(await screen.findByText(/Artifact downloaded/i)).toBeTruthy();
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      const url = new URL(String(vi.mocked(fetch).mock.calls[0][0]), 'http://localhost');
      expect(url.searchParams.get('reloadDryRun')).toBe('true');
      expect(url.searchParams.has(SHORTFALL_ACKNOWLEDGED_PARAM)).toBe(false);
      expect(screen.queryByRole('checkbox', { name: shortfallConfirmationLabel(EXPORTABLE, TOTAL_ACTIVE) })).toBeNull();
      const headingsAndReasons = screen.getAllByText(/^(Dry run:|insufficient-exportable-rows:|not-validated:)/).map(node => node.textContent);
      expect(headingsAndReasons, 'the shortfall leads the dry-run warnings').toEqual([
        previewWarningsHeading,
        `insufficient-exportable-rows: ${shortfall.message}`,
        `not-validated: ${notValidated.message}`
      ]);
    });

    it('shows the shortfall with its counts and keeps the publish disabled until the confirmation is ticked', async () => {
      (global.fetch as any).mockResolvedValueOnce(confirmationResponse());

      await requestPublish();

      expect(await screen.findByText(`Only ${EXPORTABLE} of ${TOTAL_ACTIVE} measurements will be published`)).toBeTruthy();
      expect(screen.getByText(shortfall.message)).toBeTruthy();
      const confirmation = screen.getByLabelText(shortfallConfirmationLabel(EXPORTABLE, TOTAL_ACTIVE)) as HTMLInputElement;
      const download = screen.getByRole('button', { name: /Download SQL artifact/i }) as HTMLButtonElement;
      console.log('[#545 modal] confirmation checked:', confirmation.checked, 'download disabled:', download.disabled, 'fetches:', fetchedUrls());
      expect(confirmation.checked).toBe(false);
      expect(download.disabled, 'the publish cannot be resent before confirming').toBe(true);
      expect(screen.queryByText(/Export failed/i), 'a confirmation request is not shown as a failure').toBeNull();
      expect(createObjectUrlSpy, 'nothing is downloaded before confirming').not.toHaveBeenCalled();
      expect(fetchedUrls()[0]).not.toContain(SHORTFALL_ACKNOWLEDGED_PARAM);
    });

    it('resends the publish with the acknowledgement once confirmed and lists the shortfall first among the warnings', async () => {
      const notValidated = { kind: 'not-validated', message: '55411 rows not yet validated', coreMeasurementIds: [10] };
      (global.fetch as any).mockResolvedValueOnce(confirmationResponse()).mockResolvedValueOnce(artifactResponse([notValidated, shortfall]));

      await requestPublish();
      fireEvent.click(await screen.findByLabelText(shortfallConfirmationLabel(EXPORTABLE, TOTAL_ACTIVE)));
      fireEvent.click(screen.getByRole('button', { name: /Download SQL artifact/i }));

      await waitFor(() => expect(createObjectUrlSpy).toHaveBeenCalled());
      console.log('[#545 modal] fetches:', fetchedUrls());
      expect(fetchedUrls()).toHaveLength(2);
      expect(fetchedUrls()[1]).toContain(`${SHORTFALL_ACKNOWLEDGED_PARAM}=${SHORTFALL_ACKNOWLEDGED_VALUE}`);
      expect(await screen.findByText('Published with these warnings')).toBeTruthy();
      expect(screen.queryByText(/would block a real publish/i), 'a real publish is not labelled as a dry run').toBeNull();
      const warningLines = screen.getAllByText(/^(insufficient-exportable-rows|not-validated):/).map(node => node.textContent);
      expect(warningLines[0], 'the shortfall is the first warning').toMatch(/^insufficient-exportable-rows:/);
      expect(warningLines[1]).toMatch(/^not-validated:/);
    });

    it('asks again from scratch after the modal is closed and reopened', async () => {
      (global.fetch as any).mockResolvedValueOnce(confirmationResponse()).mockResolvedValueOnce(confirmationResponse());

      await requestPublish();
      fireEvent.click(await screen.findByLabelText(shortfallConfirmationLabel(EXPORTABLE, TOTAL_ACTIVE)));
      fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));
      fireEvent.click(screen.getByRole('button', { name: /publish census/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Download SQL artifact/i }));

      await screen.findByLabelText(shortfallConfirmationLabel(EXPORTABLE, TOTAL_ACTIVE));
      expect(fetchedUrls()[1], 'a stale confirmation from before the close is not reused').not.toContain(SHORTFALL_ACKNOWLEDGED_PARAM);
      expect((screen.getByLabelText(shortfallConfirmationLabel(EXPORTABLE, TOTAL_ACTIVE)) as HTMLInputElement).checked).toBe(false);
    });
  });
});
