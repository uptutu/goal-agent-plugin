/**
 * Display title rules for a Goal.
 *
 * A Goal's title is what a person reads in the console: a list row, a detail header, an evidence
 * panel. It must therefore be short, must never be a raw identifier, and must never break the
 * text it shows. The rules live here, in one pure module, so the server snapshot and the console
 * cannot drift apart.
 */

/** Maximum number of visible characters in a Goal title, ellipsis included. */
export const GOAL_TITLE_MAX_LENGTH = 35;

/** The ellipsis that marks a truncated title. It counts towards the budget. */
const ELLIPSIS = "…";

/** Grapheme segmentation keeps a surrogate pair and an emoji sequence together. */
const segmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("zh", { granularity: "grapheme" })
  : null;

/**
 * The first `limit` graphemes of a text.
 *
 * The segmentation is lazy: a Goal description can be a megabyte long and the title only ever
 * shows the first 35 characters, so the whole string is never materialized as segments.
 */
function takeGraphemes(text: string, limit: number): string[] {
  const parts: string[] = [];
  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      parts.push(part.segment);
      if (parts.length >= limit) break;
    }
    return parts;
  }
  for (const char of text) {
    parts.push(char);
    if (parts.length >= limit) break;
  }
  return parts;
}

/** Collapses every whitespace run into one space and trims the ends. */
export function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Shortens text that is already whitespace-compacted to at most `GOAL_TITLE_MAX_LENGTH` visible
 * characters. A shortened title ends with an ellipsis and never splits a surrogate pair or an
 * emoji sequence.
 */
function truncateCompactedTitle(compacted: string): string {
  // One grapheme past the budget is enough to know that the title has to be shortened.
  const parts = takeGraphemes(compacted, GOAL_TITLE_MAX_LENGTH + 1);
  if (parts.length <= GOAL_TITLE_MAX_LENGTH) return compacted;
  return `${parts.slice(0, GOAL_TITLE_MAX_LENGTH - 1).join("")}${ELLIPSIS}`;
}

/** Shortens text to at most `GOAL_TITLE_MAX_LENGTH` visible characters. */
export function truncateGoalTitle(text: string): string {
  return truncateCompactedTitle(compactWhitespace(text));
}

/**
 * A Goal id reduced to something a person can read at a glance. The full id stays available
 * wherever a technical locator is needed; this is the short form used next to a title.
 */
export function shortGoalId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return "";
  const uuid = /^(?:.*_)?([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(trimmed);
  if (uuid) return uuid[1]!;
  return trimmed.length <= 12 ? trimmed : trimmed.slice(0, 12);
}

/** The fields a display title can be derived from. Every one of them is optional. */
export type GoalTitleSource = {
  id?: string | null;
  /** Semantic summary produced by the clarification agent. */
  summary?: string | null;
  spec?: { goal?: string | null; title?: string | null } | null;
  pendingSpec?: { title?: string | null } | null;
  restatement?: string | null;
  rawInput?: string | null;
  goalText?: string | null;
};

/**
 * The title a person sees.
 *
 * The semantic summary of a clarified Goal wins, because it names the outcome in the user's own
 * language. An older record without one falls back to the specification, then to the restatement,
 * then to the original request, and only then to a short id.
 */
export function goalDisplayTitle(source: GoalTitleSource): string {
  const candidates = [
    source.summary,
    source.spec?.goal,
    source.spec?.title,
    source.pendingSpec?.title,
    source.restatement,
    source.rawInput,
    source.goalText,
  ];
  for (const candidate of candidates) {
    const text = compactWhitespace(candidate ?? "");
    if (text) return truncateCompactedTitle(text);
  }
  return shortGoalId(source.id ?? "") || "Untitled goal";
}
