import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { FreeTextChoiceEditor } from './measurementchoiceeditor';

function setupEditor(value: string, options: string[]) {
  const user = userEvent.setup();
  const commit = vi.fn();
  const onFocus = vi.fn();
  const editor = (text: string, choices: string[]) => (
    <>
      <FreeTextChoiceEditor value={text} options={choices} onFocus={onFocus} onCommit={commit} />
      <button>Outside</button>
    </>
  );
  const { rerender } = render(editor(value, options));
  return {
    user,
    commit,
    input: screen.getByRole('combobox'),
    update: (text: string, choices: string[]) => rerender(editor(text, choices))
  };
}

it.each([
  ['179', ['1179', '1794'], 'Tab'],
  ['1794', ['11794'], 'click'],
  ['0179', ['179'], 'Tab'],
  ['', ['179'], 'click']
] as const)('commits %j with suggestions %j on %s', async (value, options, exit) => {
  const { user, commit, input, update } = setupEditor('1', []);
  await user.clear(input);
  if (value) await user.type(input, value);
  update('1', [...options]);
  expect(input).toHaveValue(value);
  expect(commit).not.toHaveBeenCalled();
  if (exit === 'Tab') await user.tab();
  else await user.click(screen.getByRole('button', { name: 'Outside' }));
  expect(commit.mock.calls).toEqual([[value]]);
  update(value, [...options]);
  expect(commit.mock.calls).toEqual([[value]]);
});

it.each(['Tab', 'Enter', 'click'])('commits a deliberate choice with %s', async exit => {
  const { user, commit, input } = setupEditor('', ['1794']);
  await user.type(input, '179');
  if (exit === 'click') await user.click(screen.getByRole('option', { name: '1794' }));
  else await user.keyboard(`{ArrowDown}{${exit}}`);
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
