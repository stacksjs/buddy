/** What to offer as the next message, from how the last turn ended. Nothing is offered without a reason. */
export function suggestNextPrompts(turn: { failed: boolean, changedFiles: boolean, hasPullRequest: boolean }): string[] {
  if (turn.failed) return ['Find out why the last turn failed and try again']
  if (!turn.changedFiles) return []
  return [
    'Run the tests and type checks that cover these changes',
    'Review these changes for bugs and edge cases',
    turn.hasPullRequest ? 'Push these changes to the pull request' : 'Commit these changes and open a pull request',
  ]
}
