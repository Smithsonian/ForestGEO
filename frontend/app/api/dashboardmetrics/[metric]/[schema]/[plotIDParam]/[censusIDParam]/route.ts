import { NextRequest, NextResponse } from 'next/server';
import ConnectionManager from '@/lib/db/connectionmanager';
import { HTTPResponses } from '@/config/macros';
import { validateContextualValues } from '@/lib/contextvalidation';
import { validatedSchema, type SchemaName } from '@/lib/db/sqlsecurity';
import { auth } from '@/auth';
import { assertSchemaAccess } from '@/lib/authz';
import { findUnknownSchemaResponse } from '@/lib/schema-existence';
import { buildMeasuredStemCountSql, buildMeasuredTreeCountSql } from '@/config/dashboardmetricsqueries';
import ailogger from '@/ailogger';

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

const ROUTE_NAME = 'dashboardmetrics/[metric]';

// A "multi-stem tree" is a tree carrying more than one distinct measured stem in the
// CURRENT census. Requires a measured_stems CTE (TreeTag, StemTag) in scope. Shared by
// the first-census and comparison branches so both always agree on the definition.
const MULTI_STEM_TREES_SUBQUERY = `(SELECT COUNT(*) FROM (
               SELECT TreeTag FROM measured_stems GROUP BY TreeTag HAVING COUNT(DISTINCT StemTag) > 1
             ) multi)`;

function parsePositiveIntegerParam(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export async function GET(
  request: NextRequest,
  props: {
    params: Promise<{ metric: string; schema: string; plotIDParam: string; censusIDParam: string }>;
  }
) {
  const { metric, schema: schemaParam, plotIDParam, censusIDParam } = await props.params;
  const plotName = request.nextUrl.searchParams.get('plot');

  if (!metric) {
    return NextResponse.json({ error: 'Metric parameter is required' }, { status: HTTPResponses.BAD_REQUEST });
  }

  if (!plotName) {
    return NextResponse.json({ error: 'Plot name query parameter is required' }, { status: HTTPResponses.BAD_REQUEST });
  }

  // Validate contextual values with fallback to URL params
  const validation = await validateContextualValues(request, {
    requireSchema: true,
    requirePlot: true,
    requireCensus: true,
    allowFallback: true,
    fallbackMessage: 'Dashboard metrics require active site, plot, and census selections.'
  });

  if (!validation.success) {
    // Try to use URL parameters as fallback — must still validate schema pattern and authorize access
    if (schemaParam && plotIDParam && censusIDParam) {
      const plotID = parsePositiveIntegerParam(plotIDParam);
      const censusID = parsePositiveIntegerParam(censusIDParam);

      if (!plotID || !censusID) {
        return NextResponse.json({ error: 'Invalid plot ID or census ID parameters' }, { status: HTTPResponses.BAD_REQUEST });
      }

      const session = await auth();
      if (!session?.user) {
        return NextResponse.json({ error: 'Unauthenticated', code: 'UNAUTHENTICATED' }, { status: HTTPResponses.UNAUTHORIZED });
      }

      let schema: SchemaName;
      try {
        schema = validatedSchema(schemaParam);
      } catch {
        return NextResponse.json({ error: 'Invalid schema', code: 'INVALID_SCHEMA' }, { status: HTTPResponses.BAD_REQUEST });
      }

      const denied = assertSchemaAccess(session, schema);
      if (denied) return denied;

      const unknownSchema = await findUnknownSchemaResponse(schema, ROUTE_NAME);
      if (unknownSchema) return unknownSchema;

      return await processMetrics(metric, schema, plotID, censusID, plotName);
    }
    return validation.response!;
  }

  const { schema, plotID, censusID } = validation.values!;
  return await processMetrics(metric, validatedSchema(schema!), plotID!, censusID!, plotName);
}

async function processMetrics(metric: string, schema: SchemaName, plotID: number, censusID: number, _plotName: string): Promise<NextResponse> {
  const connectionManager = ConnectionManager.getInstance();

  // count active users?
  // files uploaded?
  // number of stems
  // number of trees
  // postvalidationstatistics?

  let query = '';

  try {
    switch (metric) {
      case 'CountActiveUsers':
        query = `SELECT COUNT(p.PersonnelID) as PersonnelCount FROM ${schema}.personnel p
                    JOIN ${schema}.censusactivepersonnel cap ON p.PersonnelID = cap.PersonnelID
                    JOIN ${schema}.census c ON c.CensusID = cap.CensusID
                  WHERE c.CensusID = ? AND c.PlotID = ?`;
        const cauResults = await connectionManager.executeQuery(query, [censusID, plotID]);
        return NextResponse.json({ CountActiveUsers: cauResults[0]?.PersonnelCount ?? 0 }, { status: HTTPResponses.OK });
      case 'ProgressTachometer':
        query = `
          WITH measured_quads AS (
            SELECT DISTINCT s.QuadratID
            FROM ${schema}.coremeasurements cm
            JOIN ${schema}.stems s ON cm.StemGUID = s.StemGUID
            JOIN ${schema}.quadrats q2 ON s.QuadratID = q2.QuadratID
            WHERE cm.CensusID = ? AND q2.PlotID = ?
              AND cm.IsActive = 1 AND s.IsActive = 1
          )
          SELECT
            COUNT(*) AS total_quadrats,
            COUNT(mq.QuadratID) AS populated_quadrats,
            ROUND(COUNT(mq.QuadratID) / NULLIF(COUNT(*),0) * 100, 2) AS populated_pct,
            GROUP_CONCAT(CASE WHEN mq.QuadratID IS NULL THEN q.QuadratName END ORDER BY q.QuadratName SEPARATOR ';') AS unpopulated_quadrats
          FROM ${schema}.quadrats q
          LEFT JOIN measured_quads mq ON mq.QuadratID = q.QuadratID
          WHERE q.PlotID = ? GROUP BY q.PlotID;`;
        const ptResults = await connectionManager.executeQuery(query, [censusID, plotID, plotID]);
        return NextResponse.json({
          TotalQuadrats: ptResults[0]?.total_quadrats ?? 0,
          PopulatedQuadrats: ptResults[0]?.populated_quadrats ?? 0,
          PopulatedPercent: ptResults[0]?.populated_pct ?? 0,
          UnpopulatedQuadrats: ptResults[0]?.unpopulated_quadrats ?? ''
        });
      // case 'FilesUploaded':
      //   if (!process.env.AZURE_STORAGE_CONNECTION_STRING) return NextResponse.json({ FilesUploaded: [] }, { status: HTTPResponses.SERVICE_UNAVAILABLE });
      //   const blobData: any = [];
      //   let i = 0;
      //   const containerClient = await getContainerClient(`${plotName}-${censusID}`);
      //   const listOptions = {
      //     includeMetadata: true,
      //     includeVersions: false
      //   };
      //   for await (const blob of containerClient?.listBlobsFlat(listOptions) ?? []) {
      //     if (!blob) ailogger.error('blob is undefined');
      //     blobData.push({
      //       key: ++i,
      //       name: blob.name,
      //       user: blob.metadata?.user,
      //       formType: blob.metadata?.FormType,
      //       fileErrors: blob.metadata?.FileErrorState ? JSON.parse(blob.metadata?.FileErrorState as string) : '',
      //       date: blob.properties.lastModified
      //     });
      //   }
      //   return NextResponse.json({ FilesUploaded: blobData }, { status: HTTPResponses.OK });
      case 'CountTrees':
        query = buildMeasuredTreeCountSql(schema);
        const ctResults = await connectionManager.executeQuery(query, [censusID, plotID]);
        return NextResponse.json({ CountTrees: ctResults[0]?.CountTrees ?? 0 }, { status: HTTPResponses.OK });
      case 'CountStems':
        query = buildMeasuredStemCountSql(schema);
        const csResults = await connectionManager.executeQuery(query, [censusID, plotID]);
        return NextResponse.json({ CountStems: csResults[0]?.CountStems ?? 0 }, { status: HTTPResponses.OK });
      case 'StemTypes':
        // First check if previous census exists (fast path for first census)
        const prevCensusQuery = `SELECT MAX(c.CensusID) as PrevCensusID FROM ${schema}.census c WHERE c.PlotID = ? AND c.CensusID < ?`;
        const prevCensusResult = await connectionManager.executeQuery(prevCensusQuery, [plotID, censusID]);
        const previousCensusID = prevCensusResult[0]?.PrevCensusID;

        if (!previousCensusID) {
          // First census: there is no previous census, so "old stems" is undefined
          // (null), not zero. Multi-stem trees are a property of the CURRENT census
          // and are computed here, not hardcoded.
          const firstCensusQuery = `
            WITH measured_stems AS (
              SELECT DISTINCT s.StemGUID, t.TreeTag, s.StemTag
              FROM ${schema}.coremeasurements cm
              JOIN ${schema}.stems s ON cm.StemGUID = s.StemGUID
              JOIN ${schema}.trees t ON s.TreeID = t.TreeID
              WHERE cm.CensusID = ? AND s.CensusID = ?
                AND cm.IsActive = 1 AND s.IsActive = 1 AND t.IsActive = 1
            )
            SELECT
              ${MULTI_STEM_TREES_SUBQUERY} AS CountMultiStems`;
          // Same definition as the CountStems metric, so New Recruits equals Total Stems on a first census.
          const [firstCensusResult, measuredStemResult] = await Promise.all([
            connectionManager.executeQuery(firstCensusQuery, [censusID, censusID]),
            connectionManager.executeQuery(buildMeasuredStemCountSql(schema), [censusID, plotID])
          ]);
          return NextResponse.json(
            {
              CountOldStems: null,
              CountMultiStems: firstCensusResult[0]?.CountMultiStems ?? 0,
              CountNewRecruits: measuredStemResult[0]?.CountStems ?? 0,
              isFirstCensus: true
            },
            { status: HTTPResponses.OK }
          );
        }

        // Subsequent census: use optimized comparison query with explicit census ID
        query = `
          WITH measured_stems AS (
            SELECT DISTINCT s.StemGUID, t.TreeTag, s.StemTag
            FROM ${schema}.coremeasurements cm
            JOIN ${schema}.stems s ON cm.StemGUID = s.StemGUID
            JOIN ${schema}.trees t ON s.TreeID = t.TreeID
            WHERE cm.CensusID = ? AND s.CensusID = ?
              AND cm.IsActive = 1 AND s.IsActive = 1 AND t.IsActive = 1
          ),
          previous_stems AS (
            SELECT t_prev.TreeTag, s_prev.StemTag
            FROM ${schema}.trees t_prev
            JOIN ${schema}.stems s_prev ON s_prev.TreeID = t_prev.TreeID
            WHERE t_prev.CensusID = ? AND s_prev.CensusID = ?
              AND t_prev.IsActive = 1 AND s_prev.IsActive = 1
          ),
          previous_trees AS (
            SELECT DISTINCT t_prev.TreeTag
            FROM ${schema}.trees t_prev
            WHERE t_prev.CensusID = ? AND t_prev.IsActive = 1
          )
          SELECT
            COALESCE(SUM(CASE WHEN ps.TreeTag IS NOT NULL THEN 1 ELSE 0 END), 0) as CountOldStems,
            ${MULTI_STEM_TREES_SUBQUERY} as CountMultiStems,
            COALESCE(SUM(CASE WHEN ps.TreeTag IS NULL AND pt.TreeTag IS NULL THEN 1 ELSE 0 END), 0) as CountNewRecruits
          FROM measured_stems ms
          LEFT JOIN previous_stems ps ON ms.TreeTag = ps.TreeTag AND ms.StemTag = ps.StemTag
          LEFT JOIN previous_trees pt ON ms.TreeTag = pt.TreeTag
        `;
        const stResults = await connectionManager.executeQuery(query, [censusID, censusID, previousCensusID, previousCensusID, previousCensusID]);
        return NextResponse.json(
          {
            CountOldStems: stResults[0]?.CountOldStems ?? 0,
            CountMultiStems: stResults[0]?.CountMultiStems ?? 0,
            CountNewRecruits: stResults[0]?.CountNewRecruits ?? 0,
            isFirstCensus: false
          },
          { status: HTTPResponses.OK }
        );
      default:
        return NextResponse.json({}, { status: HTTPResponses.OK });
    }
  } catch (e: any) {
    ailogger.error('Dashboard metrics error:', e);
    return NextResponse.json({ error: 'Failed to retrieve metrics' }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    await connectionManager.closeConnection();
  }
}
