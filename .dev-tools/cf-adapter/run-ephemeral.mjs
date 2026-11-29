import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// eucli-run.json 的极薄隔离调度层：只做「开临时分支 → 在分支内跑任务 → 退役分支」，
// 不解析业务细则、不落任何磁盘文件，业务实现全部留在 index.mjs。

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ephemeralBranchPrefix = '000-ephemeral/pkg-'
const waitMaxRounds = 6
const waitTimeoutSeconds = 300

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function cfSpawnSpec(args) {
  const argv = ['eucli-cf', ...args]
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
    }
  }
  return { command: argv[0], args: argv.slice(1) }
}

function runCf(args, opts = {}) {
  const spec = cfSpawnSpec(args)
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd: opts.cwd,
      stdio: opts.stdio || ['ignore', 'pipe', 'inherit'],
      shell: false,
    })
    let stdout = ''
    if (child.stdout) child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.on('error', reject)
    child.on('exit', code => resolve({ code: code ?? 0, stdout }))
  })
}

function parseCfJson(label, stdout) {
  try {
    return JSON.parse(stdout)
  } catch (err) {
    throw new Error(`${label} 输出不是合法 JSON: ${err.message}`)
  }
}

// 作业命令只返回作业号，这里统一等待到终态：running 继续等，succeeded 才放行。
async function waitJob(jobId, cwd) {
  let payload = null
  for (let round = 0; round < waitMaxRounds; round += 1) {
    const { code, stdout } = await runCf(['wait', jobId, '--timeout', String(waitTimeoutSeconds)], { cwd })
    payload = parseCfJson(`eucli-cf wait ${jobId}`, stdout)
    if (payload?.state === 'running') continue
    if (code !== 0 || payload?.state !== 'succeeded') {
      throw new Error(payload?.reason || `作业 ${jobId} 未成功结束（state=${payload?.state ?? 'unknown'}）`)
    }
    return payload
  }
  throw new Error(`作业 ${jobId} 等待超过 ${waitMaxRounds} 轮仍未结束`)
}

async function cfJson(args, cwd) {
  const { code, stdout } = await runCf(args, { cwd })
  if (code !== 0) {
    let reason = ''
    try {
      reason = parseCfJson('eucli-cf', stdout).reason || ''
    } catch {
      reason = stdout.trim()
    }
    throw new Error(`eucli-cf ${args.join(' ')} 失败: ${reason || `退出码 ${code}`}`)
  }
  return parseCfJson(`eucli-cf ${args.join(' ')}`, stdout)
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

function emitJson(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function fail(reason) {
  process.stderr.write(`[cf-ephemeral] ${String(reason || '未知错误')}\n`)
  process.exitCode = 1
}

function newBranchName(kind) {
  return `000-ephemeral/${kind}-${Date.now().toString(36)}-${process.pid}`
}

function isEphemeralPackageBranch(branch) {
  return branch.startsWith(ephemeralBranchPrefix)
}

async function createBranch(branch) {
  const job = await cfJson(['branch', 'new', branch], repoRoot)
  const result = await waitJob(job.id, repoRoot)
  const worktree = String(result?.result?.worktree || '').trim()
  if (!worktree) throw new Error(`分支 ${branch} 作业未返回 worktree`)
  if (result?.result?.depsStatus === 'failed') throw new Error(`分支 ${branch} 依赖安装失败`)
  return worktree
}

// 在临时分支内执行命令：stdout 由调用方决定是否捕获，stderr 一律实时透传。
async function execInBranch(branch, args, worktree, opts = {}) {
  return await runCf(['exec', '--branch', branch, '--', ...args], {
    cwd: worktree,
    stdio: ['ignore', opts.stdout === 'capture' ? 'pipe' : 'inherit', 'inherit'],
  })
}

async function cmdPackage() {
  const branch = newBranchName('pkg')
  const worktree = await createBranch(branch)
  let parsed
  try {
    const { code, stdout } = await execInBranch(branch, ['node', '.dev-tools/cf-adapter/index.mjs', 'package'], worktree, { stdout: 'capture' })
    if (code !== 0) throw new Error(`临时分支内正式打包失败（退出码 ${code}）`)
    try {
      parsed = JSON.parse(stdout)
    } catch (err) {
      throw new Error(`临时分支内正式打包输出不是合法 JSON: ${err.message}`)
    }
    if (!String(parsed?.zipPath || '').trim()) throw new Error('临时分支内正式打包输出缺少 zipPath')
  } catch (err) {
    await retireBranch(branch, repoRoot).catch(retireErr => {
      process.stderr.write(`[cf-ephemeral] 立即退役 ${branch} 失败: ${String(retireErr?.message || retireErr)}\n`)
    })
    throw err
  }
  // 成功不退役：ZIP 就在该临时分支自己的运行区里，由 package-cleanup 统一收尾。
  emitJson({ ...parsed, branch })
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!isEphemeralPackageBranch(targetBranch)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    const branches = Array.isArray(status?.branches) ? status.branches : []
    for (const item of branches) {
      const name = String(item?.name || '')
      if (!isEphemeralPackageBranch(name)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  emitJson({ status: 'ok', retired })
}

async function cmdTest() {
  const branch = newBranchName('test')
  let exitCode = 1
  try {
    const worktree = await createBranch(branch)
    const { code } = await execInBranch(branch, ['npm', 'run', 'test'], worktree)
    exitCode = code
  } finally {
    await retireBranch(branch, repoRoot)
  }
  process.exitCode = exitCode
}

async function main() {
  const sub = process.argv[2]
  switch (sub) {
    case 'package':
      await cmdPackage()
      break
    case 'package-cleanup':
      await cmdPackageCleanup()
      break
    case 'test':
      await cmdTest()
      break
    default:
      fail(`未知临时分支子命令: ${sub || '(空)'}`)
  }
}

main().catch(err => fail(err?.message || err))
