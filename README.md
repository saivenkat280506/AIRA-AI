# AIRA: Adaptive Incident Response Agent

An incident-response assistant for SRE teams that recalls similar past incidents from [Hindsight](https://hindsight.vectorize.io) memory, ranks them with a transparent formula in application code, and has an LLM (via Groq) write the suggested fix. Built for HackwithHyderabad 3.0.

![The same incident answered without and with memory, showing the ranked past incidents](docs/screenshots/02-side-by-side.png)

**The loop:** report an incident, recall similar ones, rank them, suggest a fix, record whether it worked. That outcome changes later rankings.

## Engineering decisions

**1. The LLM never ranks.**
Candidates are scored by pure functions and handed to the model already ordered, and the UI shows each component. See [`backend/lib/scoring.ts`](backend/lib/scoring.ts).

```text
score = 0.55 * semantic similarity + 0.30 * success + 0.15 * recency (45-day half-life)
success = 0.35 * own outcome + 0.65 * (successes + 1) / (attempts + 2)
```

The second term pools every record that used the same resolution approach. Laplace smoothing stops a single 1/1 result from looking certain.

**2. Failed fixes are kept, not discarded.**
"This did not help" is retained with `success=false`, which lowers that approach's success rate. See [`frontend/app/api/feedback/route.ts`](frontend/app/api/feedback/route.ts).

**3. Memory records are written to survive extraction.**
Each record carries both metadata and `Field: value` text lines, so outcomes can be re-parsed even if metadata is dropped. Recalled facts are then merged by record ID. See [`records.ts`](backend/lib/records.ts) and [`memory.ts`](backend/lib/memory.ts).

**4. A built-in control experiment.**
The same incident is answered with and without recall, so the effect of memory is visible side by side. Confidence is capped at 0.4 without memory. See [`frontend/app/api/suggest/route.ts`](frontend/app/api/suggest/route.ts) and [`groq.ts`](backend/lib/groq.ts).

**5. Runs without API keys.**
With no Hindsight key, a local store with the same retain/recall interface is used; with no Groq key, or if a Groq call fails, a deterministic generator builds steps from the recalled records. The UI shows which backends are active. See [`fallback-memory.ts`](backend/lib/fallback-memory.ts) and [`status.ts`](backend/lib/status.ts).

## Architecture

```mermaid
flowchart LR
    UI[Next.js UI] -->|report| INC["/api/incident"]
    UI -->|suggest| SUG["/api/suggest"]
    SUG -->|recall| MEM{Memory backend}
    MEM --> H[(Hindsight Cloud)]
    MEM --> F[(Local fallback store)]
    SUG -->|score and sort| R[scoring.ts]
    R -->|ranked candidates| L[Groq or local generator]
    L --> UI
    UI -->|did it work?| FB["/api/feedback"]
    FB -->|retain outcome| MEM
    UI -->|recompute| RR["/api/rerank"]
    RR --> MEM
```

## Tech stack

| Layer | Technology | Role |
|---|---|---|
| Framework | Next.js 15 (App Router), React 19 | Pages and API routes |
| Language | TypeScript 5 | Frontend and backend |
| Styling | Tailwind CSS 4, `tw-animate-css` | Layout and theme |
| Components | shadcn/ui, Radix UI, `class-variance-authority`, Lucide | UI primitives and icons |
| Memory | `@vectorize-io/hindsight-client` | `retain()` and `recall()` |
| LLM | `groq-sdk` (default model `llama-3.3-70b-versatile`) | Phrasing suggestions as JSON |
| Storage | SQLite (`node:sqlite`) | Incidents and the local memory store |
| Tooling | ESLint, `tsx`, `node:test`, GitHub Actions, `playwright-core` | Lint, tests, CI, browser smoke test |

## Quickstart

Requires Node.js 22.13 or newer. API keys are optional.

```bash
npm install
cp .env.example frontend/.env.local   # only if you have keys; skip this line otherwise
npm run seed                          # load the synthetic demo incidents
npm run dev                           # http://localhost:3000
```

Keep the file in `frontend/`: Next.js reads `.env.local` from there, not from the repository root.

| Variable | Default | Purpose |
|---|---|---|
| `GROQ_API_KEY` | none | Enables Groq |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | Model name |
| `HINDSIGHT_API_KEY` | none | Enables Hindsight Cloud memory |
| `HINDSIGHT_API_URL` | `https://api.hindsight.vectorize.io` | API endpoint |
| `HINDSIGHT_BANK_ID` | `sre-incidents` | Memory bank |
| `MEMORY_BACKEND` | `auto` | `auto`, `hindsight` or `fallback` |
| `LLM_BACKEND` | `auto` | `auto`, `groq` or `fallback` |
| `DEMO_FALLBACK` | off | `1` forces both local fallbacks |

### Try it

1. On the dashboard, click **Prefill demo**, then **Report incident**.
2. Compare the answers with and without memory, and inspect the score breakdown.
3. Click **This fixed it** and watch the ranking get recomputed.
4. Report the same incident again. The retained experience is now a candidate.

The seed data is 15 synthetic incidents, including three similar Redis timeout scenarios with different outcomes, so there is something to choose between.

### Commands

```bash
npm run verify              # typecheck, lint, test, build
npm test                    # node:test suite, offline
npm run seed -- --force     # reset the local store, or retain again into Hindsight
npm run seed -- --reset     # Hindsight: delete the bank and reseed

# Browser smoke test (needs Chrome and a server on port 3100)
npm run build && npm run start:3100
npm run smoke               # in a second terminal
```

Stop `npm run dev` before building; both use the same `.next` directory.

## Screenshots

| Dashboard | Ranking shift |
|---|---|
| ![Dashboard](docs/screenshots/01-dashboard.png) | ![Ranking shift after feedback](docs/screenshots/03-ranking-shift.png) |

| Memory just learned | Mobile |
|---|---|
| ![Memory page](docs/screenshots/04-memory-just-learned.png) | ![Mobile dashboard](docs/screenshots/06-dashboard-mobile.png) |

## Project structure

```text
frontend/app/          Pages and API routes (incident, suggest, feedback, rerank, memory)
frontend/components/   Dashboard, incident detail, ranking panels, UI primitives
backend/lib/           Memory, scoring, LLM, fallbacks, seed data, types
backend/scripts/       Seeding and smoke test
docs/screenshots/      App screenshots
tests/                 node:test: scoring, parsing, API routes
medium/ sowjanya/ sruthi/   Screenshot sets for companion articles
```

## Limitations

- **A hackathon prototype, not a production tool.** There is no user login. POST routes validate input and are rate limited; an optional `AIRA_WRITE_SECRET` header makes the bundled UI read-only unless a proxy adds it.
- **Fallbacks are stand-ins.** Local recall is word overlap, not semantic search. Without Groq, steps are copied from recalled records, or marked as generic triage.
- **A failing Hindsight call does not switch to the local store.** The suggestion is generated without memory and a notice is shown.
- **New fixes cannot be taught from the web UI.** Send `resolutionSteps` to `POST /api/feedback`.
- **Needs a persistent disk.** SQLite in `.data/` does not work on serverless hosting such as Vercel.
- **Not evaluated.** Ranking weights were chosen by hand, and there is no benchmark of suggestion quality.

## Companion write-ups

Screenshot sets prepared for the [Medium](medium/README.md), [Sowjanya](sowjanya/README.md) and [Sruthi](sruthi/README.md) write-ups about this project.
