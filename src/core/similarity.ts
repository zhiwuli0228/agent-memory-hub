/**
 * Lightweight text similarity for intake dedupe (no external model calls).
 *
 * CJK is tokenized into bigrams (the same signal curate/search use), Latin
 * words by whitespace. The score is a weighted Jaccard over title + summary:
 * title carries the conclusion, summary disambiguates the context.
 */

function normalize(value: string): string {
  return value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ').trim()
}

function tokens(text: string): Set<string> {
  const normalized = normalize(text)
  const out = new Set<string>()
  // Keep single-digit/letter distinctions: "成员0" and "成员1" are different
  // memories even though their CJK skeleton is identical.
  for (const word of normalized.match(/[a-z0-9]+/g) ?? []) out.add(word)
  const cjk = normalized.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i < cjk.length; i += 1) out.add(cjk[i]!)
  for (let i = 0; i < cjk.length - 1; i += 1) out.add(cjk.slice(i, i + 2))
  return out
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const token of a) if (b.has(token)) intersection += 1
  return intersection / (a.size + b.size - intersection)
}

export function normalizedTitle(title: string): string {
  return normalize(title).replace(/ /g, '')
}

/** 0..1 similarity for one proposal vs an entry/proposal. */
export function textSimilarity(
  a: { title: string; summary: string; tags?: string[] },
  b: { title: string; summary: string; tags?: string[] },
): number {
  if (normalizedTitle(a.title) === normalizedTitle(b.title)) return 1
  const titleScore = jaccard(tokens(a.title), tokens(b.title))
  const summaryScore = jaccard(tokens(a.summary), tokens(b.summary))
  const tagScore = jaccard(tokens((a.tags ?? []).join(' ')), tokens((b.tags ?? []).join(' ')))
  return Math.round((0.6 * titleScore + 0.32 * summaryScore + 0.08 * tagScore) * 1000) / 1000
}
