/**
 * Memory maturity layers (Tencent Memory Hub L1/L2/L3 mapping).
 *
 * The hub stores Markdown, so the layer is frontmatter metadata, not a Git
 * directory: L1 atomic facts, L2 scenarios that aggregate atomic entries, and
 * L3 core principles/templates. L0 raw conversations are deliberately not
 * stored here — they stay in the runtime memory store and are referenced by
 * source_refs.
 */

import type { KnowledgeFrontmatter } from './types.js'

export type MemoryLayer = 'L1' | 'L2' | 'L3'
export type MemoryRole = 'atomic' | 'scenario' | 'core'

export const MEMORY_LAYERS: readonly MemoryLayer[] = ['L1', 'L2', 'L3']
export const MEMORY_ROLES: readonly MemoryRole[] = ['atomic', 'scenario', 'core']

export function isMemoryLayer(value: unknown): value is MemoryLayer {
  return value === 'L1' || value === 'L2' || value === 'L3'
}

export function isMemoryRole(value: unknown): value is MemoryRole {
  return value === 'atomic' || value === 'scenario' || value === 'core'
}

/** Read the explicit layer, falling back to a role or L1 (current corpus). */
export function memoryLayer(fm: KnowledgeFrontmatter): MemoryLayer {
  const raw = fm.extra['layer']
  if (isMemoryLayer(raw)) return raw
  const role = fm.extra['layer_role']
  if (role === 'scenario') return 'L2'
  if (role === 'core') return 'L3'
  return 'L1'
}

export function memoryRole(fm: KnowledgeFrontmatter): MemoryRole {
  const raw = fm.extra['layer_role']
  if (isMemoryRole(raw)) return raw
  const layer = memoryLayer(fm)
  return layer === 'L2' ? 'scenario' : layer === 'L3' ? 'core' : 'atomic'
}

export function layerLabel(layer: MemoryLayer): string {
  return layer === 'L2' ? 'L2 场景' : layer === 'L3' ? 'L3 核心' : 'L1 原子'
}

export function roleForLayer(layer: MemoryLayer): MemoryRole {
  return layer === 'L2' ? 'scenario' : layer === 'L3' ? 'core' : 'atomic'
}
