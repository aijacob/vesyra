import type { TerseLevel } from "../config.js";

/**
 * Output-side savings. Output tokens cost 4-5x input tokens on most models,
 * so asking the agent to stop narrating is the single biggest lever.
 */
const STYLES: Record<Exclude<TerseLevel, "off">, string> = {
  concise: [
    "Response style (set by the user's vesyra settings):",
    "- Be concise. No preamble, no recap of the task, no closing summary.",
    "- When you change code, show only the changed hunks, never whole files.",
    "- Summarize long command output in one or two lines instead of echoing it.",
    "- Refer to files by path instead of quoting them back.",
  ].join("\n"),
  minimal: [
    "Response style (set by the user's vesyra settings):",
    "- Use the fewest words that stay correct. No preamble, no summary, no pleasantries.",
    "- Explain only when asked. Show only changed hunks. Never echo tool output or file contents.",
    "- Prefer doing over describing. One-line status at the end: what changed, what to run.",
  ].join("\n"),
};

export function terseInstruction(level: TerseLevel): string {
  return level === "off" ? "" : STYLES[level];
}
