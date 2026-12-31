export const handoffHistoryTool = {
  name: 'read_thread_history',
  label: 'Read saved conversation history',
  description: 'Read saved items from this handoff as conversation context. List items newest first and pass earlierPosition as beforePosition for older items. Pass itemId to read text, then pass nextTextOffset as textOffset to continue.',
}

export async function handoffHistoryInput() {
  const { z } = await import('zod/v4')
  return {
    itemId: z.string().max(80).optional(),
    beforePosition: z.number().int().nonnegative().optional(),
    textOffset: z.number().int().nonnegative().optional(),
  }
}
