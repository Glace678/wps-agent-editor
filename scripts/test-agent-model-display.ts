import assert from 'node:assert/strict'
import {
  humanizeModelId,
  modelDisplayName,
  resolveAgentIdentity,
  stripCustomPrefix,
} from '../src/lib/agent-model'
import type { AgentConfig } from '../src/types/agent'

type P = { id: string; models: Array<{ id: string; name: string }> }
const uuid = 'custom-01234567-89ab-cdef-0123-456789abcdef'
const providers = [
  {
    id: 'deepseek',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek/deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
  },
  { id: 'openai', models: [{ id: 'gpt-4o', name: 'gpt-4o' }] },
  {
    id: 'openrouter',
    models: [{ id: 'openai/gpt-4o', name: 'OpenRouter GPT-4o' }],
  },
  {
    id: uuid,
    models: [{ id: `${uuid}/my-v2-pro`, name: 'My V2 Pro Enterprise' }],
  },
  { id: 'a', models: [{ id: 'shared', name: 'Name A' }] },
  { id: 'b', models: [{ id: 'shared', name: 'Name B' }] },
  { id: 'c', models: [{ id: 'unique-x', name: 'Unique X' }] },
] as P[] as never

const cases: Array<[string | undefined, string | undefined, string]> = [
  ['deepseek', 'deepseek-chat', 'DeepSeek Chat'],
  ['deepseek', 'deepseek/deepseek-chat', 'DeepSeek Chat'],
  ['deepseek', 'deepseek-reasoner', 'DeepSeek Reasoner'],
  ['deepseek', 'deepseek/', 'Deepseek'],
  [uuid, 'my-v2-pro', 'My V2 Pro Enterprise'],
  [uuid, `${uuid}/my-v2-pro`, 'My V2 Pro Enterprise'],
  [uuid, `${uuid}/doubao-pro`, 'Doubao Pro'],
  ['qwen', 'qwen-max', 'Qwen Max'],
  ['openai', 'gpt-4o', 'GPT 4o'],
  ['openai', 'openai/gpt-4o', 'GPT 4o'],
  ['openrouter', 'openai/gpt-4o', 'OpenRouter GPT-4o'],
  ['openrouter', 'openai/gpt-4o-mini', 'GPT 4o Mini'],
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

// 3. Partial event metadata that conflicts with updated saved config does not stitch mismatched provider/model pairs.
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
    model: undefined,
    color: '#22c55e',
  },
)

assert.deepEqual(
  resolveAgentIdentity(
    {
      agentId: 'writer',
      agentName: 'Writer Event',
      providerId: '',
      model: 'gpt-4o',
    },
    savedAgents,
  ),
  {
    agentId: 'writer',
    agentName: 'Writer Live',
    providerId: undefined,
    model: 'gpt-4o',
    color: '#22c55e',
  },
)

// 3b. Partial event metadata that still matches saved config safely fills in the missing field.
assert.deepEqual(
  resolveAgentIdentity(
    {
      agentId: 'writer',
      agentName: 'Writer Event',
      providerId: 'anthropic',
      model: '',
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

assert.deepEqual(
  resolveAgentIdentity(
    {
      agentId: 'writer',
      agentName: 'Writer Event',
      providerId: '',
      model: 'claude-sonnet-4-6',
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
