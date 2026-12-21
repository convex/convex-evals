export const BASELINE_EXPERIMENT = "no_guidelines";
export const WEB_EXPERIMENT = "no_guidelines_with_web";
/** The docs shipped in the convex npm package. See docs/no-guidelines-with-docs.md. */
export const DOCS_EXPERIMENT = "no_guidelines_with_docs";

export type CodingExperiment =
  | typeof BASELINE_EXPERIMENT
  | typeof WEB_EXPERIMENT
  | typeof DOCS_EXPERIMENT;

export function isBundledDocsExperiment(
  experiment: string | undefined,
): boolean {
  return experiment === DOCS_EXPERIMENT;
}

export function isWebResearchExperiment(
  experiment: string | undefined,
): boolean {
  return experiment === WEB_EXPERIMENT;
}

/** Reject unavailable experiments before model calls or result reporting. */
export function validateExperimentConfiguration(
  experiment: string | undefined,
  env: Record<string, string | undefined> = process.env,
): asserts experiment is CodingExperiment | undefined {
  // Old launch commands must fail rather than silently run the default harness.
  if (env.EVALS_NATIVE_HARNESS || env.EVALS_NATIVE_WEB_SEARCH) {
    throw new Error(
      "Native harness experiments have been removed. Unset EVALS_NATIVE_HARNESS and EVALS_NATIVE_WEB_SEARCH. See docs/no-guidelines-with-web.md.",
    );
  }

  if (
    experiment !== undefined &&
    !isWebResearchExperiment(experiment) &&
    !isBundledDocsExperiment(experiment) &&
    experiment !== BASELINE_EXPERIMENT
  ) {
    throw new Error(
      `Unsupported EVALS_EXPERIMENT: ${experiment}. Use ${BASELINE_EXPERIMENT}, ${DOCS_EXPERIMENT} or ${WEB_EXPERIMENT}.`,
    );
  }

  if (env.CUSTOM_GUIDELINES_PATH) {
    throw new Error(
      "This benchmark does not allow CUSTOM_GUIDELINES_PATH.",
    );
  }
}
