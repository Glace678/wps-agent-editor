import assert from 'node:assert/strict'
import {
  humanizeModelId,
  modelDisplayName,
  resolveAgentIdentity,
  stripCustomPrefix,
} from '../src/lib/agent-model'
import type { AgentConfig } from '../src/types/agent'

type P = { id: string; models: Array<{ id: string; name: string }> }
const providers = [
  { id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
  { id: 'openai', models: [{ id: 'gpt-4o', name: 'gpt-4o' }] },
  { id: 'a', models: [{ id: 'shared', name: 'Name A' }] },
  { id: 'b', models: [{ id: 'shared', name: 'Name B' }] },
  { id: 'c', models: [{ id: 'unique-x', name: 'Unique X' }] },
] as P[] as never

const uuid = 'custom-01234567-89ab-cdef-0123-456789abcdef'
const cases: Array<[string | undefined, string | undefined, string]> = [
  ['deepseek', 'deepseek-chat', 'DeepSeek Chat'],
  [uuid, `${uuid}/doubao-pro`, 'Doubao Pro'],
  ['qwen', 'qwen-max', 'Qwen Max'],
  ['openai', 'gpt-4o', 'GPT 4o'],
  ['missing', 'foo/bar_model_2', 'Bar Model 2'],
  ['a', 'shared', 'Name A'],
  ['b', 'shared', 'Name B'],
  ['unknown', 'shared', 'Shared'],
  ['unknown', 'unique-x', 'Unique X'],
  ['x', 'claude-3.5-sonnet', 'Claude 3.5 Sonnet'],
  ['x', 'glm-4', 'GLM 4'],
  ['x', '', ''],
  ['x', undefined, ''],
]
for (const [providerId, model, expected] of cases) {
  assert.equal(modelDisplayName(providerId, model, providers), expected, `${providerId}/${model}`)
  assert.equal(modelDisplayName(providerId, model, []), model ? humanizeModelId(stripCustomPrefix(model)) : '')
}
assert.equal(stripCustomPrefix('custom-example/foo'), 'custom-example/foo')

const savedAgents: AgentConfig[] = [
  {
    id: 'writer',
    name: 'Writer Live',
    role: 'writer',
    systemPrompt: '',
    providerId: 'anthropic',
    model: 'claude-sonnet-4-6',
    color: '#22c55e',
    enabled: true,
  },
]

// 1. Historical event provider/model override updated saved config, while name/color still resolve from config.
assert.deepEqual(
  resolveAgentIdentity(
    {
      agentId: 'writer',
      agentName: 'Writer Old',
      providerId: 'openai',
      model: 'gpt-4o',
    },
    savedAgents,
  ),
  {
    agentId: 'writer',
    agentName: 'Writer Live',
    providerId: 'openai',
    model: 'gpt-4o',
    color: '#22c55e',
  },
)

// 2. Missing, empty, or whitespace-only event provider/model fall back to saved config.
for (const blank of [undefined, '', '   '] as const) {
  assert.deepEqual(
    resolveAgentIdentity(
      {
        agentId: 'writer',
        agentName: 'Writer Event',
        providerId: blank,
        model: blank,
      },
      savedAgents,
    ),
    {
      agentId: 'writer',
      agentName: 'Writer Live',
      providerId: 'anthropic',
      model: 'claude-sonnet-4-6',
      color: '#22c55e',
    },
  )
}

// 3. Partial event metadata preserves the recorded field and falls back safely for the missing field.
assert.deepEqual(
  resolveAgentIdentity(
    {
      agentId: 'writer',
      agentName: 'Writer Event',
      providerId: 'deepseek',
      model: '',
    },
    savedAgents,
  ),
  {
    agentId: 'writer',
    agentName: 'Writer Live',
    providerId: 'deepseek',
    model: 'claude-sonnet-4-6',
    color: '#22c55e',
  },
)

// 4. Unknown agentId keeps event fields and leaves color undefined.
assert.deepEqual(
  resolveAgentIdentity(
    {
      agentId: 'removed-agent',
      agentName: 'Legacy Bot',
      providerId: 'openai',
      model: 'gpt-4o-mini',
    },
    savedAgents,
  ),
  {
    agentId: 'removed-agent',
    agentName: 'Legacy Bot',
    providerId: 'openai',
    model: 'gpt-4o-mini',
    color: undefined,
  },
)

console.log(`PASS agent model display (${cases.length} cases + resolveAgentIdentity)`)
