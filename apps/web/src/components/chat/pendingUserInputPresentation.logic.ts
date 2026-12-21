import type { PendingUserInputQuestion } from "@t3tools/client-runtime/state/pending-user-input";

export interface ParsedPendingUserInputOptionLabel {
  readonly displayLabel: string;
  readonly recommended: boolean;
}

const RECOMMENDED_PREFIX_PATTERN =
  /^\s*(?:\(\s*(?:recommended|推荐)\s*\)|\[\s*(?:recommended|推荐)\s*\]|（\s*(?:recommended|推荐)\s*）|【\s*(?:recommended|推荐)\s*】)(?:\s*[-–—:·]\s*|\s+)?/i;

const RECOMMENDED_SUFFIX_PATTERN =
  /(?:\s*[-–—:·]\s*|\s+)?(?:\(\s*(?:recommended|推荐)\s*\)|\[\s*(?:recommended|推荐)\s*\]|（\s*(?:recommended|推荐)\s*）|【\s*(?:recommended|推荐)\s*】)\s*$/i;

export function parsePendingUserInputOptionLabel(label: string): ParsedPendingUserInputOptionLabel {
  const trimmed = label.trim();
  let stripped = trimmed;
  let recommended = false;

  if (RECOMMENDED_PREFIX_PATTERN.test(stripped)) {
    recommended = true;
    stripped = stripped.replace(RECOMMENDED_PREFIX_PATTERN, "").trim();
  }
  if (RECOMMENDED_SUFFIX_PATTERN.test(stripped)) {
    recommended = true;
    stripped = stripped.replace(RECOMMENDED_SUFFIX_PATTERN, "").trim();
  }

  return {
    displayLabel: stripped.length > 0 ? stripped : trimmed,
    recommended,
  };
}

export function findRecommendedOptionValue(
  question: Pick<PendingUserInputQuestion, "options">,
): string | null {
  for (const option of question.options) {
    if (parsePendingUserInputOptionLabel(option.label).recommended) {
      return option.value ?? option.label;
    }
  }
  return null;
}

export function hasAnyRecommendedOption(
  questions: ReadonlyArray<Pick<PendingUserInputQuestion, "options">>,
): boolean {
  return questions.some((question) => findRecommendedOptionValue(question) !== null);
}
