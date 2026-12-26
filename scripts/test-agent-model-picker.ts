/**
 * Regression test for AgentModelPicker:
 * 1. Unconditional local Ollama discovery regardless of the active provider,
 *    with try/catch isolation so an offline Ollama daemon never blocks cloud providers.
 * 2. Custom provider `custom-<uuid>/` model prefix normalization for matching,
 *    deduplication, selection checks, and display labels.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { modelDisplayName, stripCustomPrefix } from '../src/lib/agent-model'
import { searchProviders } from '../src/lib/provider-search'
import type { ProviderDefinition } from '../src/types/provider'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pickerSource = fs.readFileSync(
  path.join(root, 'src/components/agent/AgentModelPicker.tsx'),
  'utf8',
)

let passed = 0
function test(name: string, fn: () => void) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

test('detectOllama is not gated on active providerId === "ollama"', () => {
  assert.doesNotMatch(
    pickerSource,
    /providerId\s*===\s*['"]ollama['"]/,
    'Ollama discovery must run even when the active agent uses a cloud provider',
  )
  assert.match(
    pickerSource,
    /configured\.find\(\s*\(provider\)\s*=>\s*provider\.id\s*===\s*['"]ollama['"]\s*&&\s*provider\.models\.length\s*===\s*0,?\s*\)/,
    'Should find any configured Ollama provider with an empty model list',
  )
  assert.match(
    pickerSource,
    /try\s*\{[\s\S]*?desktopApi\.providers\.detectOllama\(ollama\.api\)[\s\S]*?\}\s*catch\s*\{/,
    'detectOllama must stay wrapped in try/catch so offline Ollama never blocks cloud providers',
  )
})

test('imports and uses stripCustomPrefix and modelDisplayName for matching and labels', () => {
  assert.match(
    pickerSource,
    /import\s*\{[^}]*\bmodelDisplayName\b[^}]*\bstripCustomPrefix\b[^}]*\}\s*from\s*['"]@\/lib\/agent-model['"]|import\s*\{[^}]*\bstripCustomPrefix\b[^}]*\bmodelDisplayName\b[^}]*\}\s*from\s*['"]@\/lib\/agent-model['"]/,
    'Must import stripCustomPrefix and modelDisplayName from @/lib/agent-model',
  )
  assert.match(
    pickerSource,
    /const normalizedModel = stripCustomPrefix\(model\)/,
    'Must normalize the active model prop with stripCustomPrefix',
  )
  assert.match(
    pickerSource,
    /provider\.models\.some\(\(item\) => stripCustomPrefix\(item\.id\) === normalizedModel\)/,
    'searchableProviders must deduplicate using normalized model IDs',
  )
  assert.match(
    pickerSource,
    /selectedProvider\?\.models\.find\(\(item\) => stripCustomPrefix\(item\.id\) === normalizedModel\)/,
    'selectedModel must match using normalized model IDs',
  )
  assert.match(
    pickerSource,
    /nextProviderId === providerId && stripCustomPrefix\(nextModel\) === normalizedModel/,
    'handleSelect must compare normalized model IDs for the no-op check',
  )
  assert.match(
    pickerSource,
    /group\.provider\.id === providerId[\s\S]{0,80}stripCustomPrefix\(item\.id\) === normalizedModel/,
    'Option row selected state must compare normalized model IDs',
  )
  assert.match(
    pickerSource,
    /modelDisplayName\(providerId, model, searchableProviders\)[\s\S]{0,80}t\('providerSettings\.defaultModel'\)/,
    'modelLabel must format via modelDisplayName and fall back to defaultModel when empty',
  )
})

test('Ollama models discovered from a cloud active provider appear alongside cloud providers', () => {
  const cloudProvider: ProviderDefinition = {
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'https://api.deepseek.com/v1',
    npm: '@ai-sdk/openai-compatible',
    env: ['DEEPSEEK_API_KEY'],
    protocol: 'openai-compatible',
    models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
  }
  const ollamaProvider: ProviderDefinition = {
    id: 'ollama',
    name: 'Ollama',
    api: 'http://127.0.0.1:11434/v1',
    npm: '@ai-sdk/openai-compatible',
    env: [],
    protocol: 'openai-compatible',
    isLocal: true,
    models: [],
  }

  // Simulate unconditional discovery when active providerId is 'deepseek'
  const configured = [cloudProvider, ollamaProvider]
  const ollama = configured.find((p) => p.id === 'ollama' && p.models.length === 0)
  assert.ok(ollama, 'Ollama with empty models should be found regardless of active provider')

  const discovered = configured.map((p) => (
    p.id === 'ollama'
      ? { ...p, models: ['llama3.2:latest', 'qwen2.5:7b'].map((id) => ({ id, name: id })) }
      : p
  ))

  const groups = searchProviders(discovered, '', 'en', { scope: 'provider-names-and-models' })
    .map((result) => ({
      provider: result.provider,
      models: result.matchedModels.length > 0 ? result.matchedModels : result.provider.models,
    }))
    .filter((group) => group.models.length > 0)

  assert.deepEqual(
    groups.map((g) => g.provider.id),
    ['deepseek', 'ollama'],
    'Both cloud provider and discovered Ollama provider should render in picker groups',
  )
  assert.deepEqual(
    groups[1].models.map((m) => m.id),
    ['llama3.2:latest', 'qwen2.5:7b'],
  )

  // Offline Ollama leaves cloud providers intact
  const offlineGroups = searchProviders(configured, '', 'en', { scope: 'provider-names-and-models' })
    .map((result) => ({
      provider: result.provider,
      models: result.matchedModels.length > 0 ? result.matchedModels : result.provider.models,
    }))
    .filter((group) => group.models.length > 0)
  assert.deepEqual(offlineGroups.map((g) => g.provider.id), ['deepseek'])
})

test('custom-<uuid>/ model IDs deduplicate, match selection, and hide raw UUID prefixes', () => {
  const customProviderId = 'custom-01234567-89ab-cdef-0123-456789abcdef'
  const prefixedModel = `${customProviderId}/doubao-pro`
  const customProvider: ProviderDefinition = {
    id: customProviderId,
    name: 'My Gateway',
    api: 'https://gateway.example.com/v1',
    npm: '@ai-sdk/openai-compatible',
    env: [],
    protocol: 'openai-compatible',
    isCustom: true,
    models: [{ id: 'doubao-pro', name: 'Doubao Pro' }],
  }

  const normalizedModel = stripCustomPrefix(prefixedModel)
  assert.equal(normalizedModel, 'doubao-pro')

  // Deduplication: should not inject a duplicate row when catalog already has 'doubao-pro'
  const alreadyPresent = customProvider.models.some(
    (item) => stripCustomPrefix(item.id) === normalizedModel,
  )
  assert.equal(alreadyPresent, true)

  // Fallback injection for unknown custom model strips prefix and formats label
  const missingPrefixed = `${customProviderId}/custom-new-model`
  const normalizedMissing = stripCustomPrefix(missingPrefixed)
  const fallbackLabel = modelDisplayName(customProviderId, normalizedMissing, [customProvider])
  assert.equal(normalizedMissing, 'custom-new-model')
  assert.equal(fallbackLabel, 'Custom New Model')
  assert.equal(fallbackLabel.includes(customProviderId), false)

  // Closed-picker label (providers = []) never leaks custom-<uuid>/
  const closedTriggerLabel = modelDisplayName(customProviderId, prefixedModel, [])
  assert.equal(closedTriggerLabel, 'Doubao Pro')
  assert.equal(closedTriggerLabel.includes(customProviderId), false)

  // Empty model returns '' so caller falls back to providerSettings.defaultModel
  assert.equal(stripCustomPrefix(''), '')
  assert.equal(modelDisplayName(customProviderId, '', [customProvider]), '')
})

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
