/**
 * Default `@/lib/schema-existence` mock for the integration run.
 *
 * Every site-scoped route passes through `withRouteAuthz`, which asks whether the
 * requested schema exists on the server. The route integration suites stub
 * ConnectionManager with a QUEUE of `executeQuery` responses, so a real lookup
 * would consume the first queued row and shift every later assertion.
 *
 * Default here is "every schema exists" (findUnknownSchemaResponse resolves null). A suite that needs the real lookup
 * calls `vi.unmock('@/lib/schema-existence')` itself; it is proven against real
 * MySQL in unknown-schema-route.integration.test.ts, and the wrapper behavior in
 * lib/route-authz.test.ts.
 *
 * Mirrors the unit-side default in tests/mocks/db-mocks.ts.
 */

import { vi } from 'vitest';

vi.mock('@/lib/schema-existence', async origImport => {
  const actual = await origImport<typeof import('@/lib/schema-existence')>();
  return {
    ...actual,
    findUnknownSchemaResponse: vi.fn(async () => null)
  };
});
