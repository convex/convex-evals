import { expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

it("preserves the legacy download and both benchmark identities", () => {
  const bytes = readFileSync(new URL("./models/guidelines.md", import.meta.url));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "b6b776e9d4dacfe8da23a58c9d11ab9cc9c505891c8f6b9fa9cdc69e4266ac37",
  );
});
