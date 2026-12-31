import type { ClientCommand, Command, HarnessEvent } from '@harness/contract'
import type { Engine, EngineStore, SessionState } from '@harness/engine'
import type { WorkflowAgentRuntime } from './agent'
import { hashToken } from '../access'
import { workspaceSettings } from '@harness/engine'
import { driverKinds } from '@harness/drivers'
import { workflowProject } from './tracker-triggers'

export function workflowAgentRuntime(
  engine: Engine,
  readCommand: EngineStore['readCommand'],
  broadcast: (events: HarnessEvent[]) => void,
  launch: (events: HarnessEvent[], allowProjectCommands: boolean) => void,
  stop: (sessionId: number, turnId: number) => Promise<void>,
): WorkflowAgentRuntime {
  function scoped(session: SessionState | undefined, profile: number) {
    const workspace = session && engine.current.workspaces.get(session.workspaceId)
    return workspace?.profileId === profile && workspace.trusted && !workspace.scratch
  }

  async function dispatch(id: string, command: ClientCommand) {
    const result = await engine.dispatch({ id, at: Date.now(), command })
    if (!result.replayed) broadcast(result.events)
    return result
  }

  return {
    async prepare({ key, profile, project, title, options, brief, ensureAlive }) {
      const id = 'workflow_agent_' + hashToken(key)
      let sessionId = options.thread?.sessionId
      if (sessionId === undefined) {
        const requested = options.project ?? project
        const state = engine.current
        const projects = [...state.workspaces.values()].filter(workspace => workspace.profileId === profile && workspace.trusted && !workspace.scratch)
        const workspace = requested === undefined ? projects.length === 1 ? projects[0] : undefined : workflowProject(state, profile, requested)
        if (!workspace) throw new Error('Choose a trusted project in the workflow’s profile.')
        const driverKind = options.driver ?? workspaceSettings(state, workspace.id).defaultDriver
        if (!driverKinds().includes(driverKind)) throw new Error('Choose an available provider for this agent step.')
        if ((options.isolate !== undefined && typeof options.isolate !== 'boolean')
          || (options.model !== undefined && (typeof options.model !== 'string' || !options.model.trim() || options.model.length > 200)))
          throw new Error('Choose valid model and checkout options for this agent step.')
        ensureAlive()
        const created = await dispatch(id + '_thread', {
          type: 'session.create', workspaceId: workspace.id, driverKind, isolate: options.isolate, model: options.model,
          providerInstanceId: options.providerInstanceId, codexTurnOptions: options.codexTurnOptions, issue: options.issue,
        })
        const session = created.events.find(event => event.payload.type === 'session.created')
        if (!session || session.payload.type !== 'session.created' || session.payload.workspaceId !== workspace.id)
          throw new Error('The original agent thread could not be restored.')
        sessionId = session.sessionId
        ensureAlive()
        await dispatch(id + '_title', { type: 'session.organize', sessionId, action: 'rename', title })
      }
      if (!scoped(engine.current.sessions.get(sessionId), profile))
        throw new Error('The agent thread is unavailable in a trusted project in this profile.')
      ensureAlive()
      const started = await dispatch(id + '_turn', { type: 'session.turn.start', sessionId, text: brief })
      const event = started.events.find(value => value.sessionId === sessionId && value.payload.type === 'turn.started')
      if (event?.payload.type !== 'turn.started') throw new Error('The agent turn could not be started.')
      return { sessionId, turnId: event.payload.turnId, created: options.thread === undefined, launch: () => {
        if (!started.replayed) launch(started.events, true)
      } }
    },
    async ending(sessionId, turnId) {
      const session = engine.current.sessions.get(sessionId)
      const turn = session?.turns.find(item => item.id === turnId)
      if (!session || !turn) return { ending: 'failed', reason: 'The agent thread or turn is no longer available.' }
      if (turn.status === 'running' || turn.status === 'pending') return null
      if (turn.status === 'complete') return { ending: 'completed', reply: turn.response }
      if (turn.status === 'interrupted') {
        const recovered = await readCommand(`boot_interrupt_${sessionId}_${turnId}`)
        if (recovered?.some(event => event.payload.type === 'turn.interrupted'))
          return { ending: 'failed', reason: 'The host restarted while the agent was working.' }
        return { ending: 'interrupted', reason: 'The agent turn was stopped.' }
      }
      return { ending: 'failed', reason: session.lastError && session.turns.at(-1)?.id === turnId
        ? session.lastError.slice(0, 2000) : 'The agent turn failed.' }
    },
    async interrupt(sessionId, turnId, key) {
      const command: Command = { type: 'thread.turn.interrupt', sessionId, turnId }
      const result = await engine.dispatchInternal({ id: 'workflow_interrupt_' + hashToken(key), at: Date.now(), command })
      if (result.replayed || !result.events.length) return
      broadcast(result.events)
      await stop(sessionId, turnId).catch(() => {})
    },
  }
}
