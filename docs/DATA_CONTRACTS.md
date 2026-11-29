# Gateflow — data, state, dependency and interoperability contract

Audit date: 28 November 2026. Scope: `PillB/gategame` only; no calendar, daily/weekly/monthly menu or scheduled simulation feature exists in this game. The corresponding actual flows are first open, mission choice, design, run, pause, result, retry, share, restore and reload. See [stack inventory](STACK_INVENTORY.md), [state machines](STATE_MACHINES.md), [cross-view tests](CROSS_VIEW_CONSISTENCY.md), [audit ledger](STATE_MACHINE_AUDIT_LEDGER.md). This is a source-level architecture and test specification, not native-device certification.

## Canonical data lineage

```mermaid
flowchart TD
  URL[URL layout / beat / round / rules] --> VALID[decodeLayout + parseChallengeRound + parseChallengeScore]
  RAW[localStorage string or null] --> SAN[sanitizeLayoutGroups]
  VALID --> EDIT[layoutWorkshopReducer: two-zone edges, past, future]
  SAN --> EDIT
  EDIT --> FP[layoutFingerprint]
  EDIT --> ROUTE[summarizeLayoutAccess: A* 28 entry routes]
  EDIT --> START[startingLayout snapshot]
  EDIT --> REF[edgeRef: current canonical geometry]
  REF --> TICK[tick: 0.1 s immutable sim transition]
  ROUNDS[ROUNDS: fixed seeded arrivals / rules] --> TICK
  TICK --> SIM[Sim: agents, events, clocks, counts, faults]
  SIM --> EFFECTIVE[effectiveEdges + faults]
  EDIT --> EFFECTIVE
  EFFECTIVE --> BOARD[Board canvas]
  SIM --> PHASE[sessionPhase]
  START --> PHASE
  PHASE --> UI[Locks, buttons, header, route preview, debrief]
  SIM --> FLIGHT[flightBoardState]
  ROUNDS --> FLIGHT
  FLIGHT --> UI
  SIM --> SCORE[scoreShiftBreakdown]
  SCORE --> UI
  START --> SHARE[challenge URL / scorecard]
  EDIT --> SHARE
  SCORE --> SHARE
  EDIT --> DEC[layoutWriteDecision]
  RAW --> DEC
  EXPECT[savedRawRef + temporary/conflict flags] --> DEC
  DEC -->|write or identical| RAW
  DEC -->|conflict| CHOICE[Keep current or load saved; never change active run]
  CHOICE --> EDIT
```

## Function and data compatibility matrix

| API / producer | Input type and allowed values | Output shape / consumers | Failure or quality contract |
| --- | --- | --- | --- |
| `sanitizeLayoutGroups` / `decodeLayout` | unknown / encoded string, 15 post columns × 12 rows | `[Edge[], Edge[]]` or null, consumed by hydration, challenge import, reducer | fail closed on malformed shape, out-of-bounds, non-cardinal, duplicate physical belts or aliases; no extra geometry accepted |
| `Edge` | `{from:string,to:string}`, post IDs `x:y`, x 0..14, y 0..11 | one directed encoding of a physical connection; A*, renderer, storage, share | adjacency Manhattan distance 1; reciprocal physical duplicates forbidden; no changes to serialization |
| `layoutWorkshopReducer` | valid current `{edges,past,future}`, action edit/load/clear/undo/redo | new immutable editor snapshot; `Home`, history controls, fingerprint, route preview, effect | 20 snapshots max; no-op identical action; invalid geometry throws; new edit invalidates redo; live R06 load clears history |
| `summarizeLayoutAccess` | two-zone validated geometry | `{reachable,total,blocked,meanSteps,extraSteps,byZone}` | 28 total starts, reachable+blocked=28; 0 extra for no obstacle; null mean if none; 1 step for one detour; not passenger time/score |
| `findCorridorRoute` | grid dimensions, start cell ID, physical belts | path of cell IDs or empty array; preview and simulation | no traversed blocked crossing; path is bounded; no-route fallback to highest reachable cell, then bounded retry entries |
| `tick` | `Sim`, immutable base geometry, known round ID; DT=.1 seconds | new `Sim` or same snapshot if not running; Board, score, objective, timeline, feed, worker board | elapsed nonnegative; IDs 0..27; integer counters; FIFO; all event IDs unique within bounded feed; terminal state stops ticks; baseline scores unchanged |
| `Agent` | deterministic ID, phase, path, path progress, service time, patience | one passenger in one of 14 stages (grid/choice/walk/queue/service × 2; done/failed/turnedAway/left) | no service while walking; per-stage queueSequence assigned on arrival; no duplicate service; terminal stage immutable |
| `Sim` | agent array, events, elapsed, counters, nextSpawn, nextQueueSequence, running, faults | authoritative in-memory simulation snapshot | spawned=agents.length=active+resolved; 28=unspawned+spawned; active+unspawned=remaining; nextSpawn may be Infinity only after final arrival |
| `sessionPhase` | `{running:boolean, started:boolean, elapsed:number, finished:boolean}` from Sim and starting snapshot | editing/running/paused/finished; button guards, header, run initialization | paused at t=0 is still a started turn; completion outranks running; no mutation to `tick` or saved formats |
| `flightBoardState` | known round ID, elapsed seconds, actual integer spawned 0..28 | `{landedCount,last,next,nextSeconds}`; board timeline and announcement | first wave not landed prestart; landed iff its first actual passenger spawned; ETA rounded at tick boundaries; classic no waves |
| `scoreShiftBreakdown` | counts, scored elapsed, complete flag, repairs, queue changes, unresolved faults | numeric component ledger and integer total 0..1000 | preserve existing rules version and baselines; displayed score must equal independent engine oracle |
| `savedRecord` | localStorage string or null | integer 0..1000, defaults 0 for invalid value | reject exponent, decimal, whitespace, noncanonical, range violations; no schema migration; avoid lower sequential writes by reading latest before write |
| `layoutWriteDecision` | previous raw value, current raw value, candidate serialized layout (string/null) | write / synced / conflict | exact equality, no automatic overwrite on observed divergent data; not atomic CAS across processes |
| `withoutChallengeParameters` | current absolute URL | absolute URL with layout/beat/round/rules removed, other context preserved | idempotent; history replacement avoids navigation; after explicit save/reselection old URL must not reimport stale geometry |
| `createChallengeUrl` / `createNativeShareData` | validated G1 code, round/rules, integer score, counts | URL/share payload; clipboard or Web Share | R06 shares starting snapshot after live edit; no private ID; cancel native share does not copy automatically |

### Data quality / sensitivity

All gameplay inputs are synthetic local passenger profiles; no real passenger identity, payment or account data. `localStorage` stores JSON geometry and decimal-string per-mission scores; URL is a public self-contained challenge, not authentication, proof of identity, leaderboard or anti-cheat. Browser origin and key are the persistence boundary. Invalid/unavailable data must fall back safely and explicit saving must not falsely confirm success. Saved score parsing is stricter than before; valid v2 layouts and classic/waves-1 challenge URLs remain compatible. Scores are not server-verified.

## In-place changes and negative controls

1. Session: frozen CI timer, click Start then Pause before any tick; assert 00:00, paused header, disabled presets and Undo, hidden preflight, Resume; reset unlocks. Old elapsed-only guard fails.
2. Flight: audit each tick against independent literal schedules [0,11,22,33], [0,9], [0,7,27,34]; no landed class before first actual passenger, exact 11/22/33s despite float drift; verify existing R04/R05/R06 score and passenger counts. Old independent comparison of raw elapsed fails.
3. Storage: same-origin iframe changes local saved geometry; current canvas fingerprint must stay unchanged, editing/preset must not overwrite foreign layout, explicit Load restores validated saved geometry. Existing temporary-challenge import/edit/denied-save/explicit-save coverage remains. This demonstrates storage-event integration in Chromium, not physical two independent Safari tabs or truly simultaneous process locking.
4. URL: successful explicit Save strips old import parameters; reload restores saved geometry without old challenge; preset/mission exits strip stale provenance whether or not map remains temporary. Session comparison can remain until explicit exit/reload; no change to public challenge wire format.
5. Records: invalid raw numeric strings default 0; valid 0..1000 persist; read latest stored record before writing max. Two simultaneous read-then-writes can still race.

## State-machine coverage inventory

S-1 layout codec/import; S0 session lifecycle; S1 per-passenger phase/retry/FIFO; S2 post selection, fault flag/repair and R06 token; S3 staff/rotation/purser/clock/incident feed; S4 challenge/share/record/replay; S5 CI/release; S6 undo/redo editor; S7 personal vs temporary design provenance; S8 save conflict across browser contexts; S9 flight arrival and zero-tick session projection. These are the machines identified by source inspection; not a formal proof that the whole codebase is free of implicit states.

## Expert references and design decision log

- React [Choosing the State Structure](https://react.dev/learn/choosing-the-state-structure) and [State as a Snapshot](https://react.dev/learn/state-as-a-snapshot): derive UI from one snapshot; keep phase and flight as functions rather than extra writable booleans. Preserve `startingLayout` because it is necessary provenance, not redundant state.
- WHATWG [Web Storage](https://html.spec.whatwg.org/multipage/webstorage.html) and MDN [storage event](https://developer.mozilla.org/en-US/docs/Web/API/Window/storage_event): storage is origin-scoped; change notification is delivered to other contexts; no locking guarantee. Compare-before-write + explicit conflict UX is a bounded improvement, not transactional optimistic locking. If true concurrent durability becomes a requirement, use a single IndexedDB read-write transaction with revision checking or a supported Web Locks protocol across all writers, including migration. A server DB, connection pool or outbox has no job to do here.
- MDN [History replaceState](https://developer.mozilla.org/en-US/docs/Web/API/History/replaceState): canonicalize challenge navigation without leaving/reloading the app.
- NN/g [User Control and Freedom](https://www.nngroup.com/articles/user-control-and-freedom/) and [board-game usability](https://www.nngroup.com/articles/usability-heuristics-board-games/): reversible edits and clear recovery from mistakes; no forced pop-up that interrupts scored runs.
- Dinosaur Polo Club [Mini Metro](https://dinopoloclub.com/games/mini-metro/) and [Mini Motorways](https://dinopoloclub.com/games/mini-motorways/): related route-optimization games demonstrate a coherent planning/feedback loop. Player discussions about [discovering pause](https://www.reddit.com/r/MiniMetro/comments/11qvlck/) and [accidental road deletion / undo](https://www.reddit.com/r/MiniMotorways/comments/eg26a1/) provide qualitative, self-selected signals (not representative research on Gateflow). Preserve visible Pause/Resume and safe Undo; do not add calendar streaks based on anecdotes.
- Playtest: 5–8 uncoached players, measure first valid edit, recovery from mistake, explain access and score, complete first run, replay/challenge. No direct participant evidence collected this turn; do not infer preference or enjoyment from automation.

## Reproducible tests and release

`npm run lint`, `npm run lint:complexity`, `npm run typecheck:pages`, `npm test`, `npm run test:pages`, `node scripts/browser-smoke.mjs`, `node scripts/tick-visual-audit.mjs`. Code candidate `301ed056e4db055de0aca5fd3002b200afa33099`; hosted [run 46210521641](https://github.com/PillB/gategame/actions/runs/46210521641) initiated. Check exact final head run after documentation edits. Independent review, physical Safari/touch/VoiceOver/200% zoom/native share and novice acceptance remain open. No production deployment or live verification claimed.
