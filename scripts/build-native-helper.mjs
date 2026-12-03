import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin') process.exit(0)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(root, 'native/macos/SnipMateNativeAddon.m')
const output = resolve(root, 'resources/bin/snipmate-native.node')
const napiHeaders = resolve(root, 'node_modules/node-addon-api/src')
mkdirSync(dirname(output), { recursive: true })

const result = spawnSync(
  'xcrun',
  [
    'clang',
    '-Os',
    '-fobjc-arc',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-arch',
    'arm64',
    '-arch',
    'x86_64',
    '-mmacosx-version-min=11.0',
    '-I',
    napiHeaders,
    '-framework',
    'Foundation',
    '-framework',
    'AppKit',
    '-framework',
    'CoreGraphics',
    // AXIsProcessTrusted / AXIsProcessTrustedWithOptions 位于此框架；
    // AppKit 目前只是间接引入，显式链接可避免不同 SDK 下出现未解析符号。
    '-framework',
    'ApplicationServices',
    '-framework',
    'ImageIO',
    '-framework',
    'Vision',
    source,
    '-o',
    output
  ],
  { stdio: 'inherit' }
)

if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status ?? 1)
