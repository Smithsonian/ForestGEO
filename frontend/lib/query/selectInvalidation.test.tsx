import { act, render, screen } from '@testing-library/react';
import { mutate, SWRConfig } from 'swr';
import { describe, expect, it, vi } from 'vitest';
import { mutateKey } from './mutateKey';
import { invalidateChoices } from './selectOptions';
import { useSelectOptions } from './useSelectOptions';

vi.unmock('@/config/datamapper');

const site = { siteSchema: 'forestgeo_testing' };
const writeScope = { ...site, plotID: 22, censusID: 6 };
const otherSite = { siteSchema: 'forestgeo_other' };
const speciesUrl = (siteSchema: string) => `/api/fetchall/species/0/0?schema=${siteSchema}`;

function SpeciesList({ siteSchema }: { siteSchema: string }) {
  const { species } = useSelectOptions({ schemaName: siteSchema }, undefined, undefined, 'all');
  return <output aria-label={siteSchema}>{species.options.join(', ')}</output>;
}

describe('2a regression', () => {
  it('leaves the deleted member in the site list when mutation uses the full write scope', async () => {
    let species = [{ speciesCode: 'ACRU' }, { speciesCode: 'QURU' }];
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/attributes/')) return Response.json([]);
      return Response.json(url === speciesUrl(site.siteSchema) ? species : [{ speciesCode: 'OTHER' }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { unmount } = render(
      <SWRConfig value={{ revalidateOnFocus: false, shouldRetryOnError: false }}>
        <SpeciesList {...site} />
        <SpeciesList {...otherSite} />
      </SWRConfig>
    );
    try {
      expect(await screen.findByText('ACRU, QURU')).toBeVisible();
      expect(await screen.findByText('OTHER')).toBeVisible();
      const readUrls = () => fetchMock.mock.calls.map(([url]) => url).sort();
      const firstReads = [
        speciesUrl(site.siteSchema),
        speciesUrl(otherSite.siteSchema),
        `/api/fetchall/attributes/0/0?schema=${site.siteSchema}`,
        `/api/fetchall/attributes/0/0?schema=${otherSite.siteSchema}`
      ].sort();
      expect(readUrls()).toEqual(firstReads);

      species = [{ speciesCode: 'QURU' }];
      await act(async () => mutateKey('select:species', { scope: writeScope }));

      expect(screen.getByLabelText(site.siteSchema)).toHaveTextContent('ACRU, QURU');
      expect(screen.getByLabelText(otherSite.siteSchema)).toHaveTextContent('OTHER');
      expect(readUrls()).toEqual(firstReads);

      await act(async () => invalidateChoices(writeScope, ['species', 'species']));
      expect(screen.getByLabelText(site.siteSchema).textContent).toBe('QURU');
      expect(screen.getByLabelText(otherSite.siteSchema)).toHaveTextContent('OTHER');
      expect(readUrls()).toEqual([...firstReads, speciesUrl(site.siteSchema)].sort());
    } finally {
      unmount();
      await mutate(() => true, undefined, { revalidate: true });
      vi.unstubAllGlobals();
    }
  });
});
