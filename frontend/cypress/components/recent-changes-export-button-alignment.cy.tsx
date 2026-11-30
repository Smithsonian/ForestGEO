import React from 'react';
import RecentChangesExplorer from '@/components/changes/recentchangesexplorer';
import { useAppStore } from '@/config/store/appstore';
import type { Plot, Site } from '@/lib/db/definitions/zones';

const DESKTOP_VIEWPORT = { width: 1280, height: 800 };
/** The button is 2px taller than a Joy Input, so their centres sit up to 1px apart when their edges line up. */
const CENTRE_TOLERANCE_PX = 1.5;
const FROM_INPUT_SELECTOR = 'input#changes-explorer-changed-from';
const TO_INPUT_SELECTOR = 'input#changes-explorer-changed-to';
const EXPORT_BUTTON_NAME = 'Export CSV';
const DATE_RANGE_INVERTED_MESSAGE = 'From must be on or before To.';
const LATER_DATE = '2026-06-10';
const EARLIER_DATE = '2026-06-01';
const SITE = { schemaName: 'forestgeo_testing', siteName: 'Testing' } as Site;
const PLOT = { plotID: 1, plotName: 'Test Plot' } as Plot;

function verticalCentre(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

function exportButton() {
  return cy.contains('button', EXPORT_BUTTON_NAME);
}

function expectButtonLevelWithTheDateInputs(stage: string) {
  cy.get(TO_INPUT_SELECTOR).then($input => {
    exportButton().then($button => {
      const inputRoot = $input[0].closest('.MuiInput-root') as HTMLElement;
      const inputCentre = verticalCentre(inputRoot);
      const buttonCentre = verticalCentre($button[0]);
      cy.log(`${stage}: input centre ${inputCentre}, button centre ${buttonCentre}`);
      expect(Math.abs(buttonCentre - inputCentre), `${stage}: button centre ${buttonCentre} vs date input centre ${inputCentre}`).to.be.at.most(
        CENTRE_TOLERANCE_PX
      );
    });
  });
}

describe('Recent Changes: Export button alignment', () => {
  beforeEach(() => {
    cy.viewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    cy.intercept('POST', '/api/changes/explorer/facets', { users: [], tables: [], operationCounts: { INSERT: 0, UPDATE: 0, DELETE: 0 } });
    cy.intercept('POST', '/api/changes/explorer/query', {
      items: [],
      totalItems: 0,
      summary: { total: 0, updates: 0, inserts: 0, deletes: 0 },
      hasMore: false
    });
    useAppStore.setState({ currentSite: SITE, currentPlot: PLOT });
    cy.mount(<RecentChangesExplorer />);
  });

  it('stays level with the date inputs when an inverted range shows helper text and disables it', () => {
    exportButton().should('be.enabled');
    expectButtonLevelWithTheDateInputs('valid range');

    cy.get(FROM_INPUT_SELECTOR).type(LATER_DATE);
    cy.get(TO_INPUT_SELECTOR).type(EARLIER_DATE);

    cy.contains(DATE_RANGE_INVERTED_MESSAGE).should('be.visible');
    exportButton().should('be.disabled');
    expectButtonLevelWithTheDateInputs('inverted range');
  });
});
