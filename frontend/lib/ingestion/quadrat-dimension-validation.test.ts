import { describe, expect, it } from 'vitest';
import { fractionalQuadratDimensionError, type QuadratDimensionLabels } from './quadrat-dimension-validation';

describe('fractionalQuadratDimensionError', () => {
  it.each([
    { label: 'a decimal string', dimensions: { dimx: '2.5', dimy: '20' }, field: 'dimx', value: '2.5' },
    { label: 'a decimal number', dimensions: { dimx: 20, dimy: 7.25 }, field: 'dimy', value: '7.25' },
    { label: 'a value one millionth over a whole number', dimensions: { dimx: '20.000001', dimy: '20' }, field: 'dimx', value: '20.000001' },
    { label: 'a padded decimal string', dimensions: { dimx: '20', dimy: ' 0.5 ' }, field: 'dimy', value: '0.5' }
  ])('refuses $label, naming the quadrat and the field', ({ dimensions, field, value }) => {
    const message = fractionalQuadratDimensionError('Q0042', dimensions);

    expect(message, `dimensions ${JSON.stringify(dimensions)} must be refused`).not.toBeNull();
    expect(message).toContain('"Q0042"');
    expect(message).toContain(field);
    expect(message).toContain(value);
  });

  it('names both fields when both are fractional', () => {
    const message = fractionalQuadratDimensionError('Q0042', { dimx: '2.5', dimy: '3.5' });

    expect(message).toContain('dimx=2.5');
    expect(message).toContain('dimy=3.5');
  });

  it.each(['20', '20.0', '20.000000', ' 20 ', 20, '1e1', 0])('accepts the whole number %j', whole => {
    expect(fractionalQuadratDimensionError('Q0042', { dimx: whole, dimy: whole })).toBeNull();
  });

  it.each([undefined, null, '', '   ', 'twenty'])('leaves %j to the missing and non-numeric checks', unusable => {
    expect(fractionalQuadratDimensionError('Q0042', { dimx: unusable, dimy: '20' })).toBeNull();
  });
});

describe('fractionalQuadratDimensionError with the grid labels', () => {
  const GRID_LABELS: QuadratDimensionLabels = { dimx: 'Dimension X', dimy: 'Dimension Y' };

  it('names the grid labels instead of the upload headers', () => {
    const message = fractionalQuadratDimensionError('Q0042', { dimx: 20, dimy: 7.25 }, GRID_LABELS);

    console.log(`[fractionalQuadratDimensionError] ${message}`);
    expect(message).toContain('Dimension Y=7.25');
    expect(message).toContain('enter Dimension X and Dimension Y as whole numbers');
    expect(message).not.toMatch(/\bdim[xy]\b/);
  });

  it('still accepts a whole number written with a decimal point', () => {
    expect(fractionalQuadratDimensionError('Q0042', { dimx: '20.0', dimy: 20 }, GRID_LABELS)).toBeNull();
  });
});
