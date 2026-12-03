import { describe, expect, it } from 'vitest';
import { parseCreateRunBody, parseRunPatchBody } from './run-request';

const SCHEMA = 'forestgeo_testing';
const ONE_ABOVE_MYSQL_SIGNED_INT_MAX = 2_147_483_648;
const CURRENT_STEP_COLUMN_CHARACTER_LIMIT = 100;
const LONGEST_ALLOWED_STEP = 'x'.repeat(CURRENT_STEP_COLUMN_CHARACTER_LIMIT);

describe('validation run request shapes', () => {
  describe('POST', () => {
    it.each([
      [
        'the body base JavaScript sends',
        { schema: SCHEMA, plotID: 1, censusID: 2, totalSteps: 12 },
        { schema: SCHEMA, plotID: 1, censusID: 2, totalSteps: 12, declaresHeartbeat: false }
      ],
      [
        'a body that declares heartbeats',
        { schema: SCHEMA, plotID: 1, censusID: 2, totalSteps: 12, heartbeat: true },
        { schema: SCHEMA, plotID: 1, censusID: 2, totalSteps: 12, declaresHeartbeat: true }
      ],
      [
        'a body without totalSteps',
        { schema: SCHEMA, plotID: 1, censusID: 2 },
        { schema: SCHEMA, plotID: 1, censusID: 2, totalSteps: 0, declaresHeartbeat: false }
      ]
    ])('accepts %s', (_label, body, expected) => {
      expect(parseCreateRunBody(body)).toEqual({ ok: true, data: expected });
    });

    it.each([
      ['heartbeat: false', { schema: SCHEMA, plotID: 1, censusID: 2, heartbeat: false }],
      ['heartbeat as a string', { schema: SCHEMA, plotID: 1, censusID: 2, heartbeat: 'true' }],
      ['an unknown key', { schema: SCHEMA, plotID: 1, censusID: 2, startedBy: 'x' }],
      ['a zero plotID', { schema: SCHEMA, plotID: 0, censusID: 2 }],
      ['a string censusID', { schema: SCHEMA, plotID: 1, censusID: '2' }],
      ['a plotID above the signed INT maximum', { schema: SCHEMA, plotID: ONE_ABOVE_MYSQL_SIGNED_INT_MAX, censusID: 2 }],
      ['a negative totalSteps', { schema: SCHEMA, plotID: 1, censusID: 2, totalSteps: -1 }],
      ['a schema that is not an identifier', { schema: 'foo;DROP', plotID: 1, censusID: 2 }],
      ['null', null]
    ])('refuses %s', (_label, body) => {
      expect(parseCreateRunBody(body)).toEqual({ ok: false });
    });
  });

  describe('PATCH', () => {
    it('reads a heartbeat', () => {
      expect(parseRunPatchBody({ schema: SCHEMA, runID: 7, heartbeat: true })).toEqual({
        ok: true,
        data: { kind: 'heartbeat', schema: SCHEMA, runID: 7 }
      });
    });

    it.each([
      ['a step gate', { currentStep: LONGEST_ALLOWED_STEP }],
      ['progress', { completedSteps: 3, failedSteps: 1, errorMessages: ['Failed: X'] }],
      ['a terminal write', { status: 'completed', completedSteps: 12, failedSteps: 0 }],
      ['a cancel', { status: 'cancelled' }]
    ])('reads %s as an update', (_label, update) => {
      expect(parseRunPatchBody({ schema: SCHEMA, runID: 7, ...update })).toEqual({
        ok: true,
        data: { kind: 'update', schema: SCHEMA, runID: 7, update }
      });
    });

    it.each([
      ['heartbeat beside a field', { schema: SCHEMA, runID: 7, heartbeat: true, completedSteps: 1 }],
      ['heartbeat: false', { schema: SCHEMA, runID: 7, heartbeat: false }],
      ['no field at all', { schema: SCHEMA, runID: 7 }],
      ['status running', { schema: SCHEMA, runID: 7, status: 'running' }],
      ['an unknown key', { schema: SCHEMA, runID: 7, completedSteps: 1, by: 'x' }],
      ['a zero runID', { schema: SCHEMA, runID: 0, completedSteps: 1 }],
      ['a runID above the signed INT maximum', { schema: SCHEMA, runID: ONE_ABOVE_MYSQL_SIGNED_INT_MAX, completedSteps: 1 }],
      ['completedSteps above the signed INT maximum', { schema: SCHEMA, runID: 7, completedSteps: ONE_ABOVE_MYSQL_SIGNED_INT_MAX }],
      ['a 101-character currentStep', { schema: SCHEMA, runID: 7, currentStep: `${LONGEST_ALLOWED_STEP}x` }],
      ['errorMessages that are not strings', { schema: SCHEMA, runID: 7, errorMessages: [1] }]
    ])('refuses %s', (_label, body) => {
      expect(parseRunPatchBody(body)).toEqual({ ok: false });
    });
  });
});
