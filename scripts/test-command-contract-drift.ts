import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { desktopApi } from '../src/platform/desktop'
import { configureTauriBindings } from '../src/platform/transport'
import type {
  AgentsApi,
  DesktopChannel,
  FileMutationResult,
  InvokeBody,
  ProvidersApi,
} from '../src/types/desktop-api'
import type {
  AuthInput,
  CustomProviderTestInput,
  CustomProviderTestResult,
  FileOperationResult,
  ProviderBaseUrlInput,
  ProviderBaseUrlResult,
  ProviderProtocol,
} from '../src/types/generated'

// Compile-time contract assertions (checked by `tsc` and verified structurally).
type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

type _FileMutationMatchesGenerated = Assert<Equal<FileMutationResult, FileOperationResult>>
type _FileMutationHasNoPhantomNewPath = Assert<'newPath' extends keyof FileMutationResult ? false : true>
type _AgentsChatHasNoPhantomError = Assert<
  Equal<Extract<Awaited<ReturnType<AgentsApi['chat']>>['result'], { error: string }>, never>
>
type _AgentsRunTaskHasNoPhantomError = Assert<
  Equal<Extract<Awaited<ReturnType<AgentsApi['runTask']>>['result'], { error: string }>, never>
>
type _TestConnectionAcceptsOptionalProtocol = Assert<
  Equal<
    Parameters<ProvidersApi['custom']['testConnection']>,
    [baseURL: string, apiKey: string, protocol?: ProviderProtocol]
  >
>
type _TestConnectionReturnsGeneratedDto = Assert<
  Equal<Awaited<ReturnType<ProvidersApi['custom']['testConnection']>>, CustomProviderTestResult>
>
type _GeneratedProviderDtosShape = Assert<
  Equal<keyof ProviderBaseUrlInput, 'providerId' | 'baseUrl'>
  & Equal<keyof ProviderBaseUrlResult, 'success' | 'baseUrl'>
  & Equal<keyof AuthInput, 'providerId' | 'apiKey'>
  & Equal<keyof CustomProviderTestInput, 'baseUrl' | 'apiKey' | 'protocol'>
>

const _compileGuards: [
  _FileMutationMatchesGenerated,
  _FileMutationHasNoPhantomNewPath,
  _AgentsChatHasNoPhantomError,
  _AgentsRunTaskHasNoPhantomError,
  _TestConnectionAcceptsOptionalProtocol,
  _TestConnectionReturnsGeneratedDto,
  _GeneratedProviderDtosShape,
] = [true, true, true, true, true, true, true]
assert.equal(_compileGuards.every(Boolean), true)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function createContractFixture(
  tempDir: string,
  name: string,
  files: {
    libRs: string
    commandModules: Record<string, string>
    commandsTs: string
    desktopTs: string
  },
) {
  const repo = join(tempDir, name)
  for (const scriptFile of ['scripts/generate-command-contract.mjs', 'scripts/lib/comment-utils.mjs']) {
    await mkdir(dirname(join(repo, scriptFile)), { recursive: true })
    await copyFile(join(root, scriptFile), join(repo, scriptFile))
  }
  await mkdir(join(repo, 'src-tauri/src/commands'), { recursive: true })
  await mkdir(join(repo, 'src/platform'), { recursive: true })
  await writeFile(join(repo, 'src-tauri/src/lib.rs'), files.libRs)
  for (const [modName, content] of Object.entries(files.commandModules)) {
    await writeFile(join(repo, 'src-tauri/src/commands', `${modName}.rs`), content)
  }
  await writeFile(join(repo, 'src/platform/commands.ts'), files.commandsTs)
  await writeFile(join(repo, 'src/platform/desktop.ts'), files.desktopTs)
  const entry = join(repo, 'scripts/generate-command-contract.mjs')
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
    cwd: repo,
    encoding: 'utf8',
  })
  return { repo, run }
}

async function testWrapperKeyValidation(): Promise<void> {
  const contractModuleUrl = pathToFileURL(join(root, 'scripts/generate-command-contract.mjs')).href
  const { extractRustCommandParams } = await import(contractModuleUrl) as {
    extractRustCommandParams: (rustSource: string, fnName: string) => {
      name: string
      expectedKeys: string[]
      requiredKeys: string[]
      channelKeys: string[]
      isRawRequest: boolean
    } | null
  }

  // Injected Tauri parameters (State, Window, WebviewWindow, AppHandle, Channel)
  // must be excluded from expectedKeys.
  const injectedSig = extractRustCommandParams(
    `
    #[tauri::command]
    pub async fn sample_cmd(
      request: SampleReq,
      force_refresh: Option<bool>,
      on_event: Channel<SampleEvent>,
      window: WebviewWindow,
      raw_win: Window,
      app: tauri::AppHandle,
      state: State<'_, AppState>,
    ) -> AppResult<()> { Ok(()) }
    `,
    'sample_cmd',
  )
  assert.ok(injectedSig)
  assert.deepEqual(injectedSig.expectedKeys, ['request', 'forceRefresh'])
  assert.deepEqual(injectedSig.requiredKeys, ['request'])
  assert.deepEqual(injectedSig.channelKeys, ['onEvent'])

  const temp = await mkdtemp(join(tmpdir(), 'wae-contract-drift-'))
  try {
    // 1. Old-red / new-green: zero-arg command `app_reload_confirmed` receiving `{ request: { force } }`.
    const reloadFixture = await createContractFixture(temp, 'reload', {
      libRs: 'fn build() { tauri::generate_handler![commands::app::app_reload_confirmed]; }',
      commandModules: {
        app: `
          #[tauri::command]
          pub fn app_reload_confirmed(window: WebviewWindow) -> AppResult<()> { Ok(()) }
        `,
      },
      commandsTs: `
        export const DESKTOP_COMMANDS = {
          app: { reloadConfirm: 'app_reload_confirmed' },
        } as const
      `,
      desktopTs: `
        const app = {
          confirmReload: (force = false) => appVoid(
            DESKTOP_COMMANDS.app.reloadConfirm,
            { request: { force } },
          ),
        }
      `,
    })
    const oldRedReload = reloadFixture.run('--write')
    assert.notEqual(oldRedReload.status, 0, 'zero-arg command with payload must fail')
    assert.match(oldRedReload.stderr, /app_reload_confirmed.*no payload parameters/i)

    await writeFile(
      join(reloadFixture.repo, 'src/platform/desktop.ts'),
      'const app = { confirmReload: () => appVoid(DESKTOP_COMMANDS.app.reloadConfirm) }\n',
    )
    const newGreenReload = reloadFixture.run('--write')
    assert.equal(newGreenReload.status, 0, `fixed zero-arg command must pass: ${newGreenReload.stderr}`)

    // 2. Old-red / new-green: mismatched wrapper key on `providers_custom_test`.
    const wrapperFixture = await createContractFixture(temp, 'wrapper', {
      libRs: `
        fn build() {
          tauri::generate_handler![
            commands::providers::providers_custom_test,
            commands::providers::providers_list,
            commands::agents::agents_chat,
          ];
        }
      `,
      commandModules: {
        providers: `
          #[tauri::command]
          pub async fn providers_custom_test(
            input: CustomProviderTestInput,
            state: State<'_, AppState>,
          ) -> AppResult<()> { Ok(()) }

          #[tauri::command]
          pub async fn providers_list(
            force_refresh: Option<bool>,
            state: State<'_, AppState>,
          ) -> AppResult<()> { Ok(()) }
        `,
        agents: `
          #[tauri::command]
          pub async fn agents_chat(
            request: AgentChatRequest,
            on_event: Channel<AgentCollaborationEvent>,
            window: WebviewWindow,
            state: State<'_, AppState>,
          ) -> AppResult<()> { Ok(()) }
        `,
      },
      commandsTs: `
        export const DESKTOP_COMMANDS = {
          providers: {
            customTestConnection: 'providers_custom_test',
            list: 'providers_list',
          },
          agents: {
            chat: 'agents_chat',
          },
        } as const
      `,
      desktopTs: `
        invokeDesktop(DESKTOP_COMMANDS.providers.customTestConnection, { baseUrl, apiKey })
        invokeDesktop(DESKTOP_COMMANDS.providers.list, undefined)
        desktopTransport.invoke(DESKTOP_COMMANDS.agents.chat, { request: {}, onEvent: filteredChannel(() => true, () => {}), state: {} })
      `,
    })
    const oldRedWrapper = wrapperFixture.run('--write')
    assert.notEqual(oldRedWrapper.status, 0, 'mismatched wrapper keys and injected keys must fail')
    assert.match(oldRedWrapper.stderr, /providers_custom_test.*unexpected payload key/i)
    assert.match(oldRedWrapper.stderr, /providers_custom_test.*missing required payload key.*input/i)
    assert.match(oldRedWrapper.stderr, /agents_chat.*unexpected payload key.*state/i)

    await writeFile(
      join(wrapperFixture.repo, 'src/platform/desktop.ts'),
      `
        invokeDesktop(DESKTOP_COMMANDS.providers.customTestConnection, { input: { baseUrl, apiKey } })
        invokeDesktop(DESKTOP_COMMANDS.providers.list, forceRefresh === undefined ? undefined : { forceRefresh })
        desktopTransport.invoke(DESKTOP_COMMANDS.agents.chat, { request: {}, onEvent: filteredChannel(() => true, () => {}) })
      `,
    )
    const newGreenWrapper = wrapperFixture.run('--write')
    assert.equal(newGreenWrapper.status, 0, `fixed wrapper keys must pass: ${newGreenWrapper.stderr}`)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function testSourceAndGeneratedDtoContracts(): Promise<void> {
  const commandsTs = await readFile(join(root, 'src/platform/commands.ts'), 'utf8')
  assert.match(commandsTs, /import\s+type\s*\{[^}]*\bRegisteredDesktopCommand\b[^}]*\}\s*from\s*'\.\/generated-command-names'/)
  assert.match(commandsTs, /\bsatisfies\s+Record<string,\s*Record<string,\s*RegisteredDesktopCommand>>/)

  const desktopApiTs = await readFile(join(root, 'src/types/desktop-api.ts'), 'utf8')
  assert.equal(/\bnewPath\??:/.test(desktopApiTs), false, 'phantom newPath must not exist in desktop-api.ts')
  assert.equal(/AgentTaskResult(?:\[\])?\s*\|\s*\{\s*error:\s*string\s*\}/.test(desktopApiTs), false, 'phantom error union must not exist in desktop-api.ts')

  const generateRustTypes = await readFile(join(root, 'scripts/generate-rust-types.mjs'), 'utf8')
  const requiredProviderDtos = [
    'ProviderBaseUrlInput',
    'ProviderBaseUrlResult',
    'AuthInput',
    'CustomProviderTestInput',
    'CustomProviderTestResult',
  ]
  for (const dto of requiredProviderDtos) {
    assert.equal(
      existsSync(join(root, 'src/types/generated', `${dto}.ts`)),
      true,
      `generated DTO file ${dto}.ts must exist`,
    )
    assert.equal(
      generateRustTypes.includes(`'${dto}'`),
      true,
      `EXPECTED_DTOS must include ${dto}`,
    )
  }
}

async function testRuntimeIpcPayloads(): Promise<void> {
  const invocations: Array<{ command: string; args: InvokeBody | undefined }> = []
  class MockChannel<T> implements DesktopChannel<T> {
    readonly id = 1
    onmessage: ((message: T) => void) | null = null
    toJSON() { return 'mock-channel:1' }
  }
  configureTauriBindings({
    channel: MockChannel,
    listen: async () => () => undefined,
    invoke: async <T>(command: string, args?: InvokeBody): Promise<T> => {
      invocations.push({ command, args })
      if (command === 'providers_custom_test') {
        return { success: true, models: [{ id: 'claude-3-7-sonnet', name: 'Claude 3.7 Sonnet' }] } as T
      }
      if (command === 'app_reload_confirmed') {
        return { success: true } as T
      }
      throw new Error(`Unexpected command in contract test: ${command}`)
    },
  })

  // Backward-compatible 2-argument caller omits protocol.
  const twoArgResult = await desktopApi.providers.custom.testConnection('https://api.example.com/v1', 'test-key')
  assert.equal(twoArgResult.success, true)
  assert.deepEqual(invocations.at(-1), {
    command: 'providers_custom_test',
    args: { input: { baseUrl: 'https://api.example.com/v1', apiKey: 'test-key' } },
  })
  assert.equal('protocol' in ((invocations.at(-1)?.args as { input: Record<string, unknown> }).input), false)

  // 3-argument caller forwards protocol to providers_custom_test.
  const threeArgResult = await desktopApi.providers.custom.testConnection(
    'https://api.anthropic.com',
    'example-key',
    'anthropic',
  )
  assert.equal(threeArgResult.success, true)
  assert.deepEqual(invocations.at(-1), {
    command: 'providers_custom_test',
    args: { input: { baseUrl: 'https://api.anthropic.com', apiKey: 'example-key', protocol: 'anthropic' } },
  })

  // app.confirmReload forwards the force flag to app_reload_confirmed.
  await desktopApi.app.confirmReload(true)
  assert.deepEqual(invocations.at(-1), {
    command: 'app_reload_confirmed',
    args: { force: true },
  })
  await desktopApi.app.confirmReload(false)
  assert.deepEqual(invocations.at(-1), {
    command: 'app_reload_confirmed',
    args: { force: false },
  })
}

async function main(): Promise<void> {
  await testWrapperKeyValidation()
  await testSourceAndGeneratedDtoContracts()
  await testRuntimeIpcPayloads()
  console.log('Command contract drift tests passed')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
