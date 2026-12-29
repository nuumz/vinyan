# Learning benchmark

Answers one question: **does Vinyan do better on new tasks because of what it learned on earlier ones?**

## Run it

```bash
# Self-check with simulated models. Free, about a minute.
bun run bench:learning

# Real models, from ANTHROPIC_API_KEY or OPENROUTER_API_KEY. Costs money.
bun run bench:learning --real --max-tokens 8000000 --out bench-results/
```

| Option | Default (self-check / real) | Meaning |
|---|---|---|
| `--train` | 10 / 25 | training tasks per task type (5 types) |
| `--held-out` | 4 / 8 | held-out tasks per task type |
| `--repeats` | 1 / 3 | independent training runs |
| `--max-tokens` | none / required | the run stops here and the report says it is incomplete |
| `--out` | none / required | folder for the report and the raw results, saved after every finished pair of tasks |

The cap is checked before each model call, so calls already running can go slightly over it.

**Before paying for a full run**, do a small one (`--train 1 --held-out 1 --repeats 1`) and multiply its token use.
With simulated models a training task takes about 10,000 tokens and a pair of held-out tasks about 20,000. At the
defaults for real models that makes about 6 million. Real models will differ, mostly by how often they need a retry.

## How it works

1. **Train.** Vinyan solves the training tasks one after another. Traces, sleep cycles and skills are the production
   ones, with the production thresholds.
2. **Evaluate.** Every held-out task is solved twice, each time in a fresh copy of the trained workspace: once with
   `.vinyan/` (learning on) and once without it (off). That folder holds everything Vinyan learned, so this switches
   all learning at once.
3. **Grade.** Hidden checks run the resulting function. Neither the model nor Vinyan's oracles see them (A1).

Each task type hides a project convention that its goal does not mention, for example "round up to whole cents". A
test in the workspace enforces it. Someone new gets it wrong at first; someone who learned it gets it right at once.

## Read the report

- **Verdict** is about one measure, fixed in advance: is the *first* change proposed right? Later ones have seen the
  test output, which gives the convention away with or without learning. It is `improved` or `worse` only below p = 0.05.
- **Right in the end, changes proposed, tokens** show what the difference is worth.
- **What was learned** tells "it learned nothing" from "it learned, but that did not help".
- **Warnings** at the top say when a result must not be taken at face value.

The self-check evaluates three simulated models that train alike. One follows what was learned, one ignores it and one
does the opposite. The benchmark is only to be trusted if it reports an improvement, no difference and harm. That proves
the instrument, and **nothing about what learning is worth with real models**.

## Limits

- Five small, single-file task types. A result holds for tasks like these, not for programming in general.
- Conventions are repeated for every task of a type, which favours learning. An improvement here is necessary, not
  sufficient, for learning to be useful in real work.
- Only the test oracle is on. With the type and dependency oracles on as well, a failing test next to a passing type
  check is a contradiction, and Vinyan escalates without recording the attempt as a failure. Learning then has no
  failed approach to compare with.
- Real-model runs have not been tried yet.
