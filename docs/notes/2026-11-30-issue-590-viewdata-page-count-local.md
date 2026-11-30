# Issue #590 step 1, local half: View Data page statement vs count statement

Measured 2026-11-30 on the local Docker MySQL (8.0.36, 256 MB buffer pool, AC power, load average about 4, no other
suite running). **Local numbers choose a direction only.** The live Mpala timing in step 1 is still to be run.

## Verdict

- The count statement is 33% to 59% of each rows request locally, so step 2 (split the count from the rows) passes
  its "at least 30% of the pair" bar on local data.
- Page 0 on the default sort reads the whole scope and sorts it (430,078 rows read to return 50), so the premise of
  step 3 (index-ordered default page) holds locally.
- Both statements are fast in absolute terms here (60 to 180 ms). Whether either change is worth shipping depends on
  the live split, where full-scope reads have measured roughly ten times slower.

## Command

`cd frontend && npm run bench:viewdata-page-count` (`tests/benchmarks/viewdata-page-count.benchmark.ts`).

It seeds one census of 412,500 `measurementssummary` rows (1 in 100 without a date, 30 distinct dates, 1 in 25 with an
unresolved error, 1 in 10 not validated), settles InnoDB, then for each case runs the page statement and the count
statement alternately: 1 warm-up and 5 measured calls each. Every call asserts the rows came back (50 rows; a stable
total). Rows read is the sum of the session `Handler_read%` counters for one execution.

## Results (median of 5, range in brackets, ms)

| Case | Page statement | Rows read | Count statement | Rows read | Count share of pair |
|---|---:|---:|---:|---:|---:|
| Default sort, page 0 | 61 (59–61) | 430,078 | 89 (88–90) | 825,002 | 59% |
| Default sort, last page (8,249) | 96 (94–97) | 430,606 | 88 (88–90) | 825,002 | 48% |
| Show = with errors, page 0 (49,500 rows) | 105 (104–107) | 817,830 | 94 (93–95) | 800,254 | 47% |
| Sorted by tree tag, page 0 | 179 (174–184) | 430,066 | 89 (88–90) | 825,002 | 33% |

A first run minutes earlier gave the same medians within 3 ms.

## What bounds each number

- **Page statement:** `EXPLAIN ANALYZE` shows `Sort: (vft.MeasurementDate is null), vft.MeasurementDate,
  vft.CoreMeasurementID` over the whole scope in every case, including page 0. No index supplies the order.
- **Count statement:** it reads about two index entries per row of the scope (825,002 for 412,500 rows) whatever the
  page or sort, and is repeated on every page turn and sort change.

## Not measured

- The live split (Mason, read-only).
- A filtered or searched request, and the Stem status filter.
- A census spread over several `CensusID`s.
