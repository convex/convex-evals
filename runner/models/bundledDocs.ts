/**
 * The no_guidelines_with_docs experiment: the model gets what a fresh Convex
 * project gives a coding agent. That is the AGENTS.md block `npx convex dev`
 * writes, which an agent harness loads by itself, and a tool to read the docs
 * shipped in the convex package and the READMEs of the components they name.
 * Opening the page the block points to is the model's choice, as it is for an
 * agent.
 *
 * Every file comes from published npm tarballs pinned by integrity hash, so
 * a run always sees the same docs. Moving to a newer convex is a deliberate
 * change to BUNDLED_DOCS_MANIFEST and the hashes below.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NoOutputGeneratedError,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type LanguageModelUsage,
} from "ai";
import { z } from "zod";

type PinnedPackage = { name: string; version: string; integrity: string };

export const BUNDLED_DOCS_MANIFEST = {
  convex: {
    name: "convex",
    version: "1.52.0",
    integrity:
      "sha512-2EXZvzLKsXIXqe9nA+1P51aDBw4E1pKIaR6MxrkwVQyqcXpei/6xY804Js60smYjX+bregNbL3LN64OQWyHuHw==",
  },
  // The packages what-to-use-when.md sends agents to, at the versions the
  // December 2026 docs test used.
  readmes: [
    ["@convex-dev/action-cache", "0.3.1", "sha512-HTN/GXyX4t89xxsMXeacMDtQi2jEzQrrlLTtTV1L87Odxz7N8EQHIuI9HOug0dIsz6Gd1VybYbjT1Buv8jarLw=="],
    ["@convex-dev/action-retrier", "0.3.2", "sha512-S8uemCvjpNk9yzmppJ2NYNq4JrXfbXhsmJzKsNS10NhDB64q+KzUm/4CUKKngrtwKYktF9BmFcDh6wNxWc7Kzg=="],
    ["@convex-dev/agent", "0.6.4", "sha512-e93KDIxIo9WAFt6maQya66/uM44WhmoaaB34eIrdZS2YPkSkXDJpAcx0cNcRHrjAS2GhqgGtquSUh+Gl+Kv/xA=="],
    ["@convex-dev/aggregate", "0.2.2", "sha512-9sskfPZdiH0mdc33Obcf2+gQSPDpyHqUDkYmXDsUqhqe5lLwGKYbrxw7LgxHmYm9c1YLbaXqxKiM1CgucfKAAw=="],
    ["@convex-dev/ai-budget", "1.1.3", "sha512-lK7BSbaLxc6XdWq7nrIrSz7ZgftT838QcMXj52XjajPSajXEb0w8z+2chd0RO0zVvor8ExWFnCaR/c0b1pCB2w=="],
    ["@convex-dev/batch-worker", "0.3.7", "sha512-3d5ePCKj8TMXE874Sf7c6n++a0+VfjyxD/ycKLuyMvU4t1m1jeuYzREHtNmOA5eNLqIKxhwvf7Kp/24+sQDmYg=="],
    ["@convex-dev/batched-replay", "0.1.2", "sha512-x51YVRi0khWaQK98qnjD9h9ivlSAkh1KZc1F7YTSNonnpOJmbv+4jnXhFas/J0dOLVwuM6cwvfm79FBMlI2AHg=="],
    ["@convex-dev/crons", "0.2.4", "sha512-NW/yjhxBFLzgVKYGRfhENoS1I0UNEvo6TrUkguGXP8upIZEMDfMQznwCu7gZXwdbJNqsJBkwodw/TR1gemyeuA=="],
    ["@convex-dev/geospatial", "0.2.2", "sha512-ZCGx4QTE7b0gwEwA5vA4Vlc0mJcR0Fj+N8idLr2Djorft9znjwMUlRVXCvEIkoZhcj/sskXpu0yvHc/RNSynJQ=="],
    ["@convex-dev/migrations", "0.3.9", "sha512-fU+S9FeF7Zb0ley8GHd4L7GgSY8/qFCsSoq64qKiPXp3bgCKf6fDOehlB3c6b3SU3wCtTTroQJStXiSvRVDmOQ=="],
    ["@convex-dev/persistent-text-streaming", "0.3.5", "sha512-cbwMQ/FO0LYT8EmRr6HgGOMt3FUICrnKcd1PHfMV53ALl7JjrKJl2qGWCSsz4t8JZnLUKrJrPMjQSRzCuy0cqg=="],
    ["@convex-dev/presence", "0.3.2", "sha512-3Q4LOHW4hSDFWG8XZZv/xYya8WGbpFNEkyvxBYM6NLXTWSxc2ifw/8URRQziIhRx97v1VnSjrExntgXMGn4vLg=="],
    ["@convex-dev/prosemirror-sync", "0.3.0", "sha512-Woz/g1IFmgeGeai6/p0Mokl3B8qYQCtJ5XA62eCv783iNiQnpiF1Uq115OaHbPRBx/ulR+ja2Sb0PuhdicGrUg=="],
    ["@convex-dev/r2", "0.11.1", "sha512-EmTqPKPTql32a9UNlne9B2bnZnByt1WXsF50L5cCnDcAvOpfG+akX08frHllx1GprXEP1XVedtRhzRFFmwaqLA=="],
    ["@convex-dev/rag", "0.7.10", "sha512-BD5/gn7idZenZakILSXhDC2xq8jelnVEQDJ62It0O8zBKKl/vIw0pZYPGH4xLYh2eeaio8ZBEN4wvlZHJizQHQ=="],
    ["@convex-dev/rate-limiter", "0.3.2", "sha512-+oBPsBfFbzdxiF/9XaaTQmVnvDlvEfg/c69/v8LxTbw4VLuiflIKlfnPQL8OS0azXQQ11hcPWHmU8ytFmHKDXA=="],
    ["@convex-dev/resend", "0.2.10", "sha512-+REZw2Uyt9ht37uTyxFIurntjzRL36369Gwpa53VDlRRcgh/JBxhKbFUeg8brTNiHrSiqB18FZofimi+YWuVgg=="],
    ["@convex-dev/sharded-counter", "0.2.4", "sha512-MUfwqij3guZMnurThVysdx9DxBpGlcqkueaP99VoFyr8AOc/gz4DDiuAj50+u+dSLlhcQzR/aWXPNiFYDUPHfg=="],
    ["@convex-dev/workflow", "0.5.1", "sha512-kya2M5xsuXqwphnqQ//MlAvTr19fZ011+bVGnlRRfyp+aKLOfYaU5Z5voSsE4ku3VJ0Eoyq8Jx8Y84Lkuwg6oA=="],
    ["@convex-dev/workpool", "0.4.8", "sha512-ExUV3dVxUK/m2gQGB0PGuTNX/8pNtJM1T2Z+iprEhu7/4UBKM5flmu5odKBcffDnTzlGTPUQ2X+dwzy8l9T19g=="],
    ["convex-helpers", "0.1.140", "sha512-EUFf8lQGig2OrmA+wSmJpSSj97Z4lyA1EdsqAWpotZMUSSPmeqORaf/rrRkDnajGAVH7rZGxP7eQqU7e3WO2RA=="],
  ].map(([name, version, integrity]) => ({ name, version, integrity })),
} satisfies { convex: PinnedPackage; readmes: PinnedPackage[] };

// sha256 of what-to-use-when.md in convex 1.52.0, and of the AGENTS.md block
// `npx convex dev` 1.52.0 writes (copied to bundledDocsPointer.md).
const ENTRY_SHA256 =
  "347fd996a07ea3f9d3ba9552d1776e53cc2713d45dac733ac0d9995ddd082a3a";
const POINTER_SHA256 =
  "6d7bc161daf4d701f734f3ec3fc7ccf075259f04d91cd0760bb074e383be4520";

export const DOCS_ROOT = "node_modules/convex/docs/";
export const ENTRY_PAGE = "what-to-use-when.md";
/** Characters of docs a model may read per answer: the entry page (about
 * 16,000) plus 36,000 more. */
export const READ_BUDGET_CHARS = 52_000;
/** Paths per read_doc call. */
const MAX_PATHS_PER_CALL = 4;
/** Up to three lookup rounds (the entry page, then what it points to), then
 * a step that must write the answer. */
export const LOOKUP_ROUNDS = 3;
const MAX_STEPS = LOOKUP_ROUNDS + 1;

export const OUT_OF_LOOKUPS_MESSAGE =
  "You have no lookups left. Write your complete answer now, starting with `# Files`.";

const READ_DOC_DESCRIPTION = `Read one or more files from this project's node_modules. Pages in node_modules/convex/docs/ can be given by their path inside that folder (index.md lists them). A component README is node_modules/@convex-dev/<name>/README.md. You can use ${LOOKUP_ROUNDS} rounds, ${READ_BUDGET_CHARS} characters total. After that, write your answer.`;

export type BundledDocs = {
  convexVersion: string;
  /** Pages under node_modules/convex/docs, keyed by their path in that folder. */
  pages: ReadonlyMap<string, string>;
  /** READMEs keyed by node_modules/<name>/README.md. */
  readmes: ReadonlyMap<string, string>;
  /** Inserted into the prompt: the AGENTS.md block. */
  guidance: string;
  /** Identifies the exact files, for run metadata. */
  manifestSha256: string;
};

const sha256 = (text: string | Buffer): string =>
  createHash("sha256").update(text).digest("hex");

export function manifestSha256(): string {
  return sha256(JSON.stringify(BUNDLED_DOCS_MANIFEST));
}

function tarballUrl({ name, version }: PinnedPackage): string {
  const base = name.includes("/") ? name.split("/")[1] : name;
  return `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
}

async function downloadVerified(pkg: PinnedPackage): Promise<Buffer> {
  const url = tarballUrl(pkg);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const actual =
        "sha512-" + createHash("sha512").update(bytes).digest("base64");
      // A mismatch is not transient: fail at once.
      if (actual !== pkg.integrity)
        throw new IntegrityError(
          `${pkg.name}@${pkg.version} integrity mismatch: got ${actual}`,
        );
      return bytes;
    } catch (error) {
      if (error instanceof IntegrityError) throw error;
      lastError = error;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
  throw new Error(
    `Could not download ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

class IntegrityError extends Error {}

function extract(
  tarball: Buffer,
  destination: string,
  members: string[],
): void {
  mkdirSync(destination, { recursive: true });
  const file = join(destination, "package.tgz");
  writeFileSync(file, tarball);
  execFileSync(
    "tar",
    ["-xzf", file, "--strip-components=1", "-C", destination, ...members],
    { stdio: "pipe" },
  );
  rmSync(file);
}

/** Download and unpack the pinned files into `cacheRoot`, once. */
async function populateCache(cacheRoot: string): Promise<void> {
  const marker = join(cacheRoot, "complete");
  if (existsSync(marker)) return;
  const staging = `${cacheRoot}.partial-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  const { convex, readmes } = BUNDLED_DOCS_MANIFEST;
  extract(
    await downloadVerified(convex),
    join(staging, "node_modules", "convex"),
    ["package/docs", "package/package.json"],
  );
  for (const pkg of readmes)
    extract(
      await downloadVerified(pkg),
      join(staging, "node_modules", pkg.name),
      ["package/README.md"],
    );
  writeFileSync(join(staging, "complete"), manifestSha256());
  rmSync(cacheRoot, { recursive: true, force: true });
  mkdirSync(dirname(cacheRoot), { recursive: true });
  renameSync(staging, cacheRoot);
}

function listPages(root: string, directory = root): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listPages(root, path);
    return /\.mdx?$/.test(entry.name)
      ? [relative(root, path).split("\\").join("/")]
      : [];
  });
}

/** What goes in the prompt: the AGENTS.md block, as an agent harness would
 * load it. */
export function buildGuidance(pointer: string): string {
  return `Contents of this project's \`AGENTS.md\`:\n\n${pointer}`;
}

/** Read the unpacked files and check them against the pinned hashes. */
export function readBundledDocs(cacheRoot: string): BundledDocs {
  const modules = join(cacheRoot, "node_modules");
  const convexRoot = join(modules, "convex");
  const { version } = JSON.parse(
    readFileSync(join(convexRoot, "package.json"), "utf8"),
  ) as { version: string };
  if (version !== BUNDLED_DOCS_MANIFEST.convex.version)
    throw new Error(`Bundled docs are from convex ${version}`);

  const docsRoot = join(convexRoot, "docs");
  const pages = new Map(
    listPages(docsRoot)
      .sort()
      .map((page) => [page, readFileSync(join(docsRoot, page), "utf8")]),
  );
  const entry = pages.get(ENTRY_PAGE);
  if (entry === undefined || sha256(entry) !== ENTRY_SHA256)
    throw new Error(`${ENTRY_PAGE} does not match the pinned copy`);
  if (!pages.has("index.md")) throw new Error("Bundled docs have no index.md");

  const pointer = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "bundledDocsPointer.md"),
    "utf8",
  );
  if (sha256(pointer) !== POINTER_SHA256)
    throw new Error("bundledDocsPointer.md does not match the pinned copy");

  const readmes = new Map(
    BUNDLED_DOCS_MANIFEST.readmes.map(({ name }) => [
      `node_modules/${name}/README.md`,
      readFileSync(join(modules, name, "README.md"), "utf8"),
    ]),
  );

  return {
    convexVersion: version,
    pages,
    readmes,
    guidance: buildGuidance(pointer),
    manifestSha256: manifestSha256(),
  };
}

let loading: Promise<BundledDocs> | undefined;

/** Fetch (or reuse) the pinned docs. Call before any model request. */
export function loadBundledDocs(
  cacheRoot = join(
    process.env.BUNDLED_DOCS_CACHE ?? join(tmpdir(), "convex-evals-bundled-docs"),
    manifestSha256().slice(0, 16),
  ),
): Promise<BundledDocs> {
  loading ??= populateCache(cacheRoot)
    .then(() => readBundledDocs(cacheRoot))
    .catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  return loading;
}

// ── The read_doc tool ─────────────────────────────────────────────────

export type DocRead = {
  page: string;
  chars: number;
  status: "read" | "truncated" | "missing";
};

/** Resolve a path the model asked for to a page or README. An agent with a
 * file system could search for a page it misnamed, and this tool can't list
 * folders, so near misses resolve: `.md` for `.mdx` and the other way round,
 * and a docs path written from `convex/docs/` or `docs/`. */
export function resolveDocPath(
  docs: Pick<BundledDocs, "pages" | "readmes">,
  requested: string,
): { page: string; body: string | null } {
  const path = requested.trim().replace(/^\.\//, "").split("#")[0];
  // Accept a README path with or without the node_modules/ prefix.
  const readme = path.startsWith("node_modules/")
    ? path
    : `node_modules/${path}`;
  const readmeBody = docs.readmes.get(readme);
  if (readmeBody !== undefined) return { page: readme, body: readmeBody };
  const page = path.replace(/^(?:node_modules\/)?(?:convex\/)?(?:docs\/)?/, "");
  const candidates = [
    page,
    page.replace(/\.md$/, ".mdx"),
    page.replace(/\.mdx$/, ".md"),
  ];
  for (const candidate of candidates) {
    const body = docs.pages.get(candidate);
    if (body !== undefined) return { page: candidate, body };
  }
  return { page, body: null };
}

type DocReadResult = { page: string; status: string; body: string };

export type DocReader = {
  reads: DocRead[];
  readPaths: (paths: string[]) => DocReadResult[];
  readonly remaining: number;
};

/** One answer's lookups: a fixed character budget shared by every call. */
export function createDocReader(
  docs: Pick<BundledDocs, "pages" | "readmes">,
): DocReader {
  const reads: DocRead[] = [];
  let remaining = READ_BUDGET_CHARS;
  const readPaths = (paths: string[]): DocReadResult[] =>
    paths.map((requested) => {
      const { page, body: full } = resolveDocPath(docs, requested);
      const body = full?.slice(0, remaining) ?? "";
      remaining -= body.length;
      const status: DocRead["status"] =
        full === null
          ? "missing"
          : body.length < full.length
            ? "truncated"
            : "read";
      reads.push({ page, chars: body.length, status });
      return { page, status, body };
    });
  return {
    reads,
    readPaths,
    get remaining(): number {
      return remaining;
    },
  };
}

// ── Generation ────────────────────────────────────────────────────────

export type BundledDocsGeneration = {
  text: string;
  /** Usage of each model step, in order. */
  stepUsage: LanguageModelUsage[];
  reads: DocRead[];
  lookupRounds: number;
  response: { id: string; headers?: Record<string, string> };
  timeToFirstTokenMs?: number;
};

export async function generateWithBundledDocs(options: {
  model: LanguageModel;
  docs: BundledDocs;
  system: string;
  prompt: string;
  maxOutputTokens: number;
  sessionId: string;
  providerOptions?: Parameters<typeof streamText>[0]["providerOptions"];
}): Promise<BundledDocsGeneration> {
  const reader = createDocReader(options.docs);
  const requestStartedAt = Date.now();
  let timeToFirstTokenMs: number | undefined;
  let streamError: unknown;

  const result = streamText({
    model: options.model,
    system: options.system,
    prompt: options.prompt,
    maxOutputTokens: options.maxOutputTokens,
    maxRetries: 5,
    headers: { "x-session-id": options.sessionId },
    providerOptions: options.providerOptions,
    tools: {
      read_doc: tool({
        description: READ_DOC_DESCRIPTION,
        inputSchema: z.object({
          paths: z.array(z.string()).min(1).max(MAX_PATHS_PER_CALL),
        }),
        execute: async ({ paths }) => reader.readPaths(paths),
      }),
    },
    stopWhen: stepCountIs(MAX_STEPS),
    // On the last step, or once the budget is spent, say plainly that
    // lookups are over. Without this a model that wants another page writes
    // a tool call as text and stops, which is not an answer.
    prepareStep: ({ stepNumber, messages }) =>
      stepNumber >= MAX_STEPS - 1 || reader.remaining <= 0
        ? {
            toolChoice: "none" as const,
            messages: [
              ...messages,
              { role: "user" as const, content: OUT_OF_LOOKUPS_MESSAGE },
            ],
          }
        : {},
    onChunk: ({ chunk }) => {
      if (timeToFirstTokenMs !== undefined) return;
      if (chunk.type !== "text-delta" || chunk.text.length === 0) return;
      timeToFirstTokenMs = Date.now() - requestStartedAt;
    },
    onError: ({ error }) => {
      streamError ??= error;
    },
  });

  try {
    const [steps, response] = await Promise.all([result.steps, result.response]);
    const last = steps.at(-1);
    return {
      // Only the final step's text is the answer. Earlier steps may hold
      // commentary before a lookup.
      text: last?.text ?? "",
      stepUsage: steps.map((step) => step.usage),
      reads: reader.reads,
      lookupRounds: steps.filter((step) => step.toolCalls.length > 0).length,
      response,
      timeToFirstTokenMs,
    };
  } catch (error) {
    // As in the baseline path: keep the NoOutputGeneratedError type, so the
    // runner treats it as a provider failure, but name the real cause.
    if (!NoOutputGeneratedError.isInstance(error) || streamError === undefined)
      throw error;
    throw new NoOutputGeneratedError({
      message: `No output generated: ${
        streamError instanceof Error
          ? streamError.message
          : JSON.stringify(streamError)
      }`,
      cause: streamError instanceof Error ? streamError : undefined,
    });
  }
}
