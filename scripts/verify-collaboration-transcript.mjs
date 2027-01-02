// Golden-case verifier for buildCollaborationTranscript (pure reducer).
// Run: npm run test:collaboration-transcript
//
// Each case feeds a raw collaboration event stream through the reducer and pins
// the resulting transcript: item KINDS, their ORDER, TEXT content, streaming /
// clusterHead flags, and which rows the reducer HID. Hidden rows are filtered
// out of the return value, so hiding is pinned by asserting the item key was
// consumed (a gap in the `item-<n>` sequence) while later items still exist --
// that distinguishes "created then hidden" from "never created".
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { loadVerifierEntry } from './lib/load-verifier-entry.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const mod = await loadVerifierEntry("export * from './src/lib/collaboration-transcript.ts'", root)
const sessionCacheMod = await loadVerifierEntry("export * from './src/lib/agent-session-cache.ts'", root)
const turnSettlementMod = await loadVerifierEntry("export * from './src/lib/agent-turn-settlement.ts'", root)
const {
  buildCollaborationTranscript,
  createCollaborationTranscriptBuilder,
  summarizeCollaborationCacheUsage,
  normalizeInvocationKey,
  stripToolFences,
  stripToolFencesLive,
  isSystemLineKey,
} = mod
const { computeSessionCacheMetrics } = sessionCacheMod
const { hasRunLevelCollaborationError } = turnSettlementMod

const AGENTS = [
  { id: 'doubao', name: '豆包', providerId: 'custom-uuid', model: 'custom-uuid/doubao-pro', color: '#1f6bff', enabled: true },
  { id: 'gpt', name: 'GPT助手', providerId: 'openai', model: 'gpt-4o', color: '#22c55e', enabled: true },
]

const AGENTS3 = [
  { id: 'root', name: '主管', providerId: 'p1', model: 'm1', color: '#000', enabled: true },
  { id: 'a', name: '阿A', providerId: 'p2', model: 'm2', color: '#111', enabled: true },
  { id: 'b', name: '阿B', providerId: 'p3', model: 'm3', color: '#222', enabled: true },
]

/** Numeric suffixes of the generated item keys, in output order. */
const seq = (items) => items.map((i) => Number(i.key.slice('item-'.length)))
const kinds = (items) => items.map((i) => i.kind)
const speechOf = (items, agentId) => items.filter((i) => i.kind === 'speech' && i.agent.agentId === agentId)

/**
 * @typedef {{ name: string, events: object[], agents?: object[], mode?: string,
 *             expect: (items: object[]) => [boolean, string][] }} GoldenCase
 */

/** @type {GoldenCase[]} */
const CASES = [
  {
    name: 'empty event stream yields an empty transcript',
    events: [],
    expect: (items) => [
      [items.length === 0, 'zero items for zero events'],
    ],
  },

  {
    name: 'run-start emits the task row first with verbatim text',
    events: [{ type: 'run-start', runId: 'r', content: '写一首关于秋天的诗' }],
    expect: (items) => [
      [items.length === 1, 'exactly one item'],
      [kinds(items)[0] === 'task', 'first item kind is task'],
      [items[0].text === '写一首关于秋天的诗', 'task text preserved verbatim'],
      [items[0].key === 'item-0', 'task row takes the first generated key'],
    ],
  },

  {
    name: 'blank run-start content emits no task row',
    events: [{ type: 'run-start', runId: 'r', content: '   ' }],
    expect: (items) => [
      [items.length === 0, 'whitespace-only content produces no task row'],
    ],
  },

  {
    name: 'typing row collapses when the agent sends prose',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-message', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', content: '你好' },
    ],
    expect: (items) => [
      [kinds(items).join() === 'task,system,speech', 'task, director line, then speech'],
      [seq(items).join() === '0,1,3', 'item-2 (typing) was created then hidden, not skipped'],
      [items[1].messageKey === 'directorReady' && items[1].params.agent === 'GPT助手', 'directorReady system line with agent param'],
      [items[2].text === '你好', 'settled bubble carries the message text'],
      [items[2].streaming === false, 'bubble is no longer streaming'],
      [items[2].clusterHead === true, 'bubble is a cluster head'],
    ],
  },

  {
    name: 'agent-stream frames sharing an operationId merge into one bubble',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-1', agentId: 'gpt', agentName: 'GPT助手', content: '秋' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-1', agentId: 'gpt', agentName: 'GPT助手', content: '秋风起' },
      { type: 'agent-message', runId: 'r', operationId: 'op-1', agentId: 'gpt', agentName: 'GPT助手', content: '秋风起兮白云飞' },
    ],
    expect: (items) => [
      [speechOf(items, 'gpt').length === 1, 'three frames with one operationId render one bubble'],
      [speechOf(items, 'gpt')[0].text === '秋风起兮白云飞', 'bubble shows the final accumulated text'],
      [speechOf(items, 'gpt')[0].streaming === false, 'agent-message marks the bubble as settled'],
      [seq(items).join() === '0,1,3', 'only one speech key was allocated'],
    ],
  },

  {
    name: 'a second finalized turn from the same agent starts a new bubble',
    events: [
      { type: 'run-start', runId: 'r', content: '改一下' },
      { type: 'task-created', runId: 'r', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-start', runId: 'r', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-message', runId: 'r', agentId: 'doubao', agentName: '豆包', content: '第一版答复' },
      { type: 'agent-message', runId: 'r', agentId: 'doubao', agentName: '豆包', content: '第二版答复' },
    ],
    expect: (items) => [
      [speechOf(items, 'doubao').length === 2, 'two turns render two bubbles (no overwrite)'],
      [speechOf(items, 'doubao').map((i) => i.text).join('|') === '第一版答复|第二版答复', 'both turn texts survive in order'],
      [seq(items).join() === '0,1,3,4', 'each turn allocates its own key'],
      [!items.some((i) => i.kind === 'typing'), 'no typing row leaks into the output'],
    ],
  },

  {
    name: 'agent-message with no previous speech item does not crash',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-message', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', content: '直接回复' },
    ],
    expect: (items) => [
      [kinds(items).join() === 'task,system,speech', 'task, director line, then speech'],
      [items[2].text === '直接回复', 'message without prior bubble becomes its own bubble'],
      [items[2].streaming === false, 'bubble is settled'],
    ],
  },

  {
    name: 'a bare agent-message finalizes the still-streaming bubble in place',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-5', agentId: 'gpt', agentName: 'GPT助手', content: '秋风' },
      { type: 'agent-message', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', content: '秋风起兮白云飞' },
    ],
    expect: (items) => [
      [speechOf(items, 'gpt').length === 1, 'message without operationId reuses the streaming bubble'],
      [speechOf(items, 'gpt')[0].text === '秋风起兮白云飞', 'streaming bubble takes the finalized text'],
      [speechOf(items, 'gpt')[0].streaming === false, 'bubble stops streaming'],
      [seq(items).join() === '0,1,3', 'no second speech key was allocated'],
    ],
  },

  {
    name: 'tool-only message after streamed prose hides the prose bubble',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-6', agentId: 'gpt', agentName: 'GPT助手', content: '我先查一下\n```tool {"tool":"web_search","args":{"q":"秋"}}\n```' },
      { type: 'agent-message', runId: 'r', operationId: 'op-6', agentId: 'gpt', agentName: 'GPT助手', content: '```tool {"tool":"web_search","args":{"q":"秋"}}\n```' },
      { type: 'run-complete', runId: 'r' },
    ],
    expect: (items) => [
      [items.some((i) => i.kind === 'speech') === false, 'streamed prose bubble is hidden by the tool-only message'],
      [items.some((i) => i.kind === 'typing') === false, 'typing row is cleared'],
      [seq(items).join() === '0,1,4', 'item-2 typing and item-3 prose bubble were created then hidden'],
      [kinds(items).join() === 'task,system,system', 'task + directorReady + runComplete only'],
    ],
  },

  {
    name: 'tool-only message hides the bubble and keeps the tool system line',
    events: [
      { type: 'run-start', runId: 'r', content: '查资料' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-2', agentId: 'gpt', agentName: 'GPT助手', content: '```tool {"tool' },
      { type: 'agent-message', runId: 'r', operationId: 'op-2', agentId: 'gpt', agentName: 'GPT助手', content: '```tool {"tool":"web_search","args":{"q":"秋天"}}\n```' },
      { type: 'agent-tool', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', tool: 'web_search' },
      { type: 'run-complete', runId: 'r' },
    ],
    expect: (items) => [
      [items.some((i) => i.kind === 'speech') === false, 'tool-only turn renders no speech bubble'],
      [items.some((i) => i.kind === 'typing') === false, 'typing row is cleared'],
      [kinds(items).join() === 'task,system,system,system', 'task + directorReady + toolInvoked + runComplete'],
      [seq(items).join() === '0,1,3,4', 'item-2 typing row was created then hidden; no speech key was ever allocated'],
      [items.some((i) => i.messageKey === 'toolInvoked' && i.params.tool === 'web_search' && i.params.agent === 'GPT助手'), 'tool system line names the tool and agent'],
      [items.at(-1).messageKey === 'runComplete', 'run-complete line is last'],
    ],
  },

  {
    name: 'half-emitted tool fence is hidden while streaming',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-3', agentId: 'gpt', agentName: 'GPT助手', content: '正在想\n```tool {"tool":"de' },
    ],
    expect: (items) => [
      [speechOf(items, 'gpt').length === 1, 'live frame renders one bubble'],
      [speechOf(items, 'gpt')[0].text === '正在想', 'only prose before the unclosed fence survives'],
      [speechOf(items, 'gpt')[0].streaming === true, 'bubble stays streaming until agent-message'],
      [!speechOf(items, 'gpt')[0].text.includes('```'), 'no raw fence syntax leaks into the bubble'],
    ],
  },

  {
    name: 'closed tool fence mid-stream is stripped from the live bubble',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-7', agentId: 'gpt', agentName: 'GPT助手', content: '前半\n```tool {"tool":"web_search","args":{}}\n```\n后半' },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'gpt')
      return [
        [bubbles.length === 1, 'one live bubble'],
        [bubbles[0].text === '前半\n\n后半', 'prose on both sides of a closed fence survives'],
        [!bubbles[0].text.includes('```'), 'closed fence never flashes in the live bubble'],
        [bubbles[0].streaming === true, 'bubble stays streaming until agent-message'],
      ]
    },
  },

  {
    name: 'delegation card carries from/to identities and hides delegate_task',
    events: [
      { type: 'run-start', runId: 'r', content: '分工' },
      { type: 'task-created', runId: 'r', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-delegated', runId: 'r', fromAgentId: 'doubao', fromAgentName: '豆包', toAgentId: 'gpt', toAgentName: 'GPT助手', content: '你写草稿' },
      { type: 'agent-tool', runId: 'r', agentId: 'doubao', agentName: '豆包', tool: 'delegate_task' },
      { type: 'agent-tool', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', tool: 'web_search' },
      { type: 'run-complete', runId: 'r' },
    ],
    expect: (items) => [
      [kinds(items).join() === 'task,system,delegation,system,system', 'task, directorReady, card, toolInvoked, runComplete'],
      [items[2].from.agentId === 'doubao' && items[2].to.agentId === 'gpt', 'card from/to agent ids'],
      [items[2].from.agentName === '豆包' && items[2].to.agentName === 'GPT助手', 'card from/to names backfilled from config'],
      [items[2].text === '你写草稿', 'card carries the delegated task text'],
      [!items.some((i) => i.messageKey === 'toolInvoked' && i.params.tool === 'delegate_task'), 'delegate_task emits no tool system line'],
      [items.some((i) => i.messageKey === 'toolInvoked' && i.params.tool === 'web_search'), 'other tools still emit a system line'],
    ],
  },

  {
    name: 'run-cancelled clears typing and settles the partial bubble',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'op-4', agentId: 'gpt', agentName: 'GPT助手', content: '半句话' },
      { type: 'run-cancelled', runId: 'r' },
    ],
    expect: (items) => [
      [kinds(items).join() === 'task,system,speech,system', 'task, directorReady, partial bubble, runCancelled'],
      [seq(items).join() === '0,1,3,4', 'item-2 typing row created then hidden'],
      [items[2].text === '半句话' && items[2].streaming === false, 'partial bubble stays visible and stops streaming'],
      [items.at(-1).messageKey === 'runCancelled' && items.at(-1).tone === 'warning', 'runCancelled warning line is last'],
    ],
  },

  {
    name: 'run-complete clears typing and settles any still-streaming peer bubbles',
    events: [
      { type: 'run-start', runId: 'r', content: 'parallel task' },
      { type: 'agent-start', runId: 'r', operationId: 'start:gpt:tok1:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:gpt:tok1:0', agentId: 'gpt', agentName: 'GPT助手', content: '部分输出' },
      { type: 'agent-start', runId: 'r', operationId: 'start:doubao:tok2:0', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-message', runId: 'r', operationId: 'message:doubao:tok2:0', agentId: 'doubao', agentName: '豆包', content: '完成输出' },
      { type: 'run-complete', runId: 'r' },
    ],
    mode: 'parallel',
    expect: (items) => [
      [!items.some((i) => i.kind === 'typing'), 'no typing rows survive run-complete'],
      [!items.some((i) => i.kind === 'speech' && i.streaming), 'no speech bubbles remain streaming after run-complete'],
      [speechOf(items, 'gpt').length === 1 && speechOf(items, 'gpt')[0].text === '部分输出', 'partial peer text stays readable'],
      [items.at(-1).messageKey === 'runComplete' && items.at(-1).tone === 'success', 'runComplete line is last'],
    ],
  },

  {
    name: 'stripped and limit messages fold into the active round bubble instead of duplicating',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'agent-start', runId: 'r', operationId: 'start:gpt:tokA:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:gpt:tokA:0', agentId: 'gpt', agentName: 'GPT助手', content: '草稿内容' },
      { type: 'agent-message', runId: 'r', operationId: 'message:gpt:tokA:0', agentId: 'gpt', agentName: 'GPT助手', content: '草稿内容\n```tool {"tool":"doc_edit","args":{}}\n```' },
      { type: 'agent-message', runId: 'r', operationId: 'message:gpt:tokA:stripped', agentId: 'gpt', agentName: 'GPT助手', content: '剥离工具后的最终内容' },
      { type: 'agent-message', runId: 'r', operationId: 'message:gpt:tokA:limit', agentId: 'gpt', agentName: 'GPT助手', content: '剥离工具后的最终内容\n\n(Reached the tool-round limit of 6 rounds.)' },
      { type: 'run-complete', runId: 'r' },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'gpt')
      return [
        [bubbles.length === 1, 'round + :stripped + :limit collapse into a single speech bubble'],
        [bubbles[0].text === '剥离工具后的最终内容\n\n(Reached the tool-round limit of 6 rounds.)', 'bubble holds the latest folded text'],
        [bubbles[0].streaming === false, 'folded bubble is settled'],
        [seq(items).join() === '0,2,3', 'no extra speech bubble keys allocated for :stripped or :limit'],
      ]
    },
  },

  {
    name: 'limit message unhides a tool-only round bubble and isolates concurrent invocations',
    events: [
      { type: 'agent-stream', runId: 'r', operationId: 'stream:gpt:tokA:2', agentId: 'gpt', agentName: 'GPT助手', content: '准备调用工具' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:gpt:tokB:0', agentId: 'gpt', agentName: 'GPT助手', content: '并发任务 B' },
      { type: 'agent-message', runId: 'r', operationId: 'message:gpt:tokA:2', agentId: 'gpt', agentName: 'GPT助手', content: '```tool {"tool":"doc_edit","args":{}}\n```' },
      { type: 'agent-message', runId: 'r', operationId: 'message:gpt:tokA:limit', agentId: 'gpt', agentName: 'GPT助手', content: '(Reached the tool-round limit of 6 rounds.)' },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'gpt')
      return [
        [bubbles.length === 2, 'tokA folded bubble is unhidden while tokB remains separate'],
        [bubbles[0].text === '(Reached the tool-round limit of 6 rounds.)' && bubbles[0].streaming === false, 'tokA bubble carries the limit notice'],
        [bubbles[1].text === '并发任务 B' && bubbles[1].streaming === true, 'tokB concurrent bubble is untouched'],
      ]
    },
  },

  {
    name: 'error clears typing and surfaces the message',
    events: [
      { type: 'run-start', runId: 'r', content: 'x' },
      { type: 'task-created', runId: 'r', agentId: 'root', agentName: '主管' },
      { type: 'agent-start', runId: 'r', agentId: 'root', agentName: '主管' },
      { type: 'error', runId: 'r', error: 'boom' },
    ],
    agents: AGENTS3,
    expect: (items) => [
      [kinds(items).join() === 'task,system,system', 'task, directorReady, error line'],
      [seq(items).join() === '0,1,3', 'item-2 typing row created then hidden'],
      [items.at(-1).messageKey === 'error' && items.at(-1).tone === 'error', 'error system line with error tone'],
      [items.at(-1).params.error === 'boom', 'error line carries the message param'],
    ],
  },

  {
    name: 'identity is backfilled from the saved agent config',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-start', runId: 'r', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-message', runId: 'r', agentId: 'doubao', agentName: '豆包', content: '回复' },
    ],
    expect: (items) => {
      const agent = items.find((i) => i.kind === 'speech').agent
      return [
        [agent.agentId === 'doubao', 'agent id kept'],
        [agent.agentName === '豆包', 'name kept'],
        [agent.providerId === 'custom-uuid', 'providerId backfilled from config'],
        [agent.model === 'custom-uuid/doubao-pro', 'model backfilled from config'],
        [agent.color === '#1f6bff', 'color backfilled from config'],
      ]
    },
  },

  {
    name: 'unknown agent id falls back to event-only identity',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'stranger', agentName: '陌生人' },
      { type: 'agent-message', runId: 'r', agentId: 'stranger', agentName: '陌生人', providerId: 'openai', model: 'gpt-4o', content: 'hi' },
    ],
    expect: (items) => {
      const agent = items.find((i) => i.kind === 'speech').agent
      return [
        [agent.agentId === 'stranger', 'unknown agent id kept'],
        [agent.agentName === '陌生人', 'event name kept'],
        [agent.providerId === 'openai' && agent.model === 'gpt-4o', 'event provider/model kept'],
        [agent.color === undefined, 'no color invented for unknown agent'],
      ]
    },
  },

  {
    name: 'clusterHead groups consecutive same-agent bubbles and resets on system rows',
    events: [
      { type: 'run-start', runId: 'r', content: 't' },
      { type: 'task-created', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'r', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-message', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', content: '第一条' },
      { type: 'agent-message', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', content: '第二条' },
      { type: 'agent-tool', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', tool: 'web_search' },
      { type: 'agent-message', runId: 'r', agentId: 'gpt', agentName: 'GPT助手', content: '第三条' },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'gpt')
      return [
        [bubbles.map((i) => i.text).join('|') === '第一条|第二条|第三条', 'three bubbles in order'],
        [bubbles.map((i) => i.clusterHead).join() === 'true,false,true', 'intervening system row resets the cluster head'],
        [bubbles.every((i) => i.agent.agentId === 'gpt'), 'all bubbles share the speaker identity'],
      ]
    },
  },

  {
    name: 'directed delegation round keeps prose bubble and final answer separate',
    events: [
      { type: 'run-start', runId: 'r1', content: '写一首关于秋天的诗' },
      { type: 'task-created', runId: 'r1', agentId: 'doubao', agentName: '豆包', providerId: 'custom-uuid', model: 'custom-uuid/doubao-pro' },
      { type: 'agent-start', runId: 'r1', agentId: 'doubao', agentName: '豆包', providerId: 'custom-uuid', model: 'custom-uuid/doubao-pro' },
      { type: 'agent-stream', runId: 'r1', operationId: 'stream:doubao:aaa:0', agentId: 'doubao', agentName: '豆包', content: '我来规划一下。' },
      { type: 'agent-message', runId: 'r1', operationId: 'stream:doubao:aaa:0', agentId: 'doubao', agentName: '豆包', content: '我来规划一下。\n```tool {"tool":"delegate_task","args":{"agentId":"gpt","task":"先写一版草稿"}}\n```' },
      { type: 'agent-delegated', runId: 'r1', fromAgentId: 'doubao', fromAgentName: '豆包', toAgentId: 'gpt', toAgentName: 'GPT助手', content: '先写一版草稿' },
      { type: 'agent-start', runId: 'r1', agentId: 'gpt', agentName: 'GPT助手', providerId: 'openai', model: 'gpt-4o' },
      { type: 'agent-stream', runId: 'r1', operationId: 'stream:gpt:bbb:0', agentId: 'gpt', agentName: 'GPT助手', content: '草稿：秋风...' },
      { type: 'agent-message', runId: 'r1', operationId: 'stream:gpt:bbb:0', agentId: 'gpt', agentName: 'GPT助手', content: '草稿：秋风起兮白云飞' },
      { type: 'agent-start', runId: 'r1', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-message', runId: 'r1', agentId: 'doubao', agentName: '豆包', content: '成稿：《秋》……' },
      { type: 'run-complete', runId: 'r1' },
    ],
    expect: (items) => [
      [items[0].kind === 'task' && items[0].text === '写一首关于秋天的诗', 'task row first'],
      [!items.some((i) => i.kind === 'typing'), 'all typing rows settled'],
      [speechOf(items, 'doubao').map((i) => i.text).join('|') === '我来规划一下。|成稿：《秋》……', 'pre-tool prose kept, director round two is a new bubble'],
      [!speechOf(items, 'doubao').some((i) => i.text.includes('```')), 'tool fences stripped from bubbles'],
      [speechOf(items, 'gpt')[0].text === '草稿：秋风起兮白云飞', 'peer final bubble'],
      [items.some((i) => i.kind === 'delegation' && i.from.agentId === 'doubao' && i.to.agentId === 'gpt' && i.text === '先写一版草稿'), 'delegation card from->to'],
      [items.at(-1).messageKey === 'runComplete', 'run complete line last'],
    ],
  },

  {
    name: 'parallel mode shows synthesizer line, assignments and handoffs',
    events: [
      { type: 'run-start', runId: 'p1', content: '分析这份表格' },
      { type: 'task-created', runId: 'p1', agentId: 'gpt', agentName: 'GPT助手', providerId: 'openai', model: 'gpt-4o' },
      { type: 'task-assigned', runId: 'p1', agentId: 'doubao', agentName: '豆包' },
      { type: 'task-assigned', runId: 'p1', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-start', runId: 'p1', agentId: 'doubao', agentName: '豆包' },
      { type: 'agent-message', runId: 'p1', agentId: 'doubao', agentName: '豆包', content: '我的分析：……' },
      { type: 'agent-start', runId: 'p1', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-message', runId: 'p1', agentId: 'gpt', agentName: 'GPT助手', content: '我的分析：……' },
      { type: 'handoff', runId: 'p1', fromAgentId: 'doubao', fromAgentName: '豆包', toAgentId: 'gpt', toAgentName: 'GPT助手' },
      { type: 'run-complete', runId: 'p1' },
    ],
    mode: 'parallel',
    expect: (items) => [
      [items.some((i) => i.messageKey === 'synthesizerReady'), 'synthesizer ready line'],
      [!items.some((i) => i.messageKey === 'directorReady'), 'no director line in parallel mode'],
      [items.filter((i) => i.messageKey === 'taskAssigned').map((i) => i.params.agent).join('|') === '豆包|GPT助手', 'two task-assigned lines in order'],
      [items.some((i) => i.messageKey === 'handoff' && i.params.from === '豆包' && i.params.to === 'GPT助手'), 'handoff line params'],
      [speechOf(items, 'doubao').length === 1 && speechOf(items, 'gpt').length === 1, 'one bubble per assigned agent'],
    ],
  },

  {
    name: 'multi-level delegation chain keeps cards and peer turns distinct',
    events: [
      { type: 'run-start', runId: 'c1', content: '大任务' },
      { type: 'task-created', runId: 'c1', agentId: 'root', agentName: '主管' },
      { type: 'agent-delegated', runId: 'c1', fromAgentId: 'root', fromAgentName: '主管', toAgentId: 'a', toAgentName: '阿A', content: '子任务1' },
      { type: 'agent-start', runId: 'c1', agentId: 'a', agentName: '阿A' },
      { type: 'agent-delegated', runId: 'c1', fromAgentId: 'a', fromAgentName: '阿A', toAgentId: 'b', toAgentName: '阿B', content: '孙任务' },
      { type: 'agent-start', runId: 'c1', agentId: 'b', agentName: '阿B' },
      { type: 'agent-message', runId: 'c1', agentId: 'b', agentName: '阿B', content: '孙任务结果' },
      { type: 'agent-message', runId: 'c1', agentId: 'a', agentName: '阿A', content: '子任务1汇总' },
      { type: 'agent-delegated', runId: 'c1', fromAgentId: 'root', fromAgentName: '主管', toAgentId: 'a', toAgentName: '阿A', content: '子任务2' },
      { type: 'agent-message', runId: 'c1', agentId: 'a', agentName: '阿A', content: '子任务2结果' },
      { type: 'agent-message', runId: 'c1', agentId: 'root', agentName: '主管', content: '最终答复' },
      { type: 'run-complete', runId: 'c1' },
    ],
    agents: AGENTS3,
    expect: (items) => {
      const cards = items.filter((i) => i.kind === 'delegation')
      const aBubbles = speechOf(items, 'a').map((i) => i.text)
      return [
        [cards.length === 3, 'three delegation cards'],
        [cards.map((i) => `${i.from.agentId}->${i.to.agentId}`).join('|') === 'root->a|a->b|root->a', 'card chain identities in order'],
        [cards[2].text === '子任务2', 'second root->A card kept separate from the first'],
        [aBubbles.join('|') === '子任务1汇总|子任务2结果', 'repeated peer turns are separate bubbles'],
        [items.some((i) => i.kind === 'speech' && i.agent.agentId === 'root' && i.text === '最终答复'), 'director final answer present'],
      ]
    },
  },

  {
    name: 'overlapping concurrent invocations of the same agent correlate by normalized invocation key',
    events: [
      { type: 'agent-start', runId: 'r', operationId: 'start:writer:tokA:1', agentId: 'writer', agentName: 'Writer' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:writer:tokA:1', agentId: 'writer', agentName: 'Writer', content: 'Part A draft' },
      { type: 'agent-start', runId: 'r', operationId: 'start:writer:tokB:1', agentId: 'writer', agentName: 'Writer' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:writer:tokB:1', agentId: 'writer', agentName: 'Writer', content: 'Part B draft' },
      { type: 'agent-message', runId: 'r', operationId: 'message:writer:tokA:1', agentId: 'writer', agentName: 'Writer', content: 'Part A FINAL' },
    ],
    agents: [
      { id: 'writer', name: 'Writer', providerId: 'openai', model: 'gpt-4o', color: '#22c55e', enabled: true },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'writer')
      return [
        [bubbles.length === 2, 'two concurrent invocations render two separate bubbles'],
        [bubbles[0].text === 'Part A FINAL' && bubbles[0].streaming === false, 'tokA bubble is settled with Part A FINAL'],
        [bubbles[1].text === 'Part B draft' && bubbles[1].streaming === true, 'tokB bubble remains streaming with its own draft'],
        [!items.some((i) => i.kind === 'typing'), 'both typing indicators settled when their streams arrived'],
      ]
    },
  },

  {
    name: 'overlapping concurrent invocations settle both bubbles and per-invocation typing independently',
    events: [
      { type: 'agent-start', runId: 'r', operationId: 'start:writer:tokA:1', agentId: 'writer', agentName: 'Writer' },
      { type: 'agent-start', runId: 'r', operationId: 'start:writer:tokB:1', agentId: 'writer', agentName: 'Writer' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:writer:tokA:1', agentId: 'writer', agentName: 'Writer', content: 'Part A draft' },
      { type: 'agent-message', runId: 'r', operationId: 'message:writer:tokA:1', agentId: 'writer', agentName: 'Writer', content: 'Part A FINAL' },
    ],
    agents: [
      { id: 'writer', name: 'Writer', providerId: 'openai', model: 'gpt-4o', color: '#22c55e', enabled: true },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'writer')
      const typing = items.filter((i) => i.kind === 'typing')
      return [
        [bubbles.length === 1 && bubbles[0].text === 'Part A FINAL' && bubbles[0].streaming === false, 'tokA settled cleanly'],
        [typing.length === 1 && typing[0].agent.agentId === 'writer', 'tokB typing indicator stays visible until tokB responds'],
      ]
    },
  },

  {
    name: 'tool-only message with message: prefix hides matching stream: bubble without affecting concurrent invocation',
    events: [
      { type: 'agent-stream', runId: 'r', operationId: 'stream:writer:tokA:1', agentId: 'writer', agentName: 'Writer', content: 'Let me check A' },
      { type: 'agent-stream', runId: 'r', operationId: 'stream:writer:tokB:1', agentId: 'writer', agentName: 'Writer', content: 'Part B draft' },
      { type: 'agent-message', runId: 'r', operationId: 'message:writer:tokA:1', agentId: 'writer', agentName: 'Writer', content: '```tool {"tool":"web_search","args":{"q":"A"}}\n```' },
    ],
    agents: [
      { id: 'writer', name: 'Writer', providerId: 'openai', model: 'gpt-4o', color: '#22c55e', enabled: true },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'writer')
      return [
        [bubbles.length === 1, 'only tokB bubble remains visible'],
        [bubbles[0].text === 'Part B draft' && bubbles[0].streaming === true, 'tokB streaming bubble is untouched'],
      ]
    },
  },

  {
    name: 'scoped error event settles only the failed peer and keeps sibling typing and streaming intact',
    events: [
      { type: 'run-start', runId: 'p2', content: '并行分析' },
      { type: 'task-created', runId: 'p2', agentId: 'root', agentName: '主管' },
      { type: 'agent-start', runId: 'p2', operationId: 'start:a:inv1:0', agentId: 'a', agentName: '阿A' },
      { type: 'agent-start', runId: 'p2', operationId: 'start:b:inv2:0', agentId: 'b', agentName: '阿B' },
      { type: 'agent-start', runId: 'p2', operationId: 'start:root:inv3:0', agentId: 'root', agentName: '主管' },
      { type: 'agent-stream', runId: 'p2', operationId: 'stream:root:inv3:0', agentId: 'root', agentName: '主管', content: '主管正在输出' },
      { type: 'error', runId: 'p2', agentId: 'a', agentName: '阿A', error: 'peer A timeout' },
    ],
    agents: AGENTS3,
    mode: 'parallel',
    expect: (items) => {
      const typingAgents = items.filter((i) => i.kind === 'typing').map((i) => i.agent.agentId)
      const rootBubbles = speechOf(items, 'root')
      const errorLine = items.find((i) => i.kind === 'system' && i.messageKey === 'error')
      return [
        [!typingAgents.includes('a'), 'failed peer A typing indicator is cleared'],
        [typingAgents.includes('b'), 'healthy sibling B typing indicator remains active'],
        [rootBubbles.length === 1 && rootBubbles[0].streaming === true, 'healthy sibling root streaming bubble remains streaming'],
        [errorLine !== undefined && errorLine.tone === 'error' && errorLine.params.error === 'peer A timeout', 'scoped error line surfaces peer failure message'],
      ]
    },
  },

  {
    name: 'run-level error without agentId settles all typing indicators and streaming bubbles',
    events: [
      { type: 'run-start', runId: 'p3', content: '并行分析' },
      { type: 'agent-start', runId: 'p3', operationId: 'start:a:inv1:0', agentId: 'a', agentName: '阿A' },
      { type: 'agent-start', runId: 'p3', operationId: 'start:b:inv2:0', agentId: 'b', agentName: '阿B' },
      { type: 'agent-stream', runId: 'p3', operationId: 'stream:b:inv2:0', agentId: 'b', agentName: '阿B', content: '阿B半句' },
      { type: 'error', runId: 'p3', error: 'fatal run error' },
    ],
    agents: AGENTS3,
    mode: 'parallel',
    expect: (items) => {
      const typing = items.filter((i) => i.kind === 'typing')
      const bBubbles = speechOf(items, 'b')
      const errorLine = items.find((i) => i.kind === 'system' && i.messageKey === 'error')
      return [
        [typing.length === 0, 'all typing indicators are cleared on run-level error'],
        [bBubbles.length === 1 && bBubbles[0].streaming === false, 'all streaming bubbles are finalized on run-level error'],
        [errorLine !== undefined && errorLine.params.error === 'fatal run error', 'run-level error line is emitted'],
      ]
    },
  },

  {
    name: 'synthetic run-cancelled settles all active typing and streaming speech rows with warning line',
    events: [
      { type: 'run-start', runId: 'p-stop', content: '协作任务' },
      { type: 'agent-start', runId: 'p-stop', operationId: 'start:a:inv1:0', agentId: 'a', agentName: '阿A' },
      { type: 'agent-start', runId: 'p-stop', operationId: 'start:b:inv2:0', agentId: 'b', agentName: '阿B' },
      { type: 'agent-stream', runId: 'p-stop', operationId: 'stream:b:inv2:0', agentId: 'b', agentName: '阿B', content: '阿B正在输出' },
      { type: 'run-cancelled', runId: 'p-stop', windowLabel: 'main', timestamp: 999 },
    ],
    agents: AGENTS3,
    mode: 'parallel',
    expect: (items) => {
      const typing = items.filter((i) => i.kind === 'typing')
      const streamingSpeech = items.filter((i) => i.kind === 'speech' && i.streaming)
      const bBubbles = speechOf(items, 'b')
      const cancelLine = items.find((i) => i.kind === 'system' && i.messageKey === 'runCancelled')
      return [
        [typing.length === 0, 'all typing indicators are cleared on run-cancelled'],
        [streamingSpeech.length === 0, 'no speech bubble remains streaming after run-cancelled'],
        [bBubbles.length === 1 && bBubbles[0].text === '阿B正在输出' && bBubbles[0].streaming === false, 'partial streamed text is preserved as settled'],
        [cancelLine !== undefined && cancelLine.tone === 'warning', 'runCancelled warning system line is emitted'],
      ]
    },
  },

  {
    name: 'empty agent-message and agent-complete settle typing with no zombie rows',
    events: [
      { type: 'run-start', runId: 't3a', content: '执行工具' },
      { type: 'agent-start', runId: 't3a', operationId: 'start:gpt:tok1:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-message', runId: 't3a', operationId: 'message:gpt:tok1:0', agentId: 'gpt', agentName: 'GPT助手', content: '' },
      { type: 'agent-complete', runId: 't3a', operationId: 'complete:gpt:tok1', agentId: 'gpt', agentName: 'GPT助手', content: '' },
    ],
    expect: (items) => [
      [!items.some((i) => i.kind === 'typing'), 'typing row is settled by empty agent-message / agent-complete'],
      [!items.some((i) => i.kind === 'speech'), 'no empty speech bubble is created'],
      [kinds(items).join() === 'task', 'only task row remains'],
    ],
  },

  {
    name: 'streamed prose followed by empty agent-message and agent-complete leaves no streaming or typing residue',
    events: [
      { type: 'run-start', runId: 't3b', content: '流式空结算' },
      { type: 'agent-start', runId: 't3b', operationId: 'start:gpt:tok2:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 't3b', operationId: 'stream:gpt:tok2:0', agentId: 'gpt', agentName: 'GPT助手', content: '临时流式草稿' },
      { type: 'agent-message', runId: 't3b', operationId: 'message:gpt:tok2:0', agentId: 'gpt', agentName: 'GPT助手', content: '' },
      { type: 'agent-complete', runId: 't3b', operationId: 'complete:gpt:tok2', agentId: 'gpt', agentName: 'GPT助手', content: '' },
    ],
    expect: (items) => [
      [!items.some((i) => i.kind === 'typing'), 'no typing row survives empty agent-message + agent-complete'],
      [!items.some((i) => i.kind === 'speech' && i.streaming), 'no streaming: true bubble survives'],
      [!items.some((i) => i.kind === 'speech'), 'streamed bubble is hidden when finalized with empty message'],
    ],
  },

  {
    name: 'agent-complete settles still-streaming bubble and per-invocation typing without affecting concurrent invocation',
    events: [
      { type: 'agent-start', runId: 't3c', operationId: 'start:gpt:tokA:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 't3c', operationId: 'stream:gpt:tokA:0', agentId: 'gpt', agentName: 'GPT助手', content: '已完成草稿' },
      { type: 'agent-start', runId: 't3c', operationId: 'start:gpt:tokB:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-stream', runId: 't3c', operationId: 'stream:gpt:tokB:0', agentId: 'gpt', agentName: 'GPT助手', content: '并发进行中' },
      { type: 'agent-complete', runId: 't3c', operationId: 'complete:gpt:tokA', agentId: 'gpt', agentName: 'GPT助手', content: '已完成草稿' },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'gpt')
      return [
        [bubbles.length === 2, 'both invocations retain their bubbles'],
        [bubbles[0].text === '已完成草稿' && bubbles[0].streaming === false, 'tokA streaming bubble is settled by agent-complete'],
        [bubbles[1].text === '并发进行中' && bubbles[1].streaming === true, 'concurrent tokB streaming bubble stays untouched'],
        [!items.some((i) => i.kind === 'typing'), 'no typing rows remain'],
      ]
    },
  },

  {
    name: 'agent-complete after an earlier finalized turn preserves prior speech and clears new turn typing',
    events: [
      { type: 'run-start', runId: 't3d', content: '多轮对话' },
      { type: 'agent-start', runId: 't3d', operationId: 'start:gpt:tokPrev:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-message', runId: 't3d', operationId: 'message:gpt:tokPrev:0', agentId: 'gpt', agentName: 'GPT助手', content: '第一轮正常回复' },
      { type: 'agent-complete', runId: 't3d', operationId: 'complete:gpt:tokPrev', agentId: 'gpt', agentName: 'GPT助手', content: '第一轮正常回复' },
      { type: 'agent-start', runId: 't3d', operationId: 'start:gpt:tokNext:0', agentId: 'gpt', agentName: 'GPT助手' },
      { type: 'agent-complete', runId: 't3d', operationId: 'complete:gpt:tokNext', agentId: 'gpt', agentName: 'GPT助手', content: '' },
    ],
    expect: (items) => {
      const bubbles = speechOf(items, 'gpt')
      return [
        [bubbles.length === 1 && bubbles[0].text === '第一轮正常回复' && bubbles[0].streaming === false, 'earlier finalized speech bubble is preserved'],
        [!items.some((i) => i.kind === 'typing'), 'subsequent empty-turn typing row is settled by agent-complete'],
      ]
    },
  },
]

let failures = 0
let totalAssertions = 0

const fail = (msg) => {
  failures++
  console.error(`FAIL: ${msg}`)
}

for (const testCase of CASES) {
  const label = `case "${testCase.name}"`
  let items
  try {
    items = buildCollaborationTranscript(
      testCase.events,
      testCase.agents ?? AGENTS,
      testCase.mode ?? 'directed',
    )
  } catch (error) {
    fail(`${label} threw: ${error && error.message ? error.message : error}`)
    continue
  }
  let assertions
  try {
    assertions = testCase.expect(items)
  } catch (error) {
    fail(`${label} assertion hook threw: ${error && error.message ? error.message : error}`)
    continue
  }
  if (!Array.isArray(assertions) || assertions.length === 0) {
    fail(`${label} asserts nothing -- a golden case that cannot fail is worthless`)
    continue
  }
  let caseFailures = 0
  for (const [cond, description] of assertions) {
    totalAssertions++
    if (!cond) {
      caseFailures++
      fail(`${label} :: ${description}`)
    }
  }
  if (caseFailures === 0) {
    console.log(`PASS: ${label} (${assertions.length} assertions)`)
  } else {
    console.error(`PASS: ${label} -> ${assertions.length - caseFailures}/${assertions.length} assertions held`)
    console.error(`  input events: ${JSON.stringify(testCase.events.map((e) => e.type))}`)
    console.error(`  output: ${JSON.stringify(items.map((i) => ({ kind: i.kind, key: i.key, text: i.text, messageKey: i.messageKey })))}`)
  }
}

// ---- pure helpers -----------------------------------------------------------
const cacheSummaryWithWrite = summarizeCollaborationCacheUsage([
  {
    type: 'agent-complete',
    runId: 'r',
    windowLabel: 'main',
    timestamp: 1,
    cacheUsage: {
      measured: true,
      requests: 1,
      promptTokens: 600,
      cacheReadTokens: 100,
      cacheMissTokens: 0,
      cacheWriteTokens: 500,
      completionTokens: 50,
      reasoningTokens: 0,
      totalTokens: 650,
      hitRate: 100 / 600,
    },
  },
])

const unitAssertions = [
  [stripToolFences('```tool {"tool":"x"}\n```\n\n你好') === '你好', 'stripToolFences keeps prose after a closed fence'],
  [stripToolFences('纯文本') === '纯文本', 'stripToolFences passes plain text through'],
  [stripToolFencesLive('正文\n```tool {"tool":"de') === '正文', 'stripToolFencesLive hides the unclosed fence tail'],
  [stripToolFencesLive('```tool {"tool":"x"}\n```') === '', 'stripToolFencesLive returns empty for a fence-only stream'],
  [isSystemLineKey('error') === true, 'isSystemLineKey accepts a known key'],
  [isSystemLineKey('notAKey') === false, 'isSystemLineKey rejects an unknown key'],
  [isSystemLineKey(undefined) === false, 'isSystemLineKey rejects undefined'],
  [normalizeInvocationKey('stream:writer:tokA:1') === 'writer:tokA:1', 'normalizeInvocationKey strips stream: prefix'],
  [normalizeInvocationKey('message:writer:tokA:1') === 'writer:tokA:1', 'normalizeInvocationKey strips message: prefix'],
  [normalizeInvocationKey('start:writer:tokA:1') === 'writer:tokA:1', 'normalizeInvocationKey strips start: prefix'],
  [normalizeInvocationKey('question:writer:tokA:1') === 'writer:tokA:1', 'normalizeInvocationKey strips question: prefix'],
  [normalizeInvocationKey('answer:writer:tokA:1') === 'writer:tokA:1', 'normalizeInvocationKey strips answer: prefix'],
  [normalizeInvocationKey('complete:writer:tokA') === 'writer:tokA', 'normalizeInvocationKey strips complete: prefix'],
  [normalizeInvocationKey('op-1') === 'op-1', 'normalizeInvocationKey preserves unprefixed operationId'],
  [normalizeInvocationKey('') === undefined && normalizeInvocationKey(undefined) === undefined, 'normalizeInvocationKey returns undefined for empty or absent input'],
  [Math.abs(cacheSummaryWithWrite.hitRate - (100 / 600)) < 1e-9, 'summarizeCollaborationCacheUsage includes cacheWriteTokens in hitRate denominator'],
  [cacheSummaryWithWrite.cacheWriteTokens === 500 && cacheSummaryWithWrite.measured === true, 'summarizeCollaborationCacheUsage aggregates cacheWriteTokens'],
]

// ---- summarizeCollaborationCacheUsage --------------------------------------
const makeCompleteEvent = (cacheUsage) => ({
  type: 'agent-complete',
  runId: 'r-cache',
  agentId: 'claude',
  agentName: 'Claude',
  cacheUsage,
})

const writeHeavyWithMiss = summarizeCollaborationCacheUsage([
  makeCompleteEvent({
    measured: true,
    requests: 1,
    promptTokens: 5100,
    cacheReadTokens: 1000,
    cacheWriteTokens: 4000,
    cacheMissTokens: 100,
    completionTokens: 200,
    reasoningTokens: 0,
    totalTokens: 5300,
    hitRate: 1000 / 5100,
  }),
])
const writeHeavyWithMissRef = computeSessionCacheMetrics(1000, 4000, 100, 1)

const writeHeavyZeroMiss = summarizeCollaborationCacheUsage([
  makeCompleteEvent({
    measured: true,
    requests: 1,
    promptTokens: 5000,
    cacheReadTokens: 1000,
    cacheWriteTokens: 4000,
    cacheMissTokens: 0,
    completionTokens: 200,
    reasoningTokens: 0,
    totalTokens: 5200,
    hitRate: 0.2,
  }),
])
const writeHeavyZeroMissRef = computeSessionCacheMetrics(1000, 4000, 0, 1)

const zeroDenominatorSummary = summarizeCollaborationCacheUsage([
  makeCompleteEvent({
    measured: true,
    requests: 1,
    promptTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheMissTokens: 0,
    completionTokens: 10,
    reasoningTokens: 0,
    totalTokens: 10,
    hitRate: 0,
  }),
])

const unmeasuredOnlySummary = summarizeCollaborationCacheUsage([
  makeCompleteEvent({
    measured: false,
    requests: 1,
    promptTokens: 1000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheMissTokens: 0,
    completionTokens: 50,
    reasoningTokens: 0,
    totalTokens: 1050,
    hitRate: 0,
  }),
])

unitAssertions.push(
  [
    writeHeavyWithMiss.measured === true
      && Math.abs(writeHeavyWithMiss.hitRate - 1000 / 5100) < 1e-12
      && (writeHeavyWithMiss.hitRate * 100).toFixed(1) === '19.6'
      && Math.abs(writeHeavyWithMiss.hitRate - writeHeavyWithMissRef.hitRate) < 1e-12,
    'summarizeCollaborationCacheUsage includes cacheWriteTokens for Anthropic write-heavy turn (read=1000, write=4000, miss=100 -> 19.6%)',
  ],
  [
    writeHeavyZeroMiss.measured === true
      && Math.abs(writeHeavyZeroMiss.hitRate - 0.2) < 1e-12
      && (writeHeavyZeroMiss.hitRate * 100).toFixed(1) === '20.0'
      && Math.abs(writeHeavyZeroMiss.hitRate - writeHeavyZeroMissRef.hitRate) < 1e-12,
    'summarizeCollaborationCacheUsage includes cacheWriteTokens when miss=0 (read=1000, write=4000, miss=0 -> 20.0%)',
  ],
  [
    zeroDenominatorSummary.measured === true && zeroDenominatorSummary.hitRate === 0,
    'summarizeCollaborationCacheUsage returns hitRate=0 when denominator is 0',
  ],
  [
    unmeasuredOnlySummary.measured === false && unmeasuredOnlySummary.hitRate === 0 && unmeasuredOnlySummary.requests === 0,
    'summarizeCollaborationCacheUsage ignores unmeasured agent-complete events',
  ],
)
for (const [cond, description] of unitAssertions) {
  totalAssertions++
  if (!cond) fail(`unit :: ${description}`)
  else console.log(`PASS: unit :: ${description}`)
}

// ---- incremental builder parity ---------------------------------------------
const normalizeForCompare = (items) => JSON.stringify(items)

for (const testCase of CASES) {
  const agents = testCase.agents ?? AGENTS
  const mode = testCase.mode ?? 'directed'
  const builder = createCollaborationTranscriptBuilder()
  let lastIncremental = []
  for (let i = 0; i <= testCase.events.length; i++) {
    const prefix = testCase.events.slice(0, i)
    lastIncremental = builder.update(prefix, agents, mode)
  }
  const pure = buildCollaborationTranscript(testCase.events, agents, mode)
  totalAssertions++
  if (normalizeForCompare(lastIncremental) !== normalizeForCompare(pure)) {
    fail(`incremental parity :: "${testCase.name}" diverged from buildCollaborationTranscript`)
  }
}

// Verify in-place agent-stream replacement, truncation fallback, and reset parity.
{
  const builder = createCollaborationTranscriptBuilder()
  let streamEvents = [
    { type: 'run-start', runId: 'r', content: 'stream parity' },
    { type: 'agent-start', runId: 'r', operationId: 'start:gpt:tok1:0', agentId: 'gpt', agentName: 'GPT助手' },
    { type: 'agent-stream', runId: 'r', operationId: 'stream:gpt:tok1:0', agentId: 'gpt', agentName: 'GPT助手', content: '第一段' },
  ]
  const frame1 = builder.update(streamEvents, AGENTS, 'directed')
  streamEvents = [
    streamEvents[0],
    streamEvents[1],
    { ...streamEvents[2], content: '第一段，第二段' },
  ]
  const frame2 = builder.update(streamEvents, AGENTS, 'directed')
  const pureFrame2 = buildCollaborationTranscript(streamEvents, AGENTS, 'directed')
  totalAssertions += 2
  if (frame1.find((i) => i.kind === 'speech')?.text !== '第一段') {
    fail('incremental parity :: frame1 snapshot must remain immutable after frame2 in-place stream update')
  }
  if (normalizeForCompare(frame2) !== normalizeForCompare(pureFrame2)) {
    fail('incremental parity :: in-place agent-stream update must match buildCollaborationTranscript')
  }

  // Simulate events-truncated replacement at index 1
  const truncatedEvents = [
    streamEvents[0],
    { type: 'events-truncated', runId: 'r', content: '42' },
    streamEvents[2],
    { type: 'run-complete', runId: 'r' },
  ]
  const afterTrunc = builder.update(truncatedEvents, AGENTS, 'directed')
  const pureTrunc = buildCollaborationTranscript(truncatedEvents, AGENTS, 'directed')
  totalAssertions++
  if (normalizeForCompare(afterTrunc) !== normalizeForCompare(pureTrunc)) {
    fail('incremental parity :: events-truncated fallback must match buildCollaborationTranscript')
  }

  // Simulate prefix reset to a shorter array
  const resetEvents = [{ type: 'run-start', runId: 'r2', content: 'new run' }]
  const afterReset = builder.update(resetEvents, AGENTS, 'parallel')
  const pureReset = buildCollaborationTranscript(resetEvents, AGENTS, 'parallel')
  totalAssertions++
  if (normalizeForCompare(afterReset) !== normalizeForCompare(pureReset)) {
    fail('incremental parity :: reset to new run must match buildCollaborationTranscript')
  }
  // Verify pure-tool invisible agent-stream fast path parity (deepStrictEqual)
  // and cached output reuse without triggering fullRebuild.
  {
    const toolBuilder = createCollaborationTranscriptBuilder()
    const baseEvents = [
      { type: 'run-start', runId: 'r-tool', content: '纯工具流式' },
      { type: 'agent-start', runId: 'r-tool', operationId: 'start:gpt:tokT:0', agentId: 'gpt', agentName: 'GPT助手' },
    ]
    const chunks = [
      '```tool',
      '```tool\n{"tool":"doc_edit",',
      '```tool\n{"tool":"doc_edit","args":{"text":"chunk-1"}}',
      '```tool\n{"tool":"doc_edit","args":{"text":"chunk-1-chunk-2"}}\n```',
    ]
    let events = [
      ...baseEvents,
      { type: 'agent-stream', runId: 'r-tool', operationId: 'stream:gpt:tokT:0', agentId: 'gpt', agentName: 'GPT助手', content: chunks[0] },
    ]
    let prevOut = toolBuilder.update(events, AGENTS, 'directed')
    totalAssertions++
    assert.deepStrictEqual(prevOut, buildCollaborationTranscript(events, AGENTS, 'directed'))

    for (let c = 1; c < chunks.length; c++) {
      events = [
        ...baseEvents,
        { type: 'agent-stream', runId: 'r-tool', operationId: 'stream:gpt:tokT:0', agentId: 'gpt', agentName: 'GPT助手', content: chunks[c] },
      ]
      const nextOut = toolBuilder.update(events, AGENTS, 'directed')
      totalAssertions += 2
      if (nextOut !== prevOut) {
        fail(`incremental parity :: invisible pure-tool stream chunk ${c} should reuse cached transcript without fullRebuild`)
      }
      assert.deepStrictEqual(nextOut, buildCollaborationTranscript(events, AGENTS, 'directed'))
      prevOut = nextOut
    }

    // Transition from invisible tool fence to visible trailing prose must fall back cleanly.
    events = [
      ...baseEvents,
      { type: 'agent-stream', runId: 'r-tool', operationId: 'stream:gpt:tokT:0', agentId: 'gpt', agentName: 'GPT助手', content: `${chunks.at(-1)}\n已完成编辑` },
    ]
    const visibleOut = toolBuilder.update(events, AGENTS, 'directed')
    totalAssertions += 2
    assert.deepStrictEqual(visibleOut, buildCollaborationTranscript(events, AGENTS, 'directed'))
    if (speechOf(visibleOut, 'gpt')[0]?.text !== '已完成编辑') {
      fail('incremental parity :: pure-tool stream transitioning to visible prose must materialize speech bubble')
    }

    // Finalize with empty agent-message + agent-complete and verify parity.
    events = [
      ...events,
      { type: 'agent-message', runId: 'r-tool', operationId: 'message:gpt:tokT:0', agentId: 'gpt', agentName: 'GPT助手', content: '' },
      { type: 'agent-complete', runId: 'r-tool', operationId: 'complete:gpt:tokT', agentId: 'gpt', agentName: 'GPT助手', content: '' },
    ]
    const settledOut = toolBuilder.update(events, AGENTS, 'directed')
    totalAssertions++
    assert.deepStrictEqual(settledOut, buildCollaborationTranscript(events, AGENTS, 'directed'))
  }
  console.log('PASS: incremental builder parity across all golden cases, in-place stream updates, pure-tool fast path, truncation, and reset')
}

// ---- cache byte budget, oversized skip, empty reset, and idle eviction ------
{
  const runStart = { type: 'run-start', runId: 'cache-r', content: 'cache test' }
  const agentStart = {
    type: 'agent-start',
    runId: 'cache-r',
    operationId: 'start:gpt:c1:0',
    agentId: 'gpt',
    agentName: 'GPT助手',
  }

  // 1. Byte budget enforces UTF-16 byte cap ((key.length + value.length) * 2) via LRU eviction.
  const byteBounded = createCollaborationTranscriptBuilder({
    maxSanitizeCacheEntries: 32,
    maxSanitizeCacheBytes: 160,
    maxLiveSanitizeCacheBytes: 160,
  })
  const msgA = 'A'.repeat(20)
  const msgB = 'B'.repeat(20)
  const msgC = 'C'.repeat(20)
  const msgD = 'D'.repeat(20)
  byteBounded.update([
    runStart,
    agentStart,
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: msgA },
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: msgB },
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: msgC },
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: msgD },
  ], AGENTS, 'directed')
  const retainedAfterByteCap = byteBounded.evictIdleCaches(0, Date.now() + 10)
  totalAssertions++
  if (retainedAfterByteCap !== 2) {
    fail(`cache byte budget :: expected 2 retained entries under 160-byte cap, got ${retainedAfterByteCap}`)
  }

  // 2. Oversized single entry skips cache write without evicting existing entries or looping.
  const oversizeBuilder = createCollaborationTranscriptBuilder({
    maxSanitizeCacheEntries: 32,
    maxSanitizeCacheBytes: 160,
    maxLiveSanitizeCacheBytes: 160,
  })
  const small1 = 'S'.repeat(15)
  const small2 = 'T'.repeat(15)
  const oversized = `${'X'.repeat(80)}\n\`\`\`tool {"tool":"web_search"}\n\`\`\``
  const oversizeItems = oversizeBuilder.update([
    runStart,
    agentStart,
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: small1 },
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: small2 },
    { type: 'agent-stream', runId: 'cache-r', operationId: 'stream:gpt:c1:0', agentId: 'gpt', agentName: 'GPT助手', content: oversized },
  ], AGENTS, 'directed')
  const oversizeBubbles = speechOf(oversizeItems, 'gpt')
  const retainedAfterOversize = oversizeBuilder.evictIdleCaches(0, Date.now() + 10)
  totalAssertions += 2
  if (oversizeBubbles.at(-1)?.text !== 'X'.repeat(80)) {
    fail('cache oversized skip :: oversized entry must still return sanitized output accurately')
  }
  if (retainedAfterOversize !== 2) {
    fail(`cache oversized skip :: oversized live entry must not evict existing 2 entries, got ${retainedAfterOversize}`)
  }

  // 3. update([], agents, mode) automatically resets and clears both caches.
  const emptyResetBuilder = createCollaborationTranscriptBuilder()
  emptyResetBuilder.update([
    runStart,
    agentStart,
    { type: 'agent-stream', runId: 'cache-r', operationId: 'stream:gpt:c1:0', agentId: 'gpt', agentName: 'GPT助手', content: '流式前缀1' },
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: '完成消息1' },
  ], AGENTS, 'directed')
  const emptyOut = emptyResetBuilder.update([], AGENTS, 'directed')
  const remainingAfterEmpty = emptyResetBuilder.evictIdleCaches(0, Date.now() + 10)
  const rebuiltAfterEmpty = emptyResetBuilder.update([runStart], AGENTS, 'directed')
  totalAssertions += 3
  if (emptyOut.length !== 0) {
    fail('cache empty reset :: update([], agents, mode) must return an empty array')
  }
  if (remainingAfterEmpty !== 0) {
    fail(`cache empty reset :: update([], agents, mode) must clear all caches, got ${remainingAfterEmpty} remaining`)
  }
  if (rebuiltAfterEmpty.length !== 1 || rebuiltAfterEmpty[0].kind !== 'task') {
    fail('cache empty reset :: builder must rebuild cleanly after empty reset')
  }

  // 4. fullRebuild clears liveFenceCache while preserving correct output.
  const rebuildBuilder = createCollaborationTranscriptBuilder()
  const streamBase = [
    runStart,
    agentStart,
    { type: 'agent-stream', runId: 'cache-r', operationId: 'stream:gpt:c1:0', agentId: 'gpt', agentName: 'GPT助手', content: '流式帧1' },
  ]
  rebuildBuilder.update(streamBase, AGENTS, 'directed')
  rebuildBuilder.update([
    streamBase[0],
    streamBase[1],
    { ...streamBase[2], content: '流式帧1+2' },
  ], AGENTS, 'directed')
  rebuildBuilder.update([runStart], AGENTS, 'parallel')
  const remainingAfterFullRebuild = rebuildBuilder.evictIdleCaches(0, Date.now() + 10)
  totalAssertions++
  if (remainingAfterFullRebuild !== 0) {
    fail(`cache fullRebuild :: liveFenceCache must be cleared on fullRebuild, got ${remainingAfterFullRebuild} remaining`)
  }

  // 5. evictIdleCaches respects maxAgeMs and clearCaches clears all entries.
  const idleBuilder = createCollaborationTranscriptBuilder()
  const nowBefore = Date.now()
  idleBuilder.update([
    runStart,
    agentStart,
    { type: 'agent-stream', runId: 'cache-r', operationId: 'stream:gpt:c1:0', agentId: 'gpt', agentName: 'GPT助手', content: '活跃流式内容' },
    { type: 'agent-message', runId: 'cache-r', agentId: 'gpt', agentName: 'GPT助手', content: '活跃完成内容' },
  ], AGENTS, 'directed')
  const evictedFresh = idleBuilder.evictIdleCaches(60_000, nowBefore + 1_000)
  const evictedStale = idleBuilder.evictIdleCaches(60_000, Date.now() + 120_000)
  const evictedAfterStale = idleBuilder.evictIdleCaches(0, Date.now() + 120_000)
  totalAssertions += 3
  if (evictedFresh !== 0) {
    fail(`cache idle eviction :: fresh entries should not be evicted, got ${evictedFresh}`)
  }
  if (evictedStale !== 2) {
    fail(`cache idle eviction :: expected 2 stale entries evicted, got ${evictedStale}`)
  }
  if (evictedAfterStale !== 0) {
    fail(`cache idle eviction :: expected 0 entries after stale eviction, got ${evictedAfterStale}`)
  }

  idleBuilder.update([
    runStart,
    agentStart,
    { type: 'agent-stream', runId: 'cache-r', operationId: 'stream:gpt:c1:0', agentId: 'gpt', agentName: 'GPT助手', content: '待清空流式内容' },
  ], AGENTS, 'directed')
  idleBuilder.clearCaches()
  const remainingAfterClear = idleBuilder.evictIdleCaches(0, Date.now() + 10)
  totalAssertions++
  if (remainingAfterClear !== 0) {
    fail(`cache clearCaches :: expected 0 entries after clearCaches(), got ${remainingAfterClear}`)
  }
  console.log('PASS: cache byte budget, oversized skip, empty reset, fullRebuild live clear, and idle eviction')
}

// ---------------------------------------------------------------------------
// Run-level error detection & settleActive non-running settlement regression
// ---------------------------------------------------------------------------
{
  const scopedPeerErrorEvents = [
    { runId: 'run-1', type: 'error', agentId: 'a' },
    { runId: 'run-2', type: 'error' },
  ]
  const runLevelErrorEvents = [
    { runId: 'run-1', type: 'error', agentId: 'a' },
    { runId: 'run-1', type: 'error' },
  ]
  const emptyAgentIdErrorEvents = [
    { runId: 'run-1', type: 'error', agentId: '' },
  ]

  totalAssertions += 4
  if (hasRunLevelCollaborationError(scopedPeerErrorEvents, 'run-1') !== false) {
    fail('hasRunLevelCollaborationError :: scoped peer error with agentId must not count as run-level error')
  }
  if (hasRunLevelCollaborationError(scopedPeerErrorEvents, 'run-2') !== true) {
    fail('hasRunLevelCollaborationError :: unattributed error for matching runId must return true')
  }
  if (hasRunLevelCollaborationError(runLevelErrorEvents, 'run-1') !== true) {
    fail('hasRunLevelCollaborationError :: unattributed error alongside peer error must return true')
  }
  if (hasRunLevelCollaborationError(emptyAgentIdErrorEvents, 'run-1') !== true) {
    fail('hasRunLevelCollaborationError :: empty string agentId must be treated as run-level error')
  }

  const stuckEvents = [
    { type: 'run-start', runId: 'settle-r', content: '并行任务' },
    { type: 'agent-start', runId: 'settle-r', agentId: 'root', agentName: '主管', operationId: 'op-root' },
    { type: 'agent-stream', runId: 'settle-r', agentId: 'root', agentName: '主管', operationId: 'op-root', content: '主控正在输出' },
    { type: 'agent-start', runId: 'settle-r', agentId: 'a', agentName: '阿A', operationId: 'op-a' },
    { type: 'agent-stream', runId: 'settle-r', agentId: 'a', agentName: '阿A', operationId: 'op-a', content: '阿A部分输出' },
    { type: 'agent-start', runId: 'settle-r', agentId: 'b', agentName: '阿B', operationId: 'op-b' },
    // Peer-scoped error only settles agent a, leaving root streaming and agent b typing.
    { type: 'error', runId: 'settle-r', agentId: 'a', agentName: '阿A', error: 'peer timeout' },
  ]

  const activeItems = buildCollaborationTranscript(stuckEvents, AGENTS3, 'parallel')
  const settledItems = buildCollaborationTranscript(stuckEvents, AGENTS3, 'parallel', { settleActive: true })
  totalAssertions += 4
  if (!speechOf(activeItems, 'root').some((i) => i.streaming === true)) {
    fail('settleActive default :: root bubble must remain streaming when settleActive is false')
  }
  if (!activeItems.some((i) => i.kind === 'typing' && i.agent.agentId === 'b')) {
    fail('settleActive default :: agent b typing row must remain visible when settleActive is false')
  }
  if (settledItems.some((i) => i.kind === 'speech' && i.streaming === true)) {
    fail('settleActive true :: all speech bubbles must settle to streaming: false')
  }
  if (settledItems.some((i) => i.kind === 'typing')) {
    fail('settleActive true :: all typing rows must be filtered out')
  }

  // Incremental builder must break same-ref cache when settleActive flips false -> true
  // and preserve underlying ctx items if flipped back true -> false.
  const settleBuilder = createCollaborationTranscriptBuilder()
  const runningOut = settleBuilder.update(stuckEvents, AGENTS3, 'parallel', { settleActive: false })
  const stoppedOut = settleBuilder.update(stuckEvents, AGENTS3, 'parallel', { settleActive: true })
  const stoppedOutCached = settleBuilder.update(stuckEvents, AGENTS3, 'parallel', { settleActive: true })
  const resumedOut = settleBuilder.update(stuckEvents, AGENTS3, 'parallel', { settleActive: false })
  totalAssertions += 6
  if (!speechOf(runningOut, 'root').some((i) => i.streaming === true)) {
    fail('builder settleActive :: runningOut should still show root streaming')
  }
  if (stoppedOut === runningOut) {
    fail('builder settleActive :: flipping settleActive false -> true must not return stale cached reference')
  }
  if (stoppedOut.some((i) => i.kind === 'speech' && i.streaming === true)) {
    fail('builder settleActive :: stoppedOut must settle all streaming speech bubbles')
  }
  if (stoppedOut.some((i) => i.kind === 'typing')) {
    fail('builder settleActive :: stoppedOut must filter out all typing rows')
  }
  if (stoppedOutCached !== stoppedOut) {
    fail('builder settleActive :: repeated same-ref call with same settleActive should hit cache')
  }
  if (!speechOf(resumedOut, 'root').some((i) => i.streaming === true) || !resumedOut.some((i) => i.kind === 'typing')) {
    fail('builder settleActive :: settling must not mutate underlying ctx items')
  }
  console.log('PASS: hasRunLevelCollaborationError and settleActive non-running transcript settlement')
}

console.log(`\n${CASES.length} golden cases, ${totalAssertions} assertions, ${failures} failure(s)`)
process.exit(failures ? 1 : 0)
