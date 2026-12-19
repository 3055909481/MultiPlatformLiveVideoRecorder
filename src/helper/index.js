const { version, build } = require('../../package.json')

export const winURL = process.env.NODE_ENV === 'development'
  ? `http://localhost:9080`
  : `file://${__dirname}/index.html`

/**
 * @param time 单位ms
 * @return {Promise<unknown>}
 */
export function sleep (time) {
  return new Promise(resolve => setTimeout(resolve, time))
}

/**
 * 根据不同平台移除路径非法字符
 * @param str
 * @return {string|*}
 */
export function illegalPathCharRemove (str) {
  if (typeof str !== 'string') return str
  // eslint-disable-next-line no-control-regex
  str = str.replace(/[\x00-\x1f]/g, '')
  switch (process.platform) {
    case 'win32':
      str = str.replace(/[<>:"|?*./\\]/g, '')
      str = str.replace(/[. ]+$/, '')
      if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(str)) {
        str = '_' + str
      }
      break
    case 'linux':
      str = str.replace(/[./]/g, '')
      break
    case 'darwin':
      str = str.replace(/[:/]/g, '')
      break
  }
  if (str.length > 120) {
    str = str.slice(0, 120).replace(/[. ]+$/, '')
  }
  return str
}

export function getAppName () {
  return `${build.productName} - v${version}`
}

export function getProductVersion () {
  return version
}

export function getProductName () {
  return build.productName
}

export function getGatewayExchangeServerPort () {
  return process.env.NODE_ENV === 'development' ? 31091 : 32999
}

/**
 * 本地代理令牌，由主进程启动时写入环境变量，renderer 进程继承
 */
export function getGatewayToken () {
  return process.env.MPLVR_GATEWAY_TOKEN || ''
}
