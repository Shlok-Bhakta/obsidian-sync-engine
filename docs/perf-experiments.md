# Sync performance experiments

Run harness: `cd plugin && npm run test:perf`

Run full tests: `cd plugin && npm test`

## Baseline (harness, flags off / legacy behavior)

| Scenario | Metric | Value | Target |
|----------|--------|-------|--------|
| typingBurst | outbox rows / 1000 chars | 1000 | <50 |
| typingBurst | state writes / 1000 chars | 1000 | <10 |
| typingBurst | wall ms / 1000 chars (baseline) | ~300ms local | >50% vs baseline with defaults |
| typingBurst | wall ms / 1000 chars (defaults) | ~15ms local | >50% vs baseline with defaults |
| startupReconnectSim | startup syncs / 5 disconnects | 5 | 0 |
| indexerModifyStorm | vault reads / 20 modifies (open doc) | 20 | 0 |

## EXP-defaults: DEFAULT_SYNC_PERF_FLAGS (Batch 1+2)

- Date: 2026-05-21
- Flags: see `plugin/src/syncPerfFlags.ts` `DEFAULT_SYNC_PERF_FLAGS`
- typingBurst: rows 1000→~1-5 (editor debounce), stateWrites 1000→≤2 (state coalescer)
- startupReconnectSim: startup 5→0, catchup 5
- indexerModifyStorm: reads 20→0 when doc open
- Verdict: **KEEP** (defaults on)

## Experiment template

```markdown
## EXP-NNN: title
- Date, commit:
- Flags: { ... }
- typingBurst: rows X→Y, stateWrites X→Y, ms X→Y
- startupReconnectSim: startup X→Y
- indexerModifyStorm: reads X→Y
- Verdict: KEEP | KILL
```

## Field checklist (manual)

- [ ] Phone: large vault open → UI usable within 30s; no bootstrap loop
- [ ] Phone: 10× background/foreground → no stuck spinner
- [ ] Laptop: 60s fast typing in large note → fan not sustained
- [ ] Two-device: concurrent edit still merges
