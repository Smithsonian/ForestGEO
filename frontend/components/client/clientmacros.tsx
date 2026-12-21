'use client';

import { Box, Collapse, LinearProgress, LinearProgressProps, Slide, SlideProps, Typography } from '@mui/material';
import React, { createContext, useContext, useMemo, useRef, useState } from 'react';
import { GridColDef, GridRenderEditCellParams } from '@mui/x-data-grid';
import { CELL_ALIGN, HEADER_ALIGN } from '@/config/macros';
import type { ChoiceOptions, SelectOptions } from '@/lib/query/useSelectOptions';
import { FreeTextChoiceEditor } from '@/components/datagrids/measurementchoiceeditor';
import { Autocomplete } from '@mui/joy';

export function LinearProgressWithLabel(
  props: LinearProgressProps & {
    value?: number;
    currentlyrunningmsg?: string;
    'aria-label'?: string;
    'aria-describedby'?: string;
  }
) {
  const percentage = props.value ? Math.round(props.value) : 0;
  const progressLabel = props['aria-label'] || 'Upload progress';
  const progressText = props.value ? `${percentage}% complete. ${props.currentlyrunningmsg || ''}` : props.currentlyrunningmsg || 'Processing...';

  return (
    <Box sx={{ display: 'flex', flex: 1, alignItems: 'center', flexDirection: 'column', width: '100%' }}>
      <Box sx={{ width: '100%' }}>
        {props.value ? (
          <LinearProgress
            variant="determinate"
            sx={{ width: '100%' }}
            {...props}
            aria-label={progressLabel}
            aria-valuenow={percentage}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={progressText}
          />
        ) : (
          <LinearProgress variant="indeterminate" sx={{ width: '100%' }} {...props} aria-label={progressLabel} aria-valuetext={progressText} />
        )}
      </Box>
      <Box sx={{ minWidth: 35, display: 'flex', flex: 1, flexDirection: 'column', width: '100%', mt: 1 }} aria-live="polite" aria-atomic="true">
        {props.value ? (
          <Typography variant="body2" color="text.secondary">
            {`${percentage}% --> ${props.currentlyrunningmsg}`}
          </Typography>
        ) : (
          <Typography variant="body2" color="text.secondary">
            {`${props.currentlyrunningmsg}`}
          </Typography>
        )}
      </Box>
    </Box>
  );
}

interface SlideToggleProps {
  isOpen: boolean;
  children: React.ReactNode;
}

export function SlideToggle({ isOpen, children }: SlideToggleProps) {
  return (
    <Collapse in={isOpen}>
      <Box sx={{ overflow: 'hidden' }}>{children}</Box>
    </Collapse>
  );
}

interface TransitionComponentProps extends Omit<SlideProps, 'children'> {
  children: React.ReactElement;
}

export const TransitionComponent: React.FC<TransitionComponentProps> = ({ children, ...props }) => <Slide {...props}>{children}</Slide>;

function applyStandardSettings(col: GridColDef): GridColDef {
  return {
    ...col,
    headerClassName: 'header',
    align: CELL_ALIGN,
    headerAlign: HEADER_ALIGN,
    cellClassName: 'tw-wrap-text'
  };
}

export function standardizeGridColumns(cols: GridColDef[]): GridColDef[] {
  return cols.map(col => applyStandardSettings(col));
}

const SELECTABLE_FIELD_TO_OPTION_KEY: Record<string, string> = {
  tag: 'treeTag',
  treeTag: 'treeTag',
  stemtag: 'stemTag',
  stemTag: 'stemTag',
  quadrat: 'quadratName',
  quadratName: 'quadratName',
  spCode: 'speciesCode',
  spcode: 'speciesCode',
  speciesCode: 'speciesCode',
  codes: 'codes'
};

export function selectableOptionKeyForField(field: string): string {
  return SELECTABLE_FIELD_TO_OPTION_KEY[field] ?? field;
}

export const FORM_CHOICE_LISTS = ['species', 'quadrats', 'attributes', 'trees', 'stems'] as const;

const listsForKey = {
  treeTag: 'trees',
  stemTag: 'stems',
  quadratName: 'quadrats',
  speciesCode: 'species',
  codes: 'attributes'
} as const;

export function formChoiceList(field: string) {
  const key = selectableOptionKeyForField(field);
  return Object.hasOwn(listsForKey, key) ? listsForKey[key as keyof typeof listsForKey] : undefined;
}

export const FormChoicesContext = createContext<SelectOptions | null>(null);

type ChoiceCellParams = Pick<GridRenderEditCellParams, 'id' | 'field' | 'value'> & {
  api: Pick<GridRenderEditCellParams['api'], 'setEditCellValue'>;
};

const choiceEditorSx = { display: 'flex', flex: 1, width: '100%', height: '100%' };
const emptyOptions: string[] = [];

function CodesChoiceEditor({
  value,
  options,
  onCommit,
  onFocus
}: {
  value: string;
  options: string[];
  onCommit: (value: string) => void;
  onFocus: () => void;
}) {
  const selected = useMemo(() => value.split(';').filter(Boolean), [value]);
  const [input, setInput] = useState('');
  const draft = useRef<string | null>(null);
  const keyboardOption = useRef<string | null>(null);

  function commitCodes(codes: string[]) {
    keyboardOption.current = null;
    draft.current = null;
    setInput('');
    onCommit(codes.join(';'));
  }

  function commitOption(option: string | null) {
    if (option && options.includes(option) && !selected.includes(option)) commitCodes([...selected, option]);
  }

  return (
    <Autocomplete
      multiple
      autoHighlight
      variant="soft"
      sx={choiceEditorSx}
      options={options}
      value={selected}
      inputValue={input}
      clearOnBlur={false}
      onFocus={onFocus}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) commitOption(draft.current);
      }}
      onClose={(_, reason) => {
        keyboardOption.current = null;
        if (reason === 'escape') draft.current = null;
      }}
      onHighlightChange={(_, option, reason) => {
        keyboardOption.current = reason === 'keyboard' ? option : null;
      }}
      onInputChange={(_, text, reason) => {
        if (reason === 'input' || reason === 'clear') {
          keyboardOption.current = null;
          draft.current = text;
          setInput(text);
        }
      }}
      onChange={(_, codes) => commitCodes(codes)}
      onKeyDown={event => {
        if (event.key !== 'Tab' || event.nativeEvent.isComposing) return;
        const option = keyboardOption.current;
        if (option !== null) draft.current = null;
        commitOption(option ?? draft.current);
      }}
    />
  );
}

export function selectableAutocomplete(params: ChoiceCellParams, column: GridColDef, choice: Pick<ChoiceOptions, 'options' | 'focus' | 'stale'>) {
  const options = choice.stale ? emptyOptions : choice.options;
  const value = String(params.value ?? '');
  const onCommit = (next: string) => {
    void params.api.setEditCellValue({ id: params.id, field: params.field, value: next });
  };
  return column.field === 'codes' ? (
    <CodesChoiceEditor value={value} options={options} onCommit={onCommit} onFocus={choice.focus} />
  ) : (
    <FreeTextChoiceEditor value={value} options={options} onCommit={onCommit} onFocus={choice.focus} variant="soft" sx={choiceEditorSx} />
  );
}

export function FormChoiceEditCell({ params, column }: { params: GridRenderEditCellParams; column: GridColDef }) {
  const choices = useContext(FormChoicesContext);
  const list = formChoiceList(column.field);
  return choices && list ? selectableAutocomplete(params, column, choices[list]) : null;
}
