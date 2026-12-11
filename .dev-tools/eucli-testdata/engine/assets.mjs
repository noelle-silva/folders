import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ASSETS_DIR, ICON_ASSETS_DIR, WALLPAPER_ASSETS_DIR } from './data-io.mjs'
import { TestDataError } from './errors.mjs'
import { createPngBuffer } from './png.mjs'

const ASSET_KINDS = Object.freeze([ICON_ASSETS_DIR, WALLPAPER_ASSETS_DIR])

// backend-go 的素材 ID 约定：<子目录>/<40 位小写十六进制>.png，
// 名称取内容 SHA-1，与真实侧车 importAsset 的命名机制一致。
export function pngAssetFileName(buffer) {
  return `${crypto.createHash('sha1').update(buffer).digest('hex')}.png`
}

export function writePngAsset(outDir, kind, options = {}) {
  if (!ASSET_KINDS.includes(kind)) {
    throw new TestDataError(`素材子目录必须是 ${ASSET_KINDS.join(' 或 ')}：${String(kind)}`)
  }
  const buffer = createPngBuffer(options)
  const fileName = pngAssetFileName(buffer)
  const targetDir = path.join(outDir, ASSETS_DIR, kind)
  fs.mkdirSync(targetDir, { recursive: true })
  fs.writeFileSync(path.join(targetDir, fileName), buffer)
  return {
    assetId: `${kind}/${fileName}`,
    fileName,
    byteLength: buffer.length,
  }
}
