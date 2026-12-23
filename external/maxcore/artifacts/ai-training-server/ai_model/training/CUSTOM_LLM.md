# MaxCore Custom Transformer Candidate

## Model design

The candidate is a decoder-only causal transformer with a lossless UTF-8 byte
tokenizer (256 byte values plus padding, BOS, and EOS), learned positional
embeddings, pre-normalized multi-head causal attention, residual connections,
and a two-layer feed-forward block. The default design has width 256, six
blocks, eight attention heads, expansion factor four, and a 1,024-byte context.
The context and output budgets count UTF-8 bytes, not words or tokenizer
subwords. The model is randomly initialized; it has no imported pretrained
weights and makes no quality claim.

Configuration is bounded by `CustomContentTransformer`: context 128–4,096,
width 128–1,024, layers 1–16, heads 1–32, expansion 1–8, and an estimated
single-batch working set no larger than 8 GiB. Incremental inference keeps
request-local key/value state. It never truncates a prompt to fit.

## Training and data admission

Run `python -m ai_model.training.candidate_custom_llm` from this service
directory. The script requires a corpus and a separately frozen holdout, each
pinned by SHA-256, and a bounded step count. Smoke runs need a unique run ID;
signed owner/simulator runs use the internal admission manager's run ID. The
script always selects manual reverse-mode training through MaxCore's software
DigitalGPU backend; it cannot opt into Torch autograd or an external model API.

The custom path admits only:

- the exact, locally authored smoke fixtures, which remain `smoke_only`;
- owner/admin or simulator records with valid MaxCore signed rights receipts,
  submitted through the parent-managed internal admission flow.

Corpus license labels alone do not authorize training. Generic third-party,
scraped, private, mixed, public-observation, or unverified records are rejected.
Public observations must use MaxCore's separate public-live curriculum. The
trainer pins the complete corpus bytes, checks for holdout overlap, and records
the corpus, manifest, checkpoint, model configuration, seed, backend scope, and
training measurements in the candidate run.

Example bounded smoke run:

```bash
python -m ai_model.training.candidate_custom_llm \
  --corpus /path/to/corpus.json --corpus-sha256 <sha256> \
  --holdout /path/to/frozen-holdout.json --holdout-sha256 <sha256> \
  --run-id custom-smoke-001 --steps 1 \
  --context-bytes 128 --width 128 --layers 2 --heads 4 --expansion 2
```

Use only inputs admitted by the data policy above. The smoke fixture does not
train or evaluate general language quality.

For signed owner/simulator input, omit `--run-id`; the existing internal
admission manager allocates the run ID and certifies the completed artifact
bundle. The frozen holdout must also include
`"source":"separate-synthetic-holdout-v1"`, an integer `cycle`, and a non-empty
`expected` value for each case. A direct run ID cannot bypass this parent-owned
admission step.

## Evaluation and release

Run `python -m ai_model.training.candidate_benchmark` with the candidate
checkpoint, its frozen holdout protocol, the protocol SHA-256, and an output
path outside training, corpus, and weight directories. The report binds each
raw generated output to the candidate checkpoint and protocol. It is an
unreleased diagnostic report, not an acceptance score or quality claim.

`candidate_registry` keeps runtime-only candidates separate from active
serving. Serving selection still requires the existing independent frozen
evaluation, rights and safety review, signed reviewer decision, and operator
trust policy. This script does not register or promote a candidate.

## Backend limitation

The repository's DigitalGPU implementation is software-backed: candidate
numerical operations go through the DigitalGPU dispatch layer while tensors
are used as CPU storage. This proves the isolated software DigitalGPU path, not
physical GPU acceleration or a production-target run. Those target checks remain
unverified until run on the actual supported target.
