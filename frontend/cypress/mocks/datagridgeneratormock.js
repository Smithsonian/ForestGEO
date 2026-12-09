// The real package pulls exceljs and its node: imports into the browser bundle; the app uses only randomId.
export const randomId = () => `mock-id-${Math.random().toString(36).slice(2)}`;
