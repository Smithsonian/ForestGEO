// Mutating tree / stem / quadrat resolvers.
//
// These helpers are the "apply-side" counterparts to the read-only planners in
// `config/editplan/resolvers.ts`. The planners inspect the database without
// writing so the analyzer can preview what an edit would do; the helpers here
// actually mutate rows when an edit is applied.
//
// Extracted from `config/macros/coreapifunctions.ts` so the new editplan writer
// and the legacy PATCH handler can share the same implementation while Task 18
// cuts the legacy handler over.
import ConnectionManager from '@/lib/db/connectionmanager';
import { format } from 'mysql2/promise';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';

export class MeasurementResolutionError extends Error {
  constructor(
    public readonly subject: 'species' | 'quadrat' | 'tree' | 'stem',
    public readonly reason: 'missing' | 'inactive' | 'different_quadrat' | 'species_conflict',
    message: string
  ) {
    super(message);
    this.name = 'MeasurementResolutionError';
  }
}

export type TreeStemStateLabel = 'old tree' | 'multi stem' | 'new recruit';

export interface MeasurementSummaryStructure {
  TreeTag?: string | null;
  CensusID?: number | null;
  SpeciesID?: number | null;
  TreeID?: number | null;
  StemTag?: string | null;
  StemGUID?: number | null;
  QuadratID?: number | null;
  StemLocalX?: number | null;
  StemLocalY?: number | null;
  PlotID?: number | null;
  QuadratName?: string | null;
}

function toPositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export async function computeTreeStemState(
  connectionManager: ConnectionManager,
  schema: string,
  treeTag: string,
  stemTag: string,
  currentCensusID: number,
  plotID: number,
  transactionID?: string
): Promise<TreeStemStateLabel> {
  const [earlierMatches] = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT COUNT(t.TreeID) AS TreeCount, COUNT(s.StemGUID) AS StemCount
       FROM ??.census c_curr
       INNER JOIN ??.census c_earlier
         ON c_earlier.PlotID = c_curr.PlotID
         AND c_earlier.PlotCensusNumber < c_curr.PlotCensusNumber
         AND c_earlier.IsActive = 1
       INNER JOIN ??.trees t
         ON t.CensusID = c_earlier.CensusID AND t.TreeTag = ? AND t.IsActive = 1
       LEFT JOIN ??.stems s
         ON s.TreeID = t.TreeID AND s.CensusID = t.CensusID AND s.StemTag = ? AND s.IsActive = 1
       WHERE c_curr.CensusID = ?
         AND c_curr.PlotID = ?
         AND c_curr.IsActive = 1`
    ),
    [treeTag, stemTag, currentCensusID, plotID],
    transactionID
  );

  if (earlierMatches?.StemCount > 0) return 'old tree';
  if (earlierMatches?.TreeCount > 0) return 'multi stem';
  return 'new recruit';
}

interface StemIdentity {
  StemCrossID: number | null;
  PublishedStemID: number | null;
}

const NO_EARLIER_IDENTITY: StemIdentity = { StemCrossID: null, PublishedStemID: null };

/**
 * The identity held by the same tags in the latest earlier census that has them. Mirrors
 * bulkingestionprocess: two matches are ambiguous, a match with both another species and another
 * quadrat (or another PublishedStemID) is probably a reused tag, and an identity another stem of
 * this census already holds is not given out twice.
 */
async function findEarlierStemIdentity(
  connectionManager: ConnectionManager,
  schema: string,
  treeID: number,
  stemTag: string,
  quadratID: number,
  rawPublishedStemID: number | null,
  transactionID?: string
): Promise<StemIdentity> {
  const earlierStems = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT s.StemCrossID, s.PublishedStemID, c_earlier.PlotCensusNumber,
              (t.SpeciesID = t_curr.SpeciesID OR s.QuadratID = ?)
                AND COALESCE(s.PublishedStemID = ?, TRUE)
                AND NOT EXISTS (
                  SELECT 1 FROM ??.stems s_taken WHERE s_taken.CensusID = t_curr.CensusID AND s_taken.StemCrossID = s.StemCrossID
                ) AS IsSameStem
       FROM ??.trees t_curr
       INNER JOIN ??.census c_curr ON c_curr.CensusID = t_curr.CensusID
       INNER JOIN ??.census c_earlier
         ON c_earlier.PlotID = c_curr.PlotID
         AND c_earlier.PlotCensusNumber < c_curr.PlotCensusNumber
         AND c_earlier.IsActive = 1
       INNER JOIN ??.trees t
         ON t.CensusID = c_earlier.CensusID AND t.TreeTag = t_curr.TreeTag AND t.IsActive = 1
       INNER JOIN ??.stems s
         ON s.TreeID = t.TreeID AND s.CensusID = t.CensusID AND s.StemTag = ? AND s.IsActive = 1
       WHERE t_curr.TreeID = ?
       ORDER BY c_earlier.PlotCensusNumber DESC
       LIMIT 2`
    ),
    [quadratID, rawPublishedStemID, stemTag, treeID],
    transactionID
  );
  const [latest, next] = earlierStems;
  if (!latest?.IsSameStem || next?.PlotCensusNumber === latest.PlotCensusNumber) return NO_EARLIER_IDENTITY;
  return { StemCrossID: latest.StemCrossID, PublishedStemID: latest.PublishedStemID };
}

export async function resolveMeasurementSummaryQuadratID(
  connectionManager: ConnectionManager,
  schema: string,
  quadratData: Pick<MeasurementSummaryStructure, 'QuadratID' | 'QuadratName' | 'PlotID'>,
  transactionID?: string
): Promise<number> {
  const quadratID = toPositiveNumber(quadratData.QuadratID);
  if (quadratID !== null) return quadratID;

  const plotID = toPositiveNumber(quadratData.PlotID);
  const quadratName = quadratData.QuadratName?.trim();
  if (!plotID) throw new MeasurementResolutionError('quadrat', 'missing', 'Plot not found for quadrat lookup');
  if (!quadratName) throw new MeasurementResolutionError('quadrat', 'missing', 'Quadrat not found for stem resolution');

  const quadratSearchResults = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT QuadratID
       FROM ??.quadrats
       WHERE LOWER(QuadratName) = LOWER(?)
         AND PlotID = ?
         AND IsActive = 1
       ORDER BY QuadratID
       LIMIT 1`
    ),
    [quadratName, plotID],
    transactionID
  );
  if (quadratSearchResults.length === 0) throw new MeasurementResolutionError('quadrat', 'missing', 'Quadrat not found');
  return quadratSearchResults[0].QuadratID;
}

export async function resolveMeasurementSummaryTree(
  connectionManager: ConnectionManager,
  schema: string,
  treeData: Pick<MeasurementSummaryStructure, 'TreeTag' | 'SpeciesID' | 'CensusID'>,
  transactionID?: string
): Promise<number> {
  const { TreeTag, SpeciesID, CensusID } = treeData;
  if (!TreeTag) throw new MeasurementResolutionError('tree', 'missing', 'TreeTag not found for tree resolution');
  const normalizedSpeciesID = toPositiveNumber(SpeciesID);
  const normalizedCensusID = toPositiveNumber(CensusID);
  if (normalizedSpeciesID === null) throw new MeasurementResolutionError('species', 'missing', 'Species not found for tree resolution');
  if (normalizedCensusID === null) throw new Error('Census not found for tree resolution');

  const matchingTreeRows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT TreeID, IsActive
       FROM ??.trees
       WHERE TreeTag = ? AND SpeciesID = ? AND CensusID = ?
       ORDER BY TreeID
       LIMIT 1`
    ),
    [TreeTag, normalizedSpeciesID, normalizedCensusID],
    transactionID
  );
  if (matchingTreeRows.length > 0) {
    const matchingTree = matchingTreeRows[0];
    if (!matchingTree.IsActive)
      throw new MeasurementResolutionError('tree', 'inactive', `Tree resolution failed: matching tree exists but is inactive for TreeTag "${TreeTag}"`);
    return matchingTree.TreeID;
  }

  const otherSpeciesRows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT TreeID
       FROM ??.trees
       WHERE TreeTag = ? AND CensusID = ? AND SpeciesID <> ? AND IsActive = 1
       ORDER BY TreeID
       LIMIT 1`
    ),
    [TreeTag, normalizedCensusID, normalizedSpeciesID],
    transactionID
  );
  if (otherSpeciesRows.length > 0)
    throw new MeasurementResolutionError(
      'tree',
      'species_conflict',
      `Tree resolution failed: TreeTag "${TreeTag}" is already recorded as a different species (tree T#${otherSpeciesRows[0].TreeID}) in this census`
    );

  const insertResult = await connectionManager.executeQuery(
    format(`INSERT INTO ?? SET ?`, [`${schema}.trees`, { TreeTag, SpeciesID: normalizedSpeciesID, CensusID: normalizedCensusID, IsActive: 1 }]),
    [],
    transactionID
  );
  return insertResult.insertId;
}

export async function resolveMeasurementSummaryStem(
  connectionManager: ConnectionManager,
  schema: string,
  stemData: Pick<MeasurementSummaryStructure, 'TreeID' | 'TreeTag' | 'CensusID' | 'StemTag' | 'QuadratID' | 'StemLocalX' | 'StemLocalY'> & {
    RawPublishedStemID?: number | null;
  },
  transactionID?: string
): Promise<number> {
  const { TreeID, TreeTag, CensusID, StemTag, QuadratID, StemLocalX, StemLocalY, RawPublishedStemID } = stemData;
  const normalizedTreeID = toPositiveNumber(TreeID);
  const normalizedCensusID = toPositiveNumber(CensusID);
  const normalizedQuadratID = toPositiveNumber(QuadratID);
  if (normalizedTreeID === null) throw new Error('Tree not found for stem resolution');
  if (normalizedCensusID === null) throw new Error('Census not found for stem resolution');
  if (!StemTag) throw new MeasurementResolutionError('stem', 'missing', 'StemTag not found for stem resolution');
  if (normalizedQuadratID === null) throw new MeasurementResolutionError('quadrat', 'missing', 'Quadrat not found for stem resolution');

  const exactActiveStemRows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT StemGUID
       FROM ??.stems
       WHERE TreeID = ? AND CensusID = ? AND StemTag <=> ? AND QuadratID <=> ? AND IsActive = 1
       LIMIT 1`
    ),
    [normalizedTreeID, normalizedCensusID, StemTag, normalizedQuadratID],
    transactionID
  );
  if (exactActiveStemRows.length > 0) return exactActiveStemRows[0].StemGUID;

  const blockingStemRows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT StemGUID, QuadratID, IsActive
       FROM ??.stems
       WHERE TreeID = ? AND CensusID = ? AND StemTag <=> ?
       ORDER BY StemGUID
       LIMIT 1`
    ),
    [normalizedTreeID, normalizedCensusID, StemTag],
    transactionID
  );
  if (blockingStemRows.length > 0) {
    const blockingStem = blockingStemRows[0];
    if (!blockingStem.IsActive) {
      throw new MeasurementResolutionError(
        'stem',
        'inactive',
        `Stem resolution failed: matching TreeID ${normalizedTreeID} / StemTag "${StemTag}" exists but is inactive for this census`
      );
    }
    if (blockingStem.QuadratID !== normalizedQuadratID) {
      throw new MeasurementResolutionError(
        'stem',
        'different_quadrat',
        `Stem resolution failed: TreeTag "${TreeTag ?? normalizedTreeID}" / StemTag "${StemTag}" already exists in a different quadrat for this census`
      );
    }
    return blockingStem.StemGUID;
  }

  const earlierIdentity = await findEarlierStemIdentity(
    connectionManager,
    schema,
    normalizedTreeID,
    StemTag,
    normalizedQuadratID,
    RawPublishedStemID ?? null,
    transactionID
  );
  const insertResult = await connectionManager.executeQuery(
    format(`INSERT INTO ?? SET ?`, [
      `${schema}.stems`,
      {
        ...earlierIdentity,
        TreeID: normalizedTreeID,
        QuadratID: normalizedQuadratID,
        CensusID: normalizedCensusID,
        StemTag,
        LocalX: StemLocalX ?? null,
        LocalY: StemLocalY ?? null,
        IsActive: 1
      }
    ]),
    [],
    transactionID
  );
  if (earlierIdentity.StemCrossID === null) {
    await connectionManager.executeQuery(
      safeFormatQuery(schema, `UPDATE ??.stems SET StemCrossID = StemGUID WHERE StemGUID = ?`),
      [insertResult.insertId],
      transactionID
    );
  }
  return insertResult.insertId;
}
