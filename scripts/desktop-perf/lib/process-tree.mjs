import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const BYTES_PER_MIB = 1024 * 1024
const KIB_PER_MIB = 1024

export function parseLinuxProcStatus(statusText, pid) {
  let name = ''
  let ppid = 0
  let vmRssKiB = 0
  let vmHwmKiB = 0

  const lines = String(statusText).split(/\r?\n/)
  for (const line of lines) {
    if (line.startsWith('Name:')) {
      name = line.slice(5).trim()
    } else if (line.startsWith('PPid:')) {
      const parsed = Number.parseInt(line.slice(5).trim(), 10)
      if (Number.isInteger(parsed)) {
        ppid = parsed
      }
    } else if (line.startsWith('VmRSS:')) {
      const match = /VmRSS:\s+(\d+)\s+kB/.exec(line)
      if (match) {
        vmRssKiB = Number.parseInt(match[1], 10)
      }
    } else if (line.startsWith('VmHWM:')) {
      const match = /VmHWM:\s+(\d+)\s+kB/.exec(line)
      if (match) {
        vmHwmKiB = Number.parseInt(match[1], 10)
      }
    }
  }

  const vmRssMiB = vmRssKiB / KIB_PER_MIB
  const vmHwmMiB = vmHwmKiB > 0 ? vmHwmKiB / KIB_PER_MIB : vmRssMiB

  return {
    pid,
    ppid,
    name,
    vmRssMiB,
    vmHwmMiB,
  }
}

export function parseWindowsProcessList(jsonText) {
  const trimmed = String(jsonText).trim()
  if (trimmed.length === 0) {
    return new Map()
  }
  const parsed = JSON.parse(trimmed)
  const items = Array.isArray(parsed) ? parsed : [parsed]
  const map = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue
    }
    const pid = Number(item.ProcessId)
    const ppid = Number(item.ParentProcessId)
    if (!Number.isInteger(pid) || pid <= 0) {
      continue
    }
    const workingSetBytes = Number(item.WorkingSetSize ?? 0)
    const peakWorkingSetBytes = Number(item.PeakWorkingSetSize ?? workingSetBytes)
    const vmRssMiB = Number.isFinite(workingSetBytes) ? workingSetBytes / BYTES_PER_MIB : 0
    const vmHwmMiB = Number.isFinite(peakWorkingSetBytes) ? peakWorkingSetBytes / BYTES_PER_MIB : vmRssMiB
    map.set(pid, {
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      name: String(item.Name ?? ''),
      vmRssMiB,
      vmHwmMiB,
    })
  }
  return map
}

export function parseMacosPsOutput(psText) {
  const map = new Map()
  const lines = String(psText).split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    const match = /^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    if (!match) {
      continue
    }
    const pid = Number.parseInt(match[1], 10)
    const ppid = Number.parseInt(match[2], 10)
    const rssKiB = Number.parseInt(match[3], 10)
    const comm = match[4].trim()
    const vmRssMiB = rssKiB / KIB_PER_MIB
    map.set(pid, {
      pid,
      ppid,
      name: path.basename(comm),
      vmRssMiB,
      vmHwmMiB: vmRssMiB,
    })
  }
  return map
}

export function buildProcessTree(rootPid, processMap) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    throw new Error(`rootPid must be a positive integer (received ${String(rootPid)})`)
  }
  const childrenByParent = new Map()
  for (const proc of processMap.values()) {
    const siblings = childrenByParent.get(proc.ppid) ?? []
    siblings.push(proc.pid)
    childrenByParent.set(proc.ppid, siblings)
  }

  const visited = new Set()
  const queue = [rootPid]
  const processes = []
  let totalVmRssMiB = 0
  let totalVmHwmMiB = 0

  while (queue.length > 0) {
    const currentPid = queue.shift()
    if (visited.has(currentPid)) {
      continue
    }
    visited.add(currentPid)
    const info = processMap.get(currentPid)
    if (info) {
      processes.push(info)
      totalVmRssMiB += info.vmRssMiB
      totalVmHwmMiB += info.vmHwmMiB
    }
    const children = childrenByParent.get(currentPid) ?? []
    for (const childPid of children) {
      if (!visited.has(childPid)) {
        queue.push(childPid)
      }
    }
  }

  processes.sort((left, right) => left.pid - right.pid)
  return {
    rootPid,
    processCount: processes.length,
    totalVmRssMiB,
    totalVmHwmMiB,
    processes,
  }
}

export function sampleLinuxProcessMap(procRoot = '/proc') {
  const entries = readdirSync(procRoot, { withFileTypes: true })
  const processMap = new Map()
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) {
      continue
    }
    const pid = Number.parseInt(entry.name, 10)
    const statusPath = path.join(procRoot, entry.name, 'status')
    let statusText
    try {
      statusText = readFileSync(statusPath, 'utf8')
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ESRCH' || error.code === 'EACCES')) {
        continue
      }
      throw error
    }
    processMap.set(pid, parseLinuxProcStatus(statusText, pid))
  }
  return processMap
}

export function sampleWindowsProcessMap() {
  const command = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PeakWorkingSetSize | ConvertTo-Json -Compress'
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  return parseWindowsProcessList(output)
}

export function sampleMacosProcessMap() {
  const output = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,comm='], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  return parseMacosPsOutput(output)
}

export function sampleProcessTree(rootPid, platform = process.platform, appProcessName = null) {
  let processMap
  if (platform === 'linux') {
    processMap = sampleLinuxProcessMap()
  } else if (platform === 'win32') {
    processMap = sampleWindowsProcessMap()
  } else if (platform === 'darwin') {
    processMap = sampleMacosProcessMap()
  } else {
    throw new Error(`Unsupported platform for process-tree memory sampling: ${platform}`)
  }
  const effectiveRoot = appProcessName
    ? findApplicationSubtreeRoot(rootPid, processMap, appProcessName)
    : rootPid
  return buildProcessTree(effectiveRoot, processMap)
}

export function findApplicationSubtreeRoot(rootPid, processMap, appProcessName = 'office-agentic') {
  const fullTree = buildProcessTree(rootPid, processMap)
  if (typeof appProcessName !== 'string' || appProcessName.trim().length === 0) {
    return rootPid
  }
  const target = appProcessName.trim().toLowerCase()
  const matched = fullTree.processes.find((proc) => {
    const normalized = String(proc.name ?? '').toLowerCase()
    return normalized === target || normalized === `${target}.exe` || normalized.startsWith(target)
  })
  if (!matched) {
    return rootPid
  }
  return matched.pid
}

export function isWebViewContentProcess(processName, platform = process.platform) {
  const normalized = String(processName ?? '').toLowerCase()
  if (platform === 'linux') {
    return normalized.includes('webkitwebprocess')
  }
  if (platform === 'win32') {
    return normalized.includes('msedgewebview2')
  }
  if (platform === 'darwin') {
    return normalized.includes('webcontent')
  }
  return false
}

export function createProcessTreeMonitor(rootPid, options = {}) {
  const platform = options.platform ?? process.platform
  const pollIntervalMs = options.pollIntervalMs ?? 25
  const startTimeMs = options.startTimeMs ?? performance.now()
  const appProcessName = options.appProcessName ?? null
  const sampler = options.sampler ?? ((pid) => sampleProcessTree(pid, platform, appProcessName))

  let peakVmRssMiB = 0
  let peakVmHwmMiB = 0
  let peakProcesses = []
  let firstWebKitWebProcessMs = null
  let sampleTicks = 0
  let lastError = null
  let timer = null

  function tick() {
    let snapshot
    try {
      snapshot = sampler(rootPid)
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      return
    }
    sampleTicks += 1
    if (snapshot.totalVmRssMiB > peakVmRssMiB) {
      peakVmRssMiB = snapshot.totalVmRssMiB
    }
    if (snapshot.totalVmHwmMiB > peakVmHwmMiB) {
      peakVmHwmMiB = snapshot.totalVmHwmMiB
      peakProcesses = snapshot.processes.map((proc) => ({ ...proc }))
    }
    if (firstWebKitWebProcessMs === null) {
      const hasWebProcess = snapshot.processes.some((proc) => isWebViewContentProcess(proc.name, platform))
      if (hasWebProcess) {
        firstWebKitWebProcessMs = performance.now() - startTimeMs
      }
    }
  }

  return {
    start() {
      if (timer !== null) {
        return
      }
      tick()
      timer = setInterval(tick, pollIntervalMs)
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      tick()
      return {
        peakVmRssMiB,
        peakVmHwmMiB,
        firstWebKitWebProcessMs,
        sampleTicks,
        lastError,
        processBreakdown: peakProcesses,
      }
    },
  }
}
