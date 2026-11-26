# Offline buying-signal classifier

This experiment trains a seven-class logistic regression on word unigram and
bigram TF-IDF features. It predicts one buying signal per customer turn.
Salesperson turns always receive the neutral label, matching the API contract.
The app continues to use rules-v0.2 for live analysis and coaching.

## Reproduce the comparison

From the repository root with the development environment active, run:

```sh
python -m pip install -e ".[dev,ml]"
PYTHONPATH=backend python ml/signal_classifier/experiment.py --output /tmp/signal-comparison.json
python -m pytest ml/signal_classifier/test_experiment.py backend/tests/test_evaluation.py
```

The command fits a fresh model in memory and evaluates both predictors on the
same turns. The [saved report](comparison_v1.json) includes dataset hashes,
library version and confusion matrices (rows are expected labels, columns are
predictions). Macro F1 averages labels with support in that evaluation set.
The experiment uses only the speaker and text at prediction time.

## Data and results

The [synthetic corpus](synthetic_v1.jsonl) contains eight fictional scenarios,
each with one customer turn per signal. Six scenarios supply 42 training turns.
Map conservation and studio scheduling supply 14 validation turns. The split
was assigned before fitting. The experiment rejects scenario families crossing
splits and exact normalized text overlap with the existing benchmarks. Semantic
overlap can still occur. All labels are provisional and AI-authored.

| Correct signals | TF-IDF classifier | Live rules |
|---|---:|---:|
| Two new validation scenarios | 8/14 | 4/14 |
| Sales signals v1.1 | 35/60 | 47/60 |
| Decision timing development cases | 6/12 | 12/12 |

On the new validation scenarios the classifier recognized both purchase requests
and both refusals but missed both information requests and both deferrals.
On the timing cases it detected four of six deferrals and misclassified all
four neutral controls. Those timing cases previously informed the live rules.
The sales benchmark includes four salesperson turns handled by both speaker gates.

These scores measure signal classification on small synthetic datasets. The
experiment does not generate objection labels, supporting excerpts or coaching
advice. Keep the current rules in the app. Before considering a live trial,
evaluate on new human-labeled scenario families, including neutral statements
and questions that use vocabulary associated with orders or delays.

## Score a fresh independent review

Give the reviewer the [standalone labeling guide](REVIEW.md). After they finish,
run the comparison from the repository root with their local file:

```sh
PYTHONPATH=backend python ml/signal_classifier/experiment.py \
  --review /tmp/review.jsonl --output /tmp/review-scores.json
```

The `external_review` section gives counts and confusion matrices for both
predictors. Each entry in `misses` identifies a turn by its one-based position
among nonblank input records, with the expected signal and both predictions.
The report records the input file hash and omits transcript text. Review turns
are scored after fitting. Exact normalized repeats within the review or across
the existing training, validation and benchmark sets are rejected. A reviewer
still has to judge whether a scenario is genuinely new.
