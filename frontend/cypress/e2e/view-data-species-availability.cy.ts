/// <reference types="cypress" />

import type { Interception } from 'cypress/types/net-stubbing';
import { buildMeasurementsSummaryRow } from '../support/grid-api-helpers';
import { mockMeasurementHubWorkflowApi } from '../support/measurement-hub-workflow-helpers';

const MEASUREMENT_IDS = [901, 902, 903, 904];
const EDITED_MEASUREMENT_ID = MEASUREMENT_IDS[0];
const OLD_SPECIES = 'SENEAB';
const NEW_SPECIES = 'ACACAB';
const TREE_TAG = '1111';
const LOOKUP_OK = 200;
const LOOKUP_UNAVAILABLE = 503;

const SPECIES_CELL = '[data-field="speciesCode"]';
const EDIT = 'button[aria-label="Edit this row"]';
const SAVE = 'button[aria-label="Save your changes"]';
const CANCEL = 'button[aria-label="Cancel your changes"]';
const CONFIRMATION_BUTTON = '[role="dialog"] button';
const SAVE_CHANGES = /^Save Changes$/;
const REVIEW_TITLE = '#edit-preview-dialog-title';
const REVIEW_CANCEL = '[data-testid="edit-preview-cancel"]';
const REVIEW_SPECIES = '[data-testid="edit-preview-field-SpeciesCode"]';
const BLOCKING_UI = '[role="dialog"], [role="alertdialog"], [role="alert"][aria-busy="true"]';
const EDITED_ROW = rowSelector(EDITED_MEASUREMENT_ID);
const ORIGINAL_SPECIES = MEASUREMENT_IDS.map(() => OLD_SPECIES);

type Lookup = 'ready' | 'delayed tags' | 'failed species';
type Action = 'save' | 'cancel';
type Outcome =
  | 'block at open'
  | 'block before Save'
  | 'block after Save'
  | 'retained input'
  | 'review'
  | 'preview without review'
  | 'cancelled'
  | 'silent loss'
  | 'unresolved';

function rowSelector(id: number) {
  return `[role="row"][data-id="${id}"]`;
}

function visible($elements: JQuery) {
  return $elements.filter((_index, element) => Cypress.dom.isVisible(element));
}

function enabled($elements: JQuery) {
  return visible($elements).not(':disabled, [aria-disabled="true"]');
}

function hasConfirmation($body: JQuery) {
  return visible($body.find(CONFIRMATION_BUTTON))
    .toArray()
    .some(button => SAVE_CHANGES.test(button.textContent?.trim() ?? ''));
}

function hasReview($body: JQuery) {
  return visible($body.find(REVIEW_CANCEL)).length > 0;
}

function speciesInput($body: JQuery) {
  return visible($body.find(`${EDITED_ROW} ${SPECIES_CELL} input`));
}

function editableSpeciesInput($body: JQuery) {
  return enabled(speciesInput($body)).not('[readonly]');
}

function hasEnabledEditActions($body: JQuery) {
  const $row = $body.find(EDITED_ROW);
  return enabled($row.find(SAVE)).length === 1 && enabled($row.find(CANCEL)).length === 1;
}

function hasRetainedInput($body: JQuery) {
  return (
    hasEnabledEditActions($body) &&
    editableSpeciesInput($body).val() === NEW_SPECIES &&
    !visible($body.find(`${BLOCKING_UI}, ${EDITED_ROW}[aria-busy="true"], ${EDITED_ROW} [aria-busy="true"]`)).length
  );
}

function hasReplacementOption($body: JQuery) {
  const input = speciesInput($body);
  const listboxID = input.attr('aria-controls');
  const listbox = listboxID && input[0].ownerDocument.getElementById(listboxID);
  return Boolean(
    listbox &&
      visible(Cypress.$(listbox).find('[role="option"]'))
        .toArray()
        .some(option => option.textContent?.trim() === NEW_SPECIES)
  );
}

function hasSpeciesRetry($body: JQuery) {
  const context = `${EDITED_ROW}, [role="alert"], [role="dialog"], [role="alertdialog"]`;
  const unavailable = /\b(?:species|choices)\b[^.!?]{0,55}\b(?:unavailable|failed|loading|not (?:yet )?(?:available|ready|loaded))\b/i;
  const loadProblem = /\b(?:(?:could not|couldn't|unable to|failed to|cannot|can't) load|loading)\b[^.!?]{0,30}\b(?:species|choices)\b/i;
  const noneAvailable = /\bno (?:species|choices)\b[^.!?]{0,30}\bavailable\b/i;
  return visible($body.find(context))
    .toArray()
    .some(region => {
      const notice = region.innerText;
      if (!unavailable.test(notice) && !loadProblem.test(notice) && !noneAvailable.test(notice)) return false;
      return enabled(Cypress.$(region).find('button, [role="button"]'))
        .toArray()
        .some(button => {
          if (button.closest(context) !== region || button.closest('[data-testid="custom-grid-pagination"]')) return false;
          const label = button.getAttribute('aria-label') || button.textContent?.trim() || '';
          return /^(?:retry|try again)(?: loading)?(?: (?:species(?: choices| lookup| options)?|choices))?$/i.test(label);
        });
    });
}

function displayedValues($body: JQuery, selector = SPECIES_CELL) {
  return MEASUREMENT_IDS.map(id => {
    const cell = visible($body.find(`${rowSelector(id)} ${selector}`));
    return cell.length ? String(cell.find('input').val() ?? cell.text().trim()) : null;
  });
}

function rowInView($body: JQuery) {
  return visible($body.find(`${EDITED_ROW} ${EDIT}`)).length > 0 && speciesInput($body).length === 0;
}

function expectOriginalRows(rows: ReturnType<typeof buildMeasurementsSummaryRow>[]) {
  return cy.get('body').should($body => {
    expect(rowInView($body), 'edited row returned to view mode').to.equal(true);
    expect(displayedValues($body), 'all four displayed species').to.deep.equal(ORIGINAL_SPECIES);
    expect(displayedValues($body, '[data-field="treeTag"]'), 'all four displayed tree tags').to.deep.equal(rows.map(row => row.treeTag));
    expect(displayedValues($body, '[data-field="stemTag"]'), 'all four displayed stem tags').to.deep.equal(rows.map(row => row.stemTag));
  });
}

function waitForSaveBoundary(allowConfirmation: boolean, retryBeforeSave: boolean, editorSuspendedAtConfirmation = false) {
  return cy.get('body').should($body => {
    if (hasConfirmation($body)) {
      expect(allowConfirmation, 'Save Changes confirmation has closed').to.equal(true);
      return;
    }

    // The input can stay mounted while Save is pending. Recovery requires the editing controls to return.
    const retainedInput = editorSuspendedAtConfirmation && hasRetainedInput($body);
    const newRetry = !retryBeforeSave && hasSpeciesRetry($body);
    const outcome = hasReview($body) || newRetry || rowInView($body) || retainedInput;
    expect(outcome, 'review, returned view row, or recoverable species editor after Save').to.equal(true);
  });
}

describe('View Data species availability', () => {
  let releaseTags: (() => void) | undefined;

  beforeEach(() => {
    cy.viewport(1280, 800);
    cy.setupForestGEOUser('adminUser');
    cy.mockCoreDataValidity();
  });

  afterEach(() => {
    releaseTags?.();
    releaseTags = undefined;
  });

  function attemptSpeciesChange(lookup: Lookup, action: Action) {
    const rows = MEASUREMENT_IDS.map((coreMeasurementID, index) =>
      buildMeasurementsSummaryRow({
        coreMeasurementID,
        stemTag: String(index + 1),
        treeID: 2172,
        treeTag: TREE_TAG,
        speciesID: 301,
        speciesCode: OLD_SPECIES
      })
    );
    const initialState = { summaryRows: rows, viewFullTableRows: rows, errorRows: [], validationFailures: [] };
    const state = mockMeasurementHubWorkflowApi(initialState);
    const heldTagRequests = { trees: 0, stems: 0 };
    const lookupStatus = lookup === 'failed species' ? LOOKUP_UNAVAILABLE : LOOKUP_OK;

    cy.intercept('GET', '**/api/fetchall/species/**', {
      statusCode: lookupStatus,
      body: lookup === 'failed species' ? { error: 'Species lookup unavailable' } : [{ SpeciesCode: OLD_SPECIES }, { SpeciesCode: NEW_SPECIES }]
    }).as('speciesLookup');

    if (lookup === 'delayed tags') {
      const tagReplies = new Cypress.Promise<void>(resolve => {
        releaseTags = resolve;
      });
      const tagLookups = { trees: [{ TreeTag: TREE_TAG }], stems: rows.map(row => ({ StemTag: row.stemTag })) };
      for (const endpoint of ['trees', 'stems'] as const) {
        cy.intercept('GET', `**/api/fetchall/${endpoint}/**`, req => {
          heldTagRequests[endpoint] += 1;
          return tagReplies.then(() =>
            req.reply({ statusCode: LOOKUP_OK, body: tagLookups[endpoint].map(row => ({ ...row, CensusID: Number(req.query.censusID) })) })
          );
        });
      }
    }

    const attempt = {
      lookup,
      action,
      lookupStatus,
      requestedSpecies: NEW_SPECIES,
      originalSpecies: OLD_SPECIES,
      matchingOptionBeforeTab: null as boolean | null,
      inputBeforeTab: null as string | null,
      inputAfterTab: null as string | null,
      retryBeforeSave: false,
      clickedSave: false,
      confirmedSave: false,
      clickedRowCancel: false
    };
    let editorSuspendedAtConfirmation = false;

    cy.visitAuthenticatedPage('/dashboard');
    cy.selectSitePlotAndCensus('Luquillo', 'Luquillo Main Plot', 5);
    cy.openCensusHubLink('View Data');
    cy.wait('@fetchMeasurementHubSummaryRows');
    cy.wait('@speciesLookup').its('response.statusCode').should('eq', lookupStatus);

    cy.get('body')
      .should($body => expect(displayedValues($body), 'four original species before editing').to.deep.equal(ORIGINAL_SPECIES))
      .then($body => {
        const canEdit = enabled($body.find(`${EDITED_ROW} ${EDIT}`)).length > 0;
        if (lookup !== 'ready' && !canEdit && hasSpeciesRetry($body)) return;
        cy.get(`${EDITED_ROW} ${EDIT}`).click();
        return cy.get('body').should($body => {
          expect(editableSpeciesInput($body).length > 0 || hasSpeciesRetry($body), 'editable species or species-specific retry on open').to.equal(true);
        });
      });

    cy.get('body').then($body => {
      const canType = editableSpeciesInput($body).length > 0;
      const canSave = enabled($body.find(`${EDITED_ROW} ${SAVE}`)).length > 0;
      if (lookup !== 'ready' && hasSpeciesRetry($body) && (!canType || !canSave)) return;

      cy.get(`${EDITED_ROW} ${SPECIES_CELL} input`).clear();
      cy.get(`${EDITED_ROW} ${SPECIES_CELL} input`).type(NEW_SPECIES);
      if (lookup === 'ready') {
        cy.get('body').should($body => {
          expect(hasReplacementOption($body), `visible ${NEW_SPECIES} choice`).to.equal(true);
        });
      }
      cy.get('body').then($body => {
        attempt.matchingOptionBeforeTab = hasReplacementOption($body);
        attempt.inputBeforeTab = String(speciesInput($body).val() ?? '');
        expect(attempt.inputBeforeTab, 'typed replacement visible before Tab').to.equal(NEW_SPECIES);
      });
      cy.press(Cypress.Keyboard.Keys.TAB);

      cy.get('body').then($body => {
        attempt.inputAfterTab = (speciesInput($body).val() as string | undefined) ?? null;
        if (action === 'cancel') {
          attempt.clickedRowCancel = true;
          cy.get(`${EDITED_ROW} ${CANCEL}`).click();
          return expectOriginalRows(rows);
        }

        if (lookup !== 'ready' && hasSpeciesRetry($body) && !enabled($body.find(`${EDITED_ROW} ${SAVE}`)).length) return;
        // Give blur its own Cypress command before clicking Save in every case.
        cy.get(`${EDITED_ROW} ${SAVE}`).focus();
        cy.get('body')
          .then($liveBody => {
            attempt.retryBeforeSave = hasSpeciesRetry($liveBody);
            attempt.clickedSave = true;
            cy.get(`${EDITED_ROW} ${SAVE}`).click();
            return waitForSaveBoundary(true, attempt.retryBeforeSave);
          })
          .then($body => {
            if (!hasConfirmation($body)) return;
            editorSuspendedAtConfirmation = !hasEnabledEditActions($body);
            attempt.confirmedSave = true;
            cy.contains(CONFIRMATION_BUTTON, SAVE_CHANGES).click();
            return waitForSaveBoundary(false, attempt.retryBeforeSave, editorSuspendedAtConfirmation);
          });
      });
    });

    cy.get('body').then($body => {
      const speciesRetry = hasSpeciesRetry($body);
      const retainedSpecies = editableSpeciesInput($body).val() === NEW_SPECIES;
      const review = hasReview($body);
      const inView = rowInView($body);
      const displayed = displayedValues($body);
      const recoveredInput = attempt.confirmedSave && editorSuspendedAtConfirmation && hasRetainedInput($body);

      cy.get<Interception[]>('@previewEdit.all')
        .then(previews => cy.get<Interception[]>('@applyEdit.all').then(applies => ({ previews, applies })))
        .then(({ previews, applies }) => {
          let outcome: Outcome = 'unresolved';
          if (review) outcome = 'review';
          else if (previews.length > 0) outcome = 'preview without review';
          else if (attempt.clickedRowCancel) outcome = 'cancelled';
          else if (speciesRetry && attempt.inputBeforeTab === null) outcome = 'block at open';
          else if (speciesRetry && (!attempt.clickedSave || !attempt.retryBeforeSave)) outcome = attempt.clickedSave ? 'block after Save' : 'block before Save';
          else if (recoveredInput) outcome = 'retained input';
          else if (attempt.clickedSave && inView && displayed[0] === OLD_SPECIES) outcome = 'silent loss';

          const mockSiblingSpecies = state.summaryRows.map(row => row.speciesCode);
          const diagnostic = JSON.stringify({
            ...attempt,
            outcome,
            heldTagRequests,
            speciesRetry,
            retainedSpecies,
            review,
            rowReturnedToView: inView,
            previewCount: previews.length,
            applyCount: applies.length,
            displayedSpecies: displayed,
            mockSiblingSpecies
          });

          cy.task('log', `[View Data species] ${diagnostic}`).then(() => {
            expect(applies, 'Apply requests before review or recovery').to.have.length(0);
            expect(state, 'backing mock state after the attempt').to.deep.equal(initialState);
            expect(displayed.slice(1), 'other displayed sibling species').to.deep.equal(ORIGINAL_SPECIES.slice(1));
            if (inView || outcome === 'block at open') expect(displayed, 'displayed sibling species without Apply').to.deep.equal(ORIGINAL_SPECIES);
            if (!attempt.clickedSave || outcome !== 'review') {
              expect(previews, `preview requests require a submitted Save and a visible review. ${diagnostic}`).to.have.length(0);
            }

            if (outcome === 'review') {
              expect(action, 'row cancellation never opens review').to.equal('save');
              expect(previews, 'exactly one review request').to.have.length(1);
              expect(previews[0].request.body).to.deep.include({ targetID: EDITED_MEASUREMENT_ID, dataType: 'measurementssummary' });
              expect(previews[0].request.body.newRow).to.have.property('SpeciesCode', NEW_SPECIES);
              cy.get(REVIEW_CANCEL).closest('[role="dialog"]').should('be.visible');
              cy.get(REVIEW_TITLE).should('be.visible').and('contain.text', 'Review changes');
              cy.get(REVIEW_SPECIES).should('be.visible').find('td').last().should('have.text', NEW_SPECIES);
              cy.get(REVIEW_CANCEL).click();
              cy.get(REVIEW_TITLE).should('not.exist');
              cy.get('body').should($body => {
                if (rowInView($body)) {
                  expect(displayedValues($body), 'original species if review cancellation returns to view').to.deep.equal(ORIGINAL_SPECIES);
                } else {
                  expect(enabled($body.find(`${EDITED_ROW} ${CANCEL}`)).length, 'row editing resumed after review cancellation').to.equal(1);
                }
              });
              cy.get('@previewEdit.all').should('have.length', 1);
              cy.get('@applyEdit.all').should('have.length', 0);
              cy.then(() => expect(state, 'backing mock state after review cancellation').to.deep.equal(initialState));
              return;
            }

            if (action === 'cancel') {
              expect(outcome, 'row cancel returned all original species').to.equal('cancelled');
            } else if (lookup === 'ready') {
              expect(outcome, `ready exact species code + Tab should open matching review. ${diagnostic}`).to.equal('review');
            } else {
              const message = outcome === 'silent loss' ? 'Species edit silently lost.' : 'Species edit ended without review or recovery.';
              expect(outcome, `${message} ${diagnostic}`).to.be.oneOf(['block at open', 'block before Save', 'block after Save', 'retained input']);
            }

            if (outcome === 'retained input') {
              cy.get('body').should($liveBody => {
                expect(hasRetainedInput($liveBody), 'post-confirmation editor still usable with the replacement and no blocking operation').to.equal(true);
              });
              cy.get('@previewEdit.all').should('have.length', 0);
              cy.get('@applyEdit.all').should('have.length', 0);
              cy.then(() => expect(state, 'backing mock state after input recovery').to.deep.equal(initialState));
            }
          });
        });
    });
  }

  it('reviews an exact species code typed with choices ready and allows review cancellation', () => {
    attemptSpeciesChange('ready', 'save');
  });

  it('preserves a species edit while trees and stems are still loading', () => {
    attemptSpeciesChange('delayed tags', 'save');
  });

  it('preserves a species edit when the species lookup fails', () => {
    attemptSpeciesChange('failed species', 'save');
  });

  it('discards the typed species when the user cancels the row edit', () => {
    attemptSpeciesChange('ready', 'cancel');
  });
});
