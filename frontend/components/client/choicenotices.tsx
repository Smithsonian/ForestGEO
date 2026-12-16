'use client';

import type { ChoiceList } from '@/lib/query/selectOptions';
import type { SelectOptions } from '@/lib/query/useSelectOptions';

const labels: Record<ChoiceList, string> = {
  species: 'species',
  attributes: 'code',
  quadrats: 'quadrat',
  trees: 'tree tag',
  stems: 'stem tag'
};

export function ChoiceNotices({
  choices,
  lists,
  mismatchLists = []
}: {
  choices: SelectOptions;
  lists: readonly ChoiceList[];
  mismatchLists?: readonly ChoiceList[];
}) {
  return [...new Set(lists)].map(list => {
    const choice = choices[list];
    const label = labels[list];
    if (!choice.enabled) return <div key={list}>Could not load {label} choices without the required selection.</div>;

    const { pending, status } = choice;
    const retry = choice.retryable || mismatchLists.includes(list);
    if (!pending && !retry) return null;
    return (
      <div key={list}>
        <span role="status">
          {status === 'loading' && `Loading ${label} choices…`}
          {status === 'empty' && `No ${label} choices are available.`}
          {status === 'failed' && `Could not load ${label} choices.`}
        </span>
        {retry && (
          <button type="button" onClick={choice.retry} disabled={pending} aria-busy={pending}>
            Retry {label} choices
          </button>
        )}
      </div>
    );
  });
}
