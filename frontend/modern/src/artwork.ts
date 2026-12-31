/** Board artwork for the Modern cards and board details, chosen from public board fields. */

const ARTWORK: Record<string, string> = {
  generic: 'board-generic.svg',
  compact: 'board-compact.svg',
  carrier: 'board-carrier.svg',
  evb: 'board-evb.svg',
  compute: 'board-compute.svg',
}

const normalized = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Resolve an asset next to the module's entry, independent of the page's base path. */
function asset(file: string): string {
  return new URL(`./assets/${file}`, import.meta.url).href
}

/** Select artwork from public board identity fields, with a safe generic fallback for unknown products. */
export function boardArtwork(product: string | null | undefined, soc?: string | null): string {
  const pick = (key: string) => asset(ARTWORK[key]!)
  if (!product) return pick('generic')
  const model = normalized(product)
  const family = normalized(soc ?? '')
  if (model.includes('musecard') && (!family || family.startsWith('k1'))) return pick('compute')
  if ((model.includes('bapif3') || model.includes('bpif3')) && (!family || family.startsWith('k1'))) return pick('compact')
  if ((model.includes('picodeb1') || model.includes('com260')) && (!family || family.startsWith('k3'))) return pick('carrier')
  if (model.includes('evb') && !model.includes('k1') && (!family || family.startsWith('k3'))) return pick('evb')
  return pick('generic')
}

/** Stable colour variation for a card identity mark, independent of lease state. */
export function boardPalette(name: string): `palette-${1 | 2 | 3 | 4 | 5 | 6}` {
  let hash = 0
  for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0
  return `palette-${(hash % 6) + 1}` as `palette-${1 | 2 | 3 | 4 | 5 | 6}`
}
