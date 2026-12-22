'use client';

import { Autocomplete, type AutocompleteProps, createFilterOptions } from '@mui/joy';
import { useLayoutEffect, useRef, useState } from 'react';

type InputProps = Pick<AutocompleteProps<string, false, false, true>, 'sx' | 'variant' | 'size' | 'slotProps' | 'autoFocus' | 'forcePopupIcon'>;
type ChoiceEditorProps = InputProps & {
  value: string;
  options: string[];
  onCommit: (value: string) => void;
  onFocus: () => void;
  onIntent?: (value: string, selected: boolean) => void;
};

const filterOptions = createFilterOptions<string>();

export function FreeTextChoiceEditor({ value, options, onCommit, onFocus, onIntent, ...inputProps }: ChoiceEditorProps) {
  const [input, setInput] = useState({ text: value, filtering: false });
  const draft = useRef(value);
  const committed = useRef(value);
  const keyboardOption = useRef<string | null>(null);

  useLayoutEffect(() => {
    draft.current = value;
    committed.current = value;
    setInput(input => (input.text === value ? input : { text: value, filtering: false }));
  }, [value]);

  function record(next: string, selected: boolean, filtering = !selected) {
    draft.current = next;
    setInput({ text: next, filtering });
    onIntent?.(next, selected);
  }

  function commit() {
    if (draft.current === committed.current) return;
    committed.current = draft.current;
    onCommit(draft.current);
  }

  return (
    <Autocomplete
      {...inputProps}
      freeSolo
      clearOnBlur={false}
      value={null}
      inputValue={input.text}
      options={options}
      filterOptions={(items, state) => filterOptions(items, { ...state, inputValue: input.filtering ? state.inputValue : '' })}
      onFocus={onFocus}
      onBlur={commit}
      onOpen={() => draft.current === committed.current && setInput(input => (input.filtering ? { ...input, filtering: false } : input))}
      onClose={() => {
        keyboardOption.current = null;
      }}
      onHighlightChange={(_, option, reason) => {
        keyboardOption.current = reason === 'keyboard' ? option : null;
      }}
      onInputChange={(_, next, reason) => {
        if (reason === 'clear') {
          record('', false);
          commit();
          return;
        }
        if (reason !== 'input') return;
        keyboardOption.current = null;
        record(next, false);
      }}
      onChange={(_, next, reason) => {
        if (reason === 'selectOption' && next !== null) record(next, true);
        commit();
      }}
      onKeyDown={event => {
        if (event.key !== 'Tab' || event.nativeEvent.isComposing) return;
        if (keyboardOption.current !== null) record(keyboardOption.current, true, input.filtering);
        commit();
      }}
    />
  );
}
