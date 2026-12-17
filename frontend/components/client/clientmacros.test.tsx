import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GridColDef } from '@mui/x-data-grid';
import { selectableAutocomplete as renderChoice, selectableOptionKeyForField } from './clientmacros';

const focus = vi.fn();
function selectableAutocomplete(params: Parameters<typeof renderChoice>[0], column: GridColDef, options: Record<string, string[]>) {
  return renderChoice(params, column, { options: options[selectableOptionKeyForField(column.field)], focus, stale: false });
}

// #481 follow-up (Opus review finding A3): the autocomplete editor's onChange used to
// only commit truthy values, so clearing a cell (clear indicator, or emptying a
// freeSolo input) never reached MUI's editing state. The row silently kept its old
// value, producing an empty diff and a false "Row successfully updated!" toast. These
// tests pin the fixed commit semantics directly against the real @mui/joy Autocomplete,
// not a mock, since the bug lived in how its onChange reasons ('clear' / null) were
// filtered.
describe('selectableAutocomplete', () => {
  function buildParams(overrides: { id?: number; field?: string; value?: any } = {}) {
    const setEditCellValue = vi.fn();
    const params = {
      id: overrides.id ?? 1,
      field: overrides.field ?? 'spCode',
      value: overrides.value,
      api: { setEditCellValue }
    };
    return { params, setEditCellValue };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('2a regression', () => {
    it.each(['179', '1794'])('commits the typed tree tag %s when clicking away with a different suggestion highlighted', async typed => {
      const user = userEvent.setup();
      const { params, setEditCellValue } = buildParams({ field: 'tag', value: '' });
      render(
        <>
          {selectableAutocomplete(params, { field: 'tag' }, { treeTag: ['11794', '1794'] })}
          <button type="button">Leave editor</button>
        </>
      );
      const input = screen.getByRole('combobox');
      await user.type(input, typed);
      expect(input).toHaveValue(typed);
      expect(await screen.findByRole('option', { name: '11794' })).toBeVisible();
      expect(setEditCellValue).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'Leave editor' }));
      expect(setEditCellValue.mock.lastCall?.[0]?.value, `clicking away should keep tag ${typed}`).toBe(typed);
    });
  });

  describe('single-value freeSolo field (e.g. spCode)', () => {
    const column = { field: 'spCode' } as GridColDef;
    const selectableOpts = { speciesCode: ['DEMO26', 'OTHER'] };

    it('commits "" when the clear indicator is clicked', () => {
      const { params, setEditCellValue } = buildParams({ value: 'DEMO26' });
      render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      // The clear indicator button is rendered but `visibility: hidden` (via ownerState.focused)
      // until the field is focused - matching the real editing flow, where a cell is only
      // active once it has focus.
      fireEvent.focus(input);
      fireEvent.click(screen.getByRole('button', { name: 'Clear' }));

      expect(setEditCellValue).toHaveBeenCalledWith({ id: 1, field: 'spCode', value: '' });
    });

    it('commits "" (not the deleted partial text) when the input is emptied and blurred', () => {
      const { params, setEditCellValue } = buildParams({ value: 'DEMO26' });
      const { rerender } = render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      fireEvent.change(input, { target: { value: 'DEMO26X' } });
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);
      rerender(selectableAutocomplete({ ...params, value: '' }, column, selectableOpts));

      expect(setEditCellValue).not.toHaveBeenCalledWith({ id: 1, field: 'spCode', value: 'DEMO26X' });
      // The FINAL commit, not merely any commit in the sequence, must be '' - a later
      // call overwriting it (e.g. a resurrected suggestion) must fail this assertion.
      expect(setEditCellValue).toHaveBeenLastCalledWith({ id: 1, field: 'spCode', value: '' });
    });

    // #481 follow-up round 2 (Codex review): MUI's own blur handler auto-selects
    // whichever option `autoHighlight` left highlighted - even for an empty query -
    // whenever the popup happens to be open (e.g. because the cell was clicked into,
    // which opens it), regardless of whether the visible input reads empty. This only
    // reproduces once the popup is genuinely open before the clear - a plain
    // fireEvent.change without a preceding mousedown never opens it.
    it('commits "" - not a highlighted suggestion resurrected on blur - after the popup is opened and the input is cleared', () => {
      const { params, setEditCellValue } = buildParams({ value: 'TYPO26' });
      const singleOptionOpts = { speciesCode: ['DEMO26'] };
      const { rerender } = render(selectableAutocomplete(params, column, singleOptionOpts));
      const input = screen.getByRole('combobox');

      // A real mousedown-driven click opens the popup and lets autoHighlight point at
      // the sole option; a plain `fireEvent.change` alone never opens it.
      fireEvent.mouseDown(input);
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);
      rerender(selectableAutocomplete({ ...params, value: '' }, column, singleOptionOpts));

      expect(setEditCellValue).toHaveBeenLastCalledWith({ id: 1, field: 'spCode', value: '' });
      expect(setEditCellValue).not.toHaveBeenLastCalledWith({ id: 1, field: 'spCode', value: 'DEMO26' });
    });

    // Codex review diagnostic: a real DataGrid feeds the just-committed value straight
    // back in as `params.value` on the same render pass, not via a manually-triggered
    // `rerender` in a later test tick. This harness models that controlled round-trip
    // so the assertion can check the visible input text, not only the committed
    // payload - the two diverged under the pre-fix implementation (payload '', display
    // still showing the resurrected option).
    it('clears both the committed value and the visible input after the popup is opened, cleared, and blurred', () => {
      const commit = vi.fn();

      function Harness() {
        const [value, setValue] = React.useState('DEMO26');
        const params = {
          id: 1,
          field: 'spCode',
          value,
          api: {
            setEditCellValue: (p: any) => {
              commit(p);
              setValue(p.value);
            }
          }
        };
        return selectableAutocomplete(params, column, selectableOpts);
      }

      render(<Harness />);
      const input = screen.getByRole('combobox');

      fireEvent.mouseDown(input);
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);

      expect(commit).toHaveBeenLastCalledWith({ id: 1, field: 'spCode', value: '' });
      expect(input).toHaveValue('');
    });

    it('retains an explicitly selected option after a prior clear (resets the stale clear marker)', () => {
      const commit = vi.fn();

      function Harness() {
        const [value, setValue] = React.useState('DEMO26');
        const params = {
          id: 1,
          field: 'spCode',
          value,
          api: {
            setEditCellValue: (p: any) => {
              commit(p);
              setValue(p.value);
            }
          }
        };
        return selectableAutocomplete(params, column, selectableOpts);
      }

      render(<Harness />);
      const input = screen.getByRole('combobox');

      fireEvent.mouseDown(input);
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.click(screen.getByRole('option', { name: 'OTHER' }));
      fireEvent.blur(input);

      expect(commit).toHaveBeenLastCalledWith({ id: 1, field: 'spCode', value: 'OTHER' });
      expect(input).toHaveValue('OTHER');
    });

    it('commits the option value when an option is selected (regression)', () => {
      const { params, setEditCellValue } = buildParams({ value: 'DEMO26' });
      render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      fireEvent.change(input, { target: { value: 'OTHER' } });
      fireEvent.click(screen.getByRole('option', { name: 'OTHER' }));

      expect(setEditCellValue).toHaveBeenCalledWith({ id: 1, field: 'spCode', value: 'OTHER' });
    });

    it('commits a typed freeSolo value on blur (regression)', () => {
      const { params, setEditCellValue } = buildParams({ value: 'DEMO26' });
      render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      fireEvent.change(input, { target: { value: 'NEWVAL' } });
      fireEvent.blur(input);

      expect(setEditCellValue).toHaveBeenCalledWith({ id: 1, field: 'spCode', value: 'NEWVAL' });
    });

    it('never commits mid-typing partial text', () => {
      const { params, setEditCellValue } = buildParams({ value: 'DEMO26' });
      render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      fireEvent.change(input, { target: { value: 'NEW' } });

      expect(setEditCellValue).not.toHaveBeenCalled();
    });

    it('does not re-commit when the value prop resets after a prior commit (no feedback loop)', () => {
      const { params, setEditCellValue } = buildParams({ value: 'DEMO26' });
      const { rerender } = render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      fireEvent.change(input, { target: { value: 'OTHER' } });
      fireEvent.click(screen.getByRole('option', { name: 'OTHER' }));
      expect(setEditCellValue).toHaveBeenCalledTimes(1);

      // Simulate the grid feeding the just-committed value back in as `params.value`,
      // the way MUI re-renders the edit cell after `setEditCellValue`. Joy's Autocomplete
      // fires onInputChange (not onChange) with reason 'reset' when this happens - it must
      // not cause another setEditCellValue call.
      rerender(selectableAutocomplete({ ...params, value: 'OTHER' }, column, selectableOpts));

      expect(setEditCellValue).toHaveBeenCalledTimes(1);
    });
  });

  describe('multiple codes field', () => {
    const column = { field: 'codes' } as GridColDef;
    const selectableOpts = { codes: ['A', 'B', 'C'] };

    it.each([
      { typed: 'A', option: 'A', keys: '{Enter}' },
      { typed: 'B', option: 'BC', keys: '{ArrowDown}{Tab}' }
    ])('adds the $option chip with $keys after typing $typed', async ({ typed, option, keys }) => {
      const user = userEvent.setup();
      const commit = vi.fn();

      function Harness() {
        const [value, setValue] = React.useState('C');
        const params = {
          id: 1,
          field: 'codes',
          value,
          api: {
            setEditCellValue: ({ value: next }: { value: string }) => {
              commit(next);
              setValue(next);
            }
          }
        };
        return selectableAutocomplete(params, column, { codes: ['A', 'BC', 'C'] });
      }

      render(<Harness />);
      await user.type(screen.getByRole('combobox'), typed);
      expect(screen.getByRole('option', { name: option })).toBeVisible();
      expect(commit).not.toHaveBeenCalled();
      await user.keyboard(keys);

      expect(commit.mock.calls, 'the keyboard selection should add exactly one code without removing the original').toEqual([[`C;${option}`]]);
      expect(screen.getByText(option, { exact: true })).toBeVisible();
      expect(screen.getByText('C', { exact: true })).toBeVisible();
    });

    it('calls the code choices focus callback when the input receives focus with no options', async () => {
      const { params } = buildParams({ field: 'codes', value: 'C' });
      render(selectableAutocomplete(params, column, { codes: [] }));
      const input = screen.getByRole('combobox');

      await userEvent.click(input);

      expect(input).toHaveFocus();
      expect(focus).toHaveBeenCalledTimes(1);
    });

    it('commits the remaining ";"-joined string when a chip is removed, and "" when the last chip is removed', () => {
      const { params, setEditCellValue } = buildParams({ field: 'codes', value: 'A;B' });
      const { rerender } = render(selectableAutocomplete(params, column, selectableOpts));
      const input = screen.getByRole('combobox');

      // Backspace on an empty search input removes the last chip - this is the same
      // gesture MUI's own Autocomplete uses for tag deletion via the keyboard. The
      // `value` prop is controlled by the grid (params.value), so - just like the real
      // grid re-rendering the editor after `setEditCellValue` - the test must feed the
      // committed value back in before the next chip-removal gesture is exercised.
      fireEvent.keyDown(input, { key: 'Backspace' });
      expect(setEditCellValue).toHaveBeenLastCalledWith({ id: 1, field: 'codes', value: 'A' });

      rerender(selectableAutocomplete({ ...params, value: 'A' }, column, selectableOpts));
      fireEvent.keyDown(input, { key: 'Backspace' });
      expect(setEditCellValue).toHaveBeenLastCalledWith({ id: 1, field: 'codes', value: '' });
    });

    it.each([
      { exit: 'Tab', typed: 'B', value: 'A', options: ['A', 'BC'], substringMatch: 'BC', committed: null },
      { exit: 'click away', typed: 'B', value: 'A', options: ['A', 'BC'], substringMatch: 'BC', committed: null },
      { exit: 'Tab', typed: 'M', value: 'A', options: ['AM', 'M', 'A'], substringMatch: 'AM', committed: 'A;M' },
      { exit: 'click away', typed: 'M', value: 'A', options: ['AM', 'M', 'A'], substringMatch: 'AM', committed: 'A;M' },
      { exit: 'Tab', typed: 'M', value: 'A;M', options: ['AM', 'M', 'A'], substringMatch: 'AM', committed: null },
      { exit: 'click away', typed: 'M', value: 'A;M', options: ['AM', 'M', 'A'], substringMatch: 'AM', committed: null }
    ])('resolves code "$typed" on $exit with existing codes "$value"', async ({ exit, typed, value, options, substringMatch, committed }) => {
      const user = userEvent.setup();
      const { params, setEditCellValue } = buildParams({ field: 'codes', value });
      render(
        <>
          {selectableAutocomplete(params, column, { codes: options })}
          <button type="button">Leave editor</button>
        </>
      );
      const input = screen.getByRole('combobox');

      await user.type(input, typed);
      expect(screen.getByRole('option', { name: substringMatch })).toBeVisible();
      expect(setEditCellValue).not.toHaveBeenCalled();
      const leave = screen.getByRole('button', { name: 'Leave editor' });
      if (exit === 'Tab') await user.tab();
      else await user.click(leave);
      expect(leave).toHaveFocus();
      const expected = committed === null ? [] : [[{ id: 1, field: 'codes', value: committed }]];
      expect(setEditCellValue.mock.calls, 'only a complete new code should be committed, exactly once').toEqual(expected);
    });

    it('keeps the original code when Escape dismisses a complete code before Tab', async () => {
      const user = userEvent.setup();
      const { params, setEditCellValue } = buildParams({ field: 'codes', value: 'A' });
      render(
        <>
          {selectableAutocomplete(params, column, { codes: ['AM', 'M', 'A'] })}
          <button type="button">Leave editor</button>
        </>
      );

      await user.type(screen.getByRole('combobox'), 'M');
      expect(screen.getByRole('option', { name: 'M' })).toBeVisible();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

      await user.tab();
      expect(screen.getByRole('button', { name: 'Leave editor' })).toHaveFocus();
      expect(setEditCellValue, 'Tab should leave the dismissed code uncommitted').not.toHaveBeenCalled();
      expect(screen.getByText('A', { exact: true })).toBeVisible();
    });
  });
});
