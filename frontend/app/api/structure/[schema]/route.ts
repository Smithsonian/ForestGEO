import { NextRequest, NextResponse } from 'next/server';
import ConnectionManager from '@/lib/db/connectionmanager';
import { HTTPResponses } from '@/config/macros';
import { isValidSchema } from '@/lib/db/sqlsecurity';
import { findUnknownSchemaResponse } from '@/lib/schema-existence';
import { withRouteAuthz, type RouteContext } from '@/lib/route-authz';
import ailogger from '@/ailogger';

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

const ROUTE_NAME = 'structure/[schema]';

async function handler(_request: NextRequest, context: RouteContext) {
  const params = await context.params;
  const schema = params.schema as string;
  if (!schema || !isValidSchema(schema)) {
    return NextResponse.json({ error: 'missing or invalid schema', code: 'INVALID_SCHEMA' }, { status: HTTPResponses.BAD_REQUEST });
  }
  const unknownSchema = await findUnknownSchemaResponse(schema, ROUTE_NAME);
  if (unknownSchema) return unknownSchema;
  const query = `SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = ?`;
  const connectionManager = ConnectionManager.getInstance();
  try {
    const results = await connectionManager.executeQuery(query, [schema]);
    return new Response(JSON.stringify(results), { status: 200 });
  } catch (e: any) {
    ailogger.error('Error:', e);
    throw new Error('Call failed: ', e);
  } finally {
    await connectionManager.closeConnection();
  }
}

export const GET = withRouteAuthz(ROUTE_NAME, handler);
