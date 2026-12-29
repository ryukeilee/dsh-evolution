# Persistent tool outcomes (M10) write budget and A/B

## Scope

P2-B/M10 persists below-threshold clean successes after a locally observed tool
failure so a collector restart does not lose the denominator. The fact is a
summary-only `tool outcome` event (target, status, count metric); no tool
payload, arguments or session text is copied, no timer or background pass is
started, and the existing SQLite schema and event transmission path are reused.

## Deterministic write budget

Scenario: 5 failures, then 20 clean successes on one target in one collector.

| Implementation | Events added after failures | Knowledge rows added after failures |
| --- | ---: | ---: |
| HEAD 149eaee | 1 (recovery) | 1 (recovery) |
| M10 | 5 (checkpoints at clean counts 1..4 + recovery at 5) | 2 (one canonical `tool outcome` row + recovery) |

After the recovery fact is written no further checkpoint is written for that
episode. Healthy targets with no failure write nothing. Same-millisecond
successes at the failure timestamp write no below-threshold checkpoint, keeping
the existing strict timing/recovery behavior. A cold/external failure episode
without a persisted checkpoint keeps the single-recovery write shape.

## Alternating A/B measurement

Method: Node `--max-old-space-size=4096`, temporary SQLite store per run,
5 failures followed by a 2 ms pause and 20 clean `tools/result` emissions
synchronously; old = HEAD 149eaee, new = M10; 7 alternating rounds per side.
Time covers the 20 successes only (marginal checkpoint/recovery cost).

| Side | Median ms (7 rounds) | Events added | Knowledge rows added |
| --- | ---: | ---: | ---: |
| old | 0.85 | 1 | 1 |
| new | 1.47 | 5 | 2 |

Raw per-round ms (old): 1.92, 0.91, 0.84, 0.85, 0.82, 0.73, 0.97.
Raw per-round ms (new): 2.34, 1.47, 1.47, 1.66, 1.35, 1.96, 1.36.

Boundary: the extra cost is bounded to at most four small SQLite commits plus
one canonical row per recovered local episode (below the recovery threshold of
5 clean successes), not per successful call over a healthy stream. This
measurement is a single-process microbenchmark on a local temporary store and
does not claim a production latency bound.
