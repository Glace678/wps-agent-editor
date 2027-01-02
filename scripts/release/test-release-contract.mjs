import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  releaseArtifactSpec,
  supportedReleaseTargets,
} from './release-smoke-lib.mjs'

import { verifyBundleProvenance } from '../lib/web-bundle-provenance.mjs'
import { pathToFileURL } from 'node:url'
import { ensureWebBundleHistory } from './ensure-web-bundle-history.mjs'

const root = resolve(import.meta.dirname, '../..')
const temporaryRoot = await mkdtemp(join(tmpdir(), 'wae-release-contract-'))

function assertRendererHistory(workflow) {
  const jobs = workflow.replace(/\r\n/g, '\n').split(/^  [\w-]+:\s*$/m)
  for (const job of jobs.filter((job) => /npm run build:web/.test(job))) {
    const checkout = job.match(/- uses: actions\/checkout@[^\n]+(?:\n +with:\n(?: {10}[^\n]+\n)+)?/)?.[0]
    assert.match(checkout ?? '', /fetch-depth: 0/, 'renderer provenance needs reachable commit history')
  }
}

function runScript(script, args, environment = {}, expectFailure = false, baseDirectory = 'scripts/release') {
  const result = spawnSync(process.execPath, [join(root, baseDirectory, script), ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...environment },
  })
  if (expectFailure) {
    assert.notEqual(result.status, 0, `${script} unexpectedly succeeded`)
  } else {
    assert.equal(result.status, 0, `${script} failed:\n${result.stdout}\n${result.stderr}`)
  }
  return result
}

function testSignature() {
  const packet = Buffer.alloc(74)
  packet[0] = 0x45
  packet[1] = 0x44
  const signatureBox = [
    'untrusted comment: signature from minisign secret key',
    packet.toString('base64'),
    'trusted comment: timestamp:0',
    Buffer.alloc(64).toString('base64'),
  ].join('\n')
  return Buffer.from(`${signatureBox}\n`, 'utf8').toString('base64')
}

async function createReleaseFixture(name) {
  const directory = join(temporaryRoot, name)
  await mkdir(directory, { recursive: true })
  const version = '2.0.0'
  const tag = `v${version}`
  for (const target of supportedReleaseTargets) {
    const separator = target.indexOf('-')
    const platform = target.slice(0, separator)
    const arch = target.slice(separator + 1)
    const spec = releaseArtifactSpec(tag, platform, arch, directory)
    await writeFile(spec.primaryPath, `primary ${target}\n`)
    await writeFile(spec.updaterPath, `updater ${target}\n`)
    await writeFile(spec.signaturePath, testSignature())
    await writeFile(spec.invalidInstallPath, `invalid ${target}\n`)
    await writeFile(spec.invalidInstallSignaturePath, testSignature())
    await writeFile(join(directory, `release-part-${platform}-${arch}.json`), `${JSON.stringify({
      version,
      platform,
      arch,
      updaterKey: spec.platformKey,
      primary: spec.primaryName,
      updater: spec.updaterName,
      signature: spec.signatureName,
      invalidInstall: spec.invalidInstallName,
      invalidInstallSignature: spec.invalidInstallSignatureName,
    })}\n`)
  }
  await writeFile(join(directory, 'sbom-npm.cdx.json'), '{"bomFormat":"CycloneDX"}\n')
  await writeFile(join(directory, 'sbom-rust.cdx.json'), '{"bomFormat":"CycloneDX"}\n')
  await writeFile(join(directory, `Office-Agentic-${tag}-source.zip`), Buffer.from('504b0304', 'hex'))
  return directory
}

async function createUnsignedFixture(name, tag) {
  const directory = join(temporaryRoot, name)
  await mkdir(directory, { recursive: true })
  for (const target of supportedReleaseTargets) {
    const separator = target.indexOf('-')
    const platform = target.slice(0, separator)
    const arch = target.slice(separator + 1)
    const spec = releaseArtifactSpec(tag, platform, arch, directory)
    await writeFile(spec.primaryPath, `unsigned primary ${target}\n`)
  }
  await writeFile(join(directory, 'sbom-npm.cdx.json'), '{"bomFormat":"CycloneDX"}\n')
  await writeFile(join(directory, 'sbom-rust.cdx.json'), '{"bomFormat":"CycloneDX"}\n')
  await writeFile(join(directory, `Office-Agentic-${tag}-source.zip`), Buffer.from('504b0304', 'hex'))
  return directory
}

try {
  const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  runScript('../check-version.mjs', [], {
    GITHUB_REF_NAME: 'main',
    GITHUB_REF_TYPE: 'branch',
  })
  runScript('../check-version.mjs', [], {
    GITHUB_REF_NAME: `v${packageJson.version}`,
    GITHUB_REF_TYPE: 'tag',
  })

  const unsigned = await createUnsignedFixture('unsigned', `v${packageJson.version}`)
  runScript('finalize-unsigned-prerelease.mjs', [unsigned], {
    GITHUB_REF_NAME: `v${packageJson.version}`,
  })
  assert.match(await readFile(join(unsigned, 'SHA256SUMS'), 'utf8'), /linux-aarch64\.AppImage/)
  await assert.rejects(readFile(join(unsigned, 'latest.json')), /ENOENT/)

  const valid = await createReleaseFixture('valid')
  const validFixtures = join(temporaryRoot, 'valid-fixtures')
  runScript('finalize-release.mjs', [valid, '--fixtures-dir', validFixtures], {
    GITHUB_REPOSITORY: 'owner/repository',
    GITHUB_REF_NAME: 'v2.0.0',
  })
  const latest = JSON.parse(await readFile(join(valid, 'latest.json'), 'utf8'))
  assert.equal(Object.keys(latest.platforms).length, 6)
  assert.match(await readFile(join(valid, 'SHA256SUMS'), 'utf8'), /sbom-rust\.cdx\.json/)

  // Release fixtures were separated out and neither shipped publicly nor were
  // covered by the public checksums.
  await assert.rejects(readFile(join(valid, 'latest-tampered.json'), 'utf8'), /ENOENT/)
  await assert.rejects(readFile(join(valid, 'latest-invalid-install.json'), 'utf8'), /ENOENT/)
  const fixtureNames = await readdir(validFixtures)
  assert.equal(fixtureNames.length, 14)
  assert.ok(fixtureNames.includes('latest-tampered.json'))
  assert.ok(fixtureNames.includes('latest-invalid-install.json'))
  const publicChecksums = await readFile(join(valid, 'SHA256SUMS'), 'utf8')
  assert.match(publicChecksums, /latest\.json/)
  assert.doesNotMatch(publicChecksums, /tampered|invalid-install/)
  // Exact 19-file public set.
  const publicNames = await readdir(valid)
  assert.equal(publicNames.length, 19)

  const mismatched = await createReleaseFixture('mismatched')
  const mismatchedManifest = join(mismatched, 'release-part-windows-x86_64.json')
  const manifest = JSON.parse(await readFile(mismatchedManifest, 'utf8'))
  manifest.updater = 'windows-aarch64-setup.exe'
  await writeFile(mismatchedManifest, `${JSON.stringify(manifest)}\n`)
  const mismatchResult = runScript('finalize-release.mjs', [
    mismatched,
    '--fixtures-dir', join(temporaryRoot, 'mismatched-fixtures'),
  ], {
    GITHUB_REPOSITORY: 'owner/repository',
    GITHUB_REF_NAME: 'v2.0.0',
  }, true)
  assert.match(mismatchResult.stderr, /field updater must be/)

  // finalize fails when fixtures are not directed elsewhere.
  const noFixtures = await createReleaseFixture('no-fixtures')
  const noFixtureResult = runScript('finalize-release.mjs', [noFixtures], {
    GITHUB_REPOSITORY: 'owner/repository',
    GITHUB_REF_NAME: 'v2.0.0',
  }, true)
  assert.match(noFixtureResult.stderr, /--fixtures-dir/)

  const debugFixture = join(temporaryRoot, 'debug-symbols')
  await mkdir(join(debugFixture, 'app.dSYM', 'Contents', 'Resources', 'DWARF'), { recursive: true })
  await writeFile(join(debugFixture, 'windows-x86_64-setup.exe'), 'package')
  await writeFile(join(debugFixture, 'app.dSYM', 'Contents', 'Resources', 'DWARF', 'app'), 'debug')
  const debugResult = runScript('check-artifacts.mjs', [debugFixture], {}, true)
  assert.match(debugResult.stderr, /Forbidden packaged content/)

  const oversized = join(temporaryRoot, 'oversized')
  await mkdir(oversized)
  const oversizedPath = join(oversized, 'windows-x86_64-setup.exe')
  const oversizedFile = await open(oversizedPath, 'w')
  await oversizedFile.truncate(100 * 1024 * 1024 + 1)
  await oversizedFile.close()
  const sizeResult = runScript('check-artifacts.mjs', [oversized], {
    MAX_PRIMARY_ARTIFACT_BYTES: String(1024 * 1024 * 1024),
  }, true)
  assert.match(sizeResult.stderr, /limit is 100\.00 MiB/)

  // Updater public-key consistency guard.
  const tauriConfig = JSON.parse(await readFile(join(root, 'src-tauri/tauri.conf.json'), 'utf8'))
  runScript('check-updater-key-consistency.mjs', [], {
    TAURI_UPDATER_PUBLIC_KEY: tauriConfig.plugins.updater.pubkey,
  })
  const missingSecret = runScript('check-updater-key-consistency.mjs', [], {}, true)
  assert.match(missingSecret.stderr, /TAURI_UPDATER_PUBLIC_KEY is required/)
  // A structurally valid but different Minisign key must be flagged as drift.
  const keyLines = Buffer.from(tauriConfig.plugins.updater.pubkey, 'base64').toString('utf8').split('\n')
  keyLines[1] = keyLines[1].slice(0, -1) + (keyLines[1].endsWith('A') ? 'B' : 'A')
  const otherKey = Buffer.from(keyLines.join('\n'), 'utf8').toString('base64')
  const drift = runScript('check-updater-key-consistency.mjs', [], {
    TAURI_UPDATER_PUBLIC_KEY: otherKey,
  }, true)
  assert.match(drift.stderr, /Updater public key drift/)

  // Windows installer hook one-to-one ProgID coverage.
  runScript('verify-bundle-associations.mjs', [
    '--platform', 'windows',
    '--hooks', join(root, 'src-tauri/windows/installer-hooks.nsh'),
  ])
  const badHooks = join(temporaryRoot, 'bad-installer-hooks.nsh')
  const hooksSource = await readFile(join(root, 'src-tauri/windows/installer-hooks.nsh'), 'utf8')
  await writeFile(badHooks, hooksSource.replace('Office Agentic Source', 'Office Agentic Bogus'))
  const badHooksResult = runScript('verify-bundle-associations.mjs', [
    '--platform', 'windows',
    '--hooks', badHooks,
  ], {}, true)
  assert.match(badHooksResult.stderr, /one-to-one/)

  // Audit gate runs with the expiring-exception machinery.
  runScript('check-npm-audit.mjs', ['--mode', 'full'], {}, false, 'scripts')
  runScript('check-npm-audit.mjs', ['--mode', 'production'], {}, false, 'scripts')

  assert.deepEqual(tauriConfig.bundle.icon, [
    'icons/32x32.png',
    'icons/64x64.png',
    'icons/128x128.png',
    'icons/128x128@2x.png',
    'icons/icon.png',
    'icons/icon.icns',
    'icons/icon.ico',
  ])
  const linuxDesktopRelativePath = tauriConfig.bundle.linux?.deb?.desktopTemplate
  assert.equal(linuxDesktopRelativePath, 'linux/office-agentic.desktop')
  const linuxDesktop = await readFile(join(root, 'src-tauri', linuxDesktopRelativePath), 'utf8')
  assert.match(linuxDesktop, /^Exec=\{\{exec\}\} %F$/m)
  assert.match(linuxDesktop, /^StartupWMClass=\{\{exec\}\}$/m)
  assert.match(linuxDesktop, /^Icon=\{\{icon\}\}$/m)
  assert.match(linuxDesktop, /^MimeType=\{\{mime_type\}\}$/m)
  assert.equal(tauriConfig.build.beforeBuildCommand, 'npm run build:web')
  const linuxConfig = join(temporaryRoot, 'linux-release.json')
  runScript('tauri-release-config.mjs', [linuxConfig], {
    GITHUB_REPOSITORY: 'owner/repository',
    WAE_BUILD_TARGET: 'x86_64-unknown-linux-gnu',
    WAE_UPDATER_PUBLIC_KEY: tauriConfig.plugins.updater.pubkey,
  })
  const parsedLinuxConfig = JSON.parse(await readFile(linuxConfig, 'utf8'))
  assert.equal(parsedLinuxConfig.bundle.createUpdaterArtifacts, true)
  assert.equal(parsedLinuxConfig.build.beforeBuildCommand, '')

  const unsignedConfigFile = join(temporaryRoot, 'unsigned-config.json')
  runScript('tauri-unsigned-config.mjs', [unsignedConfigFile], {
    WAE_BUILD_TARGET: 'x86_64-unknown-linux-gnu',
  })
  const parsedUnsignedConfig = JSON.parse(await readFile(unsignedConfigFile, 'utf8'))
  assert.equal(parsedUnsignedConfig.bundle.createUpdaterArtifacts, false)
  assert.equal(parsedUnsignedConfig.build.beforeBuildCommand, '')

  const windowsConfig = join(temporaryRoot, 'windows-release.json')
  const missingCertificate = runScript('tauri-release-config.mjs', [windowsConfig], {
    GITHUB_REPOSITORY: 'owner/repository',
    WAE_BUILD_TARGET: 'x86_64-pc-windows-msvc',
    WAE_UPDATER_PUBLIC_KEY: tauriConfig.plugins.updater.pubkey,
    WAE_WINDOWS_CERTIFICATE_THUMBPRINT: '',
  }, true)
  assert.match(missingCertificate.stderr, /CERTIFICATE_THUMBPRINT/)
  runScript('tauri-release-config.mjs', [windowsConfig], {
    GITHUB_REPOSITORY: 'owner/repository',
    WAE_BUILD_TARGET: 'x86_64-pc-windows-msvc',
    WAE_UPDATER_PUBLIC_KEY: tauriConfig.plugins.updater.pubkey,
    WAE_WINDOWS_CERTIFICATE_THUMBPRINT: 'A'.repeat(40),
  })
  assert.equal(JSON.parse(await readFile(windowsConfig, 'utf8')).bundle.windows.certificateThumbprint, 'A'.repeat(40))

  const updaterSmoke = await readFile(join(root, 'scripts/release/updater-smoke.mjs'), 'utf8')
  const updaterHook = await readFile(join(root, 'scripts/release/run-updater-smoke.mjs'), 'utf8')
  const ciWorkflow = await readFile(join(root, '.github/workflows/ci.yml'), 'utf8')
  const signedWorkflow = await readFile(join(root, '.github/workflows/release.yml'), 'utf8')
  const stagingWorkflow = await readFile(join(root, '.github/workflows/staging-smoke.yml'), 'utf8')
  const unsignedWorkflow = await readFile(join(root, '.github/workflows/unsigned-prerelease.yml'), 'utf8')
  const historyContract = [
    '  build:', '      - uses: actions/checkout@pinned', '        with:',
    '          fetch-depth: 0', '      - run: npm run build:web', '',
  ]
  for (const ending of ['\n', '\r\n']) {
    const fixture = historyContract.join(ending)
    assertRendererHistory(fixture)
    assert.throws(() => assertRendererHistory(fixture.replace('fetch-depth: 0', 'fetch-depth: 1')),
      /renderer provenance needs reachable commit history/)
  }
  for (const workflow of [ciWorkflow, signedWorkflow, unsignedWorkflow]) assertRendererHistory(workflow)
  const ciJobBlocks = ciWorkflow.replace(/\r\n/g, '\n').split(/^(?=  [\w-]+:\s*$)/m)
  const ciPlaywrightJobs = ciJobBlocks.filter((job) => (
    /npm run test:e2e(?::prod-smoke)?\b/.test(job)
    || (/npm run test:web-canaries\b/.test(job) && !/npm run test:web-canaries\s+--\s+--skip-e2e/.test(job))
  ))
  assert.ok(ciPlaywrightJobs.length >= 2, 'ci.yml must run both prod-smoke and sharded e2e Playwright jobs')
  for (const job of ciPlaywrightJobs) {
    const installBrowser = job.indexOf('npx playwright install --with-deps chromium')
    const playwrightRunIndices = [
      job.indexOf('npm run test:e2e'),
      job.indexOf('npm run test:web-canaries'),
    ].filter((idx) => idx >= 0)
    assert.ok(
      installBrowser >= 0 && playwrightRunIndices.length > 0 && installBrowser < Math.min(...playwrightRunIndices),
      'browser must be installed before the Playwright steps that use it in each CI job',
    )
  }
  const verifyGateJob = ciJobBlocks.find((job) => /^  verify:\s*$/m.test(job))
  assert.ok(verifyGateJob, 'ci.yml must keep the aggregate verify gate job')
  for (const requiredJob of ['verify-frontend-checks', 'verify-rust', 'verify-web-build-smoke', 'verify-e2e']) {
    assert.match(verifyGateJob, new RegExp(`\\b${requiredJob}\\b`), `verify gate must depend on ${requiredJob}`)
  }
  const verifyFrontendJob = ciJobBlocks.find((job) => /^  verify-frontend-checks:\s*$/m.test(job))
  const verifyRustJob = ciJobBlocks.find((job) => /^  verify-rust:\s*$/m.test(job))
  assert.ok(verifyFrontendJob, 'ci.yml must define verify-frontend-checks')
  assert.ok(verifyRustJob, 'ci.yml must define verify-rust')
  assert.doesNotMatch(
    verifyFrontendJob,
    /npm run check:generated\b/,
    'verify-frontend-checks must not run check:generated without Rust/Tauri system deps',
  )
  assert.match(
    verifyRustJob,
    /npm run check:generated\b/,
    'verify-rust must run npm run check:generated where Rust and Tauri system deps are installed',
  )
  assert.ok(
    verifyRustJob.indexOf('libwebkit2gtk-4.1-dev') >= 0
      && verifyRustJob.indexOf('- run: npm ci') >= 0
      && verifyRustJob.indexOf('npm run check:generated') > verifyRustJob.indexOf('libwebkit2gtk-4.1-dev')
      && verifyRustJob.indexOf('npm run check:generated') > verifyRustJob.indexOf('- run: npm ci'),
    'verify-rust must run check:generated after installing Tauri system deps and npm ci',
  )
  const packageJob = ciJobBlocks.find((job) => /^  package:\s*$/m.test(job))
  assert.ok(packageJob, 'ci.yml must define the package job')
  assert.match(packageJob, /^\s+needs:\s+verify\b/m, 'package job must still depend on verify')

  const unsignedConfig = await readFile(join(root, 'scripts/release/tauri-unsigned-config.mjs'), 'utf8')
  const releaseConfig = await readFile(join(root, 'scripts/release/tauri-release-config.mjs'), 'utf8')
  const healthGuardian = await readFile(join(root, 'src-tauri/src/update_health.rs'), 'utf8')
  assert.match(updaterSmoke, /runHook\(rollbackReportPath, true\)/)
  assert.match(updaterSmoke, /healthRollbackVerified: true/)
  assert.match(updaterHook, /--wae-updater-health-failure/)
  assert.match(updaterHook, /healthRollbackExternalObservationVerified/)
  assert.match(updaterHook, /spctl.*--assess/)
  assert.match(updaterHook, /stapler.*validate/)
  const macosInstallSmoke = await readFile(join(root, 'scripts/release/macos-install-smoke.sh'), 'utf8')
  assert.match(macosInstallSmoke, /for attempt in 1 2 3/)
  assert.match(macosInstallSmoke, /printf 'Y\\n' \| hdiutil attach/)
  assert.match(macosInstallSmoke, /hdiutil attach[^\n]+-noverify/)
  assert.match(macosInstallSmoke, /Unable to mount the DMG after 3 attempts/)
  assert.match(macosInstallSmoke, /expected_macho_arch=.*arm64.*x86_64/)
  assert.match(macosInstallSmoke, /updater_architectures.*expected_macho_arch/)
  assert.match(stagingWorkflow, /startup health rollback/)
  assert.match(healthGuardian, /--wae-update-health-guardian/)
  assert.match(healthGuardian, /startup-health-failed/)
  for (const publicContract of [ciWorkflow, signedWorkflow, stagingWorkflow, unsignedWorkflow]) {
    assert.doesNotMatch(publicContract, /\bi686\b|\barch:\s*x86(?:\s*[,}])/)
  }
  assert.match(signedWorkflow, /!v\*\.\*\.\*-\*/)
  assert.match(signedWorkflow, /git fetch --force --no-tags origin "refs\/tags\/\$\{GITHUB_REF_NAME\}:refs\/tags\/\$\{GITHUB_REF_NAME\}"/)
  assert.match(signedWorkflow, /TAG_COMMIT="\$\(git rev-parse "refs\/tags\/\$GITHUB_REF_NAME\^\{\}"\)"/)
  assert.match(signedWorkflow, /NODE_OPTIONS:\s+--max-old-space-size=4096/)
  assert.match(unsignedWorkflow, /v\*\.\*\.\*-rc\.\*/)
  assert.match(unsignedWorkflow, /Unsigned Preview/)
  assert.match(unsignedWorkflow, /NODE_OPTIONS:\s+--max-old-space-size=4096/)
  assert.match(unsignedWorkflow, /git fetch --force --no-tags origin "refs\/tags\/\$\{GITHUB_REF_NAME\}:refs\/tags\/\$\{GITHUB_REF_NAME\}"/)
  assert.match(unsignedWorkflow, /TAG_COMMIT="\$\(git rev-parse "refs\/tags\/\$GITHUB_REF_NAME\^\{\}"\)"/)
  assert.doesNotMatch(unsignedWorkflow, /TAURI_SIGNING_PRIVATE_KEY|WINDOWS_CERTIFICATE|APPLE_CERTIFICATE|latest\.json/)
  assert.match(unsignedConfig, /createUpdaterArtifacts:\s*false/)
  assert.match(unsignedConfig, /endpoints:\s*\[\]/)

  // --- wps_08 build & release hardening ---
  assert.strictEqual(tauriConfig.bundle.createUpdaterArtifacts, false)
  assert.deepEqual(tauriConfig.bundle.targets, ['nsis', 'dmg', 'appimage'])
  assert.match(signedWorkflow, /check-updater-key-consistency\.mjs/)
  assert.match(signedWorkflow, /security delete-keychain build\.keychain/)
  assert.match(signedWorkflow, /name:\s*release-fixtures/)
  assert.match(signedWorkflow, /fail_on_unmatched_files:\s*true/)
  assert.match(signedWorkflow, /finalize-release\.mjs artifacts --fixtures-dir release-fixtures/)
  assert.match(signedWorkflow, /certificate\.p12/)
  assert.match(stagingWorkflow, /name:\s*stable-channel/)
  assert.match(stagingWorkflow, /--public-only/)
  assert.match(stagingWorkflow, /release-fixtures/)
  assert.match(stagingWorkflow, /refusing to promote again/)
  const nightlyAudit = await readFile(join(root, '.github/workflows/nightly-audit.yml'), 'utf8')
  assert.match(nightlyAudit, /check-npm-audit\.mjs --mode full/)
  assert.match(nightlyAudit, /check-npm-audit\.mjs --mode production/)
  const securityDoc = await readFile(join(root, 'SECURITY.md'), 'utf8')
  assert.match(securityDoc, /Components fetched at install time/)
  assert.match(securityDoc, /downloadBootstrapper/)
  assert.match(releaseConfig, /https:\/\/timestamp\.sectigo\.com/)

  // Use a real PR-shaped graph: the baseline is reachable only via parent 2.
  // An independently rooted commit with the same tree and date must not pass.
  const graph = join(temporaryRoot, 'two parent history')
  await mkdir(graph)
  const git = (args, input) => execFileSync('git', args, {
    cwd: graph, input, encoding: 'utf8', env: {
      ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: '2026-02-03T12:00:00Z', GIT_COMMITTER_DATE: '2026-02-03T12:00:00Z',
    },
  }).trim()
  git(['init', '--quiet'])
  const tree = git(['hash-object', '-w', '-t', 'tree', '--stdin'], '')
  const commit = (label, ...parents) => git(['commit-tree', tree,
    ...parents.flatMap((parent) => ['-p', parent]), '-m', label])
  const rootA = commit('first root')
  const rootB = commit('second root')
  const unrelated = commit('object exists; not a parent')
  const merge = commit('PR merge', rootA, rootB)
  git(['update-ref', 'HEAD', merge])
  await verifyBundleProvenance(graph, rootB, '2026-02-03')
  await verifyBundleProvenance(graph, rootA.slice(0, 12), '2026-02-03')
  await assert.rejects(verifyBundleProvenance(graph, unrelated, '2026-02-03'), /is not an ancestor/)
  await assert.rejects(verifyBundleProvenance(graph, rootB, '2026-02-04'), /does not match the commit date/)

  // Real shallow checkout: the recorded object exists separately, but the
  // merge's parent link is missing. A detached proof must reject before fetch.
  const mirror = join(temporaryRoot, 'full source.git')
  const shallow = join(temporaryRoot, 'shallow PR')
  git(['update-ref', 'refs/heads/bundle-baseline-fixture', rootB])
  git(['clone', '--bare', '--quiet', graph, mirror])
  const mirrorUrl = pathToFileURL(mirror).href
  git(['clone', '--quiet', '--depth=1', '--no-tags', mirrorUrl, shallow])
  const here = (...args) => execFileSync('git', args, { cwd: shallow, encoding: 'utf8' }).trim()
  here('fetch', '--quiet', '--depth=1', '--no-tags', mirrorUrl, 'refs/heads/bundle-baseline-fixture')
  assert.equal(here('rev-parse', '--is-shallow-repository'), 'true')
  assert.equal(here('rev-parse', 'HEAD'), merge)
  assert.equal(here('cat-file', '-t', rootB), 'commit')
  await assert.rejects(verifyBundleProvenance(shallow, rootB, '2026-02-03'), /shallow: true/)
  const baseline = { commitSha: rootB, recordedAt: '2026-02-03' }
  await assert.rejects(ensureWebBundleHistory({ cwd: shallow, expectedHead: rootA, remote: mirrorUrl, baseline }), /other than the expected/)
  const restored = await ensureWebBundleHistory({ cwd: shallow, expectedHead: merge, remote: mirrorUrl, baseline })
  assert.equal(restored.wasShallow, true)
  assert.equal(here('rev-parse', 'HEAD'), merge)
  assert.equal(here('merge-base', rootB, 'HEAD'), rootB)
  await ensureWebBundleHistory({ cwd: graph, expectedHead: merge, remote: 'unreadable-on-purpose', baseline })
  for (const job of ciWorkflow.replace(/\r\n/g, '\n').split(/^  [\w-]+:\s*$/m).filter((job) => /npm run build:web/.test(job))) {
    assert.ok(job.indexOf('node scripts/release/ensure-web-bundle-history.mjs') >= 0)
    assert.ok(job.indexOf('node scripts/release/ensure-web-bundle-history.mjs') < job.indexOf('npm run build:web'))
  }

  assert.doesNotMatch(ciWorkflow, /renderer_node_options/)
  const ciBuildJobs = ciWorkflow
    .replace(/\r\n/g, '\n')
    .split(/^  [\w-]+:\s*$/m)
    .filter((job) => /npm run build:web/.test(job))
  assert.equal(ciBuildJobs.length, 2)
  for (const job of ciBuildJobs) {
    assert.match(job, /NODE_OPTIONS:\s+--max-old-space-size=4096/)
  }

  for (const [name, workflow] of [
    ['release.yml', signedWorkflow],
    ['unsigned-prerelease.yml', unsignedWorkflow],
  ]) {
    const buildJob = workflow.replace(/\r\n/g, '\n').split(/^  [\w-]+:\s*$/m).find((job) => /npm run prepare:sidecar/.test(job))
    assert.ok(buildJob, `${name} must have a build job that prepares the sidecar`)
    const npmCiIndex = buildJob.indexOf('- run: npm ci')
    const enginePatchesIndex = buildJob.indexOf('- run: npm run check:engine-patches')
    const sidecarIndex = buildJob.indexOf('npm run prepare:sidecar')
    assert.ok(
      npmCiIndex >= 0 && enginePatchesIndex > npmCiIndex && enginePatchesIndex < sidecarIndex,
      `${name} build job must run npm run check:engine-patches after npm ci and before prepare:sidecar`,
    )
  }
  assert.match(
    ciWorkflow,
    /^  package:\r?\n    if: github\.event_name == 'pull_request' \|\| \(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\)/m,
    'ci.yml package job must run on pull_request and pushes to main',
  )

  // Strict Cargo, Playwright, and Vite cache contracts across workflows.
  const requiredCargoHashInputs = [
    'src-tauri/Cargo.lock',
    'src-tauri/Cargo.toml',
    'src-tauri/build.rs',
    'src-tauri/tauri.conf.json',
    'src-tauri/capabilities/**',
    'src-tauri/icons/**',
    'src-tauri/windows/**',
    'src-tauri/linux/**',
  ]
  for (const [workflowName, workflowText] of [
    ['ci.yml', ciWorkflow],
    ['release.yml', signedWorkflow],
    ['unsigned-prerelease.yml', unsignedWorkflow],
  ]) {
    assert.doesNotMatch(workflowText, /^\s*out\/renderer/m, `${workflowName} must never cache out/renderer`)
    assert.match(workflowText, /cargo-release-package-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*runner\.arch\s*\}\}-\$\{\{\s*matrix\.target\s*\}\}/,
      `${workflowName} release Cargo cache key must include runner OS, arch, and matrix target`)
    assert.match(workflowText, /rustc_version/, `${workflowName} Cargo cache key must include rustc --version output`)
    assert.match(workflowText, /WAE_BUILD_TARGET/, `${workflowName} Cargo cache key must include WAE_BUILD_TARGET`)
    assert.match(workflowText, /MACOSX_DEPLOYMENT_TARGET/, `${workflowName} Cargo cache key must include MACOSX_DEPLOYMENT_TARGET`)
    assert.match(workflowText, /!src-tauri\/target\/.*office_agentic\*/, `${workflowName} Cargo cache must exclude main crate outputs so relinking is never skipped`)
    for (const input of requiredCargoHashInputs) {
      assert.ok(workflowText.includes(`'${input}'`), `${workflowName} Cargo cache key must hash ${input}`)
    }
  }
  assert.match(ciWorkflow, /cargo-debug-verify-\$\{\{\s*runner\.os\s*\}\}/, 'ci.yml verify must isolate debug-verify Cargo cache')
  assert.match(ciWorkflow, /path:\s*~\/\.cache\/ms-playwright/, 'ci.yml verify must cache Playwright browsers')
  assert.match(ciWorkflow, /npx playwright install-deps chromium/, 'ci.yml verify must install only system deps on Playwright cache hit')
  const ciVerifyJob = ciWorkflow.replace(/\r\n/g, '\n').split(/^  package:\s*$/m)[0]
  assert.ok(
    ciVerifyJob.indexOf('- run: npm ci') >= 0
      && ciVerifyJob.indexOf('node_modules/.vite') > ciVerifyJob.indexOf('- run: npm ci'),
    'ci.yml verify must restore node_modules/.vite cache after npm ci',
  )
  for (const viteInput of ['package-lock.json', 'patches/*.patch', 'vite.config.ts', 'tsconfig.web.json', 'src-tauri/tauri.conf.json']) {
    assert.ok(ciVerifyJob.includes(`'${viteInput}'`), `ci.yml Vite cache key must hash ${viteInput}`)
  }

  console.log('Release contract tests passed')
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
