import { getTokenizer } from "@anthropic-ai/tokenizer";

let tokenizer: ReturnType<typeof getTokenizer> | undefined;

const CHUNK_CHARS = 4_000;
const SAMPLE_CAP_CHARS = 64_000;

export function countFullTokens(text: string): number {
  tokenizer ??= getTokenizer();
  let n = 0;
  let previousChunk = "";
  let previousCount = 0;
  for (let i = 0; i < text.length; i += CHUNK_CHARS) {
    const chunk = text.slice(i, i + CHUNK_CHARS);
    if (chunk !== previousChunk) {
      previousChunk = chunk;
      previousCount = tokenizer.encode(chunk.normalize("NFKC"), "all").length;
    }
    n += previousCount;
  }
  return n;
}

export function countTokens(text: string): number {
  if (text.length <= SAMPLE_CAP_CHARS) return countFullTokens(text);
  const sample = text.slice(0, SAMPLE_CAP_CHARS);
  return Math.ceil((countFullTokens(sample) * text.length) / sample.length);
}
