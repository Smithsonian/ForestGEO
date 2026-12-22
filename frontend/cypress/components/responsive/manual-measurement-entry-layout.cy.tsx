import React from 'react';
import { LocalizationProvider } from '@mui/x-date-pickers';
import { AdapterMoment } from '@mui/x-date-pickers/AdapterMoment';
import MultilineModal from '@/components/datagrids/applications/multiline/multilinemodal';
import { useAppStore } from '@/config/store/appstore';
import { mountInAppTheme } from './support';

const DESKTOP = { width: 1280, height: 1000 };
const NARROW = { width: 900, height: 1000 };
const SHORT_DESKTOP = { width: 1280, height: 600 };
const CLASSIC_SCROLLBAR_PX = 15;
const ROWS_THAT_NEED_A_VERTICAL_SCROLLBAR = 14;
const HEADERS = ['Actions', 'Tree Tag', 'Stem Tag', 'Species Code', 'Quadrat Name', 'X', 'Y', 'DBH', 'HOM', 'Date', 'Codes', 'Description'];
const TYPED_VALUES = { tag: 'WE0001', spcode: 'ACERRU' };
const SORTED_FIELDS = ['stemtag', 'quadrat', 'hom', 'description'];
const FILTERED_FIELDS = ['stemtag', 'quadrat', 'description'];
const SUBPIXEL_TOLERANCE_PX = 0.5;
const DIALOG = '[role="alertdialog"]';
const HEADER_TITLE = `${DIALOG} .MuiDataGrid-columnHeaderTitle`;
const FILTER_BUTTON = 'button[aria-label="Show filters"]';
const SORT_BUTTON = 'button[aria-label="Sort"]';
const FILTER_PANEL = '.MuiDataGrid-filterForm';

function forceClassicScrollbars() {
  cy.document().then(document => {
    const style = document.createElement('style');
    style.textContent = `::-webkit-scrollbar { width: ${CLASSIC_SCROLLBAR_PX}px; height: ${CLASSIC_SCROLLBAR_PX}px; }`;
    document.head.appendChild(style);
  });
}

function openMeasurementsForm({ width, height }: { width: number; height: number }) {
  cy.viewport(width, height);
  cy.intercept('**/api/**', { body: {} });
  cy.intercept('**/api/fetchall/attributes/**', { body: [{ Code: 'A' }] });
  cy.intercept('**/api/fetchall/trees/**', { body: [{ TreeTag: 'WE0001', CensusID: 3 }] });
  cy.intercept('**/api/fetchall/stems/**', { body: [{ StemTag: '1', CensusID: 3 }] });
  cy.intercept('**/api/fetchall/quadrats/**', { body: [{ QuadratName: 'Q01', PlotID: 1, IsActive: 1 }] });
  cy.intercept('**/api/fetchall/species/**', { body: [{ SpeciesCode: 'ACERRU' }] });
  useAppStore.setState({
    currentSite: { siteID: 1, siteName: 'Layout Site', schemaName: 'forestgeo_layout' },
    currentPlot: { id: 1, plotID: 1, plotName: 'Layout Plot', numQuadrats: 1 },
    currentCensus: { plotID: 1, plotCensusNumber: 1, censusIDs: [3], dateRanges: [{ censusID: 3 }], description: 'Layout census', isActive: true }
  });
  mountInAppTheme(
    <LocalizationProvider dateAdapter={AdapterMoment}>
      <MultilineModal isManualEntryFormOpen handleCloseManualEntryForm={() => undefined} formType="measurements" />
    </LocalizationProvider>
  );
  cy.contains('button', 'New Row').click();
}

function isInside(line: DOMRect, box: DOMRect) {
  return (
    line.left >= box.left - SUBPIXEL_TOLERANCE_PX &&
    line.right <= box.right + SUBPIXEL_TOLERANCE_PX &&
    line.top >= box.top - SUBPIXEL_TOLERANCE_PX &&
    line.bottom <= box.bottom + SUBPIXEL_TOLERANCE_PX
  );
}

function isCovering(icon: DOMRect, line: DOMRect) {
  return (
    Math.min(icon.right, line.right) - Math.max(icon.left, line.left) > SUBPIXEL_TOLERANCE_PX &&
    Math.min(icon.bottom, line.bottom) - Math.max(icon.top, line.top) > SUBPIXEL_TOLERANCE_PX
  );
}

function ancestorsFromTitleToColumnHeader(title: HTMLElement): HTMLElement[] {
  const columnHeader = title.closest<HTMLElement>('[role="columnheader"]')!;
  const ancestors: HTMLElement[] = [];
  for (let element: HTMLElement | null = title; element; element = element.parentElement) {
    ancestors.push(element);
    if (element === columnHeader) break;
  }
  return ancestors;
}

function expectReadableHeaders($titles: JQuery<HTMLElement>) {
  const titles = $titles.toArray();
  expect(
    titles.map(title => title.textContent),
    'header titles in order'
  ).to.deep.equal(HEADERS);
  const unreadableLines = titles.flatMap(title => {
    if (!title.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [`${title.textContent}: not visible`];
    const clippingBoxes = ancestorsFromTitleToColumnHeader(title).map(element => element.getBoundingClientRect());
    const visibleIcons = Array.from(title.closest('[role="columnheader"]')!.querySelectorAll('button svg'))
      .filter(icon => getComputedStyle(icon).visibility === 'visible' && getComputedStyle(icon.closest('button')!).opacity !== '0')
      .map(icon => icon.getBoundingClientRect());
    const text = title.ownerDocument.createRange();
    text.selectNodeContents(title);
    const visibleLines = Array.from(text.getClientRects()).filter(line => line.width > 0 && line.height > 0);
    if (visibleLines.length === 0) return [`${title.textContent}: no text line with a visible area`];
    return visibleLines.flatMap(line => {
      const problems = [
        ...(clippingBoxes.every(box => isInside(line, box)) ? [] : ['cut off']),
        ...(visibleIcons.some(icon => isCovering(icon, line)) ? ['covered by an icon'] : [])
      ];
      const position = `${line.left.toFixed(1)}-${line.right.toFixed(1)} x ${line.top.toFixed(1)}-${line.bottom.toFixed(1)}`;
      return problems.map(problem => `${title.textContent}: line at ${position} ${problem}`);
    });
  });
  expect(unreadableLines.join('; '), 'unreadable headers').to.equal('');
}

describe('Manual measurement entry layout (#639)', () => {
  it('offers the matching active quadrat in the entry form', () => {
    openMeasurementsForm(DESKTOP);
    const cell = `${DIALOG} [role="row"][data-id] [data-field="quadrat"]`;
    cy.get(cell).dblclick();
    cy.get(`${cell} input`).type('Q');
    cy.contains('[role="option"]', 'Q01').click();
    cy.get(`${cell} input`).should('have.value', 'Q01');
  });

  it('keeps the last column inside the grid with two classic scrollbars and many rows at 1280px', () => {
    forceClassicScrollbars();
    openMeasurementsForm(SHORT_DESKTOP);
    for (let rowCount = 1; rowCount < ROWS_THAT_NEED_A_VERTICAL_SCROLLBAR; rowCount += 1) {
      cy.get(`${DIALOG} [role="row"][data-id]`).should('have.length', rowCount);
      cy.contains('button', 'New Row').click();
    }
    cy.get(`${DIALOG} [role="row"][data-id]`).should('have.length', ROWS_THAT_NEED_A_VERTICAL_SCROLLBAR);
    cy.get(DIALOG).should($dialog => {
      const dialogScrollbar = $dialog[0].offsetWidth - $dialog[0].clientWidth;
      expect(dialogScrollbar, 'the dialog shows a classic vertical scrollbar').to.equal(CLASSIC_SCROLLBAR_PX);
    });
    cy.get(`${DIALOG} .MuiDataGrid-virtualScroller`).should($scroller => {
      const visibleRight = $scroller[0].getBoundingClientRect().left + $scroller[0].clientWidth;
      const lastColumnRight = $scroller[0].querySelector('[role="columnheader"][data-field="description"]')!.getBoundingClientRect().right;
      expect(lastColumnRight, `Description ends at ${lastColumnRight}px of ${visibleRight}px visible`).to.be.at.most(visibleRight + SUBPIXEL_TOLERANCE_PX);
    });
    cy.get(`${DIALOG} .MuiDataGrid-scrollbar--horizontal`).should('not.exist');
  });

  it('shows every header in full, side by side, at 1280px', () => {
    openMeasurementsForm(DESKTOP);
    cy.get(HEADER_TITLE).should($titles => {
      expectReadableHeaders($titles);
    });
    cy.get(`${DIALOG} .MuiDataGrid-scrollbar--horizontal`).should('not.exist');
  });

  SORTED_FIELDS.forEach(field => {
    it(`shows every header in full with ${field} sorted and its editor open at 1280px`, () => {
      openMeasurementsForm(DESKTOP);
      cy.get(`${DIALOG} [role="columnheader"][data-field="${field}"]`).click(3, 3).should('have.attr', 'aria-sort', 'ascending');
      cy.get(`[role="row"][data-id] [data-field="${field}"]`).dblclick();
      cy.get(`[role="row"][data-id] [data-field="${field}"] input`).should('exist');
      cy.get(HEADER_TITLE).should(expectReadableHeaders);
    });
  });

  FILTERED_FIELDS.forEach(field => {
    it(`shows every header in full with ${field} filtered, then also sorted, and its editor open at 1280px`, () => {
      const header = `${DIALOG} [role="columnheader"][data-field="${field}"]`;
      openMeasurementsForm(DESKTOP);
      cy.get(`${header} .MuiDataGrid-menuIconButton`).click({ force: true });
      cy.contains('[role="menuitem"]', 'Filter').click();
      cy.get('.MuiDataGrid-filterFormOperatorInput [role="combobox"]').trigger('mousedown', { button: 0 });
      cy.contains('[role="option"]', 'is empty').click();
      cy.get('body').type('{esc}');
      cy.get(header).should('have.class', 'MuiDataGrid-columnHeader--filtered');
      cy.get(HEADER_TITLE).should(expectReadableHeaders);
      cy.get(header).click(3, 3).should('have.attr', 'aria-sort', 'ascending');
      cy.get(`${header} ${FILTER_BUTTON}`).click();
      cy.get(FILTER_PANEL).should('exist');
      cy.get(header).should('have.attr', 'aria-sort', 'ascending');
      cy.get('body').type('{esc}');
      cy.get(FILTER_PANEL).should('not.exist');
      cy.get(`${header} ${SORT_BUTTON}`).click();
      cy.get(header).should('have.attr', 'aria-sort', 'descending');
      cy.get(FILTER_PANEL).should('not.exist');
      cy.get(`[role="row"][data-id] [data-field="${field}"]`).dblclick();
      cy.get(`[role="row"][data-id] [data-field="${field}"] input`).should('exist');
      cy.get(header).should('have.class', 'MuiDataGrid-columnHeader--filtered').and('have.attr', 'aria-sort', 'descending');
      cy.get(HEADER_TITLE).should(expectReadableHeaders);
    });
  });

  Object.entries(TYPED_VALUES).forEach(([field, value]) => {
    it(`shows ${value} in full in the open ${field} editor at 1280px`, () => {
      openMeasurementsForm(DESKTOP);
      cy.get(`[role="row"][data-id] [data-field="${field}"]`).dblclick();
      cy.get(`[role="row"][data-id] [data-field="${field}"] input`)
        .type(value)
        .should($input => {
          expect($input.val()).to.equal(value);
          expect($input[0].scrollWidth, `${value} needs ${$input[0].scrollWidth}px of ${$input[0].clientWidth}px`).to.be.at.most($input[0].clientWidth);
        });
    });
  });

  it('scrolls the grid, not the page or the dialog, at 900px', () => {
    openMeasurementsForm(NARROW);
    cy.get(`${DIALOG} .MuiDataGrid-scrollbar--horizontal`).should('exist');
    cy.get(DIALOG).should($dialog => {
      expect($dialog[0].scrollWidth, 'dialog content width').to.be.at.most($dialog[0].clientWidth);
      const page = $dialog[0].ownerDocument.documentElement;
      expect(page.scrollWidth, 'page content width').to.be.at.most(page.clientWidth);
    });
  });
});
