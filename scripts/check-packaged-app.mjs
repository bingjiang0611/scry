import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { join, resolve, relative, posix, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extractFile, listPackage } from '@electron/asar'
import { reachableMainSources } from './packaged-main-graph.mjs'
import { defaultPackagedAppPath, packagedAppLayout } from './packaged-app-layout.mjs'

/** @param {{asarEntries: string[], unpackedEntries: string[], binEntries: string[]}} manifest */
export function assertPackagedDevCliBoundary({ asarEntries, unpackedEntries, binEntries }) {
  const forbidden = /(?:^|\/)(?:scripts\/dev-cli|bin\/scry-dev)(?:\/|$)/
  for (const [container, entries] of [['app.asar', asarEntries], ['app.asar.unpacked', unpackedEntries]]) {
    const leak = entries.find(entry => forbidden.test(entry.replaceAll('\\', '/')))
    if (leak) throw new Error(`packaged app contains development CLI in ${container}: ${leak}`)
  }
  if (binEntries.length !== 1 || binEntries[0] !== 'scry-host') {
    throw new Error(`packaged app resources/bin must contain only scry-host: ${binEntries.join(', ')}`)
  }
}

function checkPackagedApp(path) {
  const layout = packagedAppLayout(resolve(path))
  const appPath = layout.appPath
  const resources = layout.resources
  const asarPath = join(resources, 'app.asar')
  const unpacked = join(resources, 'app.asar.unpacked')
  const qoderRelative = join('node_modules', '@qoder-ai', 'qoder-agent-sdk', 'dist', '_bundled', 'qodercli')
  const qoderIndexRelative = join('node_modules', '@qoder-ai', 'qoder-agent-sdk', 'dist', 'index.js')
  const ptyRootRelative = join('node_modules', 'node-pty')
  const maxBytes = Number(process.env.SCRY_APP_MAX_BYTES || 330 * 1024 * 1024)
  // P10 §3.4: the App no longer ships a recorder CLI. `scry` and `scry-cli/` must be gone;
  // only the P5 host CLI stays.
  const removedRecorderCli = join(resources, 'bin', 'scry')
  const removedRecorderCliPackage = join(resources, 'scry-cli')
  const scryHostCli = join(resources, 'bin', 'scry-host')
  const electronResources = layout.locales

  function directoryBytes(path) {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) return 0
    if (!stat.isDirectory()) return stat.size
    return readdirSync(path).reduce((total, name) => total + directoryBytes(join(path, name)), 0)
  }

  if (!existsSync(asarPath)) throw new Error(`packaged app 缺少 app.asar：${asarPath}`)
  const entries = listPackage(asarPath)
  const unpackedStat = lstatSync(unpacked, { throwIfNoEntry: false })
  if (unpackedStat && !unpackedStat.isDirectory()) throw new Error(`packaged app unpacked root is not a directory: ${unpacked}`)
  const unpackedEntries = unpackedStat ? readdirSync(unpacked, { recursive: true, withFileTypes: true })
    .map(entry => relative(unpacked, join(entry.parentPath, entry.name))) : []
  const bin = join(resources, 'bin')
  if (!lstatSync(bin).isDirectory()) throw new Error(`packaged app resources/bin is not a directory: ${bin}`)
  assertPackagedDevCliBoundary({ asarEntries: entries, unpackedEntries, binEntries: readdirSync(bin) })
  const entrySet = new Set(entries)
  const mainJavaScript = entries.filter((entry) => entry.startsWith('/out/main/') && entry.endsWith('.js'))
  const packagedMainSources = mainJavaScript.map((entry) => extractFile(asarPath, entry.slice(1)).toString('utf8'))
  // A linked node_modules can make the packager collect direct dependencies but
  // omit their required children. Check the actual archive, not the checkout.
  const packageFiles = ['/package.json', ...entries.filter(entry => /\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(entry))]
  let runtimeDependencies = 0
  for (const packageFile of packageFiles) {
    const metadata = JSON.parse(extractFile(asarPath, packageFile.slice(1)).toString('utf8'))
    for (const name of Object.keys(metadata.dependencies ?? {})) {
      if (Object.hasOwn(metadata.optionalDependencies ?? {}, name)) continue
      let directory = posix.dirname(packageFile)
      let found = false
      while (true) {
        if (entrySet.has(posix.join(directory, 'node_modules', name, 'package.json'))) {
          found = true
          break
        }
        if (directory === '/') break
        directory = posix.dirname(directory)
      }
      if (!found) throw new Error(`packaged app 缺少运行时传递依赖：${metadata.name ?? packageFile} → ${name}`)
      runtimeDependencies += 1
    }
  }
  const pierreNotices = [
    '/third-party/pierre/README.md',
    '/third-party/pierre/diff-license.txt',
    '/third-party/pierre/hast-util-to-html-license.txt',
    '/third-party/pierre/html-void-elements-license.txt',
    '/third-party/pierre/lru_map-license.txt',
    '/third-party/pierre/oniguruma-parser-license.txt',
    '/third-party/pierre/oniguruma-to-es-license.txt',
    '/third-party/pierre/pierre-apache-2.0-license.txt',
    '/third-party/pierre/pierre-highlights-notice.txt',
    '/third-party/pierre/pierre-theme-notice.txt',
    '/third-party/pierre/pierre-trees-notice.txt',
    '/third-party/pierre/preact-license.txt',
    '/third-party/pierre/preact-render-to-string-license.txt',
    '/third-party/pierre/regex-recursion-license.txt',
    '/third-party/pierre/regex-utilities-license.txt',
    '/third-party/pierre/shikijs-core-license.txt',
    '/third-party/pierre/shikijs-vscode-textmate-license.txt'
  ]
  const exactRuntimeFiles = new Set([
    '/third-party',
    '/third-party/pierre',
    ...pierreNotices,
    '/package.json',
    '/LICENSE',
    '/THIRD_PARTY_NOTICES.md',
    '/fixtures',
    '/fixtures/billing',
    '/fixtures/billing/anthropic-gateway-response.json'
  ])
  const unexpected = entries.filter((entry) =>
    !exactRuntimeFiles.has(entry) &&
    !entry.startsWith('/out/') &&
    entry !== '/out' &&
    !entry.startsWith('/node_modules/') &&
    entry !== '/node_modules'
  )
  if (unexpected.length > 0) {
    throw new Error(`packaged app 包含 allowlist 外文件：${unexpected.slice(0, 10).join(', ')}`)
  }
  for (const required of ['/package.json', '/LICENSE', '/THIRD_PARTY_NOTICES.md', ...pierreNotices]) {
    if (!entries.includes(required)) throw new Error(`packaged app 缺少发布文件：${required}`)
  }
  for (const forbiddenRoot of ['/.claude', '/.local', '/src', '/docs', '/scripts', '/out/cli', '/audit-report-scry-2026-07-31.md']) {
    if (entries.some((entry) => entry === forbiddenRoot || entry.startsWith(`${forbiddenRoot}/`))) {
      throw new Error(`packaged app 泄露构建 checkout 内容：${forbiddenRoot}`)
    }
  }
  if (!entries.includes('/out/preload/index.cjs')) {
    throw new Error('packaged app 缺少 sandbox-compatible CommonJS preload')
  }
  for (const daemonEntry of ['/out/main/daemon.js', '/out/main/daemon-supervisor.js', '/out/main/host-cli.js']) {
    if (!entries.includes(daemonEntry)) throw new Error(`packaged app 缺少 daemon 入口：${daemonEntry}`)
  }
  // The supervisor's own module graph (entry + the chunks it imports): the bundler moves
  // shared code into chunks, so the entry file alone may hold only imports.
  const supervisorSources = [...reachableMainSources((path) => entries.includes(`/${path}`) ? extractFile(asarPath, path).toString('utf8') : undefined, 'out/main/daemon-supervisor.js').values()]
  if (!packagedMainSources.some((source) => source.includes('SCRY_DAEMON_USER_DATA_DIR'))) throw new Error('packaged daemon 缺少显式 userData 接线')
  if (!supervisorSources.some((source) => source.includes('ELECTRON_RUN_AS_NODE'))) throw new Error('packaged daemon supervisor 未使用 Electron Node 模式')
  for (const key of ['SCRY_DAEMON_APP_PATH', 'SCRY_DAEMON_RESOURCES_PATH', 'SCRY_DAEMON_APP_VERSION', 'SCRY_DAEMON_PACKAGED']) {
    if (!packagedMainSources.some((source) => source.includes(key))) throw new Error(`packaged daemon 缺少必需环境接线：${key}`)
  }
  if (!packagedMainSources.some((source) => source.includes('daemon_config_missing_'))) throw new Error('packaged daemon 缺少 fail-closed 配置校验')
  if (entries.some((entry) => /^\/out\/preload\/.*\.mjs$/.test(entry))) {
    throw new Error('packaged app 仍包含 sandbox 无法执行的 ESM preload')
  }
  const bundledCliInAsar = entries.some((entry) => /\/qoder-agent-sdk\/dist\/_bundled\/qodercli(?:\/|$)/.test(entry))
  const bundledCliUnpacked = existsSync(join(unpacked, qoderRelative))
  if (bundledCliInAsar || bundledCliUnpacked) throw new Error('packaged app 仍包含未使用的 Qoder bundled qodercli')

  const sdkIndexInAsar = entries.includes(`/${qoderIndexRelative.replaceAll('\\', '/')}`)
  const sdkIndexUnpacked = existsSync(join(unpacked, qoderIndexRelative))
  if (!sdkIndexInAsar && !sdkIndexUnpacked) throw new Error('排除 Qoder CLI 时误删了 Qoder SDK JavaScript adapter')

  const editorRuntime = join(unpacked, 'node_modules/@openartifactsai/cli')
  for (const file of ['LICENSE', 'NOTICE', 'scripts/open-artifacts.mjs', 'vendor/open-artifacts.mjs', 'vendor/type-server/cli.mjs',
    ...['design', 'docs', 'slides'].flatMap(kind => [
      'vendor/artifact-types/' + kind + '/artifact-type.json',
      'vendor/type-server/editors/' + kind + '/index.html'
    ])]) {
    accessSync(join(editorRuntime, file), constants.R_OK)
  }

  const sqliteBinding = join(unpacked, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node')
  if (!existsSync(sqliteBinding)) throw new Error(`packaged app 缺少 better-sqlite3 native binding：${sqliteBinding}`)
  for (const directory of ['obj', 'obj.target']) {
    const intermediate = `node_modules/better-sqlite3/build/Release/${directory}`
    if (entries.some(entry => entry.startsWith(`/${intermediate}/`))) {
      throw new Error(`packaged app 包含 SQLite 编译中间产物：${intermediate}`)
    }
  }

  // node-pty 在 macOS 用随包分发的 prebuilds + spawn-helper（posix_spawn）；
  // Linux 走 node-gyp 的 build/Release forkpty binding，没有 spawn-helper。
  if (process.platform === 'darwin') {
    const ptyPrebuild = join(unpacked, ptyRootRelative, 'prebuilds', `darwin-${process.arch}`, 'pty.node')
    const ptySpawnHelper = join(unpacked, ptyRootRelative, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper')
    if (!existsSync(ptyPrebuild)) throw new Error(`packaged app 缺少 node-pty native binding：${ptyPrebuild}`)
    accessSync(ptySpawnHelper, constants.X_OK)
  } else {
    const ptyBinding = join(unpacked, ptyRootRelative, 'build', 'Release', 'pty.node')
    if (!existsSync(ptyBinding)) throw new Error(`packaged app 缺少 node-pty native binding：${ptyBinding}`)
  }

  if (existsSync(removedRecorderCli)) throw new Error(`packaged app 仍带记录器 CLI：${removedRecorderCli}`)
  if (existsSync(removedRecorderCliPackage)) throw new Error(`packaged app 仍带记录器 CLI 包：${removedRecorderCliPackage}`)
  if (!resolve(scryHostCli).startsWith(resolve(resources) + sep)) throw new Error('scry-host CLI 不是 Resources 下的绝对路径')
  if (!lstatSync(scryHostCli).isFile()) throw new Error('packaged app resources/bin/scry-host is not a regular file')
  accessSync(scryHostCli, constants.X_OK)
  const historyExtension = join(resources, 'scry-history', 'pi-history-reader.mjs')
  if (!existsSync(historyExtension) || !lstatSync(historyExtension).isFile()) throw new Error('packaged app 缺少普通文件 Pi history reader')
  const bridgeExtension = join(resources, 'pi-bridge', 'pi-bridge.mjs')
  if (!existsSync(bridgeExtension) || !lstatSync(bridgeExtension).isFile()) throw new Error('packaged app 缺少普通文件 Pi bridge extension')
  const historyExtensionHash = createHash('sha256').update(readFileSync(historyExtension)).digest('hex')
  if (!packagedMainSources.some((source) => source.includes(historyExtensionHash))) {
    throw new Error('packaged Pi history reader 与 main 运行图中固定的扩展指纹不匹配')
  }
  // Electron 的 locale 文件命名随平台不同：macOS 是 <lang>.lproj/locale.pak，
  // Linux 是 Chromium 的 <lang>-<REGION>.pak。electronLanguages 按文件名精确匹配，
  // 所以 Linux 必须在 electron-builder.yml 里单独声明 en-US/zh-CN/zh-TW，否则会被全部裁掉。
  const locales = process.platform === 'darwin'
    ? { required: ['en.lproj', 'zh_CN.lproj', 'zh_TW.lproj'], forbidden: ['fr.lproj', 'de.lproj', 'ja.lproj'], inner: 'locale.pak' }
    : { required: ['en-US.pak', 'zh-CN.pak', 'zh-TW.pak'], forbidden: ['fr.pak', 'de.pak', 'ja.pak', 'en-GB.pak'], inner: null }
  for (const locale of locales.required) {
    const localePath = locales.inner ? join(electronResources, locale, locales.inner) : join(electronResources, locale)
    if (!existsSync(localePath)) throw new Error(`packaged app 缺少必需 locale：${localePath}`)
  }
  for (const locale of locales.forbidden) {
    const localePath = join(electronResources, locale)
    if (existsSync(localePath)) throw new Error(`packaged app 未裁剪非目标 locale：${localePath}`)
  }

  if (process.platform === 'linux') {
    const notices = 'LICENSES.chromium.html'
    const bundled = gunzipSync(readFileSync(join(appPath, notices + '.gz')))
    if (!bundled.equals(readFileSync(join('node_modules/electron/dist', notices)))) {
      throw new Error('Chromium 第三方声明与 Electron 原文不一致')
    }
  }

  const bytes = directoryBytes(appPath)
  const sizeBreakdown = {
    ...(process.platform === 'darwin' ? { frameworks: directoryBytes(join(appPath, 'Contents', 'Frameworks')) } : {}),
    asar: directoryBytes(asarPath),
    unpacked: directoryBytes(unpacked)
  }
  if (bytes > maxBytes) {
    const largestFiles = readdirSync(appPath, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => {
        const path = join(entry.parentPath, entry.name)
        return { path: relative(appPath, path), bytes: lstatSync(path).size }
      })
      .sort((left, right) => right.bytes - left.bytes)
      .slice(0, 10)
    throw new Error(`packaged app 超过体积预算：${bytes} > ${maxBytes} bytes; ${JSON.stringify({ sizeBreakdown, largestFiles })}`)
  }
  console.log(JSON.stringify({
    appPath,
    platform: process.platform,
    bytes,
    maxBytes,
    sizeBreakdown,
    preload: 'cjs',
    qoderBundledCli: false,
    qoderSdk: true,
    runtimeDependencies,
    nodePty: true,
    scryCliBundled: false,
    recorderCliAbsent: !existsSync(removedRecorderCli) && !existsSync(removedRecorderCliPackage),
    historyExtensionHash
  }))
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkPackagedApp(process.argv[2] || defaultPackagedAppPath())
}
