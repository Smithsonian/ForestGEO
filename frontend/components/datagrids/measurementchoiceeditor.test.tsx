import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { FreeTextChoiceEditor } from './measurementchoiceeditor';

function setupEditor(value: string, options: string[]) {
  const commit = vi.fn();
  const editor = (text: string, choices: string[]) => (
    <>
      <FreeTextChoiceEditor value={text} options={choices} onFocus={() => undefined} onCommit={commit} />
      <button>Outside</button>
    </>
  );
  const { rerender } = render(editor(value, options));
  return { user: userEvent.setup(), commit, input: screen.getByRole('combobox'), update: (text: string, choices: string[]) => rerender(editor(text, choices)) };
}

it.each([
  ['179', ['1179', '1794'], 'Tab'],
  ['1794', ['11794'], 'click'],
  ['0179', ['179'], 'Tab'],
  ['0179', ['179'], 'Escape then Tab'],
  ['', ['179'], 'click']
] as const)('commits %j with suggestions %j on %s', async (value, options, exit) => {
  const { user, commit, input, update } = setupEditor('1', []);
  await user.clear(input);
  if (value) await user.type(input, value);
  update('1', [...options]);
  expect(input).toHaveValue(value);
  expect(commit).not.toHaveBeenCalled();
  if (exit === 'Escape then Tab') await user.keyboard('{Escape}');
  if (exit === 'click') await user.click(screen.getByRole('button', { name: 'Outside' }));
  else await user.tab();
  expect(commit.mock.calls).toEqual([[value]]);
  if (exit !== 'click') {
    await user.click(input);
    const reopenedOptions = screen.queryAllByRole('option').map(option => option.textContent);
    expect(reopenedOptions, 'reopened suggestions should include the original choices').toEqual(options);
  }
  update(value, [...options]);
  expect(commit.mock.calls).toEqual([[value]]);
});

it.each(['Tab', 'Enter', 'click', 'Tab after Escape'])('commits a deliberate choice with %s', async exit => {
  const { user, commit, input } = setupEditor('', ['1794', '045678']);
  await user.type(input, '179');
  if (exit === 'Tab after Escape') {
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await user.click(input);
    expect(screen.getByRole('option'), 'only the matching option should reopen').toHaveTextContent(/^1794$/);
  }
  if (exit === 'click') await user.click(screen.getByRole('option', { name: '1794' }));
  else await user.keyboard(`{ArrowDown}{${exit === 'Tab after Escape' ? 'Tab' : exit}}`);
  expect(input).toHaveValue('1794');
  expect(commit.mock.calls).toEqual([['1794']]);
});

it('commits an explicit clear once', async () => {
  const { user, commit, input } = setupEditor('0179', ['179']);
  await user.click(input);
  await user.click(screen.getByRole('button', { name: 'Clear' }));
  expect(input).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Outside' }));
  expect(commit.mock.calls).toEqual([['']]);
});
