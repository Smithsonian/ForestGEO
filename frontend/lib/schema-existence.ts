/**
 * Does the database a site-scoped request names actually exist on this server?
 *
 * withRouteAuthz asks this after the caller is authorized, so a mistyped or
 * dropped schema is a 404 instead of a 500 from whichever query the handler runs
 * first. The answer comes from information_schema.SCHEMATA, not the catalog site
 * list: a valid schema such as a sandbox may not be registered there.
 *
 * Only positive answers are cached for the life of the process. A negative answer
 * is never cached, so a schema provisioned a moment later works immediately.
 *
 * Node runtime only: never import from lib/authz.ts or middleware.
 */

import { NextResponse } from 'next/server';
import ConnectionManager from '@/lib/db/connectionmanager';
import { HTTPResponses } from '@/config/macros';
import ailogger from '@/ailogger';
import { toError } from '@/lib/errorhelpers';

export const UNKNOWN_SCHEMA_CODE = 'UNKNOWN_SCHEMA';
export const UNKNOWN_SCHEMA_MESSAGE = 'unknown schema';

// Azure MySQL runs with lower_case_table_names=1 and local Docker with 0, so the
// comparison is case-insensitive on both sides: a schema that resolves today must never become a 404.
const SCHEMA_EXISTS_QUERY = 'SELECT 1 AS SchemaFound FROM information_schema.SCHEMATA WHERE LOWER(SCHEMA_NAME) = LOWER(?) LIMIT 1';

export type SchemaExistenceReader = (schema: string) => Promise<boolean>;

const knownSchemas = new Set<string>();

async function readSchemaExistenceFromServer(schema: string): Promise<boolean> {
  const connectionManager = ConnectionManager.getInstance();
  try {
    const rows = await connectionManager.executeQuery(SCHEMA_EXISTS_QUERY, [schema]);
    return Array.isArray(rows) && rows.length > 0;
  } finally {
    await connectionManager.closeConnection();
  }
}

export async function schemaExists(schema: string, reader: SchemaExistenceReader = readSchemaExistenceFromServer): Promise<boolean> {
  const cacheKey = schema.toLowerCase();
  if (knownSchemas.has(cacheKey)) return true;

  const exists = await reader(schema);
  if (exists) knownSchemas.add(cacheKey);
  return exists;
}

export function invalidateSchemaExistenceCache(): void {
  knownSchemas.clear();
}

export function unknownSchemaResponse(): NextResponse {
  return NextResponse.json({ error: UNKNOWN_SCHEMA_MESSAGE, code: UNKNOWN_SCHEMA_CODE }, { status: HTTPResponses.NOT_FOUND });
}

/**
 * The one decision every site-scoped entry point makes after authorizing the caller:
 * a 404 response when the database does not exist, otherwise null so the request carries on.
 * A failed lookup is not "unknown": it is logged as a warning and the request carries on as it did before.
 */
export async function findUnknownSchemaResponse(schema: string, entryPoint: string): Promise<NextResponse | null> {
  try {
    return (await schemaExists(schema)) ? null : unknownSchemaResponse();
  } catch (error) {
    ailogger.warn(`[schema-existence] lookup failed for '${schema}' on '${entryPoint}'; letting the request carry on`, toError(error));
    return null;
  }
}
