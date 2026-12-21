import { describe, expect, it } from "bun:test";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { LanguageModelUsage } from "ai";
import {
  OUT_OF_LOOKUPS_MESSAGE,
  READ_BUDGET_CHARS,
  buildGuidance,
  createDocReader,
  generateWithBundledDocs,
  resolveDocPath,
  type BundledDocs,
} from "./models/bundledDocs.js";
import {
  combineBundledDocsUsage,
  renderPrompt,
} from "./models/modelCodegen.js";
import { validateExperimentConfiguration } from "./experiments.js";

const docs: BundledDocs = {
  convexVersion: "1.52.0",
  pages: new Map([
    ["what-to-use-when.md", "# What to use when"],
    ["index.md", "# Index"],
    ["database/reading-data.md", "x".repeat(40_000)],
    ["functions.mdx", "y".repeat(20_000)],
  ]),
  readmes: new Map([
    ["node_modules/@convex-dev/presence/README.md", "# Presence"],
  ]),
  guidance: buildGuidance("POINTER\n"),
  manifestSha256: "fixture",
};

describe("resolveDocPath", () => {
  it.each([
    ["node_modules/@convex-dev/presence/README.md", "node_modules/@convex-dev/presence/README.md"],
    ["@convex-dev/presence/README.md", "node_modules/@convex-dev/presence/README.md"],
    ["./node_modules/convex/docs/index.md", "index.md"],
    ["node_modules/convex/docs/database/reading-data.md#indexes", "database/reading-data.md"],
    ["functions.mdx", "functions.mdx"],
    ["functions.md", "functions.mdx"],
    ["docs/index.md", "index.md"],
    ["convex/docs/what-to-use-when.md", "what-to-use-when.md"],
  ])("finds %s", (requested, page) => {
    const resolved = resolveDocPath(docs, requested);
    expect(resolved.page).toBe(page);
    expect(resolved.body).not.toBeNull();
  });

  it("reports a page that does not exist", () => {
    expect(resolveDocPath(docs, "nope.md")).toEqual({
      page: "nope.md",
      body: null,
    });
  });
});

describe("createDocReader", () => {
  it("shares one character budget across calls and truncates past it", () => {
    const reader = createDocReader(docs);
    reader.readPaths(["database/reading-data.md"]);
    const [second] = reader.readPaths(["functions.mdx"]);
    expect(second.status).toBe("truncated");
    expect(second.body.length).toBe(READ_BUDGET_CHARS - 40_000);
    expect(reader.remaining).toBe(0);
  });

  it("reads the entry page like any other page", () => {
    const reader = createDocReader(docs);
    const [entry] = reader.readPaths([
      "node_modules/convex/docs/what-to-use-when.md",
    ]);
    expect(entry).toEqual({
      page: "what-to-use-when.md",
      status: "read",
      body: "# What to use when",
    });
  });
});

describe("renderPrompt with bundled docs", () => {
  it.each([false, true])(
    "inserts the guidance before the file structure (moduleOnly=%s)",
    (moduleOnly) => {
      const base = renderPrompt("Build it", moduleOnly);
      const withDocs = renderPrompt("Build it", moduleOnly, docs.guidance);
      const at = base.indexOf("\n\n# File Structure\n");
      expect(at).toBeGreaterThan(0);
      expect(withDocs).toBe(
        base.slice(0, at) + "\n\n" + docs.guidance + base.slice(at),
      );
    },
  );

  it("gives only the AGENTS.md block, not the page it points to", () => {
    expect(docs.guidance).toBe("Contents of this project's `AGENTS.md`:\n\nPOINTER\n");
  });
});

describe("validateExperimentConfiguration", () => {
  it("accepts the bundled docs experiment", () => {
    expect(() =>
      validateExperimentConfiguration("no_guidelines_with_docs", {}),
    ).not.toThrow();
  });
});

const usage = (
  input: number,
  output: number,
  cost?: number,
): Extract<LanguageModelV3StreamPart, { type: "finish" }>["usage"] => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
  ...(cost !== undefined ? { raw: { cost } } : {}),
});

function toolCallStep(id: string, paths: string[]): LanguageModelV3StreamPart[] {
  return [
    {
      type: "tool-call",
      toolCallId: id,
      toolName: "read_doc",
      input: JSON.stringify({ paths }),
    },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: usage(1000, 50, 0.01),
    },
  ];
}

function textStep(text: string): LanguageModelV3StreamPart[] {
  return [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: usage(2000, 500, 0.02),
    },
  ];
}

function mockModel(steps: LanguageModelV3StreamPart[][]): MockLanguageModelV3 {
  let call = 0;
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({ chunks: steps[call++] }),
    }),
  });
}

describe("generateWithBundledDocs", () => {
  it("allows three lookup rounds, then makes the model answer", async () => {
    const model = mockModel([
      toolCallStep("1", ["what-to-use-when.md"]),
      toolCallStep("2", ["index.md"]),
      toolCallStep("3", ["@convex-dev/presence/README.md"]),
      textStep("# Files\n## convex/a.ts\n```ts\nx\n```"),
    ]);
    const result = await generateWithBundledDocs({
      model,
      docs,
      system: "system",
      prompt: "prompt",
      maxOutputTokens: 100,
      sessionId: "session",
    });

    expect(result.text).toStartWith("# Files");
    expect(result.lookupRounds).toBe(3);
    expect(result.reads.map((r) => r.page)).toEqual([
      "what-to-use-when.md",
      "index.md",
      "node_modules/@convex-dev/presence/README.md",
    ]);
    expect(model.doStreamCalls).toHaveLength(4);
    expect(model.doStreamCalls[2].toolChoice).toEqual({ type: "auto" });
    // The last step cannot call tools and is told why.
    const last = model.doStreamCalls[3];
    expect(last.toolChoice).toEqual({ type: "none" });
    expect(JSON.stringify(last.prompt.at(-1))).toContain(
      OUT_OF_LOOKUPS_MESSAGE,
    );
  });

  it("answers straight away when the model needs no lookup", async () => {
    const model = mockModel([textStep("# Files")]);
    const result = await generateWithBundledDocs({
      model,
      docs,
      system: "system",
      prompt: "prompt",
      maxOutputTokens: 100,
      sessionId: "session",
    });
    expect(result.lookupRounds).toBe(0);
    expect(result.stepUsage).toHaveLength(1);
    expect(model.doStreamCalls[0].toolChoice).toEqual({ type: "auto" });
  });
});

describe("combineBundledDocsUsage", () => {
  const context = {
    convexVersion: "1.52.0",
    manifestSha256: "fixture",
    modelName: "fixture/model",
    // Unreachable, so a missing cost stays unknown instead of being priced.
    baseURL: "http://127.0.0.1:9",
  };
  const step = (
    input: number,
    output: number,
    cost?: number,
  ): LanguageModelUsage => ({
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    inputTokenDetails: {
      noCacheTokens: input,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    outputTokenDetails: { textTokens: output, reasoningTokens: 0 },
    ...(cost !== undefined ? { raw: { cost } } : {}),
  });

  it("adds up every step and records the reads", async () => {
    const combined = await combineBundledDocsUsage(
      {
        stepUsage: [step(1000, 50, 0.01), step(2000, 500, 0.02)],
        reads: [{ page: "index.md", chars: 7, status: "read" }],
        lookupRounds: 1,
        timeToFirstTokenMs: 12,
      },
      context,
    );
    expect(combined.inputTokens).toBe(3000);
    expect(combined.outputTokens).toBe(550);
    const raw = combined.raw as Record<string, unknown>;
    expect(raw.cost).toBeCloseTo(0.03);
    expect(raw.timeToFirstTokenMs).toBe(12);
    expect(raw.bundledDocs).toEqual({
      convexVersion: "1.52.0",
      manifestSha256: "fixture",
      lookupRounds: 1,
      reads: [{ page: "index.md", chars: 7, status: "read" }],
      modelSteps: 2,
    });
  });

  it("leaves the cost unknown when any step has none", async () => {
    const combined = await combineBundledDocsUsage(
      {
        stepUsage: [step(1000, 50, 0.01), step(2000, 500)],
        reads: [],
        lookupRounds: 1,
      },
      context,
    );
    expect((combined.raw as Record<string, unknown>).cost).toBeUndefined();
  });
});
