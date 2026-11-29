import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')
const runManifestPath = path.join(appDir, 'eucli-run.json')
const appManifestPath = path.join(appDir, 'fw-app.json')
// 旧协议目录名按片段拼装：测试要断言它已退场，但不能让名字本身残留在仓库检索里。
const legacyProtocolDirName = ['.fast', 'window', 'dev', 'protocol'].join('-')

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function commandOf(definition) {
  const command = typeof definition === 'string' ? definition : definition?.command
  assert.equal(typeof command, 'string', '动作缺少命令字符串')
  return command
}

function localScriptOf(command) {
  const [runner, scriptRel] = command.trim().split(/\s+/)
  assert.equal(runner, 'node', `动作命令必须由 node 执行: ${command}`)
  assert.equal(path.isAbsolute(scriptRel), false, `动作脚本必须是仓库内相对路径: ${scriptRel}`)
  return scriptRel
}

test('旧协议目录已退场，新契约清单存在且均为合法 JSON', () => {
  assert.equal(existsSync(path.join(appDir, legacyProtocolDirName)), false, '旧协议目录必须已删除')
  assert.equal(existsSync(appManifestPath), true, '根目录 fw-app.json 必须存在')
  assert.equal(existsSync(runManifestPath), true, 'eucli-run.json 必须存在')

  const fwApp = readJsonFile(appManifestPath)
  assert.equal(fwApp.id, 'folders')
  const runManifest = readJsonFile(runManifestPath)
  assert.equal(typeof runManifest.actions, 'object')
})

test('eucli-run.json 声明全部动作且引用的本地脚本真实存在', () => {
  const actions = readJsonFile(runManifestPath).actions
  for (const name of ['package', 'package-cleanup', 'test', 'version-check', 'version-dry']) {
    assert.ok(Object.hasOwn(actions, name), `缺少动作: ${name}`)
  }
  assert.deepEqual(Object.keys(actions.package.artifact).sort(), ['branch', 'name', 'path', 'sha256'])

  const referencedScripts = new Set()
  for (const definition of Object.values(actions)) {
    referencedScripts.add(localScriptOf(commandOf(definition)))
  }
  assert.deepEqual(
    [...referencedScripts].sort(),
    ['.dev-tools/cf-adapter/run-ephemeral.mjs', 'scripts/bump-app-version.mjs'],
  )
  for (const scriptRel of referencedScripts) {
    assert.equal(existsSync(path.join(appDir, scriptRel)), true, `动作引用的脚本不存在: ${scriptRel}`)
  }
})

test('eucli-run.json 不携带发布、裸编译开发与改源码升版动作，且无旧发布残留', () => {
  const runManifest = readJsonFile(runManifestPath)
  const forbidden = name =>
    name.startsWith('release') ||
    name.startsWith('build') ||
    name.startsWith('stage') ||
    name.startsWith('sync-exe') ||
    ['dev', 'helloworld', 'version-patch', 'version-minor', 'version-major'].includes(name)
  for (const name of Object.keys(runManifest.actions)) {
    assert.equal(forbidden(name), false, `eucli-run.json 不允许携带动作: ${name}`)
  }

  for (const rel of [
    'scripts/release-app.mjs',
    'scripts/lib/v5-app-publishing.mjs',
    'scripts/lib/v5-download-store.mjs',
    'scripts/lib/github-release-assets.mjs',
    path.join(legacyProtocolDirName, '.env'),
  ]) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `应用侧不允许残留发布内容: ${rel}`)
  }
})

test('版本校验动作可直接运行且版本号符合语义化格式', () => {
  const child = spawnSync(process.execPath, ['scripts/bump-app-version.mjs', '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
