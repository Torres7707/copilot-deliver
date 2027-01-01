# Order Export

## Contract

Export controls are deterministic for the visible order list.

## Acceptance Criteria

| AC | Requirement |
| --- | --- |
| AC-1 | Summary bar shows visible row count and total amount. |
| AC-2 | Export control downloads rows.csv in visible row order. |
| AC-3 | CSV parses commas, quotes, and newlines. |
| AC-4 | Empty, loading, 403, and 500 states are explicit. |

## Out of Scope

- Server-side export scheduling.
