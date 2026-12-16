import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { FreeTextChoiceEditor } from './measurementchoiceeditor';

it.each([
  ['179', ['1179', '1794'], 'Tab'],
  ['1794', ['11794'], 'click'],
  ['0179', ['179'], 'Tab'],
  ['', ['179'], 'click']
] as const)('commits %j with suggestions %j on %s', async (value, options, exit) => {
  const user = userEvent.setup();
  const commit = vi.fn();
  const props = { value: '1', onFocus: vi.fn(), onCommit: commit };
  const { rerender } = render(
    <>
      <FreeTextChoiceEditor {...props} options={[]} />
      <button>Outside</button>
    </>
  );
  const input = screen.getByRole('combobox');
  await user.clear(input);
  if (value) await user.type(input, value);
  rerender(
    <>
      <FreeTextChoiceEditor {...props} options={[...options]} />
      <button>Outside</button>
    </>
  );
  expect(input).toHaveValue(value);
  expect(commit).not.toHaveBeenCalled();
  if (exit === 'Tab') await user.tab();
  else await user.click(screen.getByRole('button', { name: 'Outside' }));
  expect(commit.mock.calls).toEqual([[value]]);
  rerender(
    <>
      <FreeTextChoiceEditor {...props} value={value} options={[...options]} />
      <button>Outside</button>
    </>
  );
  expect(commit.mock.calls).toEqual([[value]]);
});

it.each(['Tab', 'Enter', 'click'])('commits a deliberate choice with %s', async exit => {
  const user = userEvent.setup();
  const commit = vi.fn();
  render(<FreeTextChoiceEditor value="" options={['1794']} onFocus={vi.fn()} onCommit={commit} />);
  const input = screen.getByRole('combobox');
  await user.type(input, '179');
  if (exit === 'click') await user.click(screen.getByRole('option', { name: '1794' }));
  else await user.keyboard(`{ArrowDown}{${exit}}`);
  expect(input).toHaveValue('1794');
  expect(commit.mock.calls).toEqual([['1794']]);
});

it('commits an explicit clear once', async () => {
  const user = userEvent.setup();
  const commit = vi.fn();
  render(
    <>
      <FreeTextChoiceEditor value="0179" options={['179']} onFocus={vi.fn()} onCommit={commit} />
      <button>Outside</button>
    </>
  );
  await user.click(screen.getByRole('combobox'));
  await user.click(screen.getByRole('button', { name: 'Clear' }));
  expect(screen.getByRole('combobox')).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Outside' }));
  expect(commit.mock.calls).toEqual([['']]);
});
