import { NextRequest, NextResponse } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import { isValidSchema, safeFormatQuery } from '@/lib/db/sqlsecurity';
import { getConn } from '@/lib/db/primitives';
import { auth } from '@/auth';
import { getSessionUserId } from '@/lib/auth-helpers';
import { fromPath, withRouteAuthz, type RouteContext } from '@/lib/route-authz';
import ailogger from '@/ailogger';
import { checkFinishedCensus, partitionPreconditionFailures, selectMeasurements, renderArtifact, type PreconditionFailure } from '@/lib/ctfs-export';
import type { PublishWarningEntry } from '@/lib/ctfs-export/precondition';
import { userCanExportSchema, userIsAdmin } from '@/lib/ctfs-export/export-permissions';
import {
  SHORTFALL_ACKNOWLEDGED_PARAM,
  SHORTFALL_ACKNOWLEDGED_VALUE,
  SHORTFALL_CONFIRMATION_REQUIRED_ERROR,
  SHORTFALL_KIND,
  type ShortfallConfirmationBody
} from '@/config/publishcensus';
import type { Session } from 'next-auth';

// Force Node.js runtime — mysql2 and the ctfs-export renderer are not compatible
// with the Edge Runtime.
export const runtime = 'nodejs';

// ---------------------------------------------------------------------------
// Permission helpers
//
// Scope model: schema membership grants the user access to every (plotID,
// censusID) in that schema. The `census` row probe below uses a combined
// PlotID + CensusID WHERE so a forged path-traversal that mixes a known
// PlotID with another schema's CensusID returns 404 (the row doesn't exist
// at that combination in this schema). This is consistent with the rest of
// the app's data routes, which gate on schema and not on per-plot ACLs.
//
// The PI/data-manager-only export authority Suzanne suggested (spec line 74)
// is still unresolved (Jess/David pending); current placeholder is:
//   - app admins (global / db admin) can export any schema, and can reload.
//   - lead technicians can export schemas in their session-scoped site list,
//     non-reload only.
// ---------------------------------------------------------------------------

function userCanReload(session: Session): boolean {
  return userIsAdmin(session);
}

function buildDownloadFilename(destinationPlotId: number, plotCensusNumber: string, timestampMs: number): string {
  // identifier-safety throws on an empty PlotCensusNumber slug before we get
  // here, so we don't need a fallback for the empty-string case.
  const censusSlug = plotCensusNumber
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `smithsonian-export-${destinationPlotId}-${censusSlug}-${timestampMs}.sql`;
}

// ---------------------------------------------------------------------------
// Route handler
// ---------------------------------------------------------------------------

async function handler(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const params = await context.params;
  const schema = params.schema as string;
  const plotID = params.plotID as string;
  const censusID = params.censusID as string;

  // withRouteAuthz already authenticated the session and enforced per-site
  // access (schema membership); re-read the session here for identity and the
  // additional export-role gate below.
  const session = await auth();

  // defense-in-depth: withRouteAuthz validates the schema before this handler
  // runs; this local check keeps the safeFormatQuery calls below well-defined.
  if (!isValidSchema(schema)) {
    return NextResponse.json({ error: 'Invalid schema name' }, { status: HTTPResponses.BAD_REQUEST });
  }

  // Additional export-role restriction beyond the guard's schema-membership
  // check: assertSchemaAccess admits ANY member of the schema, but only admins
  // and lead technicians may export (userCanExportSchema). A field-crew member
  // passes the guard yet is denied here.
  if (!userCanExportSchema(session!, schema)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: HTTPResponses.FORBIDDEN });
  }

  // --- Route param parsing ---
  const appPlotId = Number.parseInt(plotID, 10);
  const appCensusId = Number.parseInt(censusID, 10);
  if (!Number.isInteger(appPlotId) || !Number.isInteger(appCensusId) || String(appPlotId) !== plotID || String(appCensusId) !== censusID) {
    return NextResponse.json({ error: 'plotID and censusID must be integers' }, { status: HTTPResponses.BAD_REQUEST });
  }

  // --- Query param: destinationPlotID (required, non-negative integer) ---
  const destinationPlotIDRaw = request.nextUrl.searchParams.get('destinationPlotID');
  if (destinationPlotIDRaw == null) {
    return NextResponse.json({ error: 'Missing required query param: destinationPlotID' }, { status: HTTPResponses.BAD_REQUEST });
  }
  const destinationPlotId = Number.parseInt(destinationPlotIDRaw, 10);
  if (!Number.isInteger(destinationPlotId) || destinationPlotId < 0 || String(destinationPlotId) !== destinationPlotIDRaw) {
    return NextResponse.json({ error: 'destinationPlotID must be a non-negative integer' }, { status: HTTPResponses.BAD_REQUEST });
  }

  // --- Query params: reload flags ---
  const allowReload = request.nextUrl.searchParams.get('allowReload') === 'true';
  const reloadDryRun = request.nextUrl.searchParams.get('reloadDryRun') === 'true';
  if ((allowReload || reloadDryRun) && !userCanReload(session!)) {
    return NextResponse.json({ error: 'Reload export requires elevated permission' }, { status: HTTPResponses.FORBIDDEN });
  }
  const shortfallAcknowledged = request.nextUrl.searchParams.get(SHORTFALL_ACKNOWLEDGED_PARAM) === SHORTFALL_ACKNOWLEDGED_VALUE;

  // Single timestamp covers both the artifact header (passed to renderArtifact)
  // and the download filename — they used to be two distinct `Date.now()` calls
  // that could disagree if any async work landed between them.
  const generatedAt = new Date();

  // --- Database work ---
  const conn = await getConn();
  let transactionActive = false;
  try {
    // The proportional gate and the selected artifact must observe one database
    // snapshot. Pool sessions can inherit READ COMMITTED from other workflows, so
    // set the next transaction explicitly before beginning the read transaction.
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.beginTransaction();
    transactionActive = true;

    // Resolve PlotCensusNumber and verify (plotID, censusID) belongs to this
    // schema. The combined WHERE prevents path-traversal across schemas: a
    // CensusID from another schema returns no row here.
    const censusSql = safeFormatQuery(schema, `SELECT PlotCensusNumber FROM ??.census WHERE PlotID = ? AND CensusID = ? AND IsActive = 1`);
    const [censusRows] = await conn.query<any[]>(censusSql, [appPlotId, appCensusId]);
    if (!Array.isArray(censusRows) || censusRows.length === 0) {
      return NextResponse.json({ error: 'Census not found' }, { status: HTTPResponses.NOT_FOUND });
    }
    const plotCensusNumber = String(censusRows[0].PlotCensusNumber);
    const userId = getSessionUserId(session!);

    // Precondition gate (Task 10C, ratified 2026-07-20: warn on data-quality, keep
    // destination-integrity blocking). Data-quality failures (rows the export already
    // excludes) surface as non-blocking warnings and the publish proceeds; only
    // destination-integrity failures — an artifact that would break the on-prem CTFS
    // load — still 400. A Dry run keeps its prior behavior: NOTHING blocks, everything
    // (including would-be blockers) is surfaced as a warning preview.
    const precondition = await checkFinishedCensus(conn, { schema, plotId: appPlotId, censusId: appCensusId });
    let preconditionWarnings: PreconditionFailure[] = [];
    const dryRunBlockingKinds = new Set<PreconditionFailure['kind']>();
    if (!precondition.ok) {
      const { blocking, warnings } = partitionPreconditionFailures(precondition.reasons);
      if (blocking.length > 0 && !reloadDryRun) {
        ailogger.warn('ctfs-sql export blocked by preconditions', {
          userId,
          schema,
          appPlotId,
          destinationPlotId,
          appCensusId,
          plotCensusNumber,
          exportableMeasurementCount: precondition.count,
          totalActiveMeasurements: precondition.totalActiveCount,
          preconditionBlockingKinds: blocking.map(reason => reason.kind),
          preconditionWarningKinds: warnings.map(reason => reason.kind),
          allowReload,
          reloadDryRun
        });
        return NextResponse.json({ error: 'Census cannot be published', reasons: blocking }, { status: HTTPResponses.BAD_REQUEST });
      }
      // #545: the 50% rule warns instead of blocking, but a real publish must not ship a
      // fraction of the census silently, so it waits for the operator to acknowledge it.
      const shortfall = warnings.find(reason => reason.kind === SHORTFALL_KIND);
      if (shortfall && !reloadDryRun && !shortfallAcknowledged) {
        ailogger.warn('ctfs-sql export awaiting shortfall acknowledgement', {
          userId,
          schema,
          appPlotId,
          destinationPlotId,
          appCensusId,
          plotCensusNumber,
          exportableMeasurementCount: precondition.count,
          totalActiveMeasurements: precondition.totalActiveCount,
          preconditionWarningKinds: warnings.map(reason => reason.kind),
          allowReload
        });
        const body: ShortfallConfirmationBody = {
          error: SHORTFALL_CONFIRMATION_REQUIRED_ERROR,
          confirmationRequired: SHORTFALL_KIND,
          exportableCount: precondition.count,
          totalActiveCount: precondition.totalActiveCount,
          reasons: [shortfall]
        };
        return NextResponse.json(body, { status: HTTPResponses.CONFLICT });
      }
      // Non-dry real publish with only quality warnings → surface those warnings and
      // proceed. Dry run → surface every reason (blockers included) as a preview.
      preconditionWarnings = reloadDryRun ? precondition.reasons : warnings;
      if (reloadDryRun) {
        for (const reason of blocking) dryRunBlockingKinds.add(reason.kind);
      }
    }

    // Fetch measurement + attribute rows from the app database.
    const { measurementRows, attributeRows } = await selectMeasurements(conn, {
      schema,
      plotId: appPlotId,
      censusId: appCensusId
    });

    // Close the consistent-read snapshot as soon as all database reads finish;
    // rendering the in-memory artifact does not need to keep a transaction open.
    await conn.commit();
    transactionActive = false;

    // Render the complete SQL artifact.
    const { sql, procedureName, lockName } = renderArtifact({
      schema,
      appPlotId,
      destinationPlotId,
      appCensusId,
      plotCensusNumber,
      allowReload,
      reloadDryRun,
      generatedAt,
      measurementRows,
      attributeRows,
      preconditionWarnings
    });

    const filename = buildDownloadFilename(destinationPlotId, plotCensusNumber, generatedAt.getTime());

    // totalActiveMeasurements and the warning kinds make the shortfall durable:
    // measurementCount alone reads as a success even when quality warnings excluded
    // rows, and the X-CTFS-Precondition-Warnings header only survives as long as the
    // operator's modal. The counts come from the same snapshot as the artifact rows.
    ailogger.info('ctfs-sql export generated', {
      userId,
      schema,
      appPlotId,
      destinationPlotId,
      appCensusId,
      plotCensusNumber,
      measurementCount: measurementRows.length,
      totalActiveMeasurements: precondition.totalActiveCount,
      preconditionWarningKinds: preconditionWarnings.map(w => w.kind),
      shortfallAcknowledged,
      attributeCount: attributeRows.length,
      allowReload,
      reloadDryRun,
      generatedAt: generatedAt.toISOString(),
      procedureName,
      lockName,
      filename
    });

    const responseHeaders: Record<string, string> = {
      'Content-Type': 'application/sql; charset=utf-8',
      'Content-Disposition': `attachment; filename=${filename}`
    };
    if (preconditionWarnings.length > 0) {
      // JSON-encoded so the modal can render a non-blocking warning panel
      // without a second request. The ID lists are capped samples; a kind that
      // needs an exact total carries it in its message.
      responseHeaders['X-CTFS-Precondition-Warnings'] = JSON.stringify(
        preconditionWarnings.map<PublishWarningEntry>(w => ({
          kind: w.kind,
          message: w.message,
          coreMeasurementIds: w.coreMeasurementIds,
          ...(dryRunBlockingKinds.has(w.kind) && { blocking: true })
        }))
      );
    }

    return new NextResponse(sql, { status: HTTPResponses.OK, headers: responseHeaders });
  } catch (err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err));
    ailogger.error('ctfs-sql export failed', error, { schema, appPlotId, appCensusId });
    return NextResponse.json({ error: 'Export failed' }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    if (transactionActive) {
      try {
        await conn.rollback();
      } catch (rollbackErr: unknown) {
        const rollbackError = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
        ailogger.error('ctfs-sql export transaction rollback failed', rollbackError, { schema, appPlotId, appCensusId });
        conn.destroy();
      }
    }
    conn.release();
  }
}

export const GET = withRouteAuthz('export/ctfs-sql/[schema]/[plotID]/[censusID]', handler, { schema: fromPath('schema') });
