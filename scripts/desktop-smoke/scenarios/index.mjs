import * as dragDropGrant from './drag-drop-grant.mjs'
import * as ipcCspMenu from './ipc-csp-menu.mjs'
import * as unsavedCloseGuard from './unsaved-close-guard.mjs'
import * as multiWindowPathLocks from './multi-window-path-locks.mjs'
import * as realImeComposition from './real-ime-composition.mjs'

export const DESKTOP_SMOKE_SCENARIOS = Object.freeze([
  Object.freeze({
    ...ipcCspMenu.SCENARIO_METADATA,
    driver: 'webdriver',
    run: ipcCspMenu.runScenario,
  }),
  Object.freeze({
    ...unsavedCloseGuard.SCENARIO_METADATA,
    driver: 'webdriver',
    run: unsavedCloseGuard.runScenario,
  }),
  Object.freeze({
    ...multiWindowPathLocks.SCENARIO_METADATA,
    driver: 'webdriver',
    run: multiWindowPathLocks.runScenario,
  }),
  Object.freeze({
    ...realImeComposition.SCENARIO_METADATA,
    driver: 'webdriver',
    run: realImeComposition.runScenario,
  }),
])

export const DRAG_DROP_SCENARIO = Object.freeze({
  ...dragDropGrant.SCENARIO_METADATA,
  driver: 'runtime-smoke',
  run: dragDropGrant.runScenario,
})

export const ALL_EXTERNAL_SCENARIOS = Object.freeze([
  ...DESKTOP_SMOKE_SCENARIOS,
  DRAG_DROP_SCENARIO,
])

export function getScenarioById(scenarioId) {
  return DESKTOP_SMOKE_SCENARIOS.find((scenario) => scenario.id === scenarioId) ?? null
}

export function getScenariosByPrGroup(prGroup) {
  return DESKTOP_SMOKE_SCENARIOS.filter((scenario) => scenario.prGroup === prGroup)
}

export function collectPendingRealDeviceChecks(scenarios = DESKTOP_SMOKE_SCENARIOS) {
  const checks = []
  for (const scenario of scenarios) {
    for (const check of scenario.pendingRealDeviceChecks) {
      checks.push({
        scenarioId: scenario.id,
        prGroup: scenario.prGroup,
        ...check,
      })
    }
  }
  return checks
}
