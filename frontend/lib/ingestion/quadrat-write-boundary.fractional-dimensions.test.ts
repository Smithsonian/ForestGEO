import { describe, expect, it, vi } from 'vitest';
import type ConnectionManager from '@/lib/db/connectionmanager';
import { UploadMode } from '@/config/uploadmodes';
import { QuadratGeometryValidationError, writeQuadratUpload } from './quadrat-write-boundary';

vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 1;
const TRANSACTION_ID = 'tx-fractional';
const NO_OVERLAP_ACKNOWLEDGMENT = undefined;
const SOUTH_WEST_REFERENCE_CORNER = undefined;
const NO_UPLOAD_SESSION = null;

function connectionManagerThatMustNotBeQueried() {
  const executeQuery = vi.fn().mockRejectedValue(new Error('the database must not be reached for a row that is refused up front'));
  return { manager: { executeQuery } as unknown as ConnectionManager, executeQuery };
}

describe('writeQuadratUpload refuses fractional quadrat sizes before touching the database', () => {
  it.each([UploadMode.CLEAN_REUPLOAD, UploadMode.REVISIONS])('%s: names the quadrat and the field', async uploadMode => {
    const { manager, executeQuery } = connectionManagerThatMustNotBeQueried();
    const rows = [
      { quadrat: 'Q0001', startx: '0', starty: '0', dimx: '20', dimy: '20' },
      { quadrat: 'Q0002', startx: '20', starty: '0', dimx: '2.5', dimy: '20' }
    ];

    const outcome = await writeQuadratUpload(
      manager,
      SCHEMA,
      PLOT_ID,
      rows,
      uploadMode,
      NO_OVERLAP_ACKNOWLEDGMENT,
      SOUTH_WEST_REFERENCE_CORNER,
      NO_UPLOAD_SESSION,
      TRANSACTION_ID
    ).then(
      () => new Error('the upload was accepted'),
      (error: unknown) => error
    );

    expect(outcome, `outcome: ${String(outcome)}`).toBeInstanceOf(QuadratGeometryValidationError);
    expect((outcome as Error).message).toContain('"Q0002"');
    expect((outcome as Error).message).toContain('dimx');
    expect((outcome as Error).message).not.toContain('"Q0001"');
    expect(executeQuery).not.toHaveBeenCalled();
  });
});
