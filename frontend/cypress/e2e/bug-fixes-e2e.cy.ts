/// <reference types="cypress" />

import { buildMeasurementsSummaryRow } from '../support/grid-api-helpers';
import { buildErrorsExplorerRow } from '../support/errors-explorer-helpers';
import { mockMeasurementHubWorkflowApi } from '../support/measurement-hub-workflow-helpers';
import { VALIDATION_RESET_SUCCESS_MESSAGE } from '../../config/validationscopeactions';
import {
  CLEAR_ERRORS_ENDPOINT_PATTERN,
  CLEAR_FAILURE_NOTICE,
  CLEAR_SUCCESS_NOTICE,
  CLEAR_VALIDATION_ERRORS_BUTTON,
  RESET_VALIDATION_MENU_ITEM,
  PENDING_STATUS_TEXT,
  STATUS_CHIPS_SELECTOR,
  chooseMoreActionsItem,
  closeRowDetails,
  openRowDetails
} from '../support/view-data-ui-helpers';

const SPECIES_ERROR_MESSAGE = 'Invalid species reference';
const SITE_SCHEMA = 'luquillo';
/** A write statement, with or without a leading marker comment such as skip_changelog. */
const WRITE_STATEMENT_PATTERN = /^\s*(\/\*.*?\*\/\s*)*(UPDATE|DELETE|INSERT)\b/i;
const CLEAR_FAILED_STATUS_CODE = 500;
const CLEAR_FAILED_CODE = 'CLEAR_VALIDATION_ERRORS_FAILED';

function openMeasurementsSummary() {
  cy.visitAuthenticatedPage('/dashboard');
  cy.selectSitePlotAndCensus('Luquillo', 'Luquillo Main Plot', 5);
  cy.openCensusHubLink('View Data');
  cy.wait('@fetchMeasurementHubSummaryRows');
  cy.wait('@fetchMeasurementHubValidationErrors');
  cy.get('[role="grid"]').should('be.visible');
}

function getSqlFromRequestBody(requestBody: any) {
  if (typeof requestBody === 'string') {
    try {
      const parsedBody = JSON.parse(requestBody);
      return typeof parsedBody?.query === 'string' ? parsedBody.query : requestBody;
    } catch {
      return requestBody;
    }
  }

  return typeof requestBody?.query === 'string' ? requestBody.query : '';
}

function getValidationWriteQueries(interceptions: Cypress.Interception[]) {
  return interceptions.filter(interception => {
    const query = getSqlFromRequestBody(interception.request.body);

    return typeof query === 'string' && WRITE_STATEMENT_PATTERN.test(query);
  });
}

function buildSpeciesErrorRow(coreMeasurementID: number, treeTag: string) {
  return buildErrorsExplorerRow({
    coreMeasurementID,
    treeTag,
    primaryErrorMessage: SPECIES_ERROR_MESSAGE,
    errorMessages: [SPECIES_ERROR_MESSAGE],
    errorSources: ['validation'],
    errorFields: ['speciesCode'],
    errorCodes: ['INVALID_SPECIES']
  });
}

describe('Measurement Hub Regression Contracts', () => {
  beforeEach(() => {
    cy.viewport(1600, 1000);
    cy.setupForestGEOUser('standardUser');
    cy.mockCoreDataValidity();
  });

  it('does not reset validation state when the reset dialog is cancelled', () => {
    mockMeasurementHubWorkflowApi({
      summaryRows: [buildMeasurementsSummaryRow({ coreMeasurementID: 101, treeTag: 'TREE101', isValidated: false })],
      validationFailures: [
        {
          coreMeasurementID: 101,
          descriptions: ['Invalid species reference'],
          criteria: ['speciesCode']
        }
      ]
    });

    openMeasurementsSummary();

    chooseMoreActionsItem(RESET_VALIDATION_MENU_ITEM);
    cy.contains('[role="alertdialog"]', 'Reset Validation States?').should('be.visible');
    cy.contains('button', 'No').click();
    cy.contains('[role="alertdialog"]', 'Reset Validation States?').should('not.exist');

    cy.get('@refreshMeasurementHubSummary.all').should('have.length', 0);
    cy.contains(VALIDATION_RESET_SUCCESS_MESSAGE).should('not.exist');
  });

  it('resets through the reset endpoint, sends no write SQL from the browser, and re-reads the grid when reset is confirmed', () => {
    mockMeasurementHubWorkflowApi({
      summaryRows: [buildMeasurementsSummaryRow({ coreMeasurementID: 102, treeTag: 'TREE102', isValidated: false })],
      validationFailures: [
        {
          coreMeasurementID: 102,
          descriptions: ['Invalid species reference'],
          criteria: ['speciesCode']
        }
      ]
    });

    openMeasurementsSummary();
    // A static alias keeps the count taken here; a query alias would be re-read after the reset.
    cy.get('@fetchMeasurementHubSummaryRows.all').its('length').as('summaryReadsBeforeReset', { type: 'static' });

    chooseMoreActionsItem(RESET_VALIDATION_MENU_ITEM);
    cy.contains('button', 'Yes').click();

    cy.wait('@resetMeasurementHubValidations')
      .its('request.body')
      .should(requestBody => {
        console.log(JSON.stringify({ resetRequestBody: requestBody }));
        expect(requestBody.schema).to.equal(SITE_SCHEMA);
        expect(requestBody.plotID).to.be.a('number');
        expect(requestBody.censusID).to.be.a('number');
      });
    cy.contains(VALIDATION_RESET_SUCCESS_MESSAGE).should('be.visible');
    cy.wait('@refreshMeasurementHubSummary');
    cy.contains('[role="alertdialog"]', 'Reset Validation States?').should('not.exist');
    cy.get<number>('@summaryReadsBeforeReset').then(summaryReadsBeforeReset => {
      cy.get('@fetchMeasurementHubSummaryRows.all').should('have.length.greaterThan', summaryReadsBeforeReset);
    });

    cy.get('@runMeasurementHubQuery.all').then(interceptions => {
      const writeQueries = getValidationWriteQueries(interceptions as Cypress.Interception[]);
      console.log(JSON.stringify({ writeQueries: writeQueries.map(interception => getSqlFromRequestBody(interception.request.body)) }));
      expect(writeQueries, 'the server route owns both reset writes').to.have.length(0);
    });
  });

  it('keeps the details sheet open and changes nothing when clearing errors fails', () => {
    mockMeasurementHubWorkflowApi({
      summaryRows: [buildMeasurementsSummaryRow({ coreMeasurementID: 103, treeTag: 'TREE103', isValidated: false })],
      errorRows: [buildSpeciesErrorRow(103, 'TREE103')],
      validationFailures: [
        {
          coreMeasurementID: 103,
          descriptions: [SPECIES_ERROR_MESSAGE],
          criteria: ['speciesCode']
        }
      ]
    });
    cy.intercept('POST', CLEAR_ERRORS_ENDPOINT_PATTERN, { statusCode: CLEAR_FAILED_STATUS_CODE, body: { code: CLEAR_FAILED_CODE } }).as(
      'clearMeasurementErrorsFails'
    );

    openMeasurementsSummary();
    openRowDetails('TREE103');
    cy.contains('[role="dialog"]', SPECIES_ERROR_MESSAGE).should('be.visible');
    cy.get('@fetchMeasurementHubSummaryRows.all').its('length').as('summaryReadsBeforeClear', { type: 'static' });

    cy.contains('button', CLEAR_VALIDATION_ERRORS_BUTTON).click();

    cy.wait('@clearMeasurementErrorsFails')
      .its('request.body')
      .should(requestBody => {
        console.log(JSON.stringify({ clearRequestBody: requestBody }));
        expect(requestBody.measurementID).to.equal(103);
      });
    cy.contains(CLEAR_FAILURE_NOTICE).should('be.visible');
    cy.contains('[role="dialog"]', SPECIES_ERROR_MESSAGE).should('be.visible');
    cy.contains('button', CLEAR_VALIDATION_ERRORS_BUTTON).should('be.enabled');
    cy.contains(CLEAR_SUCCESS_NOTICE).should('not.exist');
    cy.get('@refreshMeasurementHubSummary.all').should('have.length', 0);
    cy.get<number>('@summaryReadsBeforeClear').then(summaryReadsBeforeClear => {
      cy.get('@fetchMeasurementHubSummaryRows.all').should('have.length', summaryReadsBeforeClear);
    });
  });

  it('clears the row through the clear endpoint, re-reads the grid, and leaves the sheet showing Pending with no errors', () => {
    mockMeasurementHubWorkflowApi({
      summaryRows: [buildMeasurementsSummaryRow({ coreMeasurementID: 104, treeTag: 'TREE104', isValidated: false })],
      errorRows: [buildSpeciesErrorRow(104, 'TREE104')],
      validationFailures: [
        {
          coreMeasurementID: 104,
          descriptions: [SPECIES_ERROR_MESSAGE],
          criteria: ['speciesCode']
        }
      ]
    });

    openMeasurementsSummary();
    openRowDetails('TREE104');
    cy.contains('[role="dialog"]', SPECIES_ERROR_MESSAGE).should('be.visible');

    cy.contains('button', CLEAR_VALIDATION_ERRORS_BUTTON).click();

    cy.wait('@clearMeasurementErrors')
      .its('request.body')
      .should(requestBody => {
        console.log(JSON.stringify({ clearRequestBody: requestBody }));
        expect(requestBody.measurementID).to.equal(104);
        expect(requestBody.censusID).to.be.a('number');
      });
    cy.contains(CLEAR_SUCCESS_NOTICE).should('be.visible');
    cy.wait('@fetchMeasurementHubSummaryRows');
    cy.get(`[role="dialog"] ${STATUS_CHIPS_SELECTOR}`).should('contain', PENDING_STATUS_TEXT);
    cy.contains('[role="dialog"]', SPECIES_ERROR_MESSAGE).should('not.exist');
    cy.contains('[role="dialog"] button', CLEAR_VALIDATION_ERRORS_BUTTON).should('not.exist');

    closeRowDetails();
    cy.contains('[role="row"]', 'TREE104').should('contain', 'Pending');
  });
});
