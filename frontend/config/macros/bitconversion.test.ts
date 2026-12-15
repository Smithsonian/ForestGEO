// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { bitToBoolean } from './bitconversion';

const BIT_OFF = Buffer.from([0]);
const BIT_ON = Buffer.from([1]);

describe('bitToBoolean', () => {
  it('reads a BIT(1) after JSON.stringify/JSON.parse, as /api/query returns it', () => {
    const afterJsonRoundTrip = (bit: Buffer) => JSON.parse(JSON.stringify(bit));

    console.log('[bitToBoolean] serialised', JSON.stringify({ off: afterJsonRoundTrip(BIT_OFF), on: afterJsonRoundTrip(BIT_ON) }));
    expect(bitToBoolean(afterJsonRoundTrip(BIT_OFF)), 'serialised BIT 0 after JSON round trip').toBe(false);
    expect(bitToBoolean(afterJsonRoundTrip(BIT_ON)), 'serialised BIT 1 after JSON round trip').toBe(true);
  });

  it('keeps reading a real Buffer, as the server-side mapper passes it', () => {
    expect(bitToBoolean(BIT_OFF), 'Buffer 0').toBe(false);
    expect(bitToBoolean(BIT_ON), 'Buffer 1').toBe(true);
  });

  it('keeps reading the 0, 1 and undefined that the timekeeping and zones callers pass', () => {
    expect(bitToBoolean(0), 'number 0').toBe(false);
    expect(bitToBoolean(1), 'number 1').toBe(true);
    expect(bitToBoolean(undefined), 'undefined').toBe(false);
  });
});
