/** The next effort up or down a model's list, stopping at either end. */
export function nextReasoningEffort(efforts: readonly string[], current: string, direction: number): string | undefined {
  if (!efforts.length) return
  const index = efforts.indexOf(current)
  // With no known starting point, begin in the middle.
  if (index < 0) return efforts[Math.floor((efforts.length - 1) / 2)]
  return efforts[Math.max(0, Math.min(efforts.length - 1, index + direction))]
}
