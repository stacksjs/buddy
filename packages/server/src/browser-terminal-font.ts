/** Canvas font metrics can distinguish an installed family from either generic fallback. */
export function validateTerminalFont(document: Document, family: string): string {
  const context = document.createElement('canvas').getContext('2d')
  if (!context) return 'The browser could not read the font metrics.'
  const sample = 'iiiiiiiiWWWWWWWW00000000'
  const available = ['monospace', 'serif'].some((fallback) => {
    context.font = `32px ${fallback}`
    const fallbackWidth = context.measureText(sample).width
    context.font = `32px "${family}", ${fallback}`
    return Math.abs(context.measureText(sample).width - fallbackWidth) > 0.1
  })
  if (!available) return 'This font is unavailable on this device.'

  context.font = `32px "${family}", monospace`
  const widths = ['iiiiiiii', 'WWWWWWWW', '00000000'].map(sample => context.measureText(sample).width)
  if (Math.max(...widths) - Math.min(...widths) > 0.1) return 'Choose a fixed-width font for the terminal.'
  return ''
}
