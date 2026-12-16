'use client';

import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { type State, unstable_serialize, useSWRConfig } from 'swr';
import type { AttributesRDS } from '@/lib/db/definitions/core';
import type { OrgCensus } from '@/lib/db/definitions/timekeeping';
import type { Plot, Site } from '@/lib/db/definitions/zones';
import { QueryError } from './fetcher';
import { choiceRequest, choiceRetries, choiceScopeForSelection, fetchChoices, type ChoiceList, type ChoiceRead, type ChoiceRetry } from './selectOptions';
import { StrictRefetchIncompleteError, useForestQuery } from './useForestQuery';

const emptyOptions: string[] = [];
const emptyMetadata: ReadonlyMap<string, AttributesRDS> = new Map();

export interface ChoiceOptions {
  options: string[];
  status: 'loading' | 'ready' | 'empty' | 'failed' | undefined;
  enabled: boolean;
  pending: boolean;
  stale: boolean;
  retryable: boolean;
  retry: () => void;
  focus: () => void;
}

export type SelectOptions = Record<ChoiceList, ChoiceOptions> & {
  attributes: ChoiceOptions & { metadata: ReadonlyMap<string, AttributesRDS> };
};

function useChoiceList(list: ChoiceList, request: ReturnType<typeof choiceRequest>) {
  const { cache: swrCache, mutate } = useSWRConfig();
  const serialized = request ? unstable_serialize([...request.key, request.url]) : '';
  const subscription = useMemo(() => ({ cache: swrCache, key: serialized, active: false, demanded: false }), [swrCache, serialized]);
  const { cache, key } = subscription;
  const [failure, setFailure] = useState<{ subscription: typeof subscription; state: State<ChoiceRead> | undefined }>();
  const query = useForestQuery<ChoiceRead>(request?.key ?? null, request?.url ?? null, {
    fetcher: request ? () => fetchChoices(list, request, cache.get(key)?.data?.data) : undefined,
    revalidateIfStale: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    shouldRetryOnError: false,
    keepPreviousData: false
  });

  useLayoutEffect(() => {
    subscription.active = true;
    return () => {
      subscription.active = false;
      subscription.demanded = false;
    };
  }, [subscription]);

  const failedRetry = () => failure?.subscription === subscription && failure.state === cache.get(key);

  function requestChoices(explicit: boolean) {
    if (!request || !subscription.active) return;
    const state = cache.get(key);

    const retries = choiceRetries(cache);
    const existing = retries.get(key);
    if (existing || state?.isValidating) {
      if (!subscription.demanded) {
        subscription.demanded = true;
        if (existing) void existing.settled.then(serviceDemand);
      }
      return;
    }
    if (!explicit && (state?.data || state?.error || failedRetry())) return;

    subscription.demanded = false;
    setFailure(undefined);
    let finish!: () => void;
    const operation: ChoiceRetry = {
      key: request.key,
      settled: new Promise<void>(resolve => {
        finish = resolve;
      })
    };
    retries.set(key, operation);
    void runRetry();

    async function runRetry() {
      try {
        const result = await query.refetch({ strict: true });
        // A published failure is authoritative. Only an incomplete result needs a local notice.
        if (result?.status === 'failed') subscription.demanded = false;
        else if (!result) markFailure();
      } catch (error) {
        if (!(error instanceof QueryError || error instanceof StrictRefetchIncompleteError)) throw error;
        markFailure();
      } finally {
        if (retries.get(key) === operation) {
          retries.delete(key);
          // Start the mutation's refresh after the strict loop has exited.
          if (operation.invalidation === 'refresh') void mutate(key);
        }
        finish();
      }
    }
    function markFailure() {
      if (!operation.invalidation && subscription.active && retries.get(key) === operation) {
        subscription.demanded = false;
        setFailure({ subscription, state: cache.get(key) });
      }
    }
  }

  function serviceDemand() {
    if (!subscription.active || !subscription.demanded) return;
    const state = cache.get(key);
    if (state?.isValidating || choiceRetries(cache).has(key)) return;
    subscription.demanded = false;
    requestChoices(false);
  }

  useEffect(serviceDemand);

  const { data, error, isValidating } = query;
  const entries = data?.data?.metadata;
  const metadata = useMemo(() => (entries ? new Map(entries) : emptyMetadata), [entries]);
  const pending = !!request && isValidating;
  const status = failedRetry() ? 'failed' : pending ? 'loading' : error ? 'failed' : data?.status;
  return {
    enabled: !!request,
    pending,
    status,
    stale: !!data?.data && (pending || status === 'failed'),
    retryable: status === 'failed' || data?.status === 'failed' || data?.status === 'empty',
    options: data?.data?.options ?? emptyOptions,
    metadata,
    retry: () => requestChoices(true),
    focus: () => requestChoices(false)
  } satisfies ChoiceOptions & { metadata: ReadonlyMap<string, AttributesRDS> };
}

export function useSelectOptions(site: Site, plot: Plot, census: OrgCensus, mode: 'all' | 'codes'): SelectOptions {
  const selection = choiceScopeForSelection(site, plot, census);
  const request = (list: ChoiceList) => (mode === 'all' || list === 'attributes' ? choiceRequest(list, selection, census) : null);
  return {
    species: useChoiceList('species', request('species')),
    attributes: useChoiceList('attributes', request('attributes')),
    quadrats: useChoiceList('quadrats', request('quadrats')),
    trees: useChoiceList('trees', request('trees')),
    stems: useChoiceList('stems', request('stems'))
  };
}
