import { NextRequest, NextResponse } from 'next/server';
import ailogger from '@/ailogger';
import { HTTPResponses } from '@/config/macros';
import ConnectionManager from '@/lib/db/connectionmanager';
import { parseOptionalPositiveInteger } from '@/lib/background-jobs/route-helpers';
import { fromQuery, withRouteAuthz } from '@/lib/route-authz';
import { findInterruptedUpload } from '@/lib/uploads/interrupted-upload';

export const runtime = 'nodejs';

const INTERRUPTED_UPLOAD_LOOKUP_ERROR_MESSAGE = 'Unable to determine whether the last upload finished.';
const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const schema = searchParams.get('schema') as string;
  const plotID = parseOptionalPositiveInteger(searchParams.get('plotID'));
  const censusID = parseOptionalPositiveInteger(searchParams.get('censusID'));
  if (plotID === undefined || censusID === undefined) {
    return NextResponse.json({ error: 'plotID and censusID must be positive integers' }, { status: HTTPResponses.BAD_REQUEST });
  }

  const connectionManager = ConnectionManager.getInstance();
  try {
    const result = await findInterruptedUpload(connectionManager, schema, plotID, censusID);
    return NextResponse.json(result, { status: HTTPResponses.OK, headers: NO_STORE_HEADERS });
  } catch (error: unknown) {
    ailogger.error(
      `[uploadsession/interrupted] Lookup failed for schema=${schema} plotID=${plotID} censusID=${censusID}`,
      error instanceof Error ? error : new Error(String(error))
    );
    return NextResponse.json({ error: INTERRUPTED_UPLOAD_LOOKUP_ERROR_MESSAGE }, { status: HTTPResponses.INTERNAL_SERVER_ERROR, headers: NO_STORE_HEADERS });
  } finally {
    await connectionManager.closeConnection();
  }
}

export const GET = withRouteAuthz('uploadsession/interrupted', getHandler, { schema: fromQuery('schema') });
