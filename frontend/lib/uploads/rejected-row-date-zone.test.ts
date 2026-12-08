import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const PROBE_PATH = path.join(__dirname, 'rejected-row-date-zone-probe.ts');
const VITE_NODE_PATH = path.join(process.cwd(), 'node_modules/vite-node/vite-node.mjs');
const VITE_CONFIG_PATH = path.join(process.cwd(), 'vitest.config.mts');
const PROBE_TIMEOUT_MS = 60000;
const REJECTED_FILE_DATE = '2024-06-15';

const SERVER_ZONE = { name: 'UTC', offsetMinutes: 0 };
const BROWSER_ZONES = [
  { name: 'America/Los_Angeles', offsetMinutes: 420 },
  { name: 'Asia/Singapore', offsetMinutes: -480 }
];

interface ProbeOutput {
  timezoneOffsetMinutes: number;
  responseBody: string;
  serverRejected: string | null;
  browserRejected: string | null;
}

function runProbeInZone(zone: { name: string; offsetMinutes: number }, role: 'server' | 'browser', responseBody = ''): ProbeOutput {
  const probe = spawnSync(process.execPath, [VITE_NODE_PATH, '--config', VITE_CONFIG_PATH, PROBE_PATH, role, responseBody], {
    env: { ...process.env, TZ: zone.name },
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS
  });
  expect(probe.status, `${role} probe in ${zone.name}: ${probe.stderr}`).toBe(0);
  const output = JSON.parse(probe.stdout.trim().split('\n').pop() ?? '');
  expect(output.timezoneOffsetMinutes, `${role} probe really ran in ${zone.name}`).toBe(zone.offsetMinutes);
  return output;
}

describe('a rejected row keeps the day in the file when the server and the browser are in different time zones', () => {
  const serverResponseBody: string = runProbeInZone(SERVER_ZONE, 'server').responseBody;

  it('sends the day as plain text, not as a UTC timestamp', () => {
    const { failingRows } = JSON.parse(serverResponseBody);
    console.log(`[server in ${SERVER_ZONE.name}] failingRows over the wire: ${serverResponseBody}`);
    expect(failingRows.map((row: { date: string }) => row.date)).toEqual([REJECTED_FILE_DATE]);
  });

  it.each(BROWSER_ZONES)('records the day of a server-rejected row and of a browser-rejected row from a browser in $name', browserZone => {
    const requestDates = runProbeInZone(browserZone, 'browser', serverResponseBody);
    console.log(`[browser in ${browserZone.name}] request dates: ${JSON.stringify(requestDates)}`);
    expect(requestDates.serverRejected, 'row rejected by the server').toBe(REJECTED_FILE_DATE);
    expect(requestDates.browserRejected, 'row rejected by the browser, holding a local Date').toBe(REJECTED_FILE_DATE);
  });
});
