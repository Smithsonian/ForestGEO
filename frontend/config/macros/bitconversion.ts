/**
 * Utility functions for converting between bit fields and booleans.
 *
 * These functions are extracted to avoid circular dependencies and
 * to prevent importing heavy dependencies in middleware/edge runtime.
 */

import { Buffer } from 'buffer';

const SERIALISED_BUFFER_TYPE = 'Buffer';

type SerialisedBuffer = { type: typeof SERIALISED_BUFFER_TYPE; data: number[] };

function isSerialisedBuffer(value: unknown): value is SerialisedBuffer {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as SerialisedBuffer).type === SERIALISED_BUFFER_TYPE &&
    Array.isArray((value as SerialisedBuffer).data)
  );
}

export function bitToBoolean(bitField: any): boolean {
  if (isSerialisedBuffer(bitField)) {
    return bitField.data[0] !== 0;
  } else if (Buffer.isBuffer(bitField)) {
    // Ensure non-zero bytes are considered `true`
    return bitField[0] !== 0;
  } else if (bitField instanceof Uint8Array) {
    return bitField[0] !== 0;
  } else {
    return Boolean(bitField);
  }
}

export const booleanToBit = (value: boolean | undefined): number => (value ? 1 : 0);
