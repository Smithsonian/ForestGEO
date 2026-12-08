import type { Connection } from 'mysql2/promise';
import type ConnectionManager from '@/lib/db/connectionmanager';
import { UploadMode } from '@/config/uploadmodes';
import { ACTIVE_UPLOAD_SESSION_STATES, UploadSessionState } from '@/config/uploadsessiontracker';
import {
  replaceCensusForCleanReupload,
  stageMeasurementChunk,
  type CensusReplacementResult,
  type StageChunkInput,
  type StageMeasurementChunkResult
} from '@/lib/uploads/stage-measurements';

export const TEST_UPLOAD_SESSION_USER = 'integration-test@forestgeo.test';

export interface ActiveUploadSessionFixture {
  schema: string;
  sessionID: string;
  plotID: number;
  censusID: number;
  /** The session's stored upload mode; the Clean Re-Upload every test upload is unless it says otherwise. */
  mode?: UploadMode | null;
  state?: UploadSessionState;
  /** The user the session belongs to; the caller of a route under test must be this user to own it. */
  userID?: string;
  /** The number of files the upload declares, as the wizard stores it. */
  totalChunks?: number;
}

/**
 * Leaves `sessionID` as the one active upload session for its plot/census, with the
 * census-replacement marker unset: the state a new upload attempt starts in. Any
 * other active session of the scope is completed first, as a finished upload would be,
 * because the active-scope unique key allows only one.
 */
export async function startFreshUploadSession(connection: Connection, fixture: ActiveUploadSessionFixture): Promise<void> {
  await connection.query(
    `UPDATE upload_sessions SET state = ?
     WHERE schema_name = ? AND plot_id = ? AND census_id = ? AND session_id <> ? AND state IN (?)`,
    [UploadSessionState.COMPLETED, fixture.schema, fixture.plotID, fixture.censusID, fixture.sessionID, [...ACTIVE_UPLOAD_SESSION_STATES]]
  );
  await connection.query(
    `INSERT INTO upload_sessions (session_id, schema_name, plot_id, census_id, user_id, state, mode, total_chunks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE plot_id = VALUES(plot_id), census_id = VALUES(census_id), state = VALUES(state), mode = VALUES(mode),
       user_id = VALUES(user_id), total_chunks = VALUES(total_chunks), census_replacement_completed_at = NULL`,
    [
      fixture.sessionID,
      fixture.schema,
      fixture.plotID,
      fixture.censusID,
      fixture.userID ?? TEST_UPLOAD_SESSION_USER,
      fixture.state ?? UploadSessionState.UPLOADING,
      fixture.mode === undefined ? UploadMode.CLEAN_REUPLOAD : fixture.mode,
      fixture.totalChunks ?? 0
    ]
  );
}

const NO_REPLACEMENT = { outcome: 'not_replaced', deletedRows: 0, windowCount: 0 } as const;

/**
 * The order of a Clean Re-Upload: store one chunk, finish the session's upload, then replace the census sparing the
 * stored file. A Revisions upload stores the chunk and replaces nothing. Leaves the file staged for ingestion. The
 * session must have been started with startFreshUploadSession.
 */
export async function stageThenReplaceCensus(
  connectionManager: ConnectionManager,
  connection: Connection,
  chunk: StageChunkInput
): Promise<{ stageResult: StageMeasurementChunkResult; replacement: CensusReplacementResult | typeof NO_REPLACEMENT }> {
  if (chunk.uploadSessionID === null) throw new Error('stageThenReplaceCensus needs an upload session');
  const transactionID = await connectionManager.beginTransaction();
  let stageResult: StageMeasurementChunkResult;
  try {
    stageResult = await stageMeasurementChunk(connectionManager, { ...chunk, transactionID });
    await connectionManager.commitTransaction(transactionID);
  } catch (error) {
    await connectionManager.rollbackTransaction(transactionID);
    throw error;
  }
  if (chunk.uploadMode !== UploadMode.CLEAN_REUPLOAD) return { stageResult, replacement: NO_REPLACEMENT };
  await connection.query(`UPDATE upload_sessions SET state = ? WHERE session_id = ?`, [UploadSessionState.UPLOADED, chunk.uploadSessionID]);
  const replacement = await replaceCensusForCleanReupload(connectionManager, {
    schema: chunk.schema,
    plotID: chunk.plotID,
    censusID: chunk.censusID,
    uploadSessionID: chunk.uploadSessionID,
    incomingBatches: [{ fileName: chunk.fileName, batchID: chunk.batchID, expectedRows: stageResult.insertedCount }],
    changedBy: chunk.changedBy
  });
  return { stageResult, replacement };
}
