'use strict'

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import {app, shell} from 'electron'
import axios from 'axios'
import IpcMainUtil from '../helper/ipcMainUtil'
import IpcChannel from '../helper/IpcChannel'

const REPO_OWNER = '3055909481'
const REPO_NAME = 'MultiPlatformLiveVideoRecorder'
const REPO_BASE = `https://github.com/${REPO_OWNER}/${REPO_NAME}`
const RELEASE_LATEST = `${REPO_BASE}/releases/latest`
const RELEASE_LATEST_YML = `${REPO_BASE}/releases/latest/download/latest.yml`
const RELEASE_API_LATEST = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`
const RELEASE_URL = `${REPO_BASE}/releases`
const UPDATER_UA = 'MultiPlatformLiveVideoRecorder-Updater'

let activeDownload = null

/**
 * 把 "1.2.6-fork.0" 这种版本拆成可比较的数字数组
 */
function parseVersion (version) {
  if (!version) return [0, 0, 0, 0]
  const cleaned = String(version).replace(/^v/i, '')
  // 只保留纯数字段，跳过 fork 之类的非数字标识
  const numbers = cleaned
    .split(/[.-]/)
    .filter(part => /^\d+$/.test(part))
    .map(part => parseInt(part, 10))
  while (numbers.length < 4) numbers.push(0)
  return numbers.slice(0, 4)
}

function isNewer (remote, local) {
  const r = parseVersion(remote)
  const l = parseVersion(local)
  for (let i = 0; i < r.length; i++) {
    if (r[i] > l[i]) return true
    if (r[i] < l[i]) return false
  }
  return false
}

function stripQuotes (val) {
  const trimmed = String(val || '').trim()
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * 解析 electron-builder 生成的 latest.yml（纯函数，无额外依赖）
 */
function parseLatestYml (ymlText) {
  if (!ymlText || typeof ymlText !== 'string') return null
  const versionMatch = /^version:\s*(.+)$/m.exec(ymlText)
  if (!versionMatch) return null
  const version = stripQuotes(versionMatch[1])
  if (!version) return null

  const pathMatch = /^path:\s*(.+)$/m.exec(ymlText)
  const fileUrlMatch = /^\s*-\s*url:\s*(.+)$/m.exec(ymlText)
  const rawPath = pathMatch ? stripQuotes(pathMatch[1]) : (fileUrlMatch ? stripQuotes(fileUrlMatch[1]) : '')

  const shaMatch = /^\s*sha512:\s*(.+)$/m.exec(ymlText)
  const sizeMatch = /^\s*size:\s*(\d+)\s*$/m.exec(ymlText)
  const dateMatch = /^releaseDate:\s*(.+)$/m.exec(ymlText)

  return {
    version,
    path: rawPath,
    sha512: shaMatch ? stripQuotes(shaMatch[1]) : '',
    size: sizeMatch ? Number(sizeMatch[1]) : 0,
    releaseDate: dateMatch ? stripQuotes(dateMatch[1]) : ''
  }
}

/**
 * 从 releases/latest 响应中解析最新 tag（纯函数，便于测试）
 */
function parseLatestVersion (finalUrl, html) {
  // 优先从重定向后的最终 URL 解析
  const urlMatch = /\/releases\/tag\/([^/?#]+)/.exec(finalUrl || '')
  if (urlMatch) return decodeURIComponent(urlMatch[1])
  // 兜底：从 HTML 的 canonical / og:url 中解析
  const htmlMatch = /\/releases\/tag\/([^"?#<]+)/.exec(html || '')
  return htmlMatch ? decodeURIComponent(htmlMatch[1]) : ''
}

/**
 * 从 expanded_assets 页面解析 exe 下载链接（纯函数，便于测试）
 */
function parseAssetLink (html) {
  const hrefMatch = /href="([^"]*\/releases\/download\/[^"]+\.exe)"/.exec(html || '')
  if (!hrefMatch) return {downloadUrl: '', assetName: ''}
  const downloadUrl = hrefMatch[1].startsWith('http') ? hrefMatch[1] : `https://github.com${hrefMatch[1]}`
  return {downloadUrl, assetName: decodeURIComponent(downloadUrl.split('/').pop())}
}

function safeDecodeURIComponent (value) {
  try {
    return decodeURIComponent(value)
  } catch (e) {
    return value
  }
}

function buildUpdateResult (currentVersion, latestVersion, extras) {
  const info = extras || {}
  return {
    hasUpdate: isNewer(latestVersion, currentVersion),
    currentVersion,
    latestVersion,
    releaseName: info.releaseName || latestVersion,
    releaseNotes: info.releaseNotes || '',
    releaseUrl: info.releaseUrl || `${RELEASE_URL}/tag/${encodeURIComponent(latestVersion)}`,
    downloadUrl: info.downloadUrl || '',
    assetName: info.assetName || '',
    assetSize: Number(info.assetSize) || 0,
    sha512: info.sha512 || ''
  }
}

async function fetchExeAssetFromExpandedPage (tag) {
  const assetsResponse = await axios.get(`${REPO_BASE}/releases/expanded_assets/${encodeURIComponent(tag)}`, {
    headers: {'User-Agent': 'Mozilla/5.0'},
    timeout: 15000
  })
  return parseAssetLink(assetsResponse.data)
}

/**
 * 策略 1（优先）：通过 latest.yml 获取最新版本号、安装包地址、文件大小和 SHA512。
 * 该地址走 releases/latest/download 重定向，不受 GitHub API 匿名限流影响。
 */
async function checkViaLatestYml (currentVersion) {
  const res = await axios.get(RELEASE_LATEST_YML, {
    headers: {'User-Agent': UPDATER_UA},
    timeout: 15000,
    maxRedirects: 5,
    responseType: 'text',
    transformResponse: [data => data]
  })
  const yml = parseLatestYml(res.data)
  if (!yml || !yml.version) {
    throw new Error('latest.yml 格式无效')
  }
  const finalUrl = (res.request && res.request.res && res.request.res.responseUrl) || ''
  const tagMatch = /\/releases\/download\/([^/]+)\//.exec(finalUrl)
  const tag = tagMatch ? safeDecodeURIComponent(tagMatch[1]) : `v${yml.version.replace(/^v/i, '')}`

  let downloadUrl = ''
  let assetName = ''
  if (yml.path) {
    const decodedName = safeDecodeURIComponent(yml.path)
    assetName = decodedName
    downloadUrl = `${REPO_BASE}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(decodedName)}`
  }
  try {
    const parsed = await fetchExeAssetFromExpandedPage(tag)
    if (parsed && parsed.downloadUrl) {
      downloadUrl = parsed.downloadUrl
      assetName = parsed.assetName
    }
  } catch (e) {
    // 资产页获取失败时保留 latest.yml 解析出的默认地址
  }
  return buildUpdateResult(currentVersion, tag, {
    releaseName: tag,
    downloadUrl,
    assetName,
    assetSize: yml.size,
    sha512: yml.sha512
  })
}

/**
 * 策略 2（兜底）：通过 GitHub Releases API 获取（含 releaseNotes 与精确文件大小）
 */
async function checkViaGitHubApi (currentVersion) {
  const res = await axios.get(RELEASE_API_LATEST, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': UPDATER_UA
    },
    timeout: 15000
  })
  const data = res.data
  if (!data || !data.tag_name) {
    throw new Error('GitHub API 返回无效数据')
  }
  const assets = Array.isArray(data.assets) ? data.assets : []
  const exeAsset = assets.find(a => a && typeof a.name === 'string' && /\.exe$/i.test(a.name))
  return buildUpdateResult(currentVersion, data.tag_name, {
    releaseName: data.name || data.tag_name,
    releaseNotes: data.body || '',
    releaseUrl: data.html_url || `${RELEASE_URL}/tag/${encodeURIComponent(data.tag_name)}`,
    downloadUrl: exeAsset ? exeAsset.browser_download_url : '',
    assetName: exeAsset ? exeAsset.name : '',
    assetSize: exeAsset ? exeAsset.size : 0,
    sha512: ''
  })
}

/**
 * 策略 3（最终兜底）：解析 GitHub Releases HTML 页面
 */
async function checkViaHtmlPage (currentVersion) {
  const latestResponse = await axios.get(RELEASE_LATEST, {
    headers: {'User-Agent': 'Mozilla/5.0'},
    timeout: 15000,
    maxRedirects: 5
  })
  const finalUrl = (latestResponse.request && latestResponse.request.res && latestResponse.request.res.responseUrl) || ''
  const remoteVersion = parseLatestVersion(finalUrl, latestResponse.data)
  if (!remoteVersion) throw new Error('无法解析最新版本号')

  let downloadUrl = ''
  let assetName = ''
  try {
    const parsed = await fetchExeAssetFromExpandedPage(remoteVersion)
    downloadUrl = parsed.downloadUrl
    assetName = parsed.assetName
  } catch (e) {
    // 资产页失败不影响版本号判断，用户仍可打开发布页手动下载
  }

  return buildUpdateResult(currentVersion, remoteVersion, {
    releaseName: remoteVersion,
    downloadUrl,
    assetName
  })
}

/**
 * 检查 GitHub 上的最新 Release：
 * 依次尝试 latest.yml -> GitHub API -> HTML 页面解析，提升稳定性与信息完整度。
 */
async function checkUpdate () {
  const currentVersion = app.getVersion()
  const errors = []
  const strategies = [checkViaLatestYml, checkViaGitHubApi, checkViaHtmlPage]
  for (const strategy of strategies) {
    try {
      return await strategy(currentVersion)
    } catch (e) {
      errors.push(e && e.message ? e.message : String(e))
    }
  }
  throw new Error(`检查更新失败（${errors.join('；')}）`)
}

function isAllowedDownloadUrl (rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch (e) {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  const host = parsed.hostname.toLowerCase()
  const okHost = host === 'github.com' || host.endsWith('.github.com') ||
    host === 'githubusercontent.com' || host.endsWith('.githubusercontent.com')
  if (!okHost) return null
  if (/\/releases\/tag\//.test(parsed.pathname)) return null
  return parsed
}

function cleanUpdateDir (downloadDir) {
  try {
    const entries = fs.readdirSync(downloadDir)
    for (const entry of entries) {
      if (/\.(exe|downloading)$/i.test(entry)) {
        try { fs.unlinkSync(path.join(downloadDir, entry)) } catch (e) {}
      }
    }
  } catch (e) {
    // 忽略清理失败
  }
}

function verifyFileSha512 (filePath, expectedSha512) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512')
    const stream = fs.createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => {
      const actual = hash.digest('base64')
      resolve(actual === expectedSha512)
    })
  })
}

function cancelActiveDownload () {
  if (!activeDownload) return false
  const current = activeDownload
  current.canceled = true
  try {
    current.source.cancel('用户已取消下载')
  } catch (e) {}
  try {
    if (current.stream) current.stream.destroy()
  } catch (e) {}
  try {
    if (current.writer) current.writer.destroy()
  } catch (e) {}
  return true
}

/**
 * 下载更新包到临时目录：
 * 1. 先写入 .downloading 临时文件；
 * 2. 校验字节长度与 sha512（如可用）；
 * 3. 支持取消下载与进度节流上报；
 * 4. 校验通过后再重命名为正式安装包。
 */
async function downloadUpdate (downloadUrl, assetName, expectedSha512) {
  if (activeDownload) {
    throw new Error('已有更新正在下载中')
  }
  const parsedUrl = downloadUrl ? isAllowedDownloadUrl(downloadUrl) : null
  if (!parsedUrl) {
    throw new Error('没有找到合法的可下载更新包地址')
  }
  const downloadDir = path.join(app.getPath('userData'), 'updates')
  if (!fs.existsSync(downloadDir)) {
    fs.mkdirSync(downloadDir, {recursive: true})
  }
  cleanUpdateDir(downloadDir)

  const fileName = path.basename(assetName || safeDecodeURIComponent(path.basename(parsedUrl.pathname)) || 'update.exe')
  const target = path.join(downloadDir, fileName)
  const tempTarget = `${target}.downloading`

  const cancelSource = axios.CancelToken.source()
  const state = {
    canceled: false,
    source: cancelSource,
    stream: null,
    writer: null,
    tempTarget
  }
  activeDownload = state

  try {
    const response = await axios.get(downloadUrl, {
      responseType: 'stream',
      timeout: 60000,
      maxRedirects: 5,
      cancelToken: cancelSource.token,
      headers: {'User-Agent': UPDATER_UA}
    })
    const total = Number(response.headers['content-length']) || 0
    let received = 0
    let lastReportTime = 0

    state.stream = response.data
    await new Promise((resolve, reject) => {
      const writer = fs.createWriteStream(tempTarget)
      state.writer = writer
      let idleTimer = null
      let settled = false

      const done = (err) => {
        if (settled) return
        settled = true
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        if (err) reject(err)
        else resolve()
      }

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          const timeoutErr = new Error('下载超时，请重试')
          response.data.destroy(timeoutErr)
          writer.destroy(timeoutErr)
          done(timeoutErr)
        }, 60000)
      }

      resetIdle()
      response.data.on('data', chunk => {
        resetIdle()
        received += chunk.length
        const now = Date.now()
        const percent = total ? Math.round((received / total) * 100) : 0
        if (now - lastReportTime >= 150 || (total > 0 && received >= total)) {
          lastReportTime = now
          IpcMainUtil.sendToAll(IpcChannel.downloadUpdateProgress, percent, received, total)
        }
      })
      response.data.on('error', err => {
        writer.destroy()
        done(state.canceled ? new Error('下载已取消') : err)
      })
      writer.on('error', err => {
        done(state.canceled ? new Error('下载已取消') : err)
      })
      writer.on('finish', () => {
        if (state.canceled) {
          done(new Error('下载已取消'))
        } else {
          done()
        }
      })
      response.data.pipe(writer)
    })

    if (total > 0 && received !== total) {
      throw new Error(`下载不完整（已接收 ${received} / ${total} 字节）`)
    }
    if (expectedSha512) {
      const valid = await verifyFileSha512(tempTarget, expectedSha512)
      if (!valid) {
        throw new Error('更新包校验失败（SHA512 不匹配），请重试')
      }
    }
    if (fs.existsSync(target)) fs.unlinkSync(target)
    fs.renameSync(tempTarget, target)
    return target
  } catch (e) {
    try { if (fs.existsSync(tempTarget)) fs.unlinkSync(tempTarget) } catch (e2) {}
    if (state.canceled || axios.isCancel(e)) {
      throw new Error('下载已取消')
    }
    if (e && e.response && e.response.status === 404) {
      throw new Error('安装包文件不存在（HTTP 404），请点击“查看发布页”手动下载')
    }
    throw e
  } finally {
    if (activeDownload === state) {
      activeDownload = null
    }
  }
}

/**
 * 运行安装包并在安装完成后重新启动程序。
 * Windows 使用带 UTF-8 BOM 的 PowerShell 脚本，原生支持中文路径，
 * 等待当前 PID 退出后以静默模式覆盖安装到原目录（需要提权时自动 RunAs），再重启主程序。
 */
function installUpdate (filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('更新包不存在')
  const {spawn} = require('child_process')
  const exePath = app.getPath('exe')
  const installDir = path.dirname(exePath)

  if (process.platform === 'win32') {
    const ps1Path = path.join(app.getPath('userData'), 'update-restart.ps1')
    const logPath = path.join(app.getPath('userData'), 'update-restart.log')
    const escapePs = s => String(s).replace(/'/g, "''")
    const ps1 = [
      `$appPid = ${process.pid}`,
      `$exePath = '${escapePs(exePath)}'`,
      `$installerPath = '${escapePs(filePath)}'`,
      `$installDir = '${escapePs(installDir)}'`,
      `$logPath = '${escapePs(logPath)}'`,
      'function Write-Log ($msg) {',
      '  try {',
      '    $line = "[$(Get-Date -Format o)] $msg"',
      '    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8',
      '  } catch {}',
      '}',
      'Write-Log "start pid=$appPid exe=$exePath installer=$installerPath dir=$installDir"',
      'Wait-Process -Id $appPid -Timeout 30 -ErrorAction SilentlyContinue',
      '$waitCount = 0',
      'while ($waitCount -lt 15) {',
      '  $others = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path -ieq $exePath) }',
      '  if (-not $others) { break }',
      '  Start-Sleep -Seconds 1',
      '  $waitCount++',
      '}',
      '$leftovers = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path -ieq $exePath) }',
      'if ($leftovers) {',
      '  Write-Log "force stopping leftover processes count=$($leftovers.Count)"',
      '  $leftovers | Stop-Process -Force -ErrorAction SilentlyContinue',
      '  Start-Sleep -Seconds 1',
      '}',
      '$beforeMtime = $null',
      'try {',
      '  if (Test-Path -LiteralPath $exePath) {',
      '    $beforeMtime = (Get-Item -LiteralPath $exePath).LastWriteTimeUtc',
      '  }',
      '} catch {}',
      '$inProgramFiles = $false',
      'if ($env:ProgramFiles -and $installDir.StartsWith($env:ProgramFiles, [System.StringComparison]::OrdinalIgnoreCase)) { $inProgramFiles = $true }',
      '$pf86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")',
      'if ($pf86 -and $installDir.StartsWith($pf86, [System.StringComparison]::OrdinalIgnoreCase)) { $inProgramFiles = $true }',
      '$canWrite = $false',
      'try {',
      '  $probe = Join-Path $installDir ".mplvr-update-test"',
      '  [System.IO.File]::WriteAllText($probe, "ok")',
      '  Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue',
      '  $canWrite = $true',
      '} catch {',
      '  $canWrite = $false',
      '}',
      '$modeFlag = if ($inProgramFiles) { "/allusers" } else { "/currentuser" }',
      '$argString = "$modeFlag /S /D=$installDir"',
      'Write-Log "inProgramFiles=$inProgramFiles canWrite=$canWrite args=$argString beforeMtime=$beforeMtime"',
      'function Invoke-Installer ($elevate) {',
      '  try {',
      '    if ($elevate) {',
      '      $p = Start-Process -FilePath $installerPath -ArgumentList $argString -Verb RunAs -Wait -PassThru -ErrorAction Stop',
      '    } else {',
      '      $p = Start-Process -FilePath $installerPath -ArgumentList $argString -Wait -PassThru -ErrorAction Stop',
      '    }',
      '    $code = if ($p) { $p.ExitCode } else { -1 }',
      '    Write-Log "installer finished elevate=$elevate exitCode=$code"',
      '    return $code',
      '  } catch {',
      '    Write-Log "installer exception elevate=$elevate err=$($_.Exception.Message)"',
      '    return -1',
      '  }',
      '}',
      'function Test-Updated ($exitCode) {',
      '  if ($exitCode -ne 0) { return $false }',
      '  try {',
      '    if (Test-Path -LiteralPath $exePath) {',
      '      $afterMtime = (Get-Item -LiteralPath $exePath).LastWriteTimeUtc',
      '      Write-Log "afterMtime=$afterMtime"',
      '      if ($null -eq $beforeMtime -or $afterMtime -ne $beforeMtime) {',
      '        return $true',
      '      }',
      '    }',
      '  } catch {}',
      '  return $false',
      '}',
      '$needElevate = -not $canWrite',
      '$exitCode = Invoke-Installer $needElevate',
      '$updated = Test-Updated $exitCode',
      'if (-not $updated -and -not $needElevate) {',
      '  Write-Log "retrying installer with RunAs elevation"',
      '  $exitCode = Invoke-Installer $true',
      '  $updated = Test-Updated $exitCode',
      '}',
      'Start-Sleep -Seconds 1',
      'if ($updated) {',
      '  Write-Log "update verified, restarting app"',
      '  if (Test-Path -LiteralPath $exePath) {',
      '    Start-Process -FilePath $exePath',
      '  }',
      '} else {',
      '  Write-Log "silent update failed, launching interactive installer"',
      '  try {',
      '    Start-Process -FilePath $installerPath',
      '  } catch {',
      '    Write-Log "interactive installer launch failed err=$($_.Exception.Message)"',
      '  }',
      '}',
      'Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue'
    ].join('\r\n')
    // UTF-8 BOM 确保 Windows PowerShell 5.1 正确识别中文路径
    fs.writeFileSync(ps1Path, '\uFEFF' + ps1, 'utf8')

    spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden',
      '-File', ps1Path
    ], {detached: true, stdio: 'ignore'}).unref()
  } else {
    // 非 Windows：直接启动安装包，由系统包管理器处理
    spawn(filePath, [], {detached: true, stdio: 'ignore'}).unref()
  }
  return true
}

function openReleasePage (url) {
  if (url) shell.openExternal(url)
}

function registerUpdateHandlers () {
  IpcMainUtil.on(IpcChannel.checkUpdate, async () => {
    try {
      const result = await checkUpdate()
      IpcMainUtil.sendToAll(IpcChannel.checkUpdateReply, true, result)
    } catch (e) {
      IpcMainUtil.sendToAll(IpcChannel.checkUpdateReply, false, {message: e.message || '检查更新失败'})
    }
  })

  IpcMainUtil.on(IpcChannel.downloadUpdate, async (event, downloadUrl, assetName, expectedSha512) => {
    try {
      const filePath = await downloadUpdate(downloadUrl, assetName, expectedSha512)
      IpcMainUtil.sendToAll(IpcChannel.downloadUpdateReply, true, filePath)
    } catch (e) {
      IpcMainUtil.sendToAll(IpcChannel.downloadUpdateReply, false, {message: e.message || '下载更新失败'})
    }
  })

  IpcMainUtil.on(IpcChannel.cancelUpdateDownload, () => {
    cancelActiveDownload()
  })

  IpcMainUtil.on(IpcChannel.installUpdate, (event, filePath) => {
    try {
      installUpdate(filePath)
      app.exit(0)
    } catch (e) {
      IpcMainUtil.sendToAll(IpcChannel.downloadUpdateReply, false, {message: e.message || '安装更新失败'})
    }
  })
}

export {
  checkUpdate,
  registerUpdateHandlers,
  openReleasePage,
  isNewer,
  parseVersion,
  parseLatestYml,
  parseLatestVersion,
  parseAssetLink
}
