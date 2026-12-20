'use strict'

import {app, BrowserWindow, Menu, Tray} from 'electron'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import express from 'express'
import bodyParser from 'body-parser'
import axios from 'axios'

import IpcMainUtil from '../helper/ipcMainUtil'
import IpcChannel from '../helper/IpcChannel'
import {registerUpdateHandlers} from './updater'
import {registerStripchatRoutes} from './stripchat-proxy'
import {getAppName, getGatewayExchangeServerPort} from '../helper'
import '../helper/safe-url'
/**
 * Set `__static` path to static files in production
 * https://simulatedgreg.gitbooks.io/electron-vue/content/en/using-static-assets.html
 */
global.__static = process.env.NODE_ENV === 'development'
  ? path.join(__dirname, '../../static')
  : path.join(__dirname, '/static').replace(/\\/g, '\\\\')
// 全局错误捕捉
const errorHandler = (err) => {
  const detail = (err && err.stack) ? err.stack : String(err)
  console.error('uncaught', detail)
  try {
    const logDir = app && app.isReady() ? app.getPath('userData') : process.cwd()
    fs.writeFileSync(path.join(logDir, `uncaught-${Date.now()}.log`), detail)
  } catch (writeErr) {
    console.error('failed to write uncaught log:', writeErr)
  }
}
process.on('uncaughtException', errorHandler)
process.on('unhandledRejection', errorHandler)

let mainWindow
let tray = null
let closeFallbackTimer = null
let ipcRegistered = false
const winURL = process.env.NODE_ENV === 'development'
  ? `http://localhost:9080`
  : `file://${__dirname}/index.html`
// 单例模式（Electron >= 4 的 API）
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
}

// 本地代理的启动令牌，renderer 进程通过环境变量继承
process.env.MPLVR_GATEWAY_TOKEN = crypto.randomBytes(24).toString('hex')

/**
 * 斗鱼签名代码是动态混淆的，放到无 Node 权限的隐藏窗口里执行，
 * 避免在主进程/renderer 里运行不可信脚本。
 */
function evaluateDouyuSign (rid, code, did, t10) {
  return new Promise(resolve => {
    let done = false
    let timer = null
    let win = null
    const finish = (success, data) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      if (win && !win.isDestroyed()) win.destroy()
      IpcMainUtil.sendToRenderer(mainWindow, IpcChannel.getDouyuSignReply, rid, success, data)
      resolve()
    }
    timer = setTimeout(() => finish(false, null), 20000)
    try {
      win = new BrowserWindow({
        show: false,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          enableRemoteModule: false
        }
      })
      win.loadURL('about:blank').then(async () => {
        const cryptoSource = fs.readFileSync(path.join(global.__static, 'crypto-js.js'), 'utf8')
        await win.webContents.executeJavaScript(cryptoSource)
        const result = await win.webContents.executeJavaScript(
          `${code}\n;ub98484234(${JSON.stringify(rid)},${JSON.stringify(did)},${JSON.stringify(t10)})`
        )
        finish(true, result)
      }).catch(() => finish(false, null))
    } catch (e) {
      finish(false, null)
    }
  })
}

/**
 * 抖音直播页现在把流地址藏在 RSC/HTML 中，直接从 DOM 文本里提取清晰度映射。
 * 该函数会被序列化后在隐藏窗口里执行，不能引用外部变量。
 */
function extractDouyinStreamsFromDom () {
  const html = document.documentElement.outerHTML || ''
  const re = /["\\]+(FULL_HD1|HD1|SD1|SD2)["\\]+\s*[:=]\s*["\\]+(https?:\/\/[^"\\]+)/g
  const streams = {}
  let match
  while ((match = re.exec(html)) !== null) {
    streams[match[1]] = match[2]
      .replace(/\\\//g, '/')
      .replace(/\\u0026/g, '&')
      .replace(/&amp;/g, '&')
  }
  // 主播昵称：document.title 就是当前直播间标题，最可靠
  let nickname = ''
  if (document.title) {
    nickname = document.title
      .replace(/的直播间.*$/, '')
      .replace(/\s*[-—|]\s*抖音.*$/, '')
      .replace(/^直播中\s*[-—:]?\s*/, '')
      .trim()
    if (nickname.length > 64) nickname = ''
  }
  // title 是验证码页等无效内容时，退回 RSC 数据里的 nickname
  if (!nickname || /验证码|抖音-记录|抖音官网/.test(nickname)) {
    const nickMatch = /\\?"nickname\\?"\s*:\s*\\?"([^"\\]{1,64})\\?"/.exec(html)
    if (nickMatch) nickname = nickMatch[1].replace(/\\u0026/g, '&')
  }
  return JSON.stringify({streams: streams, nickname: nickname})
}

const douyinStreamScript = '(' + extractDouyinStreamsFromDom.toString() + ')()'

/**
 * 只有抓到真实流地址才算成功；空 streams 说明数据还没渲染或遇到验证码
 */
function parseDouyinResult (result) {
  try {
    const data = JSON.parse(result)
    if (data && data.streams && Object.keys(data.streams).length > 0) return data
  } catch (e) {
    // 忽略解析错误
  }
  return null
}

function createWindow () {
  /**
   * Initial window options
   */
  mainWindow = new BrowserWindow({
    height: 830,
    useContentSize: true,
    width: 1680,
    show: false,
    icon: path.join(__dirname, 'static/icon32.ico'),
    webPreferences: {
      // 恢复同源策略；所有跨域请求改走带令牌的主进程代理
      webSecurity: true,
      // 本应用依赖 remote/fs/fluent-ffmpeg，renderer 需要 Node 能力
      nodeIntegration: true,
      contextIsolation: false,
      enableRemoteModule: true
    }
  })
  mainWindow.appTray = tray
  // 隐藏 Electron 默认的 File/Edit/View/Window/Help 菜单栏
  mainWindow.setMenu(null)
  // 打开开发者工具（调试使用）
  // mainWindow.webContents.openDevTools()
  mainWindow.loadURL(winURL)

  mainWindow.on('ready-to-show', () => {
    mainWindow.setTitle(getAppName())
    // mainWindow.webContents.openDevTools()
    mainWindow.show()
  })
  mainWindow.on('close', event => {
    if (closeFallbackTimer) return
    // 通知 renderer 停止任务并自行退出；如果 renderer 已崩溃或没有响应，
    // 3 秒后强制销毁窗口，避免出现关不掉的“僵尸窗口”。
    // renderer 收到 stopAllTasks 后会回传 stopAllTasksAck 取消该定时器，
    // 避免打断退出确认弹窗或正在进行的优雅停录/续录合并。
    event.preventDefault()
    IpcMainUtil.stopAllTasks()
    closeFallbackTimer = setTimeout(() => {
      closeFallbackTimer = null
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.destroy()
      }
    }, 3000)
  })
  mainWindow.on('closed', () => {
    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer)
      closeFallbackTimer = null
    }
    tray = null
    mainWindow = null
  })
}

function registerIpcHandlers () {
  if (ipcRegistered) return
  ipcRegistered = true

  // renderer 已响应关闭事件，取消无响应兜底强杀定时器
  IpcMainUtil.on(IpcChannel.stopAllTasksAck, () => {
    if (closeFallbackTimer) {
      clearTimeout(closeFallbackTimer)
      closeFallbackTimer = null
    }
  })

  // 斗鱼动态签名（浏览器沙箱内执行）
  IpcMainUtil.on(IpcChannel.getDouyuSign, async (event, rid, code, did, t10) => {
    await evaluateDouyuSign(rid, code, did, t10)
  })

  // 检查更新 / 下载 / 安装
  registerUpdateHandlers()

  // 抖音过验证码弹窗
  let browserWindow = null
  let activeDouyinFinish = null
  // 接收renderer事件，抖音获取房间信息
  IpcMainUtil.on(IpcChannel.getDouyinRoomData, (event, url) => {
    let replied = false
    let timeoutTimer = null
    let hasSetShowWindowDelay = false

    const finish = (success, data) => {
      if (replied) return
      replied = true
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (activeDouyinFinish === finish) activeDouyinFinish = null
      if (browserWindow && !browserWindow.isDestroyed()) {
        browserWindow.destroy()
      }
      browserWindow = null
      IpcMainUtil.sendToRenderer(mainWindow, IpcChannel.getDouyinRoomDataReply, url, success, data)
    }

    try {
      if (activeDouyinFinish) {
        activeDouyinFinish(false)
      } else if (browserWindow && !browserWindow.isDestroyed()) {
        browserWindow.destroy()
        browserWindow = null
      }
      activeDouyinFinish = finish

      const win = new BrowserWindow({
        parent: mainWindow,
        height: 600,
        width: 1000,
        show: false,
        title: '抖音验证 - 请在此窗口完成验证后关闭',
        // 该窗口会加载第三方页面：禁用 Node 与远程模块
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          enableRemoteModule: false
        }
      })
      browserWindow = win

      // 数据渲染需要时间，轮询重试直到拿到流地址
      const pollStreamData = (attemptsLeft) => {
        if (replied || win.isDestroyed() || attemptsLeft <= 0) return
        win.webContents.executeJavaScript(douyinStreamScript, true).then((result) => {
          if (replied) return
          const data = parseDouyinResult(result)
          if (data) {
            finish(true, JSON.stringify(data))
            return
          }
          if (win.isDestroyed()) return
          if (!hasSetShowWindowDelay && attemptsLeft <= 6) {
            // 仍未拿到数据，显示窗口让用户通过验证码
            win.show()
            hasSetShowWindowDelay = true
          }
          setTimeout(() => pollStreamData(attemptsLeft - 1), 800)
        }).catch(() => {
          if (!replied && !win.isDestroyed()) {
            setTimeout(() => pollStreamData(attemptsLeft - 1), 800)
          }
        })
      }
      win.loadURL(url)
      win.webContents.on('dom-ready', () => {
        // 页面刷新会重新触发，避免重复轮询
        if (!hasSetShowWindowDelay && !win.__douyinPolling) {
          win.__douyinPolling = true
          pollStreamData(15)
        }
      })
      win.on('close', (closeEvent) => {
        if (replied) return
        closeEvent.preventDefault()
        win.webContents.executeJavaScript(douyinStreamScript, true).then((result) => {
          const data = parseDouyinResult(result)
          if (data) {
            finish(true, JSON.stringify(data))
          } else {
            finish(false)
          }
        }).catch(() => {
          finish(false)
        })
      })
      // 超时未响应关闭窗口，返回失败
      timeoutTimer = setTimeout(() => {
        finish(false)
      }, 60000)
    } catch (e) {
      finish(false)
    }
  })
}

function createTray () {
  tray = new Tray(path.join(__static, getTrayImageFileName()))
  let menu = Menu.buildFromTemplate([
    {
      label: '显示/隐藏 窗口',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show()
        }
      }
    }
  ])
  tray.setContextMenu(menu)
  tray.setToolTip(getAppName())
  tray.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
  })
}

function getTrayImageFileName () {
  switch (process.platform) {
    case 'win32':
      return 'tray.ico'
    case 'darwin':
    case 'linux':
    default:
      return 'tray.png'
  }
}

function isTransientNetworkError (err) {
  if (!err) return false
  const code = err.code || ''
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'ERR_SOCKET_CLOSED', 'ECONNABORTED'].includes(code)) {
    return true
  }
  return /timeout|socket hang up|ECONNRESET/i.test(err.message || '')
}

/**
 * 手动跟随重定向，确保每一跳都经过目标地址校验，避免公网地址跳转到内网；
 * 对幂等的 GET 请求在遇到瞬时网络错误时自动重试 1 次。
 */
async function requestSafe (config, redirectsLeft = 3, networkRetriesLeft = 1) {
  let res
  try {
    res = await axios.request({...config, maxRedirects: 0, validateStatus: () => true})
  } catch (err) {
    const method = String(config.method || 'get').toLowerCase()
    if (method === 'get' && networkRetriesLeft > 0 && isTransientNetworkError(err)) {
      await new Promise(resolve => setTimeout(resolve, 500))
      return requestSafe(config, redirectsLeft, networkRetriesLeft - 1)
    }
    throw err
  }
  const status = res.status
  const location = res.headers && res.headers.location
  if (location && [301, 302, 303, 307, 308].includes(status)) {
    if (redirectsLeft <= 0) throw new Error('Too many redirects')
    const nextUrl = new URL(location, config.url).toString()
    if (!global.__MPLVR_HELPERS.isSafeTargetUrl(nextUrl)) throw new Error('Redirect target not allowed')
    const switchToGet = status === 303 && config.method !== 'get'
    return requestSafe({
      ...config,
      url: nextUrl,
      method: switchToGet ? 'get' : config.method,
      data: switchToGet ? undefined : config.data
    }, redirectsLeft - 1, networkRetriesLeft)
  }
  return res
}

function startGatewayExchangeServer () {
  // 内嵌服务支持修改 UA / 携带 Cookie
  const expressServer = express()
  expressServer.use((req, res, next) => {
    // 只允许来自 file:// 页面（Origin: null）及开发服务器的请求
    const origin = req.headers.origin
    const isDevOrigin = process.env.NODE_ENV === 'development' && origin === 'http://localhost:9080'
    const isAllowed = !origin || origin === 'null' || origin.startsWith('file://') || isDevOrigin
    if (!isAllowed) {
      res.status(403).send('Forbidden origin')
      return
    }
    res.header('Access-Control-Allow-Origin', origin || 'null')
    res.header('Access-Control-Allow-Methods', 'GET,POST')
    res.header('Access-Control-Allow-Headers', 'Content-Type,X-MPLVR-Token')
    if (req.method === 'OPTIONS') {
      res.status(204).end()
      return
    }
    next()
  })
  expressServer.use(bodyParser.json({limit: '2mb'}))
  expressServer.post('/gateway/exchange', async (req, res) => {
    if (req.headers['x-mplvr-token'] !== process.env.MPLVR_GATEWAY_TOKEN) {
      res.status(401).send('Unauthorized')
      return
    }
    const config = req.body && req.body.config
    if (!config || typeof config.url !== 'string') {
      res.status(400).send('Invalid request')
      return
    }
    const method = String(config.method || 'get').toLowerCase()
    if (method !== 'get' && method !== 'post') {
      res.status(400).send('Method not allowed')
      return
    }
    if (!global.__MPLVR_HELPERS.isSafeTargetUrl(config.url)) {
      res.status(400).send('Target URL not allowed')
      return
    }
    try {
      const axiosRes = await requestSafe({
        ...config,
        method,
        timeout: 20000,
        validateStatus: () => true
      })
      const responseUrl = axiosRes.request && axiosRes.request.res && axiosRes.request.res.responseUrl
      res.status(200).json({
        status: axiosRes.status,
        statusText: axiosRes.statusText,
        headers: axiosRes.headers,
        data: axiosRes.data,
        responseURL: responseUrl || config.url
      })
    } catch (e) {
      const errorResponse = e.response || {}
      res.status(200).json({
        status: errorResponse.status || 500,
        statusText: e.message,
        headers: errorResponse.headers || {},
        data: errorResponse.data !== undefined ? errorResponse.data : e.message,
        responseURL: config.url,
        error: true
      })
    }
  })
  // Stripchat Mouflon 解密代理
  registerStripchatRoutes(expressServer)

  const server = expressServer.listen(getGatewayExchangeServerPort(), '127.0.0.1')
  server.on('error', err => {
    console.error('Gateway server error:', err)
  })
}

function init () {
  if (tray) {
    // 如果已存在托盘，销毁后再创建
    tray.destroy()
  }
  registerIpcHandlers()
  createTray()
  createWindow()
  startGatewayExchangeServer()
}
// 使用通知必填
app.setAppUserModelId(getAppName())

app.on('ready', init)

app.on('window-all-closed', (e) => {
  if (tray) {
    // 销毁托盘，防止多次启动后关闭未及时销毁
    tray.destroy()
  }
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow()
  }
})

/**
 * Auto Updater
 *
 * Uncomment the following code below and install `electron-updater` to
 * support auto updating. Code Signing with a valid certificate is required.
 * https://simulatedgreg.gitbooks.io/electron-vue/content/en/using-electron-builder.html#auto-updating
 */

/*
import { autoUpdater } from 'electron-updater'

autoUpdater.on('update-downloaded', () => {
  autoUpdater.quitAndInstall()
})

app.on('ready', () => {
  if (process.env.NODE_ENV === 'production') autoUpdater.checkForUpdates()
})
 */
