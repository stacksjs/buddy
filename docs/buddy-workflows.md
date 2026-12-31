# Workflows

Buddy can run host-authored TypeScript workflows and save their completed steps in the host database. Each run belongs to one Buddy profile. The same workflow name, profile, and start key always return the original run, including after a version change.

## Configure the host

Set `HARNESS_WORKFLOWS` to a TypeScript file or a directory of TypeScript files you control. Buddy loads and executes these modules with host permissions, including any top-level code. The host starts with the valid files and reports definitions it could not load.

Start a fresh host process after editing files. Keep the version and its implementation, including imported helpers, available until its runs finish. Add a new version when changing the workflow. Buddy checks the registered run function before resuming an older run.

Save this example as `report.ts`.

```ts
export default {
  name: 'report',
  version: 1,
  async run(input: { name: string }, { step, title }) {
    title('Report for ' + input.name)
    const summary = await step('Prepare summary', () => ({ name: input.name, ready: true }))
    return summary
  },
}
```

A file can export one definition or an array of definitions. Start the host and select a profile ID from `profiles:list`.

```sh
HARNESS_WORKFLOWS=/absolute/path/to/workflows ./buddy host:serve
./buddy profiles:list
./buddy host:workflow:list 123
./buddy host:workflow:start 123 report --key report-2026-11-28 --input '{"name":"Notes"}'
```

Use the `runId` from the response to inspect or control a run.

```sh
./buddy host:workflow:show 123 "$run_id"
./buddy host:workflow:resume 123 "$run_id"
./buddy host:workflow:cancel 123 "$run_id"
```

All workflow commands accept `--port`. The local CLI reads the host token when paired access is enabled. Run and definition data are available to the local host.

## Follow runs in Buddy

Open **Workflows** from the local workspace navigation. Use **Needs you**, **Running**, or **All** to choose a run. Open a step to inspect its result and use the issue link to open the issue in Buddy. The page refreshes status while keeping the run open. The **Definitions** view lists loaded versions, schedules for the selected profile, and file problems.

Use **Start run** to select a workflow, enter JSON input, and set a start key. Select **Resume** on a paused run or **Cancel run** to open the confirmation dialog.

## Schedule runs

Give a workflow a `schedules` list with an ID and Buddy profile ID for each entry. Only schedules from the latest loaded workflow version can start runs. Set `enabled: false` to disable one. Restart the host after edits.

```ts
export default {
  name: 'check-drafts',
  version: 1,
  schedules: [
    { id: 'hourly', profile: 123, everyMs: 3_600_000 },
    { id: 'weekday-review', profile: 123, timeOfDay: '09:00', weekdays: [1, 2, 3, 4, 5] },
  ],
  run(input: { scheduledAt: string }) {
    return { scheduledAt: input.scheduledAt }
  },
}
```

An interval starts one full interval after the schedule first loads, with a minimum of one minute. After downtime, it starts one overdue run and counts the next interval from recovery. A daily schedule uses the host time zone. Omit `weekdays` to run every day, or supply days from 0 (Sunday) to 6 (Saturday). A daily run more than ten minutes overdue is skipped. During daylight-saving changes, a time in a skipped hour moves forward by the gap. A repeated hour uses the first occurrence.

The schedule cursor and new run commit together. After restart, an unchanged schedule keeps its next due time. Changing the cadence, removing the schedule, or re-enabling it starts a new cadence. Scheduled runs receive the original due time in `scheduledAt`. The run page displays that time and the schedule ID.

## Receive webhook deliveries

Declare a named hook and its target profile in the latest workflow definition.

```ts
export default {
  name: 'receive-draft',
  version: 1,
  webhooks: [{ name: 'draft-intake', profile: 123 }],
  async run(request, { step }) {
    return step('Record arrival', () => ({ accepted: request.method === 'POST' }))
  },
}
```

After restarting the host, run `./buddy host:workflow:hooks 123` on that machine. Prepend the host address to the returned path and give the URL to the sender. The path contains the hook credential. Keep it out of shared logs and protect copies of the host database. Serving only on loopback keeps ingress local. Use a reachable HTTPS address and the host's remote mode for external delivery.

GET, POST, PUT, and PATCH requests receive a run ID after the host stores the delivery. The workflow receives the method, lower-case headers, original query string without the question mark, and UTF-8 body. Buddy omits credential headers and refuses bodies over 1 MiB.

A sender retry with the same delivery ID returns the original run, including after restart. Buddy recognizes `X-GitHub-Delivery`, `X-Gitea-Delivery`, `X-Gitlab-Event-UUID`, `Linear-Delivery`, `Webhook-Id`, and `Idempotency-Key`. A hook can also define a `key(request)` function for its sender's format. Return a stable string, or `undefined` to use a standard delivery header. Deliveries without a stable key start separate runs. Each hook allows 60 new runs per rolling minute. A retry for an existing run still returns its ID while the hook is at capacity.

Set `HARNESS_WORKFLOW_WEBHOOKS=0` on the host and restart to block deliveries and hide hook paths from the CLI. Removing a hook definition also stops its deliveries. Run history shows the hook name.

## Start runs from issues and pull requests

Add a tracker trigger to a workflow definition and restart the host. Choose a trusted project by ID, absolute path, or unique folder name in the selected profile. For a project that has several recognized remotes, set `repository` to the repository key shown in Issues.

```ts
export default {
  name: 'triage',
  version: 1,
  trackerTriggers: [
    { id: 'new-intake', profile: 123, project: 'notes', kind: 'issue', labels: ['triage'] },
    { id: 'new-review', profile: 123, project: 'notes', kind: 'pull-request', query: 'release notes' },
  ],
  run(item) {
    return { source: item.url, state: item.state }
  },
}
```

Buddy looks for new items about once a minute using the project's GitHub, GitLab, or Forgejo connection. Items created before the trigger first loads are ignored. Items that opened and then closed or merged can still start a run. An issue trigger can require every listed label. A query limits matching items. Forgejo pull request queries look in the title and description.

The workflow receives the item URL, title, state, creation time, project, and repository. It can review the originating item from the run screen. Buddy saves the poll cursor and each accepted run together. Tracker errors preserve the last position. Each poll also checks up to five minutes before the last item, down to the activation time, to catch items that appear late. If the active account or repository changes, restore the original connection or give the new trigger a different ID. Definitions shows the trigger's current status. When more items are available than can be read in ten pages, it shows the backlog and retains the earlier cursor. A queued run checks project trust before it starts.

## Wait for a person or a signal

Use `ask` in the run body to give someone a small set of choices. The run appears under **Needs you**. Open it to choose an answer and optionally include a reason.

```ts
export default {
  name: 'review-draft',
  version: 1,
  async run(input, { ask, step }) {
    const preparation = await step('Prepare draft', () => ({ ready: true }))
    const answer = await ask('approval', {
      title: 'Apply the draft update?',
      choices: ['Apply', 'Keep draft'],
      data: preparation,
      timeoutMs: 3_600_000,
    })
    return { decision: answer?.choice ?? 'Timed out', reason: answer?.reason }
  },
}
```

A question or wait saves its deadline and releases the runner's worker slot. It resumes the original run when the answer arrives or the deadline passes. Code in completed steps is replayed from its saved result. Use `wait('input', { channel: 'intake' })` for a JSON signal with no question. Both methods return `undefined` on timeout. A signal carrying JSON `null` returns `null`.

Add a Draft 2020-12 JSON Schema under `returns` to validate a signal before it can resume a run. Buddy saves the schema with the wait and returns the original JSON value to the workflow.

```ts
const received = await wait('draft-ready', {
  channel: 'intake',
  timeoutMs: 3_600_000,
  returns: {
    type: 'object',
    properties: { ready: { type: 'boolean' } },
    required: ['ready'],
    additionalProperties: false,
  },
})
```

```sh
./buddy host:workflow:questions 123
./buddy host:workflow:signal 123 '{"choice":"Apply","reason":"Reviewed"}' --run "$run_id" --wait approval --key review-reply
./buddy host:workflow:signal 123 '{"ready":true}' --workflow review-draft --channel intake --key data-ready
```

Send a signal to one run and wait name, or to a workflow channel within the profile. A live channel signal targets the oldest open wait on that channel. If the payload fails its schema, the host returns HTTP 400 and keeps the wait open so you can correct and resend the payload.

Early signals stay available for seven days. When a wait opens, it takes the first compatible early signal. It discards incompatible signals addressed directly to it and preserves incompatible channel signals for other runs. Pass a stable `--key` when retrying a submission so it cannot deliver twice.

## Invoke and inspect a child workflow

Pass a registered definition to `invoke` from the workflow body. The child uses the version in that definition and runs in the same profile. The parent saves its place and releases its worker slot while waiting for the child.

```ts
const checkDraft = {
  name: 'check-draft',
  version: 1,
  async run(input, { ask }) {
    return await ask('ready', { title: 'Is the draft ready?', choices: ['Ready', 'Hold'], data: input })
  },
}

export default [
  checkDraft,
  {
    name: 'publish-draft',
    version: 1,
    async run(input, { invoke }) {
      const result = await invoke('Check draft', checkDraft, input)
      if (result.outcome === 'completed') return result.value
      return { outcome: result.outcome, reason: result.reason }
    },
  },
]
```

Give each invocation a unique step name. Pass `{ key: 'draft-check' }` to supply an explicit key scoped to the parent run. Restarting the host reuses the saved child. Resume a paused child from its own run. The parent resumes when that child reaches a terminal outcome.

**Open run** in the parent’s steps takes you to the child. Use **Parent run** to go back. The parent appears under **Needs you** while a child needs an answer or a resume. Cancelling a run cancels its active descendants. Cancelling a child directly delivers a `cancelled` outcome to its waiting parent.

Call `stop(reason)` to end a run with its reason, or `skip(reason)` when the input lies outside the workflow’s scope. Use **Show skipped** in the **All** list or pass `--include-skipped` to Buddy to find skipped runs.

```sh
./buddy host:workflow:list 123 --include-skipped
./buddy host:workflow:cancel 123 "$run_id" --reason "Superseded by a new draft"
```

## Clean up when a run ends

Add an optional `onEnd(input, end, context)` to the workflow definition. It receives the original input, the run ID, the final outcome, and the stop, skip, or cancellation reason when supplied. Its step context provides an abort signal and the same scoped issue operations as other steps.

```ts
import { writeFile } from 'node:fs/promises'

export default {
  name: 'review-draft',
  version: 1,
  async run(input, { step }) {
    return step('Prepare draft', () => ({ ready: true }))
  },
  async onEnd(input, end) {
    const target = new URL('outcome-' + end.id + '.json', import.meta.url)
    await writeFile(target, JSON.stringify(end))
  },
}
```

Buddy saves the intended outcome before running cleanup. Completion, stop, and skip publish their final outcome after cleanup succeeds. Cancellation takes effect immediately and cleanup waits for the run’s active work to settle. A paused body has yet to reach cleanup.

Failed cleanup after completion, stop, or skip retries after 2, 4, and 8 seconds. If those attempts are exhausted, the run pauses and follows the workflow’s resume schedule. Cancellation cleanup retries after 5, 20, and 80 minutes, then after 5 hours. **Retry cleanup** and `./buddy host:workflow:resume` retry the saved cleanup. Keep the original definition available until cleanup finishes and register a new version when changing the hook.

A process can stop after a hook performs an action and before it saves success. Use the run ID and outcome as stable keys for external effects. The name `onEnd` is reserved for cleanup on workflows that define this hook.

## Call an agent in a linked thread

An agent step starts a normal provider turn in a trusted Buddy project. It saves the thread and turn so the run can wait without occupying a workflow worker.

Choose **Watch live** while the agent runs or **Transcript** after it finishes. The pane shows the same chat composer and approval controls as the full thread. Open several agent transcripts as tabs, switch with the arrow keys, or close the selected tab with Delete. An open pane fills the available width on phones. **Open as a full thread** takes you to the saved turn, and the full thread links back to the workflow run.

```ts
const review = await agent('Review the draft', {
  project: 'workbench',
  driver: 'codex',
  brief: 'Summarize the draft state without editing files.',
  returns: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'] },
  timeout: '5 minutes',
})

return agent('Summarize the result', {
  thread: review.thread,
  brief: 'Summarize your findings for a reviewer.',
})
```

A new step can choose a saved `providerInstanceId`, `model`, `codexTurnOptions`, `isolate` for a worktree, and a linked `issue`. The project defaults to the trigger's project or the profile's only trusted project. A continued step keeps the existing thread's settings.

Without `returns`, the step returns the assistant reply. With a Draft 2020-12 JSON Schema, Buddy validates the reply as JSON and asks for a correction on the same thread up to twice. A failed provider turn gets one more attempt. The original timeout applies to the whole step. Cancelling the workflow stops its own active turns.

`agent.try` gives the workflow an explicit failure outcome so it can decide how to proceed. Completed results replay without sending another prompt. A paused agent step gets a new attempt budget when the run resumes.

## Sleep until the workflow can continue

Use a named sleep in the workflow body when work needs to resume after a delay.

```ts
await step('Prepare draft', prepareDraft)
await sleep('Let the checks settle', '5 minutes')
return step('Read checks', readChecks)
```

Supply a finite nonnegative duration such as a number of milliseconds, a phrase such as `'5 seconds'`, or components such as `{ minutes: 1, seconds: 30 }`. Durations in nanosecond bigints and `[seconds, nanoseconds]` tuples are also accepted. Fractional milliseconds round up for the saved wake time.

The first execution saves the deadline. Buddy releases the worker when the run is waiting, and the timeline shows the wake time. On restart or replay, the same sleep retains its deadline. External signals cannot complete a sleep. Use `wait` or `ask` for input. Cancellation ends a sleeping run and removes it from the scheduler.

## Retry one step or handle its failure

A step runs once by default. Give a retry-safe operation a retry budget to try it again before pausing the entire run.

```ts
const checks = await step('Read checks', { retry: { times: 2, delayMs: [2000, 8000] } }, readChecks)

const summary = await step.try('Read optional summary', { retry: { times: 1, delayMs: 500 } }, readSummary)
if (summary.outcome === 'failed') {
  return { checks, summary: null, summaryUnavailable: true }
}
return { checks, summary: summary.value }
```

`times` counts additional attempts. Omit `delayMs` for immediate retries, use a number for a fixed delay, or supply a list whose last delay repeats. Buddy saves delayed retries and their remaining budget in SQLite, releases the worker slot when all active work is waiting, and picks up the same deadline after a restart. The step card shows the next attempt time. After a normal step exhausts its attempts, run recovery can start a new step retry budget. Earlier completed steps keep their results.

Use `step.try(name, work)` for one attempt that the workflow can handle, or supply retry options. When those attempts end, `step.try` records and returns either `{ outcome: 'done', value }` or `{ outcome: 'failed', reason }`. Replaying the workflow returns that recorded outcome. Cancellation ends the run, and results still need to be JSON under 450 KB. Error messages can appear in the workflow timeline, so keep credentials out of exceptions.

### Choose a delay based on the failure

Use a synchronous `retry.schedule` function in place of `delayMs` to decide which failures to retry and how long to wait.

```ts
const checks = await step.try('Read checks', {
  retry: {
    times: 3,
    schedule({ attempt, error }) {
      if (!(error instanceof Error) || error.name !== 'TransientError') return null
      return { after: 500 * 2 ** (attempt - 1) }
    },
  },
}, readChecks)
```

The function receives the original `error`, its one-line `reason`, the one-based `attempt` within this retry budget, the `remaining` additional attempts, the failure time in milliseconds as `failedAt`, and optional saved `state`. Return `{ after, state }` to schedule the next attempt, or `null` to stop. Use the same duration formats as `sleep` for `after`. A schedule runs only while attempts remain.

A schedule can return JSON `state` to carry a counter or other data across attempts. Its initial value is `null`. Omitting it preserves the previous state. Buddy writes the state and deadline together and resumes a committed delay without calling the schedule again. Keep the function synchronous and free of side effects. A fresh retry budget starts with empty state. Keep credentials out of state and failure messages.

## Recover a paused run

When a run pauses after a failure, Buddy saves its next resume time. The default delays are 5, 20, and 80 minutes after consecutive pauses. The run waits for manual action when it uses up those delays. Completing a new step resets the consecutive pause count. Completed steps return their saved results during each retry.

Set `resumeAfterMs` on the definition to choose a delay for each consecutive pause. For example, `resumeAfterMs: [30_000, 120_000]` retries after 30 seconds and two minutes. An empty list keeps the run paused until you act. Register a new version when changing the schedule for future runs.

The timeline shows when the run will retry. Select **Resume** to try sooner. Cancellation removes the pending retry. If the original definition becomes unavailable, restore the saved version to continue. A restarted host resumes a run whose saved time has passed as soon as a worker becomes available.

## Save step results and file issues

Give each step a unique name. Completed steps return their saved JSON results when the body replays. Keep the workflow body focused on coordination and put actions inside steps. Use the step's `signal` in asynchronous code so that cancellation or shutdown can interrupt it.

Inside a step, `issues.create` accepts a trusted project ID, absolute path, or unique folder name in the run's profile. Pass a repository key to choose a specific remote on a multi-repository project. The result includes the issue key, display key, and URL, and the run records the issue under the step that created it.

```ts
const issue = await step('File issue', ({ issues }) =>
  issues.create({
    project: 'notes',
    title: 'Check draft recovery',
    body: 'Verify that an unsent draft survives a restart.',
    labels: ['bug'],
  }))
```

The host supports GitHub, GitLab, and Forgejo through their configured host accounts. On first execution, Buddy records the account scope and request intent before posting. If a reply is lost, resuming checks the original intent. A changed account pauses the step until the original connection is available.

After a crash during an active step, the restarted host takes over once the previous lease expires. Hosted webhook relay, agent steps, native mobile questions, and editing workflow definitions in the app are tracked in the parity backlog. [P31](https://github.com/stacksjs/harness/issues/41)
