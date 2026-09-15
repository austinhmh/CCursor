export function compareTextByCodepoint(leftText: string, rightText: string): number {
  if (leftText < rightText)
    return -1
  if (leftText > rightText)
    return 1
  return 0
}

export function sortObjectKeysRecursively(value: unknown): unknown {
  if (Array.isArray(value))
    return value.map(sortObjectKeysRecursively)

  if (!value || typeof value !== 'object')
    return value

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([leftKey], [rightKey]) => compareTextByCodepoint(leftKey, rightKey))
      .map(([key, nestedValue]) => [key, sortObjectKeysRecursively(nestedValue)]),
  )
}
