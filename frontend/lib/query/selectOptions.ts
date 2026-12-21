import MapperFactory from '@/config/datamapper';
import { FIELD_ALIASES_BY_SURFACE } from '@/config/editplan/fieldpolicy';
import type { AttributesRDS } from '@/lib/db/definitions/core';
import type { OrgCensus } from '@/lib/db/definitions/timekeeping';
import type { Plot, Site } from '@/lib/db/definitions/zones';
import { type Cache, SWRConfig } from 'swr';
import { defaultFetcher, QueryError } from './fetcher';
import { mutateKey } from './mutateKey';
import { queryKey, type QueryScope } from './queryKey';

export type ChoiceList = 'species' | 'attributes' | 'quadrats' | 'trees' | 'stems';

const isTagList = (list: ChoiceList) => list === 'trees' || list === 'stems';
const isID = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function choiceScopeForSelection(site: Site, plot: Plot, census: OrgCensus): QueryScope {
  return {
    siteSchema: site?.schemaName,
    plotID: plot?.plotID,
    censusID: plot?.plotID === census?.plotID ? census?.dateRanges[0]?.censusID : undefined
  };
}

function scopeForList(list: ChoiceList, { siteSchema, plotID, censusID }: QueryScope) {
  if (!siteSchema?.trim() || siteSchema === 'undefined') return;
  if (list === 'species' || list === 'attributes') return { siteSchema };
  if (!isID(plotID)) return;
  if (list === 'quadrats') return { siteSchema, plotID };
  if (isID(censusID)) return { siteSchema, plotID, censusID };
}

export function choiceRequest(list: ChoiceList, selection: QueryScope, census: OrgCensus) {
  const scope = scopeForList(list, selection);
  if (!scope) return null;
  const tags = isTagList(list) && census;
  if (isTagList(list) && (!tags || !isID(tags.plotCensusNumber))) return null;

  const { siteSchema, plotID, censusID } = scope;
  const censusIDs = tags ? [...new Set([...tags.censusIDs, ...tags.dateRanges.map(range => range.censusID)])].sort((a, b) => a - b) : [];
  const plotCensusNumber = tags ? tags.plotCensusNumber : 0;
  const key = queryKey(`select:${list}`, scope, tags ? { plotCensusNumber, censusIDs } : undefined);
  const url = `/api/fetchall/${list}/${plotID ?? 0}/${plotCensusNumber}?schema=${encodeURIComponent(siteSchema)}`;
  return { key, url: url + (plotID ? `&plotID=${plotID}` : '') + (censusID ? `&censusID=${censusID}` : ''), plotID, censusIDs };
}

export function tagChoicesForDiff(diff: object): ChoiceList[] {
  const fields = Object.entries(diff)
    .filter(([, value]) => value !== undefined)
    .map(([field]) => FIELD_ALIASES_BY_SURFACE.measurementssummary[field] ?? FIELD_ALIASES_BY_SURFACE.failedmeasurements[field] ?? field);
  const lists: ChoiceList[] = [];
  if (fields.includes('TreeTag') || fields.includes('Tag')) lists.push('trees');
  if (fields.includes('StemTag') || fields.includes('stemtag')) lists.push('stems');
  return lists;
}

export interface ChoiceData {
  options: string[];
  metadata?: [string, AttributesRDS][];
}

export type ChoiceRead = { status: 'ready' | 'empty'; data: ChoiceData } | { status: 'failed'; error: QueryError; data?: ChoiceData };

export interface ChoiceRetry {
  key: NonNullable<ReturnType<typeof choiceRequest>>['key'];
  invalidation?: 'evict' | 'refresh';
  settled: Promise<void>;
}

const retriesByCache = new WeakMap<Cache, Map<string, ChoiceRetry>>();

export function choiceRetries(cache: Cache) {
  let retries = retriesByCache.get(cache);
  if (!retries) {
    retries = new Map();
    retriesByCache.set(cache, retries);
  }
  return retries;
}

export async function invalidateChoices(scope: QueryScope, lists: readonly ChoiceList[]): Promise<void> {
  await Promise.all(
    [...new Set(lists)].map(list => {
      const target = scopeForList(list, scope);
      if (!target) return;
      const [namespace, scopeKey] = queryKey(`select:${list}`, target);
      const invalidation = isTagList(list) ? 'evict' : 'refresh';
      let revalidate = invalidation === 'refresh';
      for (const retry of choiceRetries(SWRConfig.defaultValue.cache).values()) {
        if (retry.key[0] === namespace && retry.key[1] === scopeKey) {
          retry.invalidation = invalidation;
          revalidate = false;
        }
      }
      return mutateKey(namespace, { scope: target, revalidate });
    })
  );
}

const valueFields = { species: 'speciesCode', attributes: 'code', quadrats: 'quadratName', trees: 'treeTag', stems: 'stemTag' } as const;
const idFields = { species: 'speciesID', attributes: 'id', quadrats: 'quadratID', trees: 'treeID', stems: 'stemGUID' } as const;
const isRow = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isOptionalString = (value: unknown): value is string | null | undefined => value == null || typeof value === 'string';
function fieldValue(row: Record<string, unknown>, field: string) {
  const rawField = field[0].toUpperCase() + field.slice(1);
  return Object.hasOwn(row, field) ? row[field] : Object.hasOwn(row, rawField) ? row[rawField] : undefined;
}

export function choiceError(error?: unknown): QueryError {
  return new QueryError(error instanceof QueryError ? error.status : 0, undefined, 'Could not load choices.');
}

export async function fetchChoices(list: ChoiceList, request: NonNullable<ReturnType<typeof choiceRequest>>, retained?: ChoiceData): Promise<ChoiceRead> {
  try {
    const payload = await defaultFetcher(request.url);
    if (!Array.isArray(payload)) throw choiceError();
    const field = valueFields[list];
    const rows = payload.map((record: unknown) => {
      if (!isRow(record)) throw choiceError();
      const value = fieldValue(record, field);
      // The route omits empty strings when it maps a database row.
      if (value === undefined && !(isID(record.id) && isID(fieldValue(record, idFields[list])))) throw choiceError();
      if (value != null && typeof value !== 'string') throw choiceError();
      const mappedInput: Record<string, unknown> = { [field]: value };
      if (list === 'quadrats') {
        const plotID = fieldValue(record, 'plotID');
        if (plotID !== null && !isID(plotID)) throw choiceError();
        const active = fieldValue(record, 'isActive');
        if (active != null && typeof active !== 'boolean' && active !== 0 && active !== 1) throw choiceError();
        mappedInput.plotID = plotID;
        mappedInput.isActive = active;
      } else if (isTagList(list)) {
        const censusID = fieldValue(record, 'censusID');
        if (!isID(censusID)) throw choiceError();
        mappedInput.censusID = censusID;
      } else if (list === 'attributes') {
        const description = fieldValue(record, 'description');
        const status = fieldValue(record, 'status');
        if (!isOptionalString(description) || !isOptionalString(status)) throw choiceError();
        mappedInput.description = description;
        mappedInput.status = status;
      }
      return mappedInput;
    });
    const mapped = MapperFactory.getMapper<Record<string, unknown>, Record<string, unknown>>(list).mapData(rows);
    const values = new Set<string>();
    const metadata = list === 'attributes' ? new Map<string, AttributesRDS>() : undefined;
    for (const row of mapped) {
      if (list === 'quadrats' && (row.plotID !== request.plotID || !row.isActive)) continue;
      if (isTagList(list) && (!isID(row.censusID) || !request.censusIDs.includes(row.censusID))) throw choiceError();
      const value = row[field];
      if (typeof value !== 'string' || !value.trim()) continue;
      values.add(value);
      if (metadata) {
        const { description, status } = row;
        if (!isOptionalString(description) || !isOptionalString(status)) throw choiceError();
        metadata.set(value, { code: value, description: description ?? undefined, status });
      }
    }
    const options = [...values].sort((a, b) => a.localeCompare(b));
    return { status: options.length ? 'ready' : 'empty', data: { options, metadata: metadata && [...metadata] } };
  } catch (error) {
    // Fulfill with a failed result so SWR discards an evicted rejection just like an evicted success.
    return { status: 'failed', error: choiceError(error), data: retained };
  }
}
