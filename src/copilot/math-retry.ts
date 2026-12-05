import { MAX_PREFIX_LENGTH, MAX_SUFFIX_LENGTH } from "../completion-context";
import { CompletionContext } from "../completion-provider";
import { validateSuggestion } from "../suggestion";
import { CompletionRange, extractInsertion, positionAt } from "./range-conversion";

interface MathRetry {
  readonly projected: CompletionContext;
  readonly closer: "$" | "$$";
}

function isEscaped(text: string, at: number): boolean {
  let start = at;
  while (start > 0 && text[start - 1] === "\\") start--;
  return (at - start) % 2 !== 0;
}

/** Recognize only a final same-line closer in normalized, bounded Markdown context. */
export function projectMathCloser({ prefix, suffix }: CompletionContext): MathRetry | null {
  const closerMatch = /^([ \t]*)(\${1,2})(?=[ \t]*(?:\n|$))/.exec(suffix);
  // If either window may be clipped, we cannot establish surrounding syntax.
  if (!closerMatch || prefix.length >= MAX_PREFIX_LENGTH - 1
    || (suffix.length >= MAX_SUFFIX_LENGTH - 1 && !suffix.includes("\n"))) return null;
  const leading = closerMatch[1]!;
  const closer = closerMatch[2] as MathRetry["closer"];
  const lines = prefix.split("\n");
  const current = lines.pop()!;
  if (!leading && (current.endsWith("$") || isEscaped(current, current.length))) return null;
  // Frontmatter and an open HTML comment are not Markdown math content.
  const hasFrontmatter = /^\uFEFF?---[ \t]*$/.test(lines[0] ?? "");
  const frontmatterEnd = hasFrontmatter
    ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line))
    : -1;
  // Preserve the conservative rejection of math-like frontmatter without letting
  // its contents affect the Markdown scanner below.
  if (hasFrontmatter && (frontmatterEnd === -1
    || lines.slice(1, frontmatterEnd).some(line => line.includes("$$")))) return null;

  const fenceMarker = /^[ \t]*((?:(?:>[ \t]*|(?:[-+*]|\d+[.)])[ \t]+))*)(`{3,}|~{3,})(.*)$/;
  const indented = /^(?: {4}| {0,3}\t)/;
  let fence: string | undefined;
  let codeWidth = 0;
  let display: "open" | "ambiguous" | undefined;
  let inHtmlComment = false;
  let displayAllowsAttachedCloser = false;
  for (const [index, line] of lines.entries()) {
    if (index <= frontmatterEnd) continue;
    const marker = fenceMarker.exec(line);
    if (fence) {
      if (marker && !marker[1] && !indented.test(line) && marker[2]![0] === fence[0]
        && marker[2]!.length >= fence.length && !marker[3]!.trim()) fence = undefined;
      continue;
    }
    // Ignore comment-only lines before interpreting fences or math. Mixed
    // comment/content syntax is deliberately left undecided, as is a line
    // where an existing code span and a comment marker could interact.
    if (inHtmlComment || line.includes("<!--") || line.includes("-->")) {
      if (codeWidth) {
        if (line.includes("`")) return null;
      } else {
        let rest = line;
        while (rest.length) {
          if (inHtmlComment) {
            const end = rest.indexOf("-->");
            if (end < 0) break;
            inHtmlComment = false;
            rest = rest.slice(end + 3);
          } else {
            const start = rest.indexOf("<!--");
            if (start < 0) {
              if (rest.trim()) return null;
              break;
            }
            if (rest.slice(0, start).trim()) return null;
            inHtmlComment = true;
            rest = rest.slice(start + 4);
          }
        }
        if (display) display = "ambiguous";
        continue;
      }
    }
    if (marker && !codeWidth) {
      // Do not try to decide where a nested fence's container ends.
      if (marker[1] || indented.test(line)) return null;
      fence = marker[2]!;
      if (display) display = "ambiguous";
      continue;
    }
    if (!codeWidth && /^ {0,3}\$\$[ \t]*$/.test(line)) {
      if (display !== "ambiguous") {
        display = display ? undefined : "open";
        displayAllowsAttachedCloser = display === "open" && index > frontmatterEnd && !inHtmlComment;
      }
      continue;
    }
    if (display === "open" && displayAllowsAttachedCloser && !inHtmlComment && !indented.test(line)) {
      // Allow just one dollar run, attached to content at the end of the line.
      const attached = /^([^$`]*[^\s$`])\$\$[ \t]*$/.exec(line);
      if (attached && !isEscaped(line, attached[1]!.length)) {
        display = undefined;
        continue;
      }
    }
    if (display && /[$`]/.test(line)) display = "ambiguous";
    if (!display && line.includes("$$")) {
      // A non-standalone run may already be opening a display block. Only a clear
      // pair on this line can be ignored when matching a later standalone opener.
      const runs = [...line.matchAll(/\$+/g)];
      if (runs.length !== 2 || runs.some(run => run[0] !== "$$" || isEscaped(line, run.index))) display = "ambiguous";
    }
    for (const run of line.matchAll(/`+/g)) {
      if (codeWidth === run[0].length) codeWidth = 0;
      else if (!codeWidth) {
        // A backslash escapes at most the first backtick outside a code span.
        codeWidth = run[0].length - Number(isEscaped(line, run.index));
      }
    }
  }

  if (fence || codeWidth || inHtmlComment || current.includes("<!--") || current.includes("-->")
    || current.includes("`") || fenceMarker.test(current) || /^ {0,3}>/.test(current)) return null;
  if (display) {
    if (display !== "open" || closer !== "$$" || current.includes("$")) return null;
  } else {
    // Indented code and multiple/escaped/ambiguous runs are deliberately unsupported.
    if (indented.test(current) || /^ {0,3}(?:[-+*]|\d+[.)])(?: {5}|[ \t]*\t)/.test(current)) return null;
    const openers = [...current.matchAll(/\$+/g)];
    const opener = openers[0];
    if (openers.length !== 1 || !opener || opener[0] !== closer || isEscaped(current, opener.index)) return null;
    if (closer === "$" && (!current[opener.index + 1]
      || /^(?:[\s\p{N}.,]|[+−-][\p{N}.,])/u.test(current.slice(opener.index + 1)))) return null;
  }

  return { closer, projected: { prefix, suffix: leading + suffix.slice(leading.length + closer.length) } };
}

/** Accept only an insertion at the original cursor, without guessing about either suffix. */
export function mathRetryInsertion(context: CompletionContext, retry: MathRetry, item: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const { range } = item as { range?: CompletionRange };
  const cursor = positionAt(retry.projected.prefix, retry.projected.prefix.length);
  if (range?.end?.line !== cursor.line || range.end.character !== cursor.character) return null;
  let text = extractInsertion(retry.projected, item);
  if (text === null) return null;
  const before = context.prefix.length;
  const combined = context.prefix + text;
  for (const run of text.matchAll(/\$+/g)) {
    if (isEscaped(combined, before + run.index)) {
      if (run[0].length > 1) return null;
      continue;
    }
    if (run[0] !== retry.closer) return null;
    text = text.slice(0, run.index);
    break;
  }
  // Reject a trailing escape or dollar that would alter/merge with the real closer.
  if (!text.trim() || /[\n`]/.test(text) || text.endsWith("$") || isEscaped(combined, before + text.length)) return null;
  const lineBreak = context.suffix.indexOf("\n");
  const lineEnd = before + (lineBreak < 0 ? context.suffix.length : lineBreak);
  return validateSuggestion(text, before, lineEnd)?.text ?? null;
}
