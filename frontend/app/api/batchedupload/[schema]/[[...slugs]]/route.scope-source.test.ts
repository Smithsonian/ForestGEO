/**
 * Contract the upload wizard relies on (#610): POST /api/batchedupload records rows in the schema, plot and census
 * named in the QUERY STRING, whatever the selection cookies say. The wizard sends all three with every
 * rejected-row request, so a selection changed in another browser tab while an upload is running cannot move
 * the rows into another census.
 *
 * Real: the route handler, validateContextualValues, the schema allow-list and the site-access check.
 * Replaced: the signed-in user, the cookie reader, the quarantine lookup, the connection manager and the row
 * writer (whose arguments are what the test reads). It has a file of its own because route.test.ts replaces
 * validateContextualValues.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPResponses } from '@/config/macros';

const { authMock, getCookieMock, recordFailedMeasurementRowsMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  getCookieMock: vi.fn(),
  recordFailedMeasurementRowsMock: vi.fn()
}));

vi.mock('@/auth', () => ({ auth: authMock }));
vi.mock('@/app/actions/cookiemanager', () => ({ getCookie: getCookieMock }));
vi.mock('@/lib/schema-quarantine', () => ({
  findSchemaQuarantine: vi.fn().mockResolvedValue(null),
  schemaGateUnavailableResponse: vi.fn(),
  schemaQuarantinedResponse: vi.fn()
}));
vi.mock('@/lib/db/connectionmanager', () => {
  const instance = {
    beginTransaction: vi.fn(),
    commitTransaction: vi.fn(),
    rollbackTransaction: vi.fn(),
    closeConnection: vi.fn()
  };
  return { default: { getInstance: () => instance } };
});
vi.mock('@/lib/uploads/record-invalid-rows', () => ({ recordFailedMeasurementRows: recordFailedMeasurementRowsMock }));
vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { POST } from './route';
import connectionmanager from '@/lib/db/connectionmanager';

const WIZARD_SCHEMA = 'forestgeo_alpha';
const WIZARD_PLOT_ID = 1;
const WIZARD_CENSUS_ID = 10;
const OTHER_TAB_SCHEMA = 'forestgeo_beta';
const OTHER_TAB_PLOT_ID = 2;
const OTHER_TAB_CENSUS_ID = 20;
const REJECTED_ROW = { tag: 'T1', failureReasons: 'Missing required fields: lx, ly' };
const TRANSACTION_ID = 'tx-scope-source';

function postRejectedRowAsTheWizardDoes() {
  const url =
    `http://localhost/api/batchedupload/${WIZARD_SCHEMA}/${WIZARD_PLOT_ID}/${WIZARD_CENSUS_ID}` +
    `?fileID=measurements.csv&schema=${WIZARD_SCHEMA}&plotID=${WIZARD_PLOT_ID}&censusID=${WIZARD_CENSUS_ID}`;
  const request = new Request(url, { method: 'POST', body: JSON.stringify([REJECTED_ROW]), headers: { 'content-type': 'application/json' } }) as any;
  request.nextUrl = new URL(url);
  const context = { params: Promise.resolve({ schema: WIZARD_SCHEMA, slugs: [String(WIZARD_PLOT_ID), String(WIZARD_CENSUS_ID)] }) } as any;
  return POST(request, context);
}

describe('POST /api/batchedupload — where the rows are recorded (#610)', () => {
  beforeEach(() => {
    const connectionManager = connectionmanager.getInstance();
    (connectionManager.beginTransaction as ReturnType<typeof vi.fn>).mockResolvedValue(TRANSACTION_ID);
    (connectionManager.commitTransaction as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (connectionManager.rollbackTransaction as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (connectionManager.closeConnection as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    recordFailedMeasurementRowsMock.mockResolvedValue(1);
    authMock.mockResolvedValue({
      user: { id: 'crew', email: 'crew@example.com', userStatus: 'field crew', sites: [{ schemaName: WIZARD_SCHEMA }, { schemaName: OTHER_TAB_SCHEMA }] }
    });
    const cookiesAnotherTabLeft: Record<string, string> = {
      schema: OTHER_TAB_SCHEMA,
      plotID: String(OTHER_TAB_PLOT_ID),
      censusID: String(OTHER_TAB_CENSUS_ID)
    };
    getCookieMock.mockImplementation(async (name: string) => cookiesAnotherTabLeft[name]);
  });

  it('records the rows in the schema, plot and census of the query string when the cookies name a different selection', async () => {
    const response = await postRejectedRowAsTheWizardDoes();

    expect(response.status).toBe(HTTPResponses.OK);
    expect(recordFailedMeasurementRowsMock).toHaveBeenCalledTimes(1);
    const [, schema, rows, , , plotID, censusID] = recordFailedMeasurementRowsMock.mock.calls[0];
    const recorded = { schema, plotID, censusID, rowPlotIDs: rows.map((row: any) => row.plotID), rowCensusIDs: rows.map((row: any) => row.censusID) };
    console.log(`[batchedupload scope] cookies=${OTHER_TAB_SCHEMA}/${OTHER_TAB_PLOT_ID}/${OTHER_TAB_CENSUS_ID} recorded=${JSON.stringify(recorded)}`);
    expect(recorded).toEqual({
      schema: WIZARD_SCHEMA,
      plotID: WIZARD_PLOT_ID,
      censusID: WIZARD_CENSUS_ID,
      rowPlotIDs: [WIZARD_PLOT_ID],
      rowCensusIDs: [WIZARD_CENSUS_ID]
    });
  });
});
