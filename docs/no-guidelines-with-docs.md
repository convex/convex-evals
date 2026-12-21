# No guidelines, with bundled docs

`no_guidelines_with_docs` measures how well a model writes Convex code when it
has the docs that ship in the `convex` npm package, the way a coding agent
does in a fresh project. It replaced `no_guidelines_with_web` on the periodic
schedule in December 2026.

## What the model gets

- The ordinary no-guidelines prompt.
- After the coding standards, where the old guidelines sat: the AGENTS.md block
  `npx convex dev` writes (`runner/models/bundledDocsPointer.md`) and the full
  text of `node_modules/convex/docs/what-to-use-when.md`, the page that block
  tells agents to read first.
- A `read_doc` tool. It reads any page in `node_modules/convex/docs/` and the
  READMEs of the 21 component packages the entry page names, up to four paths
  a call, two rounds and 36,000 characters per answer. Asking for the entry
  page again is free and returns "already shown".
- On the third step tools are off, and the model is told its lookups are used
  up and to write its answer. Without that message weaker models wrote a tool
  call as their answer.

## Pinned files

`BUNDLED_DOCS_MANIFEST` in `runner/models/bundledDocs.ts` pins convex 1.52.0
and each README package by npm integrity hash. The runner downloads them from
the npm registry before a run starts, checks every hash, and checks the entry
page and pointer block against sha256 values in the same file. Nothing is
installed or executed.

Each eval's usage records `bundledDocs`: the convex version, the manifest
hash, the pages read and how many lookup rounds the model used.

The docs are not part of the shared benchmark version, so changing them
doesn't mint a new benchmark. Moving to a newer convex release changes what
this condition's scores mean, so do it in its own PR and note the date.

## Local runs

```bash
MODELS=anthropic/claude-haiku-5.5 TEST_FILTER=007-components/019 \
  EVALS_EXPERIMENT=no_guidelines_with_docs DISABLE_CONVEX_REPORTING=1 \
  bun run runner/index.ts
```

Set `BUNDLED_DOCS_CACHE` to keep the downloaded files somewhere other than the
system temp folder.

## Background

A December 2026 test on four models, all 124 evals, scored higher with these
docs than both without guidelines and with web access. Gains were biggest on
weaker models. On tasks where a component is the right answer, models that
opened its README mostly passed and models that didn't mostly failed.
