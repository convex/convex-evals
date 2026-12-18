/**
 * Local test of a "bundled docs" condition. Not a leaderboard experiment.
 *
 * Each model gets the ordinary no-guidelines prompt plus what a fresh Convex
 * project gives an agent: the AGENTS.md block `npx convex dev` writes and the
 * page it points to. It can then read the docs shipped in the convex package
 * and the READMEs of the components that page names. Nothing is reported.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText, tool, stepCountIs } from "ai";
import { z } from "zod";
import { SYSTEM_PROMPT, OPENROUTER_BASE_URL } from "../runner/models/index";
import {
  parseMarkdownResponse,
  renderPrompt,
  normalizeUsageForScoring,
} from "../runner/models/modelCodegen";
import { convexScorer, walkAnswer, getEvalPipeline } from "../runner/scorer";

const [mode, selection, part] = process.argv.slice(2);
const env = process.env;
assert(
  env.DISABLE_CONVEX_REPORTING === "1" &&
    !env.CLIENT_WEB_TOOLS &&
    !env.EVALS_EXPERIMENT,
);
assert(!env.CONVEX_AUTH_TOKEN && !env.CONVEX_EVAL_URL);

// Dollar cap per shard of 31 tasks. Astra's earlier docs pass cost $20.16.
const SHARD_LIMIT_USD: Record<string, number> = {
  "openai/gpt-6.3-astra": 6.5,
  "anthropic/claude-haiku-5.5": 0.5,
  "meta/muse-ember": 0.5,
  "upstage/solar-mini-4-5": 0.5,
};
const slug = env.MODELS!;
assert(slug in SHARD_LIMIT_USD, "Model is not part of this test");
const model = slug.split("/")[1];
const read = (path: string) => readFileSync(path, "utf8");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const save = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
const dir = resolve(env.AUDIT_DIR!, model);
mkdirSync(dir, { recursive: true });

// NPM_PACKAGE is node_modules/convex from the published tarball.
const root = resolve(env.NPM_PACKAGE!);
assert.equal(JSON.parse(read(join(root, "package.json"))).version, "1.52.0");
const docs = join(root, "docs");
const pages = new Set(
  new Bun.Glob("**/*.{md,mdx}").scanSync({ cwd: docs, onlyFiles: true }),
);
assert(pages.size > 200 && pages.has("index.md"));
const entry = read(join(docs, "what-to-use-when.md"));
assert.equal(
  hash(entry),
  "347fd996a07ea3f9d3ba9552d1776e53cc2713d45dac733ac0d9995ddd082a3a",
);
const pointer = read("scripts/npm-docs-test/pointer.md");
assert.equal(
  hash(pointer),
  "6d7bc161daf4d701f734f3ec3fc7ccf075259f04d91cd0760bb074e383be4520",
);

// READMEs of the packages the entry page tells agents to read after install.
const modules = resolve(root, "..");
const readmes = new Map<string, string>();
for (const line of read("scripts/npm-docs-test/readmes.txt").split("\n")) {
  const name = line.trim().replace(/@[^@]+$/, "");
  if (!name) continue;
  const path = join(modules, name, "README.md");
  assert(existsSync(path), "Missing README for " + name);
  readmes.set("node_modules/" + name + "/README.md", read(path));
}
assert.equal(readmes.size, 21);

// Say which file the page is, so a model doesn't spend a lookup re-reading it.
const ENTRY_PATH = "node_modules/convex/docs/what-to-use-when.md";
const GUIDANCE = pointer + "\nContents of `" + ENTRY_PATH + "`:\n\n" + entry;
const tasks = [...new Bun.Glob("*/*/TASK.txt").scanSync({ cwd: "evals" })]
  .sort()
  .map((f, i) => {
    const [category, eval_name] = f.split("/");
    const task = read(join("evals", f));
    const pipeline = getEvalPipeline(category, eval_name);
    const base = renderPrompt(task, pipeline === "module");
    // Same place the old guidelines sat: after the coding standards.
    const marker = "\n\n# File Structure\n";
    assert(base.split(marker).length >= 2);
    const at = base.indexOf(marker);
    const prompt = base.slice(0, at) + "\n\n" + GUIDANCE + base.slice(at);
    assert.equal(prompt.replace("\n\n" + GUIDANCE, ""), base);
    return {
      id: category + "/" + eval_name,
      category,
      eval_name,
      task,
      prompt,
      pipeline,
      shard: i % 4,
    };
  });
assert.equal(tasks.length, 124);

if (mode === "plan") {
  save(join(dir, "plan.json"), {
    convex: "1.52.0",
    pages: pages.size,
    readmes: [...readmes].map(([path, body]) => ({ path, sha256: hash(body) })),
    tasks: tasks.map(({ task, prompt, ...row }) => ({
      ...row,
      taskHash: hash(task),
      promptHash: hash(prompt),
    })),
  });
  console.log(
    tasks.length,
    "tasks",
    pages.size,
    "pages",
    readmes.size,
    "READMEs",
    model,
  );
  process.exit(0);
}
assert(mode === "generate" || mode === "grade");
// One ordinary query and one task where a component is the expected answer.
const pilot = [
  "002-queries/012-index_and_filter",
  "007-components/019-choose_presence_online",
];
assert(selection === "pilot" || selection === "full");
const shard = Number(part);
assert(Number.isInteger(shard) && shard >= 0 && shard < 4);
const selected = tasks.filter((t) =>
  selection === "pilot" ? pilot.includes(t.id) : t.shard === shard,
);
assert.equal(selected.length, selection === "pilot" ? 2 : 31);

let spent = 0;
const limit = selection === "pilot" ? 0.75 : SHARD_LIMIT_USD[slug];
const client = createOpenAICompatible({
  name: "openrouter",
  baseURL: OPENROUTER_BASE_URL,
  apiKey: env.OPENROUTER_API_KEY,
  // Same setting the leaderboard runner sends.
  transformRequestBody: (b) => ({ ...b, reasoning: { effort: "medium" } }),
}).chatModel(slug);

type Read = { page: string; chars: number; status: string };

/** One model answer, with up to two lookup rounds before it must write. */
async function attempt(prompt: string) {
  const reads: Read[] = [];
  let remaining = 36000;
  const lookup = (p: string) => {
    const path = p.replace(/^\.\//, "").split("#")[0];
    // Accept a README path with or without the node_modules/ prefix.
    const readme = path.startsWith("node_modules/")
      ? path
      : "node_modules/" + path;
    if (readmes.has(readme))
      return { page: readme, full: readmes.get(readme)! };
    const page = path.replace(/^node_modules\/convex\/docs\//, "");
    return { page, full: pages.has(page) ? read(join(docs, page)) : null };
  };
  const tools = {
    read_doc: tool({
      description:
        "Read one or more files from this project's node_modules. Pages in node_modules/convex/docs/ can be given by their path inside that folder (index.md lists them). A component README is node_modules/@convex-dev/<name>/README.md. You can use two rounds, 36000 characters total. After that, write your answer.",
      inputSchema: z.object({ paths: z.array(z.string()).min(1).max(4) }),
      execute: async ({ paths }) =>
        paths.map((p) => {
          const { page, full } = lookup(p);
          if (page === "what-to-use-when.md") {
            reads.push({ page, chars: 0, status: "in-prompt" });
            return {
              page,
              status: "already shown in full in your instructions above",
              body: "",
            };
          }
          const body = full?.slice(0, remaining) ?? "";
          remaining -= body.length;
          const status =
            full === null
              ? "missing"
              : body.length < full.length
                ? "truncated"
                : "read";
          reads.push({ page, chars: body.length, status });
          return { page, status, body };
        }),
    }),
  };
  let streamError: string | undefined;
  const result = streamText({
    model: client,
    system: SYSTEM_PROMPT,
    prompt,
    maxOutputTokens: 16384,
    maxRetries: 2,
    abortSignal: AbortSignal.timeout(300000),
    headers: { "x-session-id": crypto.randomUUID() },
    tools,
    stopWhen: stepCountIs(3),
    // On the last step, say plainly that lookups are over. Without this a
    // model that wants another page writes a tool call as text and stops.
    prepareStep: ({ stepNumber, messages }) =>
      stepNumber >= 2 || !remaining
        ? {
            toolChoice: "none" as const,
            messages: [
              ...messages,
              {
                role: "user" as const,
                content:
                  "You have no lookups left. Write your complete answer now, starting with `# Files`.",
              },
            ],
          }
        : {},
    onError: ({ error }) => {
      streamError ??= String(error).slice(0, 600);
    },
  });
  let text = "";
  let usage: {
    cost?: number;
    inputTokens?: number;
    outputTokens?: number;
    finish: string;
  }[] = [];
  try {
    const steps = await result.steps;
    usage = steps.map((s) => {
      const u = normalizeUsageForScoring(s.usage);
      const cost = (u?.raw as { cost?: unknown } | undefined)?.cost;
      return {
        cost: typeof cost === "number" ? cost : undefined,
        inputTokens: u?.inputTokens,
        outputTokens: u?.outputTokens,
        finish: s.finishReason,
      };
    });
    text = await result.text;
  } catch (e) {
    streamError ??= String(e).slice(0, 600);
  }
  const finish = usage.at(-1)?.finish;
  return {
    reads,
    usage,
    text,
    error: streamError,
    answered:
      Boolean(text.trim()) && finish !== "error" && finish !== "tool-calls",
  };
}

let incomplete = 0;
let unpriced = 0;
for (const { id, category, eval_name, task, prompt, pipeline } of selected) {
  const prefix = join(dir, id.replace("/", "--") + ".docs");
  const generated = prefix + ".json";
  const promptHash = hash(prompt);
  if (mode === "generate") {
    assert(env.OPENROUTER_API_KEY);
    assert(
      !existsSync(prefix + ".attempt") && !existsSync(generated),
      "Refusing to repeat a paid request",
    );
    if (spent >= limit) {
      console.error("Shard budget reached before", id);
      incomplete++;
      continue;
    }
    save(prefix + ".attempt", { model, id, promptHash });
    // The leaderboard runner retries an empty answer as a provider failure.
    const attempts = [await attempt(prompt)];
    if (!attempts[0].answered) attempts.push(await attempt(prompt));
    const last = attempts.at(-1)!;
    const files = parseMarkdownResponse(last.text);
    const complete = last.answered;
    const costs = attempts.flatMap((a) => a.usage.map((u) => u.cost));
    if (!costs.length || costs.some((c) => c === undefined)) unpriced++;
    spent += costs.reduce<number>((sum, c) => sum + (c ?? 0), 0);
    save(generated, {
      id,
      model,
      promptHash,
      attempts: attempts.map(({ text, ...rest }) => rest),
      reads: last.reads,
      usage: last.usage,
      files,
      complete,
      rawResponse: Object.keys(files).length
        ? undefined
        : last.text.slice(0, 20000),
    });
    if (!complete) incomplete++;
    console.log(
      id,
      complete ? Object.keys(files).length + " files" : "NO ANSWER",
      last.reads.map((r) => r.page + ":" + r.status).join(" "),
      "| attempts",
      attempts.length,
      "| cumulative USD",
      spent.toFixed(5),
    );
  } else {
    assert(!env.OPENROUTER_API_KEY);
    const output = prefix + ".score.json";
    if (!existsSync(generated)) {
      incomplete++;
      continue;
    }
    const gen = JSON.parse(read(generated));
    assert(
      gen.id === id && gen.model === model && gen.promptHash === promptHash,
    );
    if (gen.complete === false) {
      incomplete++;
      continue;
    }
    const answer = resolve("evals", id, "answer");
    const expected = Object.fromEntries(
      [...walkAnswer(answer)].map((f) => [relative(answer, f), read(f).trim()]),
    );
    const tempdir = mkdtempSync(join(tmpdir(), "npm-eval-"));
    env.OUTPUT_TEMPDIR = tempdir;
    const metadata = { model: "docs", category, eval_name, tempdir };
    try {
      const scores = await convexScorer(
        tempdir,
        task,
        expected,
        metadata,
        gen.files,
      );
      const pass =
        scores.length > 0 &&
        scores.every((s) => s.score === 1) &&
        scores.some((s) => s.name === "Tests pass");
      const log = join(tempdir, "output", "docs", id, "run.log");
      const diagnostic =
        !pass && existsSync(log) ? read(log).slice(-12000) : undefined;
      save(output, {
        model,
        id,
        promptHash,
        pipeline,
        scores,
        pass,
        diagnostic,
      });
      console.log(
        id,
        pass ? "pass" : "fail",
        scores.map((s) => s.score),
      );
    } catch (e) {
      incomplete++;
      save(output, {
        model,
        id,
        promptHash,
        pipeline,
        infra: String(e).slice(0, 900),
      });
    } finally {
      if (env.GITHUB_ACTIONS === "true")
        rmSync(tempdir, { recursive: true, force: true });
    }
  }
}
if (mode === "generate")
  console.log("Shard total USD", spent.toFixed(5), "unpriced tasks", unpriced);
// Exit 0 either way: the artifacts record which tasks had no answer.
console.log("Tasks without a gradable answer:", incomplete);
