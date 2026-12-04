# Kreoda agent benchmark

Started: 2026-12-04T20:57:32.350Z
Result: **0/1** (0.0%)
Holdout: 0/0

| Task | Category | Difficulty | Result | Time | Notes |
|---|---|---|---|---|---|
| P01-box Precision box | primitives | easy | FAIL | 0.00 s | BLOCKED_NO_PROVIDER |

## Category pass rates

| Category | Passed | Total | Rate |
|---|---|---|---|
| primitives | 0 | 1 | 0.0% |

## Notes

- BLOCKED: no live LLM provider configured. Set KREODA_LLM_BASE_URL/KREODA_LLM_MODEL (and optional KREODA_LLM_API_KEY), then run: kreoda bench agent --provider openai.
- No agent result is fabricated. Kernel results are unaffected and reproducible.