export const kiroCliFixture = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2).join(' ')
const home = process.env.HOME
const localAccount = Bun.file(join(home, 'account.json'))
const apiKey = process.env.KIRO_API_KEY
const keyAccount = typeof kiroKeyFixtures === 'undefined' || !apiKey || !Object.hasOwn(kiroKeyFixtures, apiKey) ? null : kiroKeyFixtures[apiKey]
const account = keyAccount ?? (await localAccount.exists() ? await localAccount.json() : 'signed-out')
const record = entry => appendFileSync(join(home, 'calls.jsonl'), JSON.stringify(entry) + '\\n')
record(args)

if (args === '--version') console.log('kiro-cli 2.27.0')
else if (args === 'whoami --format json') {
  if (account === 'signed-out') {
    console.log('{"account":null}')
    process.exitCode = 1
  }
  else if (account === 'broken') {
    console.log('Could not read the account')
    process.exitCode = 1
  }
  else if (keyAccount) console.log('{"accountType":"ApiKey","email":null}')
  else console.log('{"accountType":"IdentityCenter","email":"fixture@example.invalid"}\\nProfile: fixture')
}
else if (args === 'chat --list-models --format json') {
  if (!account.models) throw new Error('Catalog was called without a signed-in account')
  console.log(JSON.stringify(account))
}
else if (args === 'acp --agent-engine=v3 --auth-method=cli') {
  const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }))
  const originalId = account.scratchRoot && process.cwd().startsWith(account.scratchRoot)
    ? 'kiro-native-scratch' : 'kiro-native-fixture'
  let sessionId = originalId
  const historyPath = join(home, 'native-history.json')
  const readHistories = () => existsSync(historyPath) ? JSON.parse(readFileSync(historyPath, 'utf8')) : {}
  const persist = histories => writeFileSync(historyPath, JSON.stringify(histories))
  const chunk = text => send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
  } } })
  const success = id => send({ id, result: { stopReason: 'end_turn' } })
  const update = (sessionUpdate, fields) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } })
  const kiroInfo = (kind, fields = {}) => update('session_info_update', { _meta: { kiro: { kind, ...fields } } })
  let promptId
  let steerGate
  let startGate
  let promptStarted = false
  const startHeldPrompt = () => {
    promptStarted = true
    record('prompt-started')
    kiroInfo('turn_start')
    update('tool_call', { toolCallId: 'steer-tool', title: 'Waiting fixture tool', status: 'in_progress' })
  }
  let activeModel = 'auto'
  let activeEffort = 'medium'
  let activeAgent = 'kiro_default'
  let autopilot = 'on'
  const agentOption = () => ({ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: activeAgent, options: account.agents })
  const configOptions = () => [
    ...(account.agents ? [agentOption()] : []),
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: activeModel,
      options: (account.models ?? []).map(model => ({ value: model.model_id, name: model.model_name })) },
    { id: 'autopilot', name: 'Autopilot', type: 'select', currentValue: autopilot,
      options: [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }] },
    { id: 'effortLevel', name: 'Reasoning', type: 'select', currentValue: activeEffort, options: [
      { group: 'default', name: 'Default', options: [{ value: 'medium', name: 'Medium' }] },
      { group: 'more', name: 'More', options: [{ value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra high' }] },
    ] },
  ]
  const advertise = () => send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'config_option_update', configOptions: configOptions(),
  } } })
  createInterface({ input: process.stdin }).on('line', (line) => {
    const frame = JSON.parse(line)
    const { id, method, params, result } = frame
    record(frame)
    if (method === 'initialize') {
      const extensionMethods = account.compaction ? ['_kiro/session/compact'] : []
      const sessionCapabilities = account.fork ? { fork: { _meta: { kiro: { messageId: true } } } } : {}
      send({ id, result: { protocolVersion: 1, agentCapabilities: {
        sessionCapabilities, promptCapabilities: { image: Boolean(account.images) },
        _meta: { kiro: { extensionMethods, sessionList: Boolean(account.steering) } },
      } } })
    }
    else if (method === '_kiro/config/template') {
      if (account.agents) send({ id, result: { configOptions: [agentOption()] } })
      else send({ id, error: { code: -32601, message: 'Configuration unavailable' } })
    }
    else if (method === 'session/new') {
      if (account.cloudConfig) {
        send({ method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: 'fixture-tool', status: 'in_progress',
          _meta: { kiro: { toolId: 'fetch_cloud_config' } },
          rawInput: { private: 'fixture account configuration' },
        } } })
      }
      send({ id, result: { sessionId, ...(account.reasoning || account.agents ? { configOptions: configOptions() } : {}) } })
    }
    else if (method === 'session/load' && (params.sessionId === originalId || Object.hasOwn(readHistories(), params.sessionId))) {
      sessionId = params.sessionId
      chunk('history already shown')
      send({ id, result: {
        ...(account.agents ? { configOptions: configOptions() } : {}),
        ...(account.loadAs ? { sessionId: account.loadAs } : {}),
      } })
    }
    else if (method === 'session/load') send({ id, error: { code: -32602, message: 'Unknown conversation' } })
    else if (method === 'session/fork') {
      const histories = readHistories()
      const history = histories[params.sessionId]
      const boundary = history?.findIndex(turn => turn.id === params._meta?.kiro?.messageId)
      if (boundary === undefined || boundary < 0) {
        send({ id, error: { code: -32602, message: 'Unknown fork boundary' } })
        return
      }
      const forkId = 'kiro-native-fork'
      histories[forkId] = history.slice(0, boundary + 1)
      persist(histories)
      send({ id, result: { sessionId: forkId } })
    }
    else if (method === 'session/set_config_option') {
      if (params.configId === 'autopilot') {
        autopilot = params.value
        send({ id, result: account.reasoning || account.agents ? { configOptions: configOptions() } : {} })
      }
      else if (account.agents && params.configId === 'mode') {
        activeAgent = params.value
        activeModel = 'agent-specific-model'
        send({ id, result: { configOptions: configOptions() } })
      }
      else if (account.reasoning && params.configId === 'model') {
        send({ id, result: { configOptions: configOptions() } })
        setTimeout(() => {
          activeModel = params.value
          activeEffort = 'medium'
          advertise()
        }, 70)
      }
      else if (account.reasoning && params.configId === 'effortLevel') {
        if (account.reasoning === 'reject') send({ id, error: { code: -32602, message: 'Effort unavailable' } })
        else {
          activeEffort = params.value
          send({ id, result: { configOptions: configOptions() } })
        }
      }
      else send({ id, result: {} })
    }
    else if (method === '_kiro/session/compact' && params.sessionId === sessionId) {
      chunk('private compaction summary')
      if (account.compaction !== 'wait') send({ id, result: { success: account.compaction === 'confirmed' } })
    }
    else if (method === '_session/steer' && params.sessionId === sessionId) {
      const messageId = 'steer-fixture'
      const respond = () => send({ id, result: { queued: true, messageId } })
      const inject = () => {
        update('tool_call_update', { toolCallId: 'steer-tool', status: 'completed' })
        kiroInfo('steering_injected', { messageId })
        chunk('Steer received. [STEA')
        chunk('DY] ')
        chunk('[STEER')
        chunk('ING steer-fixture: control')
        chunk(' note]')
        chunk('Done. [STEER')
        kiroInfo('steering_cleared', { messageIds: [messageId] })
      }
      if (account.steering === 'early') {
        inject()
        respond()
        success(promptId)
      }
      else if (account.steering === 'unsupported') {
        send({ id, error: { code: -32601, message: 'Method not found' } })
        success(promptId)
      }
      else {
        respond()
        if (account.steering === 'lost') process.exit(1)
        if (account.steering === 'finished') {
          success(promptId)
          kiroInfo('steering_injected', { messageId })
        }
        if (account.steering === 'cleared') {
          kiroInfo('steering_cleared', { messageIds: [messageId] })
          success(promptId)
        }
        if (account.steering === 'wait') {
          kiroInfo('steering_injected', { messageId: 'unrelated-steer' })
          steerGate = setInterval(() => {
            if (!existsSync(join(home, 'deliver-steer'))) return
            clearInterval(steerGate)
            inject()
            success(promptId)
          }, 25)
        }
      }
    }
    else if (method === 'session/cancel' && promptId) {
      if (!promptStarted) return
      clearInterval(steerGate)
      clearInterval(startGate)
      const cancelledId = promptId
      setTimeout(() => {
        record('prompt-cancelled')
        send({ id: cancelledId, result: { stopReason: 'cancelled' } })
      }, 75)
    }
    else if (method === 'session/prompt') {
      const text = params.prompt.find(block => block.type === 'text')?.text ?? ''
      if (account.fork) {
        const histories = readHistories()
        const history = histories[sessionId] ??= []
        if (text === 'Recall fork context.')
          chunk('Native history: ' + history.map(turn => turn.text).join(' / '))
        if (history.length) {
          update('agent_message_chunk', {
            content: { type: 'text', text: 'late duplicate from native replay' },
            _meta: { kiro: { replay: true } },
          })
        }
        const userMessageId = sessionId + '-turn-' + (history.length + 1)
        history.push({ id: userMessageId, text })
        persist(histories)
        kiroInfo('user_message_id_assigned', { userMessageId })
      }
      if (account.cloudConfig) {
        const toolUpdate = update => send({ method: 'session/update', params: { sessionId, update: {
          toolCallId: 'fixture-tool', ...update,
        } } })
        toolUpdate({ sessionUpdate: 'tool_call_content_chunk', content: [{ type: 'text', text: 'private fixture' }] })
        toolUpdate({ sessionUpdate: 'tool_call_update', status: 'completed' })
        toolUpdate({ sessionUpdate: 'tool_call', status: 'in_progress', title: 'Read fixture' })
        toolUpdate({ sessionUpdate: 'tool_call_update', status: 'completed' })
      }
      if (text === 'Hold for steering.' || text === 'Hold before image follow-up.') {
        promptId = id
        startHeldPrompt()
      }
      else if (text === 'Hold for agent selection.') {
        promptId = id
        startHeldPrompt()
        startGate = setInterval(() => {
          if (!existsSync(join(home, 'finish-agent-turn'))) return
          clearInterval(startGate)
          update('tool_call_update', { toolCallId: 'steer-tool', status: 'completed' })
          success(id)
        }, 25)
      }
      else if (text === 'Hold before activity.' || text === 'Hold without activity.') {
        promptId = id
        promptStarted = false
        if (text === 'Hold before activity.') {
          startGate = setInterval(() => {
            if (!existsSync(join(home, 'start-prompt'))) return
            clearInterval(startGate)
            startHeldPrompt()
          }, 25)
        }
      }
      else if (text.includes('approve')) {
        promptId = id
        const options = [{ optionId: 'remember', kind: 'allow_always', name: 'Always allow' }]
        if (text === 'approve once') options.push({ optionId: 'once', kind: 'allow_once', name: 'Allow once' })
        send({ id: 'permission', method: 'session/request_permission', params: {
          sessionId, toolCall: { title: 'Review fixture edits' }, options,
        } })
      }
      else {
        if (keyAccount) chunk('Fixture key account ' + keyAccount.label + '. ' + apiKey)
        else if (params.prompt.some(block => block.type === 'image')) chunk('Image received.')
        else if (text !== 'Recall fork context.') chunk('ok')
        success(id)
      }
    }
    else if (id === 'permission') {
      chunk(result.outcome.optionId ?? 'cancelled')
      success(promptId)
    }
  })
}
else throw new Error('Unexpected Kiro CLI invocation')
`
