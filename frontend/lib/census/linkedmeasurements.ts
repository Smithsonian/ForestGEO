import type { TxExecutor } from '@/lib/db/connectionmanager';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';

export enum MeasurementOwnerKind {
  Species = 'species',
  Quadrat = 'quadrat',
  StemCode = 'stem code'
}

export interface MeasurementOwner {
  kind: MeasurementOwnerKind;
  id: number | string;
}

interface MeasurementCountRow {
  MeasurementCount: number | string;
}

// STRAIGHT_JOIN pins the order owner -> trees -> stems -> measurements. The locking variant then only ever
// touches the owner's own trees, stems and measurements, never a scan of every measurement in the schema.
const MEASUREMENTS_OF_SPECIES_SQL = `SELECT STRAIGHT_JOIN COUNT(*) AS MeasurementCount
    FROM ??.trees t
    JOIN ??.stems s ON s.TreeID = t.TreeID
    JOIN ??.coremeasurements cm ON cm.StemGUID = s.StemGUID
   WHERE t.SpeciesID = ?`;

const MEASUREMENTS_OF_QUADRAT_SQL = `SELECT STRAIGHT_JOIN COUNT(*) AS MeasurementCount
    FROM ??.stems s
    JOIN ??.coremeasurements cm ON cm.StemGUID = s.StemGUID
   WHERE s.QuadratID = ?`;

// cmattributes.Code has no foreign key, so a code can be in use by measurements of any state, failed ones included.
const MEASUREMENTS_USING_STEM_CODE_SQL = `SELECT COUNT(DISTINCT cma.CoreMeasurementID) AS MeasurementCount
    FROM ??.cmattributes cma
   WHERE cma.Code = ?`;

const COUNT_SQL_BY_KIND: Record<MeasurementOwnerKind, string> = {
  [MeasurementOwnerKind.Species]: MEASUREMENTS_OF_SPECIES_SQL,
  [MeasurementOwnerKind.Quadrat]: MEASUREMENTS_OF_QUADRAT_SQL,
  [MeasurementOwnerKind.StemCode]: MEASUREMENTS_USING_STEM_CODE_SQL
};

const LOCKING_READ_SUFFIX = ' FOR UPDATE';

async function countMeasurements(tx: TxExecutor, schema: string, owner: MeasurementOwner, lockRows: boolean): Promise<number> {
  const sql = safeFormatQuery(schema, `${COUNT_SQL_BY_KIND[owner.kind]}${lockRows ? LOCKING_READ_SUFFIX : ''}`);
  const rows = await tx.query<MeasurementCountRow[]>(sql, [owner.id]);
  return Number(rows[0].MeasurementCount);
}

/**
 * Number of measurements, in every census and whether active or not, that a delete of this species or
 * quadrat would remove through the trees/stems ON DELETE CASCADE chain. Trees and stems without
 * measurements (Clean Re-Upload leftovers) are deliberately not counted. For a stem code the count is the
 * distinct measurements carrying it in cmattributes; with no foreign key for a locking read to protect, it is a single plain read.
 *
 * Call it inside the delete's own transaction, after the owner row has been locked. The plain read is
 * cheap even for a species with hundreds of thousands of measurements and settles the common refusal.
 * Only when it finds none does the locking read run: it sees the latest committed rows and locks the
 * owner's leftover trees and stems, so a concurrent ingestion waits on the foreign-key check instead of
 * adding a measurement the cascade would then remove.
 */
export async function countMeasurementsLinkedTo(tx: TxExecutor, schema: string, owner: MeasurementOwner): Promise<number> {
  if (owner.kind === MeasurementOwnerKind.StemCode) return countMeasurements(tx, schema, owner, false);
  const unlockedCount = await countMeasurements(tx, schema, owner, false);
  if (unlockedCount > 0) return unlockedCount;
  return countMeasurements(tx, schema, owner, true);
}

export function describeLinkedMeasurements(owner: MeasurementOwner, measurementCount: number): string {
  const measurements = `${measurementCount} measurement${measurementCount === 1 ? '' : 's'}`;
  return `This ${owner.kind} is used by ${measurements}, so it cannot be deleted. Delete or reassign those measurements first.`;
}
