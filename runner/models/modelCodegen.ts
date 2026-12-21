/**
 * LLM code generation: builds prompts, calls provider APIs, parses responses.
 *
 * Uses the Vercel AI SDK as a unified interface across providers.
 */
import {
  generateWithClientWeb,
  validateClientWebRun,
} from "./clientWebResearch";
import {
  NoOutputGeneratedError,
  streamText,
  type LanguageModel,
  type LanguageModelUsage,
} from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { FetchFunction } from "@ai-sdk/provider-utils";
import MarkdownIt from "markdown-it";
import {
  type ResolvedModel,
  OPENROUTER_BASE_URL,
  SYSTEM_PROMPT,
} from "./index.js";
import {
  isBundledDocsExperiment,
  isWebResearchExperiment,
  validateExperimentConfiguration,
} from "../experiments.js";
import {
  generateWithBundledDocs,
  loadBundledDocs,
  type BundledDocsGeneration,
} from "./bundledDocs.js";
import {
  generateWithWebResearch,
  saveWebResearchTrace,
} from "./webResearch.js";

// ── AI SDK model construction ────────────────────────────────────────

function createLanguageModel(
  model: ResolvedModel,
  apiKey: string,
  fetch?: FetchFunction,
): LanguageModel {
  if (model.apiKind === "responses") {
    const openai = createOpenAI({
      apiKey,
      baseURL: model.baseURL,
      fetch,
    });
    return openai.responses(model.runnableName);
  }

  const openrouter = createOpenAICompatible({
    name: "openrouter",
    baseURL: model.baseURL,
    apiKey,
    fetch,
    transformRequestBody: (body) => ({
      ...body,
      reasoning: { effort: "medium" },
    }),
  });
  return openrouter.chatModel(model.runnableName);
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function getAtPath(
  obj: Record<string, unknown>,
  path: readonly string[],
): unknown {
  let current: unknown = obj;
  for (const key of path) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function extractCostFromRawUsage(raw: Record<string, unknown>): number | null {
  const candidatePaths: ReadonlyArray<readonly string[]> = [
    ["cost"],
    ["usage", "cost"],
    ["usage", "total_cost"],
    ["usage", "totalCost"],
    ["total_cost"],
    ["totalCost"],
    ["providerMetadata", "openrouter", "cost"],
    ["provider_metadata", "openrouter", "cost"],
    ["response", "usage", "cost"],
    ["data", "usage", "cost"],
  ];

  for (const path of candidatePaths) {
    const value = getAtPath(raw, path);
    const parsed = asFiniteNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

type OpenRouterModelPricing = {
  prompt: number;
  completion: number;
  inputCacheRead?: number;
};

const pricingCache = new Map<string, OpenRouterModelPricing | null>();

async function fetchOpenRouterModelPricing(
  baseURL: string,
  modelName: string,
): Promise<OpenRouterModelPricing | null> {
  const cacheKey = `${baseURL}|${modelName}`;
  if (pricingCache.has(cacheKey)) return pricingCache.get(cacheKey) ?? null;

  try {
    const resp = await fetch(`${baseURL.replace(/\/$/, "")}/models`);
    if (!resp.ok) {
      pricingCache.set(cacheKey, null);
      return null;
    }
    const json = (await resp.json()) as {
      data?: Array<{
        id?: string;
        pricing?: {
          prompt?: string | number;
          completion?: string | number;
          input_cache_read?: string | number;
        };
      }>;
    };

    const model = json.data?.find((m) => m.id === modelName);
    const pricing = model?.pricing;
    if (!pricing) {
      pricingCache.set(cacheKey, null);
      return null;
    }

    const prompt = asFiniteNumber(pricing.prompt);
    const completion = asFiniteNumber(pricing.completion);
    const inputCacheRead = asFiniteNumber(pricing.input_cache_read);
    if (prompt === null || completion === null) {
      pricingCache.set(cacheKey, null);
      return null;
    }

    const parsed: OpenRouterModelPricing = {
      prompt,
      completion,
      ...(inputCacheRead !== null ? { inputCacheRead } : {}),
    };
    pricingCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    pricingCache.set(cacheKey, null);
    return null;
  }
}

export function computeCostFromUsageAndPricing(
  usage: LanguageModelUsage,
  pricing: OpenRouterModelPricing,
): number | null {
  const inputTokens =
    typeof usage.inputTokens === "number" ? usage.inputTokens : null;
  const outputTokens =
    typeof usage.outputTokens === "number" ? usage.outputTokens : null;
  if (inputTokens === null || outputTokens === null) return null;

  const noCacheInput = usage.inputTokenDetails?.noCacheTokens;
  const cacheReadInput = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWriteInput = usage.inputTokenDetails?.cacheWriteTokens ?? 0;

  const noCacheTokens =
    typeof noCacheInput === "number"
      ? noCacheInput
      : Math.max(0, inputTokens - cacheReadInput - cacheWriteInput);

  const promptCostPerToken = pricing.prompt;
  const cacheReadCostPerToken = pricing.inputCacheRead ?? promptCostPerToken;
  const completionCostPerToken = pricing.completion;

  const inputCost =
    noCacheTokens * promptCostPerToken +
    cacheReadInput * cacheReadCostPerToken +
    cacheWriteInput * promptCostPerToken;
  const outputCost = outputTokens * completionCostPerToken;
  const totalCost = inputCost + outputCost;
  return Number.isFinite(totalCost) ? totalCost : null;
}

/**
 * Normalize usage from provider-specific shapes into the canonical format used
 * by evalScores. Today, scoring reads only `usage.raw.cost`.
 */
export function normalizeUsageForScoring(
  usage: LanguageModelUsage | undefined,
): LanguageModelUsage | undefined {
  if (!usage) return usage;
  const raw = usage.raw;
  if (!raw || typeof raw !== "object") return usage;

  const rawObj = raw as Record<string, unknown>;
  const cost = extractCostFromRawUsage(rawObj);
  if (cost === null) return usage;

  const existing = asFiniteNumber(rawObj.cost);
  if (existing !== null && existing === cost) return usage;

  return {
    ...usage,
    raw: {
      ...rawObj,
      cost,
    },
  };
}

export function attachTimeToFirstTokenUsage({
  usage,
  timeToFirstTokenMs,
}: {
  usage: LanguageModelUsage | undefined;
  timeToFirstTokenMs: number | undefined;
}): LanguageModelUsage | undefined {
  if (timeToFirstTokenMs === undefined) return usage;

  const raw =
    usage?.raw && typeof usage.raw === "object"
      ? (usage.raw as Record<string, unknown>)
      : {};

  return {
    inputTokens: usage?.inputTokens,
    inputTokenDetails: usage?.inputTokenDetails ?? {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokens: usage?.outputTokens,
    outputTokenDetails: usage?.outputTokenDetails ?? {
      textTokens: undefined,
      reasoningTokens: undefined,
    },
    totalTokens: usage?.totalTokens,
    reasoningTokens: usage?.reasoningTokens,
    cachedInputTokens: usage?.cachedInputTokens,
    raw: {
      ...raw,
      timeToFirstTokenMs,
    },
  };
}

async function enrichUsageWithOpenRouterPricingFallback(
  usage: LanguageModelUsage | undefined,
  modelName: string,
  baseURL: string,
): Promise<LanguageModelUsage | undefined> {
  if (!usage) return usage;

  const normalized = normalizeUsageForScoring(usage);
  const raw =
    normalized?.raw && typeof normalized.raw === "object"
      ? (normalized.raw as Record<string, unknown>)
      : null;
  if (raw && asFiniteNumber(raw.cost) !== null) return normalized;

  const pricing = await fetchOpenRouterModelPricing(baseURL, modelName);
  if (!pricing || !normalized) return normalized;

  const fallbackCost = computeCostFromUsageAndPricing(normalized, pricing);
  if (fallbackCost === null) return normalized;

  return {
    ...normalized,
    raw: {
      ...(raw ?? {}),
      cost: fallbackCost,
      costEstimatedFromPricing: true,
    },
  };
}

// ── Token limit helpers ──────────────────────────────────────────────

// Re-export LanguageModelUsage so callers can import it from here without
// coupling directly to the ai package.
export type { LanguageModelUsage };

export type ProviderAttempt = {
  attempt: number;
  durationMs: number;
  outcome:
    | "success"
    | "empty_response"
    | "rate_limit"
    | "transient_error"
    | "error";
  openRouterGenerationId?: string;
  /** A failed attempt known to have made no web calls (see noWebUsage). */
  noWebUsage?: boolean;
};

export class EmptyProviderResponseError extends Error {
  readonly openRouterGenerationId?: string;
  /** The attempt made no web search or fetch, so dropping it hides no web
   * usage. Only the client-web path knows this and sets it. */
  readonly noWebUsage: boolean;

  constructor(
    openRouterGenerationId?: string,
    options: { noWebUsage?: boolean } = {},
  ) {
    super("Provider returned an empty response");
    this.name = "EmptyProviderResponseError";
    this.openRouterGenerationId = openRouterGenerationId;
    this.noWebUsage = options.noWebUsage ?? false;
  }
}

export function extractOpenRouterGenerationId(response: {
  id: string;
  headers?: Record<string, string>;
}): string | undefined {
  const headerValue = Object.entries(response.headers ?? {}).find(
    ([name]) => name.toLowerCase() === "x-generation-id",
  )?.[1];
  return headerValue || response.id || undefined;
}

/**
 * Keep provider diagnostics inside usage.raw so they travel with the eval
 * without requiring a schema change. The session groups retries for one eval,
 * while each OpenRouter generation ID identifies an individual provider call.
 */
export function attachProviderObservabilityUsage({
  usage,
  sessionId,
  attempts,
  webResearch = false,
}: {
  usage: LanguageModelUsage | undefined;
  sessionId: string;
  attempts: ProviderAttempt[];
  webResearch?: boolean;
}): LanguageModelUsage {
  const raw =
    usage?.raw && typeof usage.raw === "object"
      ? (usage.raw as Record<string, unknown>)
      : {};
  const generationIds = attempts.flatMap((attempt) =>
    attempt.openRouterGenerationId ? [attempt.openRouterGenerationId] : [],
  );

  // Every attempt came back empty before any web call: zero searches and
  // fetches is the exact count, so record it rather than leave the eval
  // without counters, which would make the run's web averages unknown.
  const noWebCalls =
    webResearch &&
    usage === undefined &&
    attempts.length > 0 &&
    attempts.every((attempt) => attempt.noWebUsage);
  const webResearchCounts = noWebCalls
    ? {
        webResearch: {
          searchRequests: 0,
          fetchRequests: 0,
          countSource: "client-dispatched",
        },
      }
    : {};

  return {
    inputTokens: usage?.inputTokens,
    inputTokenDetails: usage?.inputTokenDetails ?? {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokens: usage?.outputTokens,
    outputTokenDetails: usage?.outputTokenDetails ?? {
      textTokens: undefined,
      reasoningTokens: undefined,
    },
    totalTokens: usage?.totalTokens,
    reasoningTokens: usage?.reasoningTokens,
    cachedInputTokens: usage?.cachedInputTokens,
    raw: {
      ...raw,
      ...webResearchCounts,
      requestSessionId: sessionId,
      ...(generationIds.length > 0
        ? {
            openRouterGenerationId: generationIds[generationIds.length - 1],
            openRouterGenerationIds: generationIds,
          }
        : {}),
      providerAttempts: attempts,
      // Web retries can incur hidden server-tool charges. This coverage marker
      // is web-specific; baseline cost accounting also drives model scheduling.
      ...(webResearch
        ? {
            providerUsageScope: usage
              ? "successful_attempt_only"
              : "unavailable",
            // A discarded attempt that made no web calls hides no web
            // counts, so it doesn't make the leaderboard's averages unknown.
            providerUsageExcludesFailedAttempts: attempts.some(
              (attempt) => attempt.outcome !== "success" && !attempt.noWebUsage,
            ),
          }
        : {}),
    },
  };
}

// DeepSeek used to be capped at 4096, a limit from the DeepSeek V3 API. V4
// models allow far more, and at 4096 they often spent it all on reasoning and
// returned nothing, mostly in the web experiment (Nov 2026 analysis).
function getMaxOutputTokens(model: ResolvedModel): number {
  if (model.name === "anthropic/claude-3.5-sonnet") return 8192;
  return 16384;
}

/**
 * Sum the usage of every step in a docs answer (each lookup round is its own
 * model request) and record which pages were read.
 */
export async function combineBundledDocsUsage(
  generation: Pick<
    BundledDocsGeneration,
    "stepUsage" | "reads" | "lookupRounds" | "timeToFirstTokenMs"
  >,
  context: {
    convexVersion: string;
    manifestSha256: string;
    modelName: string;
    baseURL: string;
  },
): Promise<LanguageModelUsage> {
  const steps = await Promise.all(
    generation.stepUsage.map((usage) =>
      enrichUsageWithOpenRouterPricingFallback(
        usage,
        context.modelName,
        context.baseURL,
      ),
    ),
  );
  const sum = (
    pick: (usage: LanguageModelUsage) => number | undefined,
  ): number | undefined => {
    const values = steps.map((usage) => (usage ? pick(usage) : undefined));
    return values.length > 0 &&
      values.every((v): v is number => typeof v === "number")
      ? values.reduce((total, v) => total + v, 0)
      : undefined;
  };
  const raws = steps.map((usage) =>
    usage?.raw && typeof usage.raw === "object"
      ? (usage.raw as Record<string, unknown>)
      : {},
  );
  const costs = raws.map((raw) => asFiniteNumber(raw.cost));
  const cost =
    costs.length > 0 && costs.every((c): c is number => c !== null)
      ? costs.reduce((total, c) => total + c, 0)
      : undefined;
  const combined: LanguageModelUsage = {
    inputTokens: sum((u) => u.inputTokens),
    inputTokenDetails: {
      noCacheTokens: sum((u) => u.inputTokenDetails?.noCacheTokens),
      cacheReadTokens: sum((u) => u.inputTokenDetails?.cacheReadTokens),
      cacheWriteTokens: sum((u) => u.inputTokenDetails?.cacheWriteTokens),
    },
    outputTokens: sum((u) => u.outputTokens),
    outputTokenDetails: {
      textTokens: sum((u) => u.outputTokenDetails?.textTokens),
      reasoningTokens: sum((u) => u.outputTokenDetails?.reasoningTokens),
    },
    totalTokens: sum((u) => u.totalTokens),
    reasoningTokens: sum((u) => u.reasoningTokens),
    cachedInputTokens: sum((u) => u.cachedInputTokens),
    raw: {
      ...(cost !== undefined ? { cost } : {}),
      ...(raws.some((raw) => raw.costEstimatedFromPricing === true)
        ? { costEstimatedFromPricing: true }
        : {}),
      bundledDocs: {
        convexVersion: context.convexVersion,
        manifestSha256: context.manifestSha256,
        lookupRounds: generation.lookupRounds,
        reads: generation.reads,
        modelSteps: steps.length,
      },
    },
  };
  return (
    attachTimeToFirstTokenUsage({
      usage: combined,
      timeToFirstTokenMs: generation.timeToFirstTokenMs,
    }) ?? combined
  );
}

// ── Model class ───────────────────────────────────────────────────────

export class Model {
  private languageModel: LanguageModel;
  private resolved: ResolvedModel;
  private apiKey: string;

  constructor(apiKey: string, model: ResolvedModel) {
    this.resolved = model;
    this.apiKey = apiKey;
    this.languageModel = createLanguageModel(model, apiKey);
  }

  async generate(
    prompt: string,
    request: { sessionId: string; moduleOnly?: boolean; webTracePath?: string },
  ): Promise<{
    files: Record<string, string>;
    usage?: LanguageModelUsage;
    rawResponse: string;
    openRouterGenerationId?: string;
  }> {
    validateClientWebRun(process.env.EVALS_EXPERIMENT);
    const maxTokens = getMaxOutputTokens(this.resolved);
    const languageModel = this.languageModel;

    if (isBundledDocsExperiment(process.env.EVALS_EXPERIMENT)) {
      const docs = await loadBundledDocs();
      const generation = await generateWithBundledDocs({
        model: languageModel,
        docs,
        system: SYSTEM_PROMPT,
        prompt: renderPrompt(prompt, request.moduleOnly, docs.guidance),
        maxOutputTokens: maxTokens,
        sessionId: request.sessionId,
        ...(this.resolved.apiKind === "responses"
          ? { providerOptions: { openai: { reasoningEffort: "medium" } } }
          : {}),
      });
      const openRouterGenerationId = extractOpenRouterGenerationId(
        generation.response,
      );
      if (generation.text.trim().length === 0)
        throw new EmptyProviderResponseError(openRouterGenerationId);
      const usage = await combineBundledDocsUsage(generation, {
        convexVersion: docs.convexVersion,
        manifestSha256: docs.manifestSha256,
        modelName: this.resolved.runnableName,
        baseURL: this.resolved.baseURL,
      });
      return {
        files: parseMarkdownResponse(generation.text),
        usage,
        rawResponse: generation.text,
        openRouterGenerationId,
      };
    }

    const userPrompt = renderPrompt(prompt, request.moduleOnly);

    if (process.env.CLIENT_WEB_TOOLS === "1") {
      if (this.resolved.apiKind !== "chat")
        throw new Error(
          "Client web validation currently requires Chat Completions",
        );
      if (!request.webTracePath)
        throw new Error("Client web requires a trace path");
      const result = await generateWithClientWeb({
        model: this.resolved.runnableName,
        system: SYSTEM_PROMPT,
        prompt: userPrompt,
        maxOutputTokens: maxTokens,
        apiKey: this.apiKey,
        sessionId: request.sessionId,
        tracePath: request.webTracePath,
      });
      // Match the baseline paths: an empty answer is a provider failure the
      // runner retries, not a model answer to grade (see generateWithClientWeb).
      if (result.retryableEmpty)
        throw new EmptyProviderResponseError(result.openRouterGenerationId, {
          noWebUsage: result.noWebUsage,
        });
      return {
        files: parseMarkdownResponse(result.text),
        usage: result.usage,
        rawResponse: result.text,
        openRouterGenerationId: result.openRouterGenerationId,
      };
    }

    if (isWebResearchExperiment(process.env.EVALS_EXPERIMENT)) {
      const research = await generateWithWebResearch({
        createModel: (fetch) =>
          createLanguageModel(this.resolved, this.apiKey, fetch),
        modelName: this.resolved.name,
        system: SYSTEM_PROMPT,
        prompt: userPrompt,
        maxOutputTokens: maxTokens,
        apiKey: this.apiKey,
        sessionId: request.sessionId,
        tracePath: request.webTracePath,
        responsesApi: this.resolved.apiKind === "responses",
      });
      const normalized = normalizeUsageForScoring(research.usage);
      const usageWithTrace: LanguageModelUsage = {
        ...research.usage,
        raw: {
          ...(normalized?.raw && typeof normalized.raw === "object"
            ? normalized.raw
            : {}),
          webResearch: {
            ...research.trace.summary,
            searchEngine: "exa",
            fetchEngine: "exa",
            tracePath: request.webTracePath,
          },
        },
      };
      // A model-price estimate excludes search/fetch charges. Keep unknown
      // cost unknown when OpenRouter does not report it for this experiment.
      const usage = attachTimeToFirstTokenUsage({
        usage: usageWithTrace,
        timeToFirstTokenMs: research.timeToFirstTokenMs,
      });
      research.trace.usage = usage;
      saveWebResearchTrace(request.webTracePath, research.trace, this.apiKey);
      const openRouterGenerationId = extractOpenRouterGenerationId(
        research.response,
      );
      if (research.text.trim().length === 0) {
        throw new EmptyProviderResponseError(openRouterGenerationId);
      }
      return {
        files: parseMarkdownResponse(research.text),
        usage,
        rawResponse: research.text,
        openRouterGenerationId,
      };
    }

    const baseOptions = {
      model: languageModel,
      maxOutputTokens: maxTokens,
      maxRetries: 5,
    };

    const promptOptions = {
      system: SYSTEM_PROMPT,
      prompt: userPrompt,
    };

    const requestStartedAt = Date.now();
    let timeToFirstTokenMs: number | undefined;
    // streamText reports a failed request (e.g. OpenRouter's 402 when credits
    // run out) only through onError, then rejects with a generic
    // NoOutputGeneratedError. Keep the real error so the logs show it.
    let streamError: unknown;

    const options: Parameters<typeof streamText>[0] = {
      ...baseOptions,
      ...promptOptions,
      headers: {
        // OpenRouter accepts this on both Chat Completions and Responses.
        // It gives provider support one stable correlation ID across retries.
        "x-session-id": request.sessionId,
      },
      onChunk: ({ chunk }) => {
        if (timeToFirstTokenMs !== undefined) return;
        if (chunk.type !== "text-delta") return;
        if (chunk.text.length === 0) return;
        timeToFirstTokenMs = Date.now() - requestStartedAt;
      },
      onError: ({ error }) => {
        streamError ??= error;
      },
    };

    if (this.resolved.apiKind === "responses") {
      options.providerOptions = {
        openai: { reasoningEffort: "medium" },
      };
    }

    const result = streamText(options);

    const [text, usage, response] = await Promise.all([
      result.text,
      result.usage,
      result.response,
    ]).catch((error: unknown) => {
      if (
        !NoOutputGeneratedError.isInstance(error) ||
        streamError === undefined
      )
        throw error;
      // Keep the NoOutputGeneratedError type so it is always judged a
      // provider failure, but name the real cause in its message.
      throw new NoOutputGeneratedError({
        message: `No output generated: ${
          streamError instanceof Error
            ? streamError.message
            : JSON.stringify(streamError)
        }`,
        cause: streamError instanceof Error ? streamError : undefined,
      });
    });
    const openRouterGenerationId = extractOpenRouterGenerationId(response);

    // Some capacity failures arrive as a successful HTTP stream with no text,
    // so the AI SDK has nothing to throw. Turn that into a retryable provider
    // failure instead of sending an empty answer to the scorer.
    if (text.trim().length === 0) {
      throw new EmptyProviderResponseError(openRouterGenerationId);
    }

    const usageWithTiming = attachTimeToFirstTokenUsage({
      usage,
      timeToFirstTokenMs,
    });
    const enrichedUsage = await enrichUsageWithOpenRouterPricingFallback(
      usageWithTiming,
      this.resolved.runnableName,
      this.resolved.baseURL,
    );

    return {
      files: parseMarkdownResponse(text),
      usage: enrichedUsage,
      rawResponse: text,
      openRouterGenerationId,
    };
  }
}

// ── Response parsing ──────────────────────────────────────────────────

export function parseMarkdownResponse(
  response: string,
): Record<string, string> {
  // Some providers emit commentary between server-side tool calls. The AI SDK
  // concatenates those text parts without inserting a newline, which can turn
  // the final heading into `...commentary.# Files`. Start parsing at a Files
  // heading that is followed by an h2 file entry so valid generated files do
  // not disappear purely because of that response-part boundary.
  const filesSectionMatch = response.match(
    /# Files\r?\n(?:[\t ]*\r?\n)*##[\t ]+\S/,
  );
  const markdown = filesSectionMatch?.index
    ? response.slice(filesSectionMatch.index)
    : response;

  const md = new MarkdownIt();
  const tokens = md.parse(markdown, {});

  const files: Record<string, string> = {};
  let currentFile: string | null = null;
  let inFilesSection = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (token.type === "heading_open" && token.tag === "h1") {
      const titleToken = tokens[i + 1];
      if (titleToken?.content === "Files") {
        inFilesSection = true;
        continue;
      }
    }

    if (!inFilesSection) continue;

    if (token.type === "heading_open" && token.tag === "h2") {
      const titleToken = tokens[i + 1];
      currentFile = titleToken?.content?.trim() ?? null;
    } else if (token.type === "fence" && currentFile) {
      files[currentFile] = token.content.trim();
      currentFile = null;
    }
  }

  return files;
}

// ── Prompt rendering ──────────────────────────────────────────────────

const FILE_FORMAT_EXAMPLE = [
  "# Files",
  "## package.json",
  "```\n...\n```",
  "## tsconfig.json",
  "```\n...\n```",
  "## convex/schema.ts",
  "```\n...\n```",
].join("\n");

export function renderPrompt(
  taskDescription: string,
  moduleOnly = false,
  guidance?: string,
): string {
  const artifact = moduleOnly ? "TypeScript module" : "Convex backend";
  const fileExample = moduleOnly
    ? [
        "# Files",
        "## package.json",
        "```\n...\n```",
        "## validators.ts",
        "```\n...\n```",
      ].join("\n")
    : FILE_FORMAT_EXAMPLE;
  const sections: string[] = [
    `Your task is to generate a ${artifact} from a task description.`,
  ];

  sections.push(
    `Output all files within an h1 Files section that has an h2 section for each necessary file for a ${artifact} that implements the requested functionality.
For example, correct output looks like
${fileExample}`,
  );

  sections.push(`# General Coding Standards
- Use 2 spaces for code indentation.
- Ensure your code is clear, efficient, concise, and innovative.
- Maintain a friendly and approachable tone in any comments or documentation.`);

  validateExperimentConfiguration(process.env.EVALS_EXPERIMENT);

  // Where the old guidelines sat: after the coding standards.
  if (guidance !== undefined) sections.push(guidance);

  if (moduleOnly) {
    sections.push(`# File Structure
- Create only the files requested by the task description, using the exact paths specified there.
- Use the dependency versions specified in the task description.
- Do not add backend scaffolding or generated files.`);
  } else {
    sections.push(`# File Structure
- You can write to \`package.json\`, \`tsconfig.json\`, and any files within the \`convex/\` folder. Only write additional files (e.g. \`src/\`) if explicitly requested by the task description. Do NOT add extra files that were not asked for.
- Do NOT write to the \`convex/_generated\` folder. You can assume that \`npx convex dev\` will populate this folder.
- It's VERY IMPORTANT to output files to the correct paths, as specified in the task description.
- Always start with \`package.json\` and \`tsconfig.json\` files.
- Use Convex version "^1.50.0", unless the task description gives a Convex version: then use exactly what it says.
- Use Typescript version "^5.7.3".`);
  }

  sections.push(
    `Now, implement a ${artifact} that satisfies the following task description:\n\`\`\`\n${taskDescription}\n\`\`\``,
  );

  return sections.join("\n\n") + "\n";
}
