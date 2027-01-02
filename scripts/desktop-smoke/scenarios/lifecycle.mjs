import { createScenarioIsolation } from '../lib/isolation.mjs'

export async function runIsolatedScenario(metadata, options, execute) {
  const resolvedOptions = options ?? {}
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const isolation = createScenarioIsolation(metadata.id, {
    baseTempDir: resolvedOptions.baseTempDir,
    keepTempDir: resolvedOptions.keepTempDir === true,
  })

  const assertions = []
  let session = null
  const setSession = (nextSession) => {
    session = nextSession
  }

  try {
    const backendProof = await execute({
      isolation,
      assertions,
      setSession,
    })

    return {
      id: metadata.id,
      prGroup: metadata.prGroup,
      riskPriority: metadata.riskPriority,
      status: 'passed',
      platform: process.platform,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      isolationDir: isolation.rootDir,
      assertions,
      backendProof,
      pendingRealDeviceChecks: metadata.pendingRealDeviceChecks,
    }
  } finally {
    if (session) {
      await session.close()
    }
    isolation.cleanup()
  }
}
