import { computeWebUsage } from "../evalScores/convex/webUsage";
import { describe, it, expect } from "bun:test";
import type { LanguageModelUsage } from "ai";
import { computeRunCostUsd } from "../evalScores/convex/scoringUtils.js";
import type { CodingEval } from "../evalScores/convex/documentKinds.js";
import {
  attachTimeToFirstTokenUsage,
  attachProviderObservabilityUsage,
  computeCostFromUsageAndPricing,
  normalizeUsageForScoring,
  parseMarkdownResponse,
  extractOpenRouterGenerationId,
  renderPrompt,
} from "./models/modelCodegen.js";

describe("provider observability", () => {
  it("a discarded empty attempt with no web calls keeps web counts known", () => {
    const observed = attachProviderObservabilityUsage({
      usage: attachProviderObservabilityUsage({
        usage: undefined,
        sessionId: "fixture",
        attempts: [],
      }),
      sessionId: "fixture",
      webResearch: true,
      attempts: [
        {
          attempt: 1,
          durationMs: 1,
          outcome: "empty_response",
          noWebUsage: true,
        },
        { attempt: 2, durationMs: 1, outcome: "success" },
      ],
    });
    expect(observed.raw?.providerUsageExcludesFailedAttempts).toBe(false);
  });

  it.each([
    [true, 0],
    [false, null],
  ])(
    "an eval empty on every attempt records zero web counts only when no attempt searched (noWebUsage=%s)",
    (secondNoWebUsage, expectedSearches) => {
      const failed = attachProviderObservabilityUsage({
        usage: undefined,
        sessionId: "fixture",
        webResearch: true,
        attempts: [
          {
            attempt: 1,
            durationMs: 1,
            outcome: "empty_response",
            noWebUsage: true,
          },
          {
            attempt: 2,
            durationMs: 1,
            outcome: "empty_response",
            noWebUsage: secondNoWebUsage,
          },
        ],
      });
      const counts = computeWebUsage([
        {
          status: {
            kind: "failed",
            durationMs: 1,
            failureReason: "x",
            usage: failed,
          },
        },
      ] as Parameters<typeof computeWebUsage>[0]);
      expect(counts.reportedSearchEvalCount).toBe(
        expectedSearches === null ? 0 : 1,
      );
      if (expectedSearches !== null)
        expect(counts.searchRequests).toBe(expectedSearches);
    },
  );

  it.each([false, true])(
    "retains the successful retry cost with provider attempt diagnostics (web=%s)",
    (webResearch) => {
      const usage = attachProviderObservabilityUsage({
        usage: undefined,
        sessionId: "fixture",
        attempts: [],
      });
      usage.raw = { cost: 50 };
      const observed = attachProviderObservabilityUsage({
        usage,
        sessionId: "fixture",
        webResearch,
        attempts: [
          { attempt: 1, durationMs: 1, outcome: "empty_response" },
          { attempt: 2, durationMs: 1, outcome: "success" },
        ],
      });
      const cost = computeRunCostUsd([
        {
          kind: "coding",
          status: { kind: "passed", durationMs: 1, usage: observed },
        } as CodingEval,
      ]);
      expect(cost).toBe(50);
      if (webResearch) {
        expect(observed.raw?.providerUsageExcludesFailedAttempts).toBe(true);
      } else {
        expect(
          observed.raw?.providerUsageExcludesFailedAttempts,
        ).toBeUndefined();
      }
    },
  );

  it("extracts OpenRouter's generation ID case-insensitively", () => {
    expect(
      extractOpenRouterGenerationId({
        id: "body-id",
        headers: { "X-Generation-Id": "gen-header" },
      }),
    ).toBe("gen-header");
    expect(extractOpenRouterGenerationId({ id: "gen-body" })).toBe("gen-body");
  });

  it("stores the session, generation IDs, and retry attempts in usage.raw", () => {
    const usage = attachProviderObservabilityUsage({
      usage: undefined,
      sessionId: "session-123",
      attempts: [
        {
          attempt: 1,
          durationMs: 400,
          outcome: "empty_response",
          openRouterGenerationId: "gen-1",
        },
        {
          attempt: 2,
          durationMs: 900,
          outcome: "success",
          openRouterGenerationId: "gen-2",
        },
      ],
    });

    expect(usage.raw).toMatchObject({
      requestSessionId: "session-123",
      openRouterGenerationId: "gen-2",
      openRouterGenerationIds: ["gen-1", "gen-2"],
      providerAttempts: [
        { attempt: 1, outcome: "empty_response" },
        { attempt: 2, outcome: "success" },
      ],
    });
  });
});

describe("parseMarkdownResponse", () => {
  it("extracts files from a well-formed markdown response", () => {
    const response = `
# Files

## package.json

\`\`\`json
{
  "name": "test",
  "dependencies": {}
}
\`\`\`

## convex/schema.ts

\`\`\`typescript
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  tasks: defineTable({
    text: v.string(),
  }),
});
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(Object.keys(files)).toHaveLength(2);
    expect(files["package.json"]).toContain('"name": "test"');
    expect(files["convex/schema.ts"]).toContain("defineSchema");
  });

  it("ignores content before the # Files heading", () => {
    const response = `
# Analysis

This is some analysis text.

## Component Design

Some design notes.

# Files

## convex/tasks.ts

\`\`\`typescript
export const list = query({ args: {}, handler: async (ctx) => ctx.db.query("tasks").collect() });
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(Object.keys(files)).toHaveLength(1);
    expect(files["convex/tasks.ts"]).toBeDefined();
  });

  it("recovers a Files heading concatenated after commentary", () => {
    const response = `I'll look up the current component API first.The docs have what I need. I'll write the backend now.# Files
## package.json

\`\`\`json
{ "name": "searched-example" }
\`\`\`

## convex/tasks.ts

\`\`\`typescript
export const list = query({ args: {}, handler: async (ctx) => ctx.db.query("tasks").collect() });
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(files).toEqual({
      "package.json": '{ "name": "searched-example" }',
      "convex/tasks.ts":
        'export const list = query({ args: {}, handler: async (ctx) => ctx.db.query("tasks").collect() });',
    });
  });

  it("does not treat a prose mention of # Files as a file section", () => {
    const response =
      "The response should contain # Files, but no generated files followed.";

    expect(parseMarkdownResponse(response)).toEqual({});
  });

  it("returns empty object for response with no Files section", () => {
    const response = `
# Analysis

This is just analysis without any files section.
`;

    const files = parseMarkdownResponse(response);
    expect(Object.keys(files)).toHaveLength(0);
  });

  it("returns empty object for empty response", () => {
    const files = parseMarkdownResponse("");
    expect(Object.keys(files)).toHaveLength(0);
  });

  it("handles multiple files in correct order", () => {
    const response = `
# Files

## package.json

\`\`\`
{ "name": "app" }
\`\`\`

## tsconfig.json

\`\`\`
{ "compilerOptions": {} }
\`\`\`

## convex/schema.ts

\`\`\`
export default {};
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    const keys = Object.keys(files);
    expect(keys).toHaveLength(3);
    expect(keys).toContain("package.json");
    expect(keys).toContain("tsconfig.json");
    expect(keys).toContain("convex/schema.ts");
  });

  it("handles code blocks with language specifiers", () => {
    const response = `
# Files

## convex/tasks.ts

\`\`\`typescript
const x = 1;
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(files["convex/tasks.ts"]).toBe("const x = 1;");
  });

  it("trims file content", () => {
    const response = `
# Files

## test.ts

\`\`\`

  const x = 1;

\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(files["test.ts"]).toBe("const x = 1;");
  });

  it("handles file paths with deep nesting", () => {
    const response = `
# Files

## convex/features/auth/helpers.ts

\`\`\`typescript
export function verify() { return true; }
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(files["convex/features/auth/helpers.ts"]).toContain("verify");
  });

  it("overwrites duplicate file names (last wins)", () => {
    const response = `
# Files

## convex/tasks.ts

\`\`\`
const v1 = "first";
\`\`\`

## convex/tasks.ts

\`\`\`
const v2 = "second";
\`\`\`
`;

    const files = parseMarkdownResponse(response);
    expect(files["convex/tasks.ts"]).toContain("second");
  });
});

describe("renderPrompt", () => {
  it("uses exactly the no_guidelines prompt when common web tools are enabled", () => {
    const previous = process.env.EVALS_EXPERIMENT;
    const previousGuidelines = process.env.CUSTOM_GUIDELINES_PATH;
    delete process.env.CUSTOM_GUIDELINES_PATH;
    try {
      process.env.EVALS_EXPERIMENT = "no_guidelines";
      const baseline = renderPrompt("Build a todo app");
      delete process.env.EVALS_EXPERIMENT;
      expect(renderPrompt("Build a todo app")).toBe(baseline);
      process.env.EVALS_EXPERIMENT = "no_guidelines_with_web";
      expect(renderPrompt("Build a todo app")).toBe(baseline);
      process.env.CUSTOM_GUIDELINES_PATH = "any-path.md";
      expect(() => renderPrompt("Build a todo app")).toThrow(
        "does not allow CUSTOM_GUIDELINES_PATH",
      );
    } finally {
      if (previous === undefined) delete process.env.EVALS_EXPERIMENT;
      else process.env.EVALS_EXPERIMENT = previous;
      if (previousGuidelines === undefined)
        delete process.env.CUSTOM_GUIDELINES_PATH;
      else process.env.CUSTOM_GUIDELINES_PATH = previousGuidelines;
    }
  });

  it("still omits guidelines without changing the task in no_guidelines", () => {
    const previous = process.env.EVALS_EXPERIMENT;
    const previousGuidelines = process.env.CUSTOM_GUIDELINES_PATH;
    process.env.EVALS_EXPERIMENT = "no_guidelines";
    delete process.env.CUSTOM_GUIDELINES_PATH;
    try {
      const prompt = renderPrompt("Build a todo app");
      expect(prompt).not.toContain("# Convex guidelines");
      expect(prompt).toContain("Build a todo app");
      expect(prompt).toContain("# File Structure");
    } finally {
      if (previous === undefined) delete process.env.EVALS_EXPERIMENT;
      else process.env.EVALS_EXPERIMENT = previous;
      if (previousGuidelines === undefined)
        delete process.env.CUSTOM_GUIDELINES_PATH;
      else process.env.CUSTOM_GUIDELINES_PATH = previousGuidelines;
    }
  });

  it("lets module tasks specify files and versions without backend defaults", () => {
    const prompt = renderPrompt(
      "Create validators.ts with Convex 1.44.0",
      true,
    );
    expect(prompt).toContain("generate a TypeScript module");
    expect(prompt).toContain("## validators.ts");
    expect(prompt).toContain(
      "Use the dependency versions specified in the task description",
    );
    expect(prompt).not.toContain(
      "Always start with `package.json` and `tsconfig.json` files",
    );
    expect(prompt).not.toContain("- Use Convex version");
  });

  it("includes task description in backtick block", () => {
    const prompt = renderPrompt("Build a todo app");
    expect(prompt).toContain("Build a todo app");
    expect(prompt).toContain("```");
  });

  it("includes the Files section format guide", () => {
    const prompt = renderPrompt("test");
    expect(prompt).toContain("# Files");
    expect(prompt).toContain("## package.json");
  });

  it("does not include analysis instructions", () => {
    const prompt = renderPrompt("test");
    expect(prompt).not.toContain("Before writing any code, analyze the task");
    expect(prompt).not.toContain(
      "Begin your response with your thought process",
    );
    expect(prompt).not.toContain("Summarize the task requirements");
  });

  it("includes general coding standards", () => {
    const prompt = renderPrompt("test");
    expect(prompt).toContain("General Coding Standards");
    expect(prompt).toContain("2 spaces");
  });

  it("includes file structure guidance", () => {
    const prompt = renderPrompt("test");
    expect(prompt).toContain("File Structure");
    expect(prompt).toContain("package.json");
    expect(prompt).toContain("tsconfig.json");
    expect(prompt).toContain("convex/");
  });

  it("includes Convex version requirement", () => {
    const prompt = renderPrompt("test");
    expect(prompt).toContain(
      '- Use Convex version "^1.50.0", unless the task description gives a Convex version: then use exactly what it says.',
    );
  });

  it("always generates non-empty output", () => {
    const prompt = renderPrompt("");
    expect(prompt.length).toBeGreaterThan(100);
  });
});

describe("normalizeUsageForScoring", () => {
  const makeUsage = (
    raw: NonNullable<LanguageModelUsage["raw"]>,
  ): LanguageModelUsage => ({
    inputTokens: 0,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokens: 0,
    outputTokenDetails: {
      textTokens: undefined,
      reasoningTokens: undefined,
    },
    totalTokens: 0,
    raw,
  });

  it("preserves usage when raw.cost already exists", () => {
    const usage = makeUsage({ cost: 0.1234 });
    const normalized = normalizeUsageForScoring(usage);
    expect(normalized?.raw).toEqual({ cost: 0.1234 });
  });

  it("extracts cost from usage.total_cost", () => {
    const usage = makeUsage({
      usage: {
        total_cost: 0.42,
      },
    });
    const normalized = normalizeUsageForScoring(usage);
    expect(normalized?.raw).toEqual({
      usage: { total_cost: 0.42 },
      cost: 0.42,
    });
  });

  it("extracts cost from provider metadata", () => {
    const usage = makeUsage({
      providerMetadata: {
        openrouter: {
          cost: "0.77",
        },
      },
    });
    const normalized = normalizeUsageForScoring(usage);
    expect(normalized?.raw).toEqual({
      providerMetadata: { openrouter: { cost: "0.77" } },
      cost: 0.77,
    });
  });

  it("leaves usage unchanged when no numeric cost is present", () => {
    const usage = makeUsage({
      usage: {
        total_cost: "unknown",
      },
    });
    const normalized = normalizeUsageForScoring(usage);
    expect(normalized).toEqual(usage);
    expect((normalized?.raw as Record<string, unknown>).cost).toBeUndefined();
  });
});

describe("attachTimeToFirstTokenUsage", () => {
  const makeUsage = (
    raw: NonNullable<LanguageModelUsage["raw"]>,
  ): LanguageModelUsage => ({
    inputTokens: 10,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokens: 20,
    outputTokenDetails: {
      textTokens: undefined,
      reasoningTokens: undefined,
    },
    totalTokens: 30,
    raw,
  });

  it("returns the original usage when ttft is missing", () => {
    const usage = makeUsage({ cost: 0.1234 });
    const updated = attachTimeToFirstTokenUsage({
      usage,
      timeToFirstTokenMs: undefined,
    });
    expect(updated).toEqual(usage);
  });

  it("adds ttft to existing raw usage", () => {
    const usage = makeUsage({ cost: 0.1234, provider: "openrouter" });
    const updated = attachTimeToFirstTokenUsage({
      usage,
      timeToFirstTokenMs: 456,
    });
    expect(updated).toEqual({
      ...usage,
      raw: {
        cost: 0.1234,
        provider: "openrouter",
        timeToFirstTokenMs: 456,
      },
    });
  });

  it("creates usage when only ttft is available", () => {
    const updated = attachTimeToFirstTokenUsage({
      usage: undefined,
      timeToFirstTokenMs: 789,
    });
    expect(updated).toEqual({
      inputTokens: undefined,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokens: undefined,
      outputTokenDetails: {
        textTokens: undefined,
        reasoningTokens: undefined,
      },
      totalTokens: undefined,
      reasoningTokens: undefined,
      cachedInputTokens: undefined,
      raw: {
        timeToFirstTokenMs: 789,
      },
    });
  });
});

describe("computeCostFromUsageAndPricing", () => {
  it("computes cost using prompt and completion pricing", () => {
    const usage: LanguageModelUsage = {
      inputTokens: 1000,
      inputTokenDetails: {
        noCacheTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      outputTokens: 500,
      outputTokenDetails: {
        textTokens: 500,
        reasoningTokens: 0,
      },
      totalTokens: 1500,
    };
    const cost = computeCostFromUsageAndPricing(usage, {
      prompt: 0.000001,
      completion: 0.000002,
      inputCacheRead: 0.0000001,
    });
    expect(cost).toBeCloseTo(0.002);
  });

  it("uses cache-read pricing for cached input tokens", () => {
    const usage: LanguageModelUsage = {
      inputTokens: 1000,
      inputTokenDetails: {
        noCacheTokens: 200,
        cacheReadTokens: 800,
        cacheWriteTokens: 0,
      },
      outputTokens: 100,
      outputTokenDetails: {
        textTokens: 100,
        reasoningTokens: 0,
      },
      totalTokens: 1100,
    };
    const cost = computeCostFromUsageAndPricing(usage, {
      prompt: 0.000002,
      completion: 0.000004,
      inputCacheRead: 0.0000005,
    });
    expect(cost).toBeCloseTo(0.0012);
  });

  it("returns null when required token counts are missing", () => {
    const usage: LanguageModelUsage = {
      inputTokens: undefined,
      inputTokenDetails: {
        noCacheTokens: undefined,
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      },
      outputTokens: 100,
      outputTokenDetails: {
        textTokens: 100,
        reasoningTokens: 0,
      },
      totalTokens: 100,
    };
    const cost = computeCostFromUsageAndPricing(usage, {
      prompt: 0.000001,
      completion: 0.000002,
      inputCacheRead: 0.0000001,
    });
    expect(cost).toBeNull();
  });
});
