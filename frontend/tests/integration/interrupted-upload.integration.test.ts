/**
 * "Did the last browser upload on this census not finish?" (View Data notice) on the real ConnectionManager and local MySQL.
 *
 * Sessions are aged in SQL (DATE_SUB(NOW(), ...)), never with a JavaScript clock, because liveness and the 30-day window are decided
 * by the database clock. Every case prints the upload_sessions rows it seeded and the answer it got.
 *
 * Prerequisites: docker compose up -d mysql. Run only through the relay's integration lock script.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';

vi.mock('@/ailogger', () => ({
  default: {
    info: (message: string) => console.log(`[ailogger.info] ${message}`),
    warn: (message: string) => console.log(`[ailogger.warn] ${message}`),
    error: (message: string, ...rest: unknown[]) => console.log(`[ailogger.error] ${message}`, ...rest)
  }
}));

import ConnectionManager from '@/lib/db/connectionmanager';
import { ensureUploadSessionsTable, generateUploadSessionIdempotencyKey, UploadSessionState } from '@/config/uploadsessiontracker';
import { claimArcgisImportCommitAttempt, cleanupStaleArcgisImportSessions, ensureArcgisImportTables } from '@/lib/arcgis/import-session';
import { findInterruptedUpload } from '@/lib/uploads/interrupted-upload';
import { INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';
import { BACKGROUND_JOB_FILE_ID_PREFIX } from '@/lib/background-jobs/worker';
import { createUploadBackgroundJob } from '@/lib/background-jobs/repository';
import { CENSUS_REPLACEMENT_STARTED_JOB_EVENT, type CreateUploadJobInput } from '@/lib/background-jobs/types';
import { getPoolMonitorInstance } from '@/lib/db/poolmonitorsingleton';
import { applyCatalogMigrationsForTests } from '../setup/catalog-migrations';
import { seedCatalogTables } from './admin-provision/_shared';
import { UploadMode } from '@/config/uploadmodes';
import { addToCensusReplacementSummary, buildCensusReplacementSummaryRecordID, CENSUS_REPLACEMENT_UPLOAD_SCOPE } from '@/lib/changelog/deletion-summary';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { buildFileUploadChangelogRecordID } from '@/lib/uploads/file-names';

const LOCAL_SQL_HOSTS = ['localhost', '127.0.0.1'];
const TEST_USER = 'interrupted-upload@forestgeo.test';
const ONE_DAY_SECONDS = 24 * 60 * 60;
const FRESH_HEARTBEAT_SECONDS = 10;
const JUST_INSIDE_TIMEOUT_SECONDS = 85;
const JUST_PAST_TIMEOUT_SECONDS = 95;
const STALE_HEARTBEAT_SECONDS = 600;
const THIRTY_ONE_DAYS_SECONDS = 31 * ONE_DAY_SECONDS;
const TWENTY_NINE_DAYS_SECONDS = 29 * ONE_DAY_SECONDS;
const OTHER_PLOT_OFFSET = 9_000;
const OTHER_CENSUS_OFFSET = 9_000;
const DELETED_MEASUREMENTS = 12;
const ARCGIS_SESSIONS_HIDDEN_TABLE = 'arcgis_import_sessions_hidden';

type KeyFormat = 'measurements' | 'old' | 'none';

interface SeedSession {
  label: string;
  userID?: string;
  state: UploadSessionState;
  createdSecondsAgo: number;
  keyFormat?: KeyFormat;
  mode?: UploadMode;
  fileID?: string;
  heartbeatSecondsAgo?: number;
  replacementMarker?: boolean;
  plotID?: number;
  censusID?: number;
  sessionIDSuffix?: string;
}

describe('findInterruptedUpload', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };
  let schema: string;
  let plotID: number;
  let censusID: number;
  let catalogPool: Pool;
  const connectionManager = ConnectionManager.getInstance();

  beforeAll(async () => {
    if (!LOCAL_SQL_HOSTS.includes(process.env.AZURE_SQL_SERVER ?? '')) throw new Error('Real ConnectionManager requires a local database');
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    await ensureUploadSessionsTable(schema);
    await ensureArcgisImportTables(schema);
    catalogPool = await getPoolMonitorInstance().getUsablePool();
    await seedCatalogTables(catalogPool);
    await applyCatalogMigrationsForTests();
    console.log(`[setup] schema=${schema} plot=${plotID} census=${censusID}`);
  }, 120_000);

  afterAll(async () => {
    await connectionManager.closeConnection();
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    await ensureUploadSessionsTable(schema);
    await ensureArcgisImportTables(schema);
    await connection.query('DELETE FROM upload_sessions');
    await connection.query('DELETE FROM arcgis_import_rows');
    await connection.query('DELETE FROM arcgis_import_sessions');
    await connection.query('DELETE FROM unifiedchangelog');
  });

  function idempotencyKeyFor(label: string, keyFormat: KeyFormat): string | null {
    if (keyFormat === 'none') return null;
    const formType = keyFormat === 'measurements' ? FormType.measurements : FormType.species;
    return generateUploadSessionIdempotencyKey(schema, plotID, censusID, TEST_USER, `hash-${label}`, undefined, formType);
  }

  async function seed(session: SeedSession): Promise<string> {
    const keyFormat = session.keyFormat ?? 'measurements';
    const createdAtMillis = Date.now() - session.createdSecondsAgo * 1000;
    const sessionID = `upload_${createdAtMillis.toString(36)}_${session.sessionIDSuffix ?? session.label}`;
    await connection.query(
      `INSERT INTO upload_sessions
         (session_id, schema_name, plot_id, census_id, user_id, state, file_id, idempotency_key, mode, created_at, last_heartbeat, census_replacement_completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? SECOND), DATE_SUB(NOW(), INTERVAL ? SECOND), IF(?, DATE_SUB(NOW(), INTERVAL ? SECOND), NULL))`,
      [
        sessionID,
        schema,
        session.plotID ?? plotID,
        session.censusID ?? censusID,
        session.userID ?? TEST_USER,
        session.state,
        session.fileID ?? `${session.label}.csv`,
        idempotencyKeyFor(session.label, keyFormat),
        session.mode ?? null,
        session.createdSecondsAgo,
        session.heartbeatSecondsAgo ?? session.createdSecondsAgo,
        session.replacementMarker ? 1 : 0,
        session.createdSecondsAgo
      ]
    );
    return sessionID;
  }

  function seedRevisions(): Promise<string> {
    return seed({ label: 'revisions', state: UploadSessionState.COMPLETED, createdSecondsAgo: 3600, mode: UploadMode.REVISIONS });
  }

  function seedIncompleteReplacement(label: string, createdSecondsAgo: number): Promise<string> {
    return seed({ label, state: UploadSessionState.ABANDONED, createdSecondsAgo, replacementMarker: true });
  }

  async function snapshotSessions(): Promise<RowDataPacket[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT session_id, state, file_id, idempotency_key, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS createdSecondsAgo,
              TIMESTAMPDIFF(SECOND, last_heartbeat, NOW()) AS heartbeatSecondsAgo, census_replacement_completed_at IS NOT NULL AS marker
       FROM upload_sessions ORDER BY created_at, session_id`
    );
    return rows;
  }

  async function ask(scope: { plot?: number; census?: number } = {}): Promise<InterruptedUploadResult> {
    const sessions = await snapshotSessions();
    const result = await findInterruptedUpload(connectionManager, schema, scope.plot ?? plotID, scope.census ?? censusID);
    console.log(
      '[sessions]',
      JSON.stringify(
        sessions.map(({ session_id, state, createdSecondsAgo, heartbeatSecondsAgo, marker, idempotency_key }) => ({
          session_id,
          state,
          createdSecondsAgo,
          heartbeatSecondsAgo,
          marker,
          key: idempotency_key?.slice(0, 22) ?? null
        }))
      )
    );
    console.log('[answer]', JSON.stringify(result));
    return result;
  }

  async function recordCensusReplacementSummary(recordID: string, secondsAgo = 0): Promise<void> {
    await connectionManager.withTransaction(tx =>
      addToCensusReplacementSummary({
        tx,
        schema,
        identity: { recordID, fileName: 'census.csv', batchID: 'batch-1', changedBy: TEST_USER },
        deletedMeasurements: DELETED_MEASUREMENTS,
        plotID,
        censusID
      })
    );
    if (secondsAgo > 0) {
      await connection.query(`UPDATE unifiedchangelog SET ChangeTimestamp = DATE_SUB(NOW(), INTERVAL ? SECOND) WHERE RecordID = ?`, [secondsAgo, recordID]);
    }
  }

  async function seedArcgisImport(
    importSessionID: string,
    committedUploadSessionID: string,
    options: { replacementMarker?: boolean; completed?: boolean } = {}
  ): Promise<void> {
    await connection.query(
      `INSERT INTO arcgis_import_sessions
         (import_session_id, plot_id, census_id, user_id, file_id, row_count, warning_count, summary_json, warnings_json, state,
          committed_upload_session_id, census_replacement_completed_at)
       VALUES (?, ?, ?, ?, 'arcgis.xlsx', 1, 0, JSON_OBJECT(), JSON_ARRAY(), ?, ?, IF(?, NOW(), NULL))`,
      [
        importSessionID,
        plotID,
        censusID,
        TEST_USER,
        options.completed ? 'committed' : 'committing',
        committedUploadSessionID,
        options.replacementMarker ? 1 : 0
      ]
    );
  }

  it('answers none when the census has never had an upload session', async () => {
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  });

  it.each([UploadSessionState.ABANDONED, UploadSessionState.CLEANED_UP])(
    'reports a %s browser measurement session as interrupted with the census untouched',
    async state => {
      const sessionID = await seed({ label: 'closed-tab', state, createdSecondsAgo: 3600 });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    }
  );

  it('reports an active session whose heartbeat has expired as interrupted', async () => {
    const sessionID = await seed({
      label: 'stale',
      state: UploadSessionState.UPLOADING,
      createdSecondsAgo: 3600,
      heartbeatSecondsAgo: STALE_HEARTBEAT_SECONDS
    });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
  });

  it('reports an active session with a fresh heartbeat as in progress, even when an older upload was interrupted', async () => {
    await seed({ label: 'older-interrupted', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
    await seed({ label: 'other-tab', state: UploadSessionState.PROCESSING, createdSecondsAgo: 600, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.inProgress });
  });

  it('judges the heartbeat by the 90 second timeout on the database clock', async () => {
    await seed({ label: 'boundary', state: UploadSessionState.UPLOADING, createdSecondsAgo: 600, heartbeatSecondsAgo: JUST_INSIDE_TIMEOUT_SECONDS });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.inProgress });

    await connection.query(`UPDATE upload_sessions SET last_heartbeat = DATE_SUB(NOW(), INTERVAL ? SECOND)`, [JUST_PAST_TIMEOUT_SECONDS]);
    const afterTimeout = await ask();
    expect(afterTimeout.status).toBe(INTERRUPTED_UPLOAD_STATUS.interrupted);
  });

  it('never shows a notice for sessions written with the pre-release key format', async () => {
    await seed({ label: 'before-release', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, keyFormat: 'old' });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  });

  it('never shows a notice for a reference-table upload, which is not keyed as a measurement upload', async () => {
    await seed({ label: 'species-list', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, keyFormat: 'old' });
    await seed({
      label: 'species-list-active',
      state: UploadSessionState.UPLOADING,
      createdSecondsAgo: 60,
      keyFormat: 'old',
      heartbeatSecondsAgo: STALE_HEARTBEAT_SECONDS
    });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  });

  it('keeps the notice when a reference upload was interrupted after the interrupted measurement upload', async () => {
    const measurementSessionID = await seed({ label: 'measurements-first', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
    await seed({ label: 'species-after', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, keyFormat: 'old' });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: measurementSessionID, censusMayBeIncomplete: false });
  });

  it('settles on a measurement upload completed after the interrupted one', async () => {
    await seed({ label: 'interrupted-first', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
    await seed({ label: 'finished-later', state: UploadSessionState.COMPLETED, createdSecondsAgo: 3600 });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  });

  it('reports an upload interrupted after a completed one, and ignores what the completed one settled', async () => {
    await seed({ label: 'interrupted-before', state: UploadSessionState.ABANDONED, createdSecondsAgo: 9000, replacementMarker: true });
    await seed({ label: 'finished', state: UploadSessionState.COMPLETED, createdSecondsAgo: 7200, replacementMarker: true });
    const sessionID = await seed({ label: 'interrupted-after', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
  });

  it('settles on a pre-release session that completed a census replacement, because the live site writes old keys on the same database', async () => {
    await seed({ label: 'interrupted-first', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
    await seed({ label: 'old-code-replacement', state: UploadSessionState.COMPLETED, createdSecondsAgo: 3600, keyFormat: 'old', replacementMarker: true });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  });

  it('does not let a pre-release completed session without a replacement hide an interrupted measurement upload', async () => {
    const sessionID = await seed({ label: 'interrupted-first', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
    await seed({ label: 'old-code-revisions', state: UploadSessionState.COMPLETED, createdSecondsAgo: 3600, keyFormat: 'old' });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
  });

  describe('background-job sessions', () => {
    const jobFileID = `${BACKGROUND_JOB_FILE_ID_PREFIX}41`;

    it('gives no notice for an interrupted background job that never started its replacement', async () => {
      await seed({ label: 'job-abandoned', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, keyFormat: 'none', fileID: jobFileID });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('settles on a background job completed after the interrupted browser upload', async () => {
      await seed({ label: 'browser-interrupted', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
      await seed({ label: 'job-completed', state: UploadSessionState.COMPLETED, createdSecondsAgo: 3600, keyFormat: 'none', fileID: jobFileID });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('reports a running background job as in progress', async () => {
      await seed({
        label: 'job-running',
        state: UploadSessionState.UPLOADING,
        createdSecondsAgo: 600,
        keyFormat: 'none',
        fileID: jobFileID,
        heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS
      });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.inProgress });
    });

    it('skips an abandoned background job and still reports the interrupted browser upload before it', async () => {
      const sessionID = await seed({ label: 'browser-interrupted', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
      await seed({ label: 'job-abandoned', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, keyFormat: 'none', fileID: jobFileID });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });

    it('ignores a session with no key that is not a background job', async () => {
      await seed({ label: 'keyless', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, keyFormat: 'none', fileID: 'manual.csv' });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    describe('a job that stopped after its census replacement started (#641)', () => {
      const completedReplacement = { state: UploadSessionState.COMPLETED, mode: UploadMode.CLEAN_REUPLOAD, replacementMarker: true };

      /** A real job row, so the lookup reads what the worker and the repository wrote. */
      async function seedJob(
        status: string,
        eventForSession: string | null,
        {
          userID = TEST_USER,
          ...overrides
        }: Partial<Pick<CreateUploadJobInput, 'plotID' | 'censusID' | 'sourceFormat' | 'payload' | 'files'>> & {
          userID?: string;
        } = {}
      ): Promise<number> {
        const job = await createUploadBackgroundJob(
          catalogPool,
          {
            schema,
            plotID,
            censusID,
            uploadMode: UploadMode.CLEAN_REUPLOAD,
            sourceFormat: SourceFormat.csv,
            formType: FormType.measurements,
            payload: { selectedDelimiters: { 'job.csv': ',' } },
            files: [{ fileName: 'job.csv', blobContainer: 'issue-641-container', blobName: 'uploads/job.csv', expectedRows: null }],
            ...overrides
          },
          userID
        );
        await catalogPool.query(`UPDATE catalog.background_jobs SET Status = ? WHERE JobID = ?`, [status, job.jobID]);
        if (eventForSession !== null) await recordReplacementEvent(job.jobID, eventForSession);
        return job.jobID;
      }

      async function recordReplacementEvent(jobID: number, sessionID: string): Promise<void> {
        await catalogPool.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, ?, 'started', ?)`, [
          jobID,
          CENSUS_REPLACEMENT_STARTED_JOB_EVENT,
          JSON.stringify({ attemptID: sessionID, uploadSessionID: sessionID })
        ]);
      }

      async function seedJobSession(
        jobID: number,
        label: string,
        createdSecondsAgo: number,
        overrides: Pick<Partial<SeedSession>, 'fileID' | 'mode' | 'state' | 'replacementMarker' | 'userID'> = {}
      ): Promise<string> {
        return seed({
          label,
          state: UploadSessionState.ABANDONED,
          createdSecondsAgo,
          keyFormat: 'none',
          fileID: `${BACKGROUND_JOB_FILE_ID_PREFIX}${jobID}`,
          ...overrides
        });
      }

      beforeAll(async () => {
        await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
        await catalogPool.query(
          `INSERT INTO catalog.sites (SiteName, SchemaName, SQDimX, SQDimY, DefaultUOMDBH, DefaultUOMHOM, DoubleDataEntry)
           VALUES ('Issue 641 Interrupted Site', ?, 20, 20, 'cm', 'm', 0)`,
          [schema]
        );
      });

      afterAll(async () => {
        await deleteJobsOfSchema();
        await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
      });

      beforeEach(async () => {
        await deleteJobsOfSchema();
      });

      async function deleteJobsOfSchema(): Promise<void> {
        const ofSchema = `JobID IN (SELECT JobID FROM catalog.background_jobs WHERE SchemaName = ?)`;
        await catalogPool.query(`DELETE FROM catalog.background_job_events WHERE ${ofSchema}`, [schema]);
        await catalogPool.query(`DELETE FROM catalog.background_job_files WHERE ${ofSchema}`, [schema]);
        await catalogPool.query(`DELETE FROM catalog.background_jobs WHERE SchemaName = ?`, [schema]);
      }

      /** Seeds the session first, then the job whose event names that session, so the event carries the real id. */
      async function stoppedJob(status: string, createdSecondsAgo = 3600): Promise<{ jobID: number; sessionID: string }> {
        const placeholder = await seedJob(status, null);
        const sessionID = await seedJobSession(placeholder, `job-${status}`, createdSecondsAgo);
        await recordReplacementEvent(placeholder, sessionID);
        return { jobID: placeholder, sessionID };
      }

      it.each(['cancelled', 'failed'])('reports a %s job whose own session started the replacement, naming that session', async status => {
        const { sessionID } = await stoppedJob(status);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
      });

      it.each(['completed', 'waiting_retry', 'queued', 'running'])('does not report a %s job that has the event', async status => {
        await stoppedJob(status);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it('does not report a cancelled job that never started the replacement', async () => {
        const jobID = await seedJob('cancelled', null);
        await seedJobSession(jobID, 'job-cancelled-early', 3600);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it('does not report a session the event does not name: a later attempt resumed after the one that replaced', async () => {
        const jobID = await seedJob('failed', 'upload_some_other_attempt');
        await seedJobSession(jobID, 'job-later-attempt', 3600);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it('does not report a job of another census', async () => {
        const jobID = await seedJob('failed', null, { censusID: censusID + OTHER_CENSUS_OFFSET });
        const sessionID = await seedJobSession(jobID, 'job-other-census', 3600);
        await recordReplacementEvent(jobID, sessionID);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it.each([
        ['a leading zero', (jobID: number) => `${BACKGROUND_JOB_FILE_ID_PREFIX}0${jobID}`],
        ['a trailing letter', (jobID: number) => `${BACKGROUND_JOB_FILE_ID_PREFIX}${jobID}x`]
      ])('skips a session whose file id is not a plain job id (%s), even when that job qualifies', async (_label, fileIDFor) => {
        const jobID = await seedJob('failed', null);
        const sessionID = await seedJobSession(jobID, 'job-odd-file-id', 3600, { fileID: fileIDFor(jobID) });
        await recordReplacementEvent(jobID, sessionID);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it('keeps the id of a newer interrupted browser upload, so dismissing it covers the newest interruption', async () => {
        await stoppedJob('failed', 7200);
        const browserSessionID = await seed({ label: 'browser-newer', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: browserSessionID, censusMayBeIncomplete: true });
      });

      it('keeps waiting jobs silent alone and attributes their deletes only to a current untouched interruption', async () => {
        const jobID = await seedJob('waiting_retry', null);
        const load = await seedJobSession(jobID, 'waiting-load', 5400);
        await recordReplacementEvent(jobID, load);
        const [[file]] = await catalogPool.query<RowDataPacket[]>('SELECT JobFileID FROM catalog.background_job_files WHERE JobID = ?', [jobID]);
        await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.backgroundJobFile, file.JobFileID), 4500);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });

        const sessionID = await seed({ label: 'untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
        await seedRevisions();
        expect(await ask(), 'the waiting job summary cannot revive the settled browser interruption').toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it.each([
        { attempt: 'waiting ArcGIS', sourceFormat: SourceFormat.arcgis_xlsx, ownsSummary: true },
        { attempt: 'waiting CSV', sourceFormat: SourceFormat.csv },
        { attempt: 'failed ArcGIS after deletion', sourceFormat: SourceFormat.arcgis_xlsx, failed: true, attemptAge: 1200 },
        { attempt: 'waiting ArcGIS after deletion', sourceFormat: SourceFormat.arcgis_xlsx, attemptAge: 1200 },
        { attempt: 'waiting ArcGIS with a job created after its session', sourceFormat: SourceFormat.arcgis_xlsx, jobAge: 5100 },
        { attempt: 'waiting ArcGIS from a different owner', sourceFormat: SourceFormat.arcgis_xlsx, otherOwner: true }
      ])('checks expired import summary ownership for a $attempt job', async row => {
        const { sourceFormat, ownsSummary, failed, otherOwner, attemptAge = 5400, jobAge = attemptAge + 600 } = row;
        const sessionID = await seed({ label: 'browser-untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
        const importSessionId = 'waiting-job-import';
        const fileName = sourceFormat === SourceFormat.arcgis_xlsx ? 'arcgis.xlsx' : 'measurements.csv';
        const userID = otherOwner ? 'other-upload@forestgeo.test' : TEST_USER;
        const jobID = await seedJob(failed ? 'failed' : 'waiting_retry', null, {
          sourceFormat,
          payload: { arcgisImportSession: { importSessionId, fileName, rowCount: 1 } },
          files: [{ fileName, blobContainer: 'issue-641-container', blobName: `uploads/${fileName}`, expectedRows: 1 }],
          userID
        });
        await catalogPool.query('UPDATE catalog.background_jobs SET CreatedAt = DATE_SUB(NOW(), INTERVAL ? SECOND) WHERE JobID = ?', [jobAge, jobID]);
        const load = await seedJobSession(jobID, 'arcgis-job-load', attemptAge, {
          userID,
          state: failed ? UploadSessionState.FAILED : UploadSessionState.ABANDONED
        });
        await seedArcgisImport(importSessionId, ownsSummary ? load : sessionID);
        await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, importSessionId), 4500);
        await connection.query('DELETE FROM arcgis_import_sessions WHERE import_session_id = ?', [importSessionId]);
        const incomplete = { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true };
        expect(await ask()).toEqual(incomplete);
        await seedRevisions();
        expect(await ask(), 'a job reference must be attributable before it can suppress browser danger').toEqual(
          ownsSummary ? { status: INTERRUPTED_UPLOAD_STATUS.none } : incomplete
        );
      });

      it.each(['none', 'marked', 'no-load'])('settles at the completed job’s replacement event with retry: %s', async retry => {
        await seedIncompleteReplacement('older-incomplete', 9000);
        const jobID = await seedJob('completed', null);
        const load = await seedJobSession(jobID, 'load', 7200, {
          ...completedReplacement,
          state: retry === 'none' ? UploadSessionState.COMPLETED : UploadSessionState.FAILED
        });
        await recordReplacementEvent(jobID, load);
        expect(await ask(), 'the job repaired the interruption before its load').toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });

        if (retry !== 'none') {
          await seedJobSession(jobID, 'retry', 1800, { ...completedReplacement, replacementMarker: retry === 'marked' });
          const untouched = await seed({ label: 'browser-untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 5400 });
          expect(await ask(), 'only a retry that loaded data settles the intervening untouched warning').toEqual(
            retry === 'marked'
              ? { status: INTERRUPTED_UPLOAD_STATUS.none }
              : { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: untouched, censusMayBeIncomplete: false }
          );
        }

        const sessionID = await seedIncompleteReplacement('independent-incomplete', 3600);
        expect(await ask(), 'the job never replaced after the independent interruption').toEqual({
          status: INTERRUPTED_UPLOAD_STATUS.interrupted,
          sessionID,
          censusMayBeIncomplete: true
        });
      });

      it.each([SourceFormat.csv, SourceFormat.arcgis_xlsx])('credits eventless %s recovery to the earlier load', async sourceFormat => {
        const arcgis = sourceFormat === SourceFormat.arcgis_xlsx;
        const importSessionId = 'legacy-job-import';
        const fileName = 'arcgis.xlsx';
        const jobID = await seedJob(
          'waiting_retry',
          null,
          arcgis
            ? {
                sourceFormat,
                payload: { arcgisImportSession: { importSessionId, fileName, rowCount: 1 } },
                files: [{ fileName, blobContainer: 'issue-641-container', blobName: 'uploads/arcgis.xlsx', expectedRows: 1 }]
              }
            : {}
        );
        const older = await seedIncompleteReplacement('older-incomplete', 9000);
        const mode = arcgis ? undefined : UploadMode.CLEAN_REUPLOAD;
        const load = await seedJobSession(jobID, 'legacy-load', 7200, { state: UploadSessionState.FAILED, mode, replacementMarker: !arcgis });
        if (arcgis) await seedArcgisImport(importSessionId, load, { completed: true, replacementMarker: true });
        expect(await ask(), 'a waiting job cannot recover the older interruption').toEqual({
          status: INTERRUPTED_UPLOAD_STATUS.interrupted,
          sessionID: older,
          censusMayBeIncomplete: true
        });

        await seedJobSession(jobID, 'retry', 1800, { state: UploadSessionState.COMPLETED, mode });
        await catalogPool.query('UPDATE catalog.background_jobs SET Status = ? WHERE JobID = ?', ['completed', jobID]);
        expect(await ask(), 'successful recovery settles the interruption before the load').toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
        if (arcgis) {
          const metadata = { fileName, uploadSessionID: load, formType: FormType.measurements, sourceFormat, uploadMode: UploadMode.CLEAN_REUPLOAD };
          await connection.query(
            `INSERT INTO unifiedchangelog (TableName, RecordID, Operation, NewRowState, ChangeTimestamp, ChangedBy, PlotID, CensusID)
             VALUES ('file_upload', ?, 'INSERT', ?, NOW(), ?, ?, ?)`,
            [buildFileUploadChangelogRecordID(fileName, load), JSON.stringify(metadata), TEST_USER, plotID, censusID]
          );
          await connection.query('DELETE FROM arcgis_import_sessions WHERE import_session_id = ?', [importSessionId]);
          expect(await ask(), 'the earlier load still proves recovery after import cleanup').toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
        }
        const newer = await seedIncompleteReplacement('independent-incomplete', 3600);
        expect(await ask(), 'the retry cannot recover an independent replacement after its load').toEqual({
          status: INTERRUPTED_UPLOAD_STATUS.interrupted,
          sessionID: newer,
          censusMayBeIncomplete: true
        });
      });

      it('lets the newest of two replacement events of a completed job settle an interruption between them', async () => {
        const jobID = await seedJob('completed', null);
        const firstLoad = await seedJobSession(jobID, 'first-load', 7200, { mode: UploadMode.CLEAN_REUPLOAD, replacementMarker: true });
        await recordReplacementEvent(jobID, firstLoad);
        await seedIncompleteReplacement('independent-incomplete', 5400);
        const secondLoad = await seedJobSession(jobID, 'second-load', 3600, completedReplacement);
        await recordReplacementEvent(jobID, secondLoad);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      });

      it('does not move an expired replacement event to a successful retry with an inherited marker', async () => {
        const jobID = await seedJob('completed', null);
        const load = await seedJobSession(jobID, 'expired-load', THIRTY_ONE_DAYS_SECONDS, { mode: UploadMode.CLEAN_REUPLOAD, replacementMarker: true });
        await recordReplacementEvent(jobID, load);
        const sessionID = await seedIncompleteReplacement('independent-incomplete', 5400);
        await seedJobSession(jobID, 'retry', 3600, completedReplacement);
        expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
      });

      it('lets a lookup failure through instead of answering none', async () => {
        await stoppedJob('failed');
        const executeQuery = connectionManager.executeQuery.bind(connectionManager);
        const lookup = vi.spyOn(connectionManager, 'executeQuery').mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes('catalog.background_jobs')) throw new Error('catalog unavailable');
          return executeQuery(sql, params);
        });
        try {
          await expect(findInterruptedUpload(connectionManager, schema, plotID, censusID)).rejects.toThrow('catalog unavailable');
        } finally {
          lookup.mockRestore();
        }
      });
    });
  });

  it('skips a session an ArcGIS takeover marked failed and reports its successor', async () => {
    await seed({ label: 'taken-over', state: UploadSessionState.FAILED, createdSecondsAgo: 7200 });
    const successorID = await seed({ label: 'successor', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: successorID, censusMayBeIncomplete: false });
  });

  it('answers none when the only session failed', async () => {
    await seed({ label: 'failed-only', state: UploadSessionState.FAILED, createdSecondsAgo: 3600 });
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  });

  describe('whether the census may be incomplete', () => {
    it('is true when the interrupted session finished its replacement marker', async () => {
      const sessionID = await seed({ label: 'marker', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, replacementMarker: true });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
    });

    it('stays true when a second try was interrupted before replacing anything, because it does not repair what the first broke', async () => {
      await seed({ label: 'first-try', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200, replacementMarker: true });
      const secondTryID = await seed({ label: 'second-try', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: secondTryID, censusMayBeIncomplete: true });
    });

    it('is true when deletes started but the marker, which is only set at the end of the deletes, is unset', async () => {
      const sessionID = await seed({ label: 'mid-delete', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, sessionID));
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
    });

    it.each(['marker', 'summary'])('keeps an interrupted browser replacement with a %s across revisions until recovery', async evidence => {
      const sessionID = await seed({
        label: 'incomplete',
        state: UploadSessionState.ABANDONED,
        createdSecondsAgo: 7200,
        replacementMarker: evidence === 'marker'
      });
      if (evidence === 'summary') {
        await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, sessionID), 5400);
      }
      await seedRevisions();
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
      await seed({ label: 'recovery', state: UploadSessionState.COMPLETED, createdSecondsAgo: 1800, replacementMarker: true });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('reports a newer untouched interruption with the danger left by a replacement before revisions', async () => {
      await seedIncompleteReplacement('incomplete', 7200);
      await seedRevisions();
      const sessionID = await seed({ label: 'untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 1800 });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
    });

    it('keeps the earlier danger when a fresh session predates completed revisions', async () => {
      const sessionID = await seedIncompleteReplacement('incomplete', 7200);
      await seed({ label: 'other-tab', state: UploadSessionState.PROCESSING, createdSecondsAgo: 5400, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      await seedRevisions();
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
    });

    it('ignores a replacement recorded before the interrupted upload began', async () => {
      const sessionID = await seed({ label: 'untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, 'upload_earlier'));
      await connection.query(`UPDATE unifiedchangelog SET ChangeTimestamp = DATE_SUB(NOW(), INTERVAL 2 HOUR) WHERE TableName = 'census_replacement'`);
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });

    it("ignores a replacement the session made on a different census's changelog", async () => {
      const sessionID = await seed({ label: 'untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      const recordID = buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, sessionID);
      await connection.query(
        `INSERT INTO unifiedchangelog (TableName, RecordID, Operation, OldRowState, NewRowState, ChangeTimestamp, ChangedBy, PlotID, CensusID)
         VALUES ('census_replacement', ?, 'DELETE', CONVERT('{}' USING utf8mb4), NULL, NOW(), ?, ?, ?)`,
        [recordID, TEST_USER, plotID, censusID + OTHER_CENSUS_OFFSET]
      );
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });

    it('keeps an interrupted ArcGIS import with a linked replacement marker across revisions', async () => {
      const sessionID = await seed({ label: 'arcgis-marker', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
      await seedArcgisImport('import-marker', sessionID, { replacementMarker: true });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
      await seedRevisions();
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
    });

    it('is true for an interrupted ArcGIS import whose replacement summary row, keyed by the import session, exists without a marker', async () => {
      const sessionID = await seed({ label: 'arcgis-summary', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await seedArcgisImport('import-summary', sessionID);
      await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, 'import-summary'));
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
    });

    it.each([
      { evidence: 'unrecovered', incomplete: true },
      { evidence: 'recovered before takeover', recovered: true },
      { evidence: 'expired', expired: true },
      { evidence: 'unrelated import', unrelated: true }
    ])('checks $evidence deletion evidence after an abandoned ArcGIS takeover', async ({ incomplete = false, recovered, expired, unrelated }) => {
      const summaryAge = expired ? THIRTY_ONE_DAYS_SECONDS : ONE_DAY_SECONDS + 9000;
      const predecessor = await seed({ label: 'taken-over', state: UploadSessionState.UPLOADING, createdSecondsAgo: summaryAge + 1800 });
      const importSessionId = crypto.randomUUID();
      await seedArcgisImport(importSessionId, predecessor);
      await connection.query("UPDATE arcgis_import_sessions SET state = 'preflight', committed_upload_session_id = NULL WHERE import_session_id = ?", [
        importSessionId
      ]);
      await connection.query('INSERT INTO arcgis_import_rows (import_session_id, row_index, row_json) VALUES (?, 0, JSON_OBJECT())', [importSessionId]);
      const claim = {
        schema,
        plotID,
        censusID,
        importSessionId,
        userId: TEST_USER,
        fileName: 'arcgis.xlsx',
        requestBatchID: null,
        uploadMode: UploadMode.CLEAN_REUPLOAD
      };
      async function claimAndAbandon(uploadSessionID: string): Promise<void> {
        await connectionManager.withTransaction(tx =>
          claimArcgisImportCommitAttempt(connectionManager, { ...claim, uploadSessionID, attemptID: crypto.randomUUID() }, tx.id)
        );
        await connection.query('UPDATE upload_sessions SET state = ? WHERE session_id = ?', [UploadSessionState.ABANDONED, uploadSessionID]);
      }
      await claimAndAbandon(predecessor);
      const recordID = buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, unrelated ? crypto.randomUUID() : importSessionId);
      await recordCensusReplacementSummary(recordID, summaryAge);
      if (recovered) {
        await seed({ label: 'recovery', state: UploadSessionState.COMPLETED, createdSecondsAgo: ONE_DAY_SECONDS + 8100, replacementMarker: true });
      }
      const sessionID = await seed({ label: 'successor', state: UploadSessionState.UPLOADING, createdSecondsAgo: ONE_DAY_SECONDS + 7200 });
      await claimAndAbandon(sessionID);
      const interruption = { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: incomplete };
      expect(await ask(), 'takeover carries only retained, unrecovered deletes').toEqual(interruption);
      const revisionsID = await seedRevisions();
      const afterRevisions = incomplete ? interruption : { status: INTERRUPTED_UPLOAD_STATUS.none };
      expect(await ask(), 'revisions settle only the ordinary interruption').toEqual(afterRevisions);
      await connection.query('UPDATE arcgis_import_sessions SET updated_at = DATE_SUB(NOW(), INTERVAL 26 HOUR) WHERE import_session_id = ?', [importSessionId]);
      expect(await cleanupStaleArcgisImportSessions(schema), 'the janitor removes the claimed import').toBe(1);
      expect(await ask(), 'the same answer through revisions survives import cleanup').toEqual(afterRevisions);
      if (incomplete) {
        // Simulate a legacy waiting job and its attempt alongside the real takeover.
        const [{ insertId: jobID }] = await catalogPool.query<ResultSetHeader>(
          `INSERT INTO catalog.background_jobs (JobType, Status, SchemaName, PlotID, CensusID, SourceFormat, CreatedBy, Payload, CreatedAt)
           VALUES ('upload_validation', 'waiting_retry', ?, ?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? SECOND))`,
          [schema, plotID, censusID, SourceFormat.arcgis_xlsx, TEST_USER, JSON.stringify({ arcgisImportSession: { importSessionId } }), summaryAge + 900]
        );
        const fileID = `${BACKGROUND_JOB_FILE_ID_PREFIX}${jobID}`;
        try {
          const attemptID = await seed({
            label: 'simulated-waiting-attempt',
            state: UploadSessionState.ABANDONED,
            createdSecondsAgo: summaryAge - 900,
            keyFormat: 'none',
            fileID
          });
          expect(await ask(), 'a same-import attempt after the summary leaves the takeover warning intact').toEqual(interruption);
          await connection.query('UPDATE upload_sessions SET created_at = DATE_SUB(NOW(), INTERVAL ? SECOND) WHERE session_id = ?', [
            summaryAge + 450,
            attemptID
          ]);
          expect(await ask(), 'a same-import attempt predating the summary excludes it from takeover evidence').toEqual({
            status: INTERRUPTED_UPLOAD_STATUS.none
          });
        } finally {
          await connection.query('DELETE FROM upload_sessions WHERE file_id = ?', [fileID]);
          await catalogPool.query('DELETE FROM catalog.background_jobs WHERE JobID = ? AND SchemaName = ?', [jobID, schema]);
        }
      }
      await connection.query('DELETE FROM upload_sessions WHERE session_id = ?', [revisionsID]);
      expect(await ask(), 'the warning has the same severity after cleanup').toEqual(interruption);
      if (incomplete) {
        await connection.query('UPDATE unifiedchangelog SET ChangedBy = ? WHERE RecordID = ?', ['other-owner@forestgeo.test', recordID]);
        expect(await ask(), 'an exact summary owned by another user cannot corroborate the takeover').toEqual({
          ...interruption,
          censusMayBeIncomplete: false
        });
        await connection.query('UPDATE unifiedchangelog SET ChangedBy = ? WHERE RecordID = ?', [TEST_USER, recordID]);
        await seed({ label: 'later-recovery', state: UploadSessionState.COMPLETED, createdSecondsAgo: 1800, replacementMarker: true });
        expect(await ask(), 'a later replacement clears the takeover warning after cleanup').toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
      }
    });

    it.each([
      { owner: 'the interrupted upload', sameUpload: true },
      { owner: 'a different upload', sameUpload: false }
    ])('checks an ArcGIS summary linked to $owner across revisions', async ({ sameUpload }) => {
      const sessionID = await seed({ label: 'arcgis-linked-summary', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
      const importSessionID = 'import-linked-summary';
      await seedArcgisImport(importSessionID, sameUpload ? sessionID : 'upload_unrelated_session');
      await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, importSessionID), 5400);
      await seedRevisions();
      expect(await ask()).toEqual(
        sameUpload ? { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true } : { status: INTERRUPTED_UPLOAD_STATUS.none }
      );
    });

    it.each([
      { timing: 'before revisions', summaryAge: 5400, incomplete: true },
      { timing: 'after revisions', summaryAge: 1800, incomplete: false }
    ])('checks an expired ArcGIS import summary recorded $timing', async ({ summaryAge, incomplete }) => {
      const sessionID = await seed({ label: 'arcgis-expired', state: UploadSessionState.ABANDONED, createdSecondsAgo: 7200 });
      await seedArcgisImport('import-expired', sessionID, { replacementMarker: true });
      await recordCensusReplacementSummary(buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, 'import-expired'), summaryAge);
      await connection.query(`DELETE FROM arcgis_import_sessions WHERE import_session_id = 'import-expired'`);
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true });
      await seedRevisions();
      expect(await ask()).toEqual(
        incomplete ? { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true } : { status: INTERRUPTED_UPLOAD_STATUS.none }
      );
    });

    it.each([
      { evidence: 'linked marker', mode: UploadMode.CLEAN_REUPLOAD, linked: true },
      { evidence: 'clean metadata after cleanup', mode: UploadMode.CLEAN_REUPLOAD, linked: false },
      { evidence: 'revisions metadata after cleanup', mode: UploadMode.REVISIONS, linked: false },
      { evidence: 'clean metadata from another upload after cleanup', mode: UploadMode.CLEAN_REUPLOAD, linked: false, unrelated: true },
      { evidence: 'interrupted clean metadata', mode: UploadMode.CLEAN_REUPLOAD, linked: false, interrupted: true },
      { evidence: 'interrupted revisions metadata', mode: UploadMode.REVISIONS, linked: false, interrupted: true },
      { evidence: 'interrupted clean metadata from another upload', mode: UploadMode.CLEAN_REUPLOAD, linked: false, interrupted: true, unrelated: true }
    ])('checks ArcGIS replacement evidence with $evidence', async ({ mode, linked, unrelated, interrupted }) => {
      const sessionID = interrupted ? undefined : await seedIncompleteReplacement('incomplete', 7200);
      const uploadSessionID = await seed({
        label: 'arcgis-upload',
        fileID: 'arcgis.xlsx',
        state: interrupted ? UploadSessionState.ABANDONED : UploadSessionState.COMPLETED,
        createdSecondsAgo: interrupted ? ONE_DAY_SECONDS + 7200 : 3600
      });
      const hasCleanMetadata = mode === UploadMode.CLEAN_REUPLOAD && !unrelated;
      const notice = { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: uploadSessionID, censusMayBeIncomplete: hasCleanMetadata };
      const importSessionID = 'import-completed';
      await seedArcgisImport(importSessionID, uploadSessionID, { completed: true, replacementMarker: mode === UploadMode.CLEAN_REUPLOAD });
      if (!linked) {
        const fileName = 'arcgis.xlsx';
        const metadataSessionID = unrelated ? 'upload_mj3k2_unrelated' : uploadSessionID;
        const metadata = {
          fileName,
          uploadSessionID: metadataSessionID,
          formType: FormType.measurements,
          sourceFormat: SourceFormat.arcgis_xlsx,
          uploadMode: mode
        };
        await connection.query(
          `INSERT INTO unifiedchangelog (TableName, RecordID, Operation, NewRowState, ChangeTimestamp, ChangedBy, PlotID, CensusID)
           VALUES ('file_upload', ?, 'INSERT', ?, DATE_SUB(NOW(), INTERVAL ? SECOND), ?, ?, ?)`,
          [
            buildFileUploadChangelogRecordID(fileName, metadataSessionID),
            JSON.stringify(metadata),
            interrupted ? ONE_DAY_SECONDS + 6300 : 0,
            TEST_USER,
            plotID,
            censusID
          ]
        );
        if (interrupted && hasCleanMetadata) {
          expect(await ask(), 'the linked marker proves danger with no deletion summary').toEqual(notice);
        }
        await connection.query('DELETE FROM arcgis_import_sessions WHERE import_session_id = ?', [importSessionID]);
      }
      if (interrupted) {
        expect.soft(await ask(), 'only matching clean metadata proves danger after import cleanup').toEqual(notice);
        await seedRevisions();
        expect
          .soft(await ask(), 'revisions leave danger from matching clean metadata intact')
          .toEqual(hasCleanMetadata ? notice : { status: INTERRUPTED_UPLOAD_STATUS.none });
        if (hasCleanMetadata) {
          await seed({ label: 'recovery', state: UploadSessionState.COMPLETED, createdSecondsAgo: 1800, replacementMarker: true });
          expect(await ask(), 'a successful replacement clears the incomplete notice').toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
        }
        return;
      }
      expect(await ask()).toEqual(
        hasCleanMetadata
          ? { status: INTERRUPTED_UPLOAD_STATUS.none }
          : { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: true }
      );
    });

    it('is false for an interrupted ArcGIS import that never started deleting', async () => {
      const sessionID = await seed({ label: 'arcgis-untouched', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await seedArcgisImport('import-untouched', sessionID);
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });

    it('ignores an ArcGIS import committed by a different upload session', async () => {
      const sessionID = await seed({ label: 'plain-interrupted', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await seedArcgisImport('import-elsewhere', 'upload_unrelated_session', { replacementMarker: true });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });

    it('ignores replacement evidence of sessions older than the last completed upload', async () => {
      await seed({ label: 'broken-long-ago', state: UploadSessionState.ABANDONED, createdSecondsAgo: 9000, replacementMarker: true });
      await seed({ label: 'finished', state: UploadSessionState.COMPLETED, createdSecondsAgo: 7200, replacementMarker: true });
      const sessionID = await seed({ label: 'later-interrupted', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });
  });

  describe('the 30 day window', () => {
    it('ignores an abandoned session created more than 30 days ago, which purgeOldSessions can leave behind after a later upload completed', async () => {
      await seed({ label: 'ancient', state: UploadSessionState.ABANDONED, createdSecondsAgo: THIRTY_ONE_DAYS_SECONDS });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('still reports an abandoned session created 29 days ago', async () => {
      const sessionID = await seed({ label: 'recent-enough', state: UploadSessionState.ABANDONED, createdSecondsAgo: TWENTY_NINE_DAYS_SECONDS });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID, censusMayBeIncomplete: false });
    });
  });

  describe('scope', () => {
    it('does not report sessions of another census of the same plot', async () => {
      await seed({ label: 'other-census', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, censusID: censusID + OTHER_CENSUS_OFFSET });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('does not report sessions of another plot with the same census id', async () => {
      await seed({ label: 'other-plot', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600, plotID: plotID + OTHER_PLOT_OFFSET });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('answers for the asked scope when several scopes have sessions', async () => {
      const mine = await seed({ label: 'mine', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await seed({ label: 'theirs', state: UploadSessionState.ABANDONED, createdSecondsAgo: 1800, censusID: censusID + OTHER_CENSUS_OFFSET });
      expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: mine, censusMayBeIncomplete: false });
    });
  });

  it('orders sessions created in the same second by their session id, which starts with a millisecond timestamp', async () => {
    const earlierID = `upload_${(Date.now() - 5000).toString(36)}_tie-early`;
    const laterID = `upload_${(Date.now() - 1000).toString(36)}_tie-late`;
    await connection.query(
      `INSERT INTO upload_sessions (session_id, schema_name, plot_id, census_id, user_id, state, file_id, idempotency_key, created_at, last_heartbeat)
       VALUES (?, ?, ?, ?, ?, 'completed', 'a.csv', ?, DATE_SUB(NOW(), INTERVAL 3600 SECOND), DATE_SUB(NOW(), INTERVAL 3600 SECOND)),
              (?, ?, ?, ?, ?, 'abandoned', 'b.csv', ?, DATE_SUB(NOW(), INTERVAL 3600 SECOND), DATE_SUB(NOW(), INTERVAL 3600 SECOND))`,
      [
        earlierID,
        schema,
        plotID,
        censusID,
        TEST_USER,
        idempotencyKeyFor('tie-early', 'measurements'),
        laterID,
        schema,
        plotID,
        censusID,
        TEST_USER,
        idempotencyKeyFor('tie-late', 'measurements')
      ]
    );
    expect(await ask()).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: laterID, censusMayBeIncomplete: false });
  });

  it('reads only: it changes no upload session row', async () => {
    await seed({ label: 'read-only-stale', state: UploadSessionState.UPLOADING, createdSecondsAgo: 3600, heartbeatSecondsAgo: STALE_HEARTBEAT_SECONDS });
    await seed({ label: 'read-only-abandoned', state: UploadSessionState.ABANDONED, createdSecondsAgo: 1800 });
    const [before] = await connection.query<RowDataPacket[]>(`SELECT session_id, state, updated_at, last_heartbeat FROM upload_sessions ORDER BY session_id`);
    await findInterruptedUpload(connectionManager, schema, plotID, censusID);
    const [after] = await connection.query<RowDataPacket[]>(`SELECT session_id, state, updated_at, last_heartbeat FROM upload_sessions ORDER BY session_id`);
    expect(after).toEqual(before);
  });

  describe('tables created on demand', () => {
    it('answers none when upload_sessions does not exist yet', async () => {
      await connection.query('DROP TABLE upload_sessions');
      expect(await findInterruptedUpload(connectionManager, schema, plotID, censusID)).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
    });

    it('still reports an interrupted upload when arcgis_import_sessions does not exist yet', async () => {
      const sessionID = await seed({ label: 'no-arcgis-table', state: UploadSessionState.ABANDONED, createdSecondsAgo: 3600 });
      await connection.query(`RENAME TABLE arcgis_import_sessions TO ${ARCGIS_SESSIONS_HIDDEN_TABLE}`);
      try {
        expect(await findInterruptedUpload(connectionManager, schema, plotID, censusID)).toEqual({
          status: INTERRUPTED_UPLOAD_STATUS.interrupted,
          sessionID,
          censusMayBeIncomplete: false
        });
      } finally {
        await connection.query(`RENAME TABLE ${ARCGIS_SESSIONS_HIDDEN_TABLE} TO arcgis_import_sessions`);
      }
    });
  });
});
