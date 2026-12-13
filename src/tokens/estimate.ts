import { Tiktoken } from "js-tiktoken/lite";
import o200k from "js-tiktoken/ranks/o200k_base";

/**
 * Local token estimator. Exact usage always comes from the agent itself when it
 * reports it; this is for pre-send previews, savings math, and agents that
 * report nothing (most ACP agents).
 *
 * o200k_base is within a few percent of Claude's tokenizer on English and code;
 * we apply a small correction factor and always label results as estimates.
 */

let enc: Tiktoken | null = null;
function encoder(): Tiktoken {
  if (!enc) enc = new Tiktoken(o200k);
  return enc;
}

const CORRECTION: Record<string, number> = { claude: 1.08, codex: 1, default: 1.04 };
const MAX_EXACT = 400_000;

export function estimateTokens(text: string, family: string = "default"): number {
  if (!text) return 0;
  const factor = CORRECTION[family] ?? CORRECTION.default!;
  if (text.length > MAX_EXACT) {
    // Very large inputs: sample to keep the UI responsive.
    const sample = text.slice(0, 50_000);
    const perChar = encoder().encode(sample, [], []).length / sample.length;
    return Math.round(text.length * perChar * factor);
  }
  return Math.round(encoder().encode(text, [], []).length * factor);
}
