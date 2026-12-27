import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { desktopApi } from '../src/platform/desktop'
import { configureTauriBindings } from '../src/platform/transport'
import type { AgentConfig } from '../src/types/agent'
import type {
  CodeRunResult,
  DebugBreakpoint,
  DebugCommand,
  DebugStartResult,
} from '../src/types/code'
import type {
  AgentsApi,
  DesktopChannel,
  FileMutationResult,
  InvokeBody,
  ProvidersApi,
  RecoveryNotice,
} from '../src/types/desktop-api'
import type { WireDocumentEvent } from '../src/types/document'
import type {
  FileEntry,
  FileStatInfo,
  FileVersion,
  RecentFile,
} from '../src/types/file'
import type {
  AgentConfig as GeneratedAgentConfig,
  AuthInput,
  CodeRunResult as GeneratedCodeRunResult,
  CustomProviderConfig as GeneratedCustomProviderConfig,
  CustomProviderTestInput,
  CustomProviderTestResult,
  DebugBreakpoint as GeneratedDebugBreakpoint,
  DebugCommand as GeneratedDebugCommand,
  DebugStartResult as GeneratedDebugStartResult,
  FileEntry as GeneratedFileEntry,
  FileOperationResult,
  FileStatInfo as GeneratedFileStatInfo,
  FileVersion as GeneratedFileVersion,
  ProviderBaseUrlInput,
  ProviderBaseUrlResult,
  ProviderDefinition as GeneratedProviderDefinition,
  ProviderModel as GeneratedProviderModel,
  ProviderProtocol as GeneratedProviderProtocol,
  RecentFile as GeneratedRecentFile,
} from '../src/types/generated'
import type {
  CustomProviderConfig,
  ProviderDefinition,
  ProviderModel,
  ProviderProtocol,
} from '../src/types/provider'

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

type _RecoveryNoticeAcceptsSkippedInvalidUrl = Assert<
  'skipped-invalid-url' extends RecoveryNotice['action'] ? true : false
>
type _AgentConfigMatchesWireNullability = Assert<
  (null extends AgentConfig['description'] ? true : false)
  & (null extends AgentConfig['reasoning'] ? true : false)
  & Equal<
    Omit<AgentConfig, 'description' | 'reasoning'>,
    Omit<GeneratedAgentConfig, 'description' | 'reasoning'>
  >
>
type _WireDocumentEventRequiresRunId = Assert<
  Equal<WireDocumentEvent['runId'], string>
  & (undefined extends WireDocumentEvent['runId'] ? false : true)
>
type _SendDocumentEventUsesWireDocumentEvent = Assert<
  Equal<Parameters<AgentsApi['sendDocumentEvent']>, [event: WireDocumentEvent]>
>
type _FileTypesAlignedWithGenerated = Assert<
  Equal<FileStatInfo, GeneratedFileStatInfo>
  & Equal<FileVersion, GeneratedFileVersion>
  & Equal<FileEntry, Omit<GeneratedFileEntry, 'grantId'>>
  & Equal<RecentFile, Omit<GeneratedRecentFile, 'grantId'>>
>
type _ProviderTypesAlignedWithGenerated = Assert<
  Equal<ProviderProtocol, GeneratedProviderProtocol>
  & Equal<Omit<ProviderModel, 'reasoningOptions'>, GeneratedProviderModel>
  & Equal<
    Omit<ProviderDefinition, 'sortName' | 'models' | 'isApiOverridden' | 'isCustom' | 'isLocal'>,
    Omit<GeneratedProviderDefinition, 'models' | 'isApiOverridden' | 'isCustom' | 'isLocal'>
  >
  & Equal<
    Omit<CustomProviderConfig, 'baseURL' | 'models'>,
    Omit<GeneratedCustomProviderConfig, 'baseUrl' | 'models'>
  >
>
type _CodeTypesAlignedWithGenerated = Assert<
  Equal<DebugBreakpoint, GeneratedDebugBreakpoint>
  & Equal<DebugCommand, GeneratedDebugCommand>
  & (CodeRunResult extends GeneratedCodeRunResult ? true : false)
  & Equal<keyof CodeRunResult, keyof GeneratedCodeRunResult>
  & (DebugStartResult extends GeneratedDebugStartResult ? true : false)
  & Equal<keyof DebugStartResult, keyof GeneratedDebugStartResult>
>

const _compileGuards: [
  _FileMutationMatchesGenerated,
  _FileMutationHasNoPhantomNewPath,
  _AgentsChatHasNoPhantomError,
  _AgentsRunTaskHasNoPhantomError,
  _TestConnectionAcceptsOptionalProtocol,
  _TestConnectionReturnsGeneratedDto,
  _GeneratedProviderDtosShape,
  _RecoveryNoticeAcceptsSkippedInvalidUrl,
  _AgentConfigMatchesWireNullability,
  _WireDocumentEventRequiresRunId,
  _SendDocumentEventUsesWireDocumentEvent,
  _FileTypesAlignedWithGenerated,
  _ProviderTypesAlignedWithGenerated,
  _CodeTypesAlignedWithGenerated,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true]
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

    // 3. Old-red / new-green: arrow-function generic `invokeDesktop<() => void>(...)` must not be skipped.
    const arrowGenericFixture = await createContractFixture(temp, 'arrow-generic', {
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
          confirmReload: () => invokeDesktop<() => void>(
            DESKTOP_COMMANDS.app.reloadConfirm,
            { bogus: 1 },
          ),
        }
      `,
    })
    const oldRedArrow = arrowGenericFixture.run('--write')
    assert.notEqual(oldRedArrow.status, 0, 'arrow-function generic invoke with bogus payload must fail')
    assert.match(oldRedArrow.stderr, /app_reload_confirmed.*no payload parameters/i)

    await writeFile(
      join(arrowGenericFixture.repo, 'src/platform/desktop.ts'),
      'const app = { confirmReload: () => invokeDesktop<() => void>(DESKTOP_COMMANDS.app.reloadConfirm) }\n',
    )
    const newGreenArrow = arrowGenericFixture.run('--write')
    assert.equal(newGreenArrow.status, 0, `valid arrow-function generic invoke must pass: ${newGreenArrow.stderr}`)

    // 4. Old-red / new-green: #[tauri::command(rename_all = "snake_case")] honors declared key casing.
    const snakeCaseSig = extractRustCommandParams(
      `
      #[tauri::command(rename_all = "snake_case")]
      pub async fn providers_list_snake(
        force_refresh: Option<bool>,
        state: State<'_, AppState>,
      ) -> AppResult<()> { Ok(()) }
      `,
      'providers_list_snake',
    )
    assert.ok(snakeCaseSig)
    assert.deepEqual(snakeCaseSig.expectedKeys, ['force_refresh'])
    assert.deepEqual(snakeCaseSig.requiredKeys, [])

    const renameAllFixture = await createContractFixture(temp, 'rename-all', {
      libRs: 'fn build() { tauri::generate_handler![commands::providers::providers_list_snake]; }',
      commandModules: {
        providers: `
          #[tauri::command(rename_all = "snake_case")]
          pub async fn providers_list_snake(
            force_refresh: Option<bool>,
            state: State<'_, AppState>,
          ) -> AppResult<()> { Ok(()) }
        `,
      },
      commandsTs: `
        export const DESKTOP_COMMANDS = {
          providers: { listSnake: 'providers_list_snake' },
        } as const
      `,
      desktopTs: `
        invokeDesktop(DESKTOP_COMMANDS.providers.listSnake, { forceRefresh: true })
      `,
    })
    const oldRedRename = renameAllFixture.run('--write')
    assert.notEqual(oldRedRename.status, 0, 'camelCase key for snake_case rename_all command must fail')
    assert.match(oldRedRename.stderr, /providers_list_snake.*unexpected payload key.*forceRefresh/i)

    await writeFile(
      join(renameAllFixture.repo, 'src/platform/desktop.ts'),
      'invokeDesktop(DESKTOP_COMMANDS.providers.listSnake, { force_refresh: true })\n',
    )
    const newGreenRename = renameAllFixture.run('--write')
    assert.equal(newGreenRename.status, 0, `snake_case key for rename_all="snake_case" must pass: ${newGreenRename.stderr}`)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

async function testRustTypesContractHardening(): Promise<void> {
  const rustTypesModuleUrl = pathToFileURL(join(root, 'scripts/generate-rust-types.mjs')).href
  const rustTypesMod = await import(rustTypesModuleUrl) as {
    EXPECTED_DTOS?: Set<string>
    parseRegistryCodes?: (source?: string) => string[]
    validateProducedDtos?: (produced: Iterable<string>, expected?: Set<string>) => void
  }
  const { parseRegistryCodes, validateProducedDtos, EXPECTED_DTOS } = rustTypesMod
  assert.equal(typeof parseRegistryCodes, 'function', 'generate-rust-types.mjs must export parseRegistryCodes')
  assert.equal(typeof validateProducedDtos, 'function', 'generate-rust-types.mjs must export validateProducedDtos')
  assert.ok(EXPECTED_DTOS instanceof Set, 'generate-rust-types.mjs must export EXPECTED_DTOS')

  // Commented-out pub const lines and commented-out ALL members must be ignored.
  const codes = parseRegistryCodes!(`
    pub mod codes {
      // pub const COMMENTED_OUT: &str = "commented-out";
      /* pub const BLOCK_COMMENTED: &str = "block-commented"; */
      pub const ACTIVE_CODE: &str = "active-code";
      pub const SECOND_CODE: &str = "second-code";

      pub const ALL: &[&str] = &[
        // COMMENTED_OUT,
        /* BLOCK_COMMENTED, */
        SECOND_CODE,
        ACTIVE_CODE,
      ];
    }
  `)
  assert.deepEqual(codes, ['active-code', 'second-code'])

  // Referencing a commented-out pub const in ALL must throw rather than silently matching.
  assert.throws(
    () => parseRegistryCodes!(`
      pub mod codes {
        // pub const GHOST_CODE: &str = "ghost-code";
        pub const ALL: &[&str] = &[GHOST_CODE];
      }
    `),
    /GHOST_CODE/,
  )

  // Unlisted extra DTOs must throw an error instead of only logging a warning.
  const expected = new Set(['AlphaDto', 'BetaDto'])
  assert.doesNotThrow(() => validateProducedDtos!(['AlphaDto', 'BetaDto'], expected))
  assert.throws(
    () => validateProducedDtos!(['AlphaDto', 'BetaDto', 'UnlistedDto'], expected),
    /unexpected DTO.*UnlistedDto/i,
  )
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
  await testRustTypesContractHardening()
  await testSourceAndGeneratedDtoContracts()
  await testRuntimeIpcPayloads()
  console.log('Command contract drift tests passed')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
