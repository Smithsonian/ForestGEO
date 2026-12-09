import { NextRequest, NextResponse } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import MapperFactory from '@/config/datamapper';
import ConnectionManager from '@/lib/db/connectionmanager';
import { validateContextualValues } from '@/lib/contextvalidation';
import ailogger from '@/ailogger';
import { safeFormatQuery, validateSchemaOrThrow } from '@/lib/db/sqlsecurity';
import { toError } from '@/lib/errorhelpers';
import { assertSchemaAccess } from '@/lib/authz';
import { findUnknownSchemaResponse } from '@/lib/schema-existence';
import { auth } from '@/auth';

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

const ROUTE_NAME = 'changelog/overview';

export async function GET(request: NextRequest, props: { params: Promise<{ changelogType: string; options?: string[] }> }) {
  const params = await props.params;

  if (!params.changelogType) {
    return NextResponse.json({ error: 'changelogType parameter is required' }, { status: HTTPResponses.BAD_REQUEST });
  }

  if (!params.options || params.options.length !== 2) {
    return NextResponse.json({ error: 'Missing plot ID or census ID parameters in options' }, { status: HTTPResponses.BAD_REQUEST });
  }

  // Validate contextual values with fallback to URL params
  // Note: plotID comes from path params (options[0]), not from context cookies/query params,
  // so we only require schema here. Plot validation is handled by the params.options check above.
  const validation = await validateContextualValues(request, {
    requireSchema: true,
    allowFallback: true,
    fallbackMessage: 'Changelog requires active site selection.'
  });

  let plotID: number, pcn: number, schema: string;

  if (!validation.success) {
    // Try to use URL parameters as fallback
    const schemaParam = request.nextUrl.searchParams.get('schema');
    if (schemaParam && params.options.length === 2) {
      const [plotIDParam, pcnParam] = params.options;
      plotID = parseInt(plotIDParam);
      pcn = parseInt(pcnParam);
      schema = schemaParam;

      if (isNaN(plotID) || isNaN(pcn)) {
        return NextResponse.json({ error: 'Invalid plot ID or census number parameters' }, { status: HTTPResponses.BAD_REQUEST });
      }

      // SECURITY: the fallback uses the raw query-param schema, which
      // validateContextualValues did NOT authorize against site membership.
      // Gate it here before any SQL runs so the fallback cannot bypass authz.
      const session = await auth();
      if (!session?.user) {
        return NextResponse.json({ error: 'Unauthenticated', code: 'UNAUTHENTICATED' }, { status: HTTPResponses.UNAUTHORIZED });
      }
      const denied = assertSchemaAccess(session, schema);
      if (denied) return denied;
    } else {
      return validation.response!;
    }
  } else {
    const values = validation.values!;
    schema = values.schema!;
    plotID = values.plotID!;
    // For changelog, we might need to derive PCN from context
    pcn = parseInt(params.options[1]);
  }

  // SQL Injection Prevention: the fallback branch above assigns the raw query-param
  // schema without re-validating, so gate it here before any interpolation below.
  try {
    validateSchemaOrThrow(schema);
  } catch (error: unknown) {
    ailogger.error(`[changelog API] Invalid schema provided: ${schema}`);
    return NextResponse.json({ error: toError(error).message }, { status: HTTPResponses.BAD_REQUEST });
  }

  // Runs after both branches above authorized the caller, and also when validation failed only because the schema is unknown.
  const unknownSchema = await findUnknownSchemaResponse(schema, ROUTE_NAME);
  if (unknownSchema) return unknownSchema;

  const connectionManager = ConnectionManager.getInstance();
  try {
    let query = ``;
    switch (params.changelogType) {
      case 'unifiedchangelog':
        query = safeFormatQuery(
          schema,
          `SELECT * FROM ??.unifiedchangelog
        WHERE (PlotID = ? OR PlotID IS NULL) AND
          (CensusID IN (SELECT CensusID FROM ??.census WHERE PlotID = ? AND PlotCensusNumber = ? AND IsActive IS TRUE) OR CensusID IS NULL)
        ORDER BY ChangeTimestamp DESC
        LIMIT 5;`
        );
        break;
      case 'validationchangelog':
        query = safeFormatQuery(
          schema,
          `SELECT *
                 FROM ??.validationchangelog
                 ORDER BY RunDateTime DESC LIMIT 5;`
        );
        break;
    }
    const results = await connectionManager.executeQuery(query, [plotID, plotID, pcn]);
    return new NextResponse(results.length > 0 ? JSON.stringify(MapperFactory.getMapper<any, any>(params.changelogType).mapData(results)) : null, {
      status: HTTPResponses.OK
    });
  } catch (e: any) {
    ailogger.error('Changelog query failed:', e);
    return NextResponse.json({ error: 'Failed to fetch changelog data' }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    await connectionManager.closeConnection();
  }
}
