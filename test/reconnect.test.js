const test = require('node:test')
const assert = require('node:assert/strict')

// 复制 record-manager 的退避算法做纯逻辑验证
function computeReconnectBackoff (state, recordId, durationMs, now) {
  const MIN_DURATION = 2 * 60 * 1000
  const BASE = 30 * 1000
  const MAX = 5 * 60 * 1000
  let info = state[recordId] || {failures: 0, lastFailTime: 0}
  if (now - info.lastFailTime > 10 * 60 * 1000) info.failures = 0
  if (durationMs >= MIN_DURATION) {
    info.failures = 0
  } else {
    info.failures += 1
  }
  info.lastFailTime = now
  state[recordId] = info
  return info.failures === 0 ? BASE : Math.min(BASE * info.failures, MAX)
}

test('偶发长时录制中断只做基础退避并重置计数', () => {
  const state = {}
  const now = 1000000
  const b = computeReconnectBackoff(state, 'r1', 10 * 60 * 1000, now)
  assert.equal(b, 30000)
  assert.equal(state.r1.failures, 0)
})

test('连续短时中断退避逐步增大', () => {
  const state = {}
  let now = 1000000
  assert.equal(computeReconnectBackoff(state, 'r2', 5000, now), 30000) // 第1次
  now += 40000
  assert.equal(computeReconnectBackoff(state, 'r2', 5000, now), 60000) // 第2次
  now += 70000
  assert.equal(computeReconnectBackoff(state, 'r2', 5000, now), 90000) // 第3次
})

test('退避有5分钟上限', () => {
  const state = {}
  let now = 1000000
  for (let i = 0; i < 20; i++) {
    computeReconnectBackoff(state, 'r3', 1000, now)
    now += 30000
  }
  assert.equal(computeReconnectBackoff(state, 'r3', 1000, now), 300000)
})

test('间隔很久后重新中断会重置计数', () => {
  const state = {}
  let now = 1000000
  computeReconnectBackoff(state, 'r4', 1000, now)
  assert.equal(state.r4.failures, 1)
  now += 11 * 60 * 1000 // 超过10分钟
  computeReconnectBackoff(state, 'r4', 1000, now)
  assert.equal(state.r4.failures, 1) // 重置后重新计为1
})

function handleEndBackoff (state, recordId, durationMs, isManualStop, now) {
  const isShortUnexpectedEof = !isManualStop && durationMs < 2 * 60 * 1000
  if (isShortUnexpectedEof) {
    return computeReconnectBackoff(state, recordId, durationMs, now)
  }
  delete state[recordId]
  return 0
}

function canResumeCandidate (candidate, targetFormat, targetQualityCode, minSize = 1024) {
  if (!candidate) return false
  if (candidate.status !== 2 && candidate.status !== -1) return false
  if (candidate.size < minSize) return false
  if (candidate.format && candidate.format !== targetFormat) return false
  if (targetQualityCode && candidate.qualityCode && candidate.qualityCode !== targetQualityCode) return false
  return true
}

test('非主动短时 EOF 同样触发退避', () => {
  const state = {}
  const b1 = handleEndBackoff(state, 'r5', 5000, false, 1000000)
  const b2 = handleEndBackoff(state, 'r5', 5000, false, 1040000)
  assert.equal(b1, 30000)
  assert.equal(b2, 60000)
})

test('主动停止短时录制不退避并清除计数', () => {
  const state = {}
  handleEndBackoff(state, 'r6', 5000, false, 1000000)
  assert.equal(state.r6.failures, 1)
  const b = handleEndBackoff(state, 'r6', 3000, true, 1010000)
  assert.equal(b, 0)
  assert.equal(state.r6, undefined)
})

test('续录候选匹配允许异常中断但拒绝格式或画质不一致', () => {
  assert.equal(canResumeCandidate({status: -1, size: 4096, format: 'flv', qualityCode: 'LG'}, 'flv', 'LG'), true)
  assert.equal(canResumeCandidate({status: 2, size: 4096, format: 'flv', qualityCode: 'LG'}, 'flv', 'LG'), true)
  assert.equal(canResumeCandidate({status: -1, size: 512, format: 'flv', qualityCode: 'LG'}, 'flv', 'LG'), false)
  assert.equal(canResumeCandidate({status: 2, size: 4096, format: 'mp4', qualityCode: 'LG'}, 'flv', 'LG'), false)
  assert.equal(canResumeCandidate({status: 2, size: 4096, format: 'flv', qualityCode: 'GQ'}, 'flv', 'LG'), false)
})

function isLocalFatalFfmpegError (errMsg) {
  return /No space left on device|ENOSPC|Permission denied|EACCES|Invalid argument|Unable to find a suitable output format|Read-only file system/i.test(errMsg || '')
}

function isStreamEndedFfmpegError (errMsg) {
  return /404 Not Found|410 Gone|code 3419392776/i.test(errMsg || '')
}

function classifyFfmpegError ({errMsg, hasValidFile, isManualStop, isBackgroundCheck}) {
  const isLocalFatal = isLocalFatalFfmpegError(errMsg)
  const isStreamEnded = isStreamEndedFfmpegError(errMsg)
  if (!hasValidFile && isBackgroundCheck && isStreamEnded) return 'drop'
  if (isManualStop || (hasValidFile && !isLocalFatal)) return 'success'
  return 'failed'
}

test('录出有效文件后遇到404关播判定为success', () => {
  assert.equal(classifyFfmpegError({
    errMsg: 'ffmpeg exited with code 3419392776: Server returned 404 Not Found',
    hasValidFile: true,
    isManualStop: false,
    isBackgroundCheck: true
  }), 'success')
})

test('录出有效文件但磁盘空间不足仍判定为failed', () => {
  assert.equal(classifyFfmpegError({
    errMsg: 'av_interleaved_write_frame(): No space left on device',
    hasValidFile: true,
    isManualStop: false,
    isBackgroundCheck: true
  }), 'failed')
})

test('后台自动检查启动即404且无有效文件时丢弃空记录', () => {
  assert.equal(classifyFfmpegError({
    errMsg: 'Server returned 404 Not Found',
    hasValidFile: false,
    isManualStop: false,
    isBackgroundCheck: true
  }), 'drop')
})

test('手动点击录制启动即404且无有效文件时仍判定为failed', () => {
  assert.equal(classifyFfmpegError({
    errMsg: 'Server returned 404 Not Found',
    hasValidFile: false,
    isManualStop: false,
    isBackgroundCheck: false
  }), 'failed')
})
