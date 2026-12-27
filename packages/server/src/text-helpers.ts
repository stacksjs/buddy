/**
 * Smart thread title synthesis and voice dictation post-processing helpers
 * (adapted conceptually from T3 Code's textGeneration/TranscriptionPostProcessing.ts).
 */

const LEADING_FILLER_RE = /^(?:(?:hey|hi|hello|please|can you|could you|would you|i need you to|let's|lets)\s+)+/iu

/**
 * Derive a concise, clean thread title from an initial user prompt without
 * requiring a separate LLM round trip.
 */
export function synthesizeThreadTitle(rawPrompt: string, maxLength = 60): string {
  const withoutCode = rawPrompt
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/[#>*_[\]]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()

  const firstSentence = (withoutCode.split(/(?<=[.!?])\s+|\n/u)[0] ?? withoutCode).trim()
  const stripped = firstSentence.replace(LEADING_FILLER_RE, '').replace(/[.?!:;,]+$/u, '').trim()
  if (!stripped) return 'New session'

  const capitalized = stripped.charAt(0).toUpperCase() + stripped.slice(1)
  if (capitalized.length <= maxLength) return capitalized
  const clipped = capitalized.slice(0, maxLength - 3).replace(/\s+\S*$/u, '').trimEnd()
  return (clipped || capitalized.slice(0, maxLength - 3)).trimEnd() + '...'
}

/**
 * Build a context-aware LLM cleanup prompt for voice dictation transcripts
 * around the user's current composer selection (T3 Code TranscriptionPostProcessing.ts).
 */
export function buildTranscriptionPostProcessingPrompt(
  instructions: string,
  transcript: string,
  draft: {
    text: string
    selection: { start: number, end: number }
  },
  correctionCue = '',
): string {
  const cue = correctionCue.trim()
  const cueInstructions = cue
    ? `\n\nCorrection cue: ${JSON.stringify(cue)}. Only when this cue clearly marks a spoken self-correction, apply the correction the speaker made and omit the cue from the result. Preserve everything else.`
    : ''
  const cursor = Math.max(0, Math.min(draft.selection.start, draft.text.length))
  const selectionEnd = Math.max(cursor, Math.min(draft.selection.end, draft.text.length))
  const replacesSelection = selectionEnd > cursor
  const placement = replacesSelection
    ? 'The transcript will replace composer_selection between composer_before and composer_after.'
    : 'The transcript will be inserted at the cursor between composer_before and composer_after.'
  const selectionBlock = replacesSelection
    ? `\n<composer_selection>\n${draft.text.slice(cursor, selectionEnd)}\n</composer_selection>`
    : ''

  return `${instructions}${cueInstructions}

<transcript>
${transcript}
</transcript>

${placement} Use the composer draft and insertion position to resolve terminology and formatting without copying existing text.
<composer_before>
${draft.text.slice(0, cursor)}
</composer_before>${selectionBlock}
<composer_after>
${draft.text.slice(selectionEnd)}
</composer_after>`
}

/**
 * Deterministic local dictation cleanup: resolves spoken self-correction cues
 * (e.g. "scratch that" or a custom cue), collapses filler spacing, and cleans
 * punctuation so dictation feels crisp even offline.
 */
export function cleanDictationTranscript(raw: string, correctionCue = 'scratch that'): string {
  let text = raw.replace(/\s+/gu, ' ').trim()
  if (!text) return ''

  const cue = correctionCue.trim()
  if (cue) {
    const escaped = cue.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    const cueRe = new RegExp(`(?:^|[^a-z0-9])[^.!?]*?\\b${escaped}\\b[,:]?\\s*`, 'giu')
    text = text.replace(cueRe, (match) => {
      const lead = match[0] && /[.!?]/u.test(match[0]) ? match[0] + ' ' : ''
      return lead
    })
  }

  text = text
    .replace(/\s+([,.;:?!])/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()

  if (!text) return ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}
