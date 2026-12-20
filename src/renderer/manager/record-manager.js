import Vue from 'vue'
import log from '../config/log'
import livePlatform from '../live-platform/index'
import ffmpeg from 'fluent-ffmpeg'
import path from 'path'
import fs from 'fs'
import {illegalPathCharRemove, sleep} from '../../helper'
import {getSettings} from '../config/settings'
// import store from '../../main/store'

const recordManager = new Vue({
  functional: true,
  data () {
    return {
      hasInit: false,
      recordStatus: {
        checking: -1,
        waitToCheck: 0,
        recording: 1
      },
      recordHistoryStatus: {
        failed: -1,
        unexpectedExit: 0,
        recording: 1,
        success: 2
      },
      // queue: [],
      // recordQueueIndex: {},
      stopCallbackMap: {},
      // 正在检查中的任务锁：{recordId: true}
      checkingMap: {},
      // 当前活跃录制的实际开始时间戳（毫秒）：{recordId: timestamp}
      recordingStartTimeMap: {},
      // 用户主动停止或自动分片停止标记：{recordId: true}
      manualStopMap: {},
      // 停止录制超时强杀定时器：{recordId: timerId}
      stopForceTimers: {},
      // 最近一次异常/退避信息（供 UI 展示）：{recordId: {message, retryAt, updatedAt}}
      lastErrorMap: {},
      // 录制异常中断的退避信息：{recordId: {failures, lastFailTime}}
      reconnectBackoff: {},
      // 续录状态：{recordId: {targetPath, tempPath}}
      resumeState: {},
      // 设为false关闭自动扫描检查录制
      checkRunning: true,
      // 检查扫描窗口（ms）
      checkScanWindow: 1000,
      // 全局设置
      globalSettings: {
        defaultOuPutDir: null
      },
      statusChangeListener: null
    }
  },
  created () {
    this._readyResolve = null
    this._readyPromise = new Promise(resolve => {
      this._readyResolve = resolve
    })
  },
  mounted () {
    console.log(this.$dbs.record.filename)
  },
  methods: {
    waitForReady (timeoutMs = 10000) {
      return Promise.race([
        this._readyPromise || Promise.resolve(),
        sleep(timeoutMs)
      ])
    },
    getRecordingStartTime (recordId) {
      return this.recordingStartTimeMap[recordId] || null
    },
    getTaskRetryInfo (recordId) {
      return this.lastErrorMap[recordId] || null
    },
    isStopping (recordId) {
      return !!this.manualStopMap[recordId]
    },
    async init () {
      log.info('初始化录制管理')
      if (!this.hasInit) {
        // 防止多次加载导致正在正常录制任务重置
        this.hasInit = true
      } else {
        return
      }
      try {
        await this.fixDatabase()
      } finally {
        if (this._readyResolve) {
          this._readyResolve()
          this._readyResolve = null
        }
      }
      // 获取全局设置
      const gSettings = await getSettings()
      if (gSettings) {
        // 如果有设置则使用，否则使用默认设置
        this.globalSettings = gSettings
      }
      while (this.checkRunning) {
        // 自动检查由每个录制任务自己的 settings.autoCheck 控制，不再有全局开关
        try {
          // 查询自动检查且未正在录制的记录
          const records = await this.$dbs.record._find_({'settings.autoCheck': true, status: {$ne: this.recordStatus.recording}}).catch(e => {
            log.error('获取自动检查录制列表失败')
          })
          if (!records || records.length === 0) {
            // 无自动检查的录制任务，1秒后再次扫描
            await sleep(this.checkScanWindow)
            continue
          }
          // 运行时防护：同一平台+同一主播只让一个任务检查，避免重复任务互相冲突
          // （即使启动时去重因故未清理干净，也能防止并发录制产生碎片）
          const seenUser = {}
          const deduped = []
          for (const r of records) {
            const code = r.platform && r.platform.code
            const uid = r.user && (r.user.id != null ? r.user.id : r.user.name)
            const key = code + '|' + uid
            if (seenUser[key]) continue
            seenUser[key] = true
            deduped.push(r)
          }
          for (const record of deduped) {
            if (this.stopCallbackMap[record._id] || this.checkingMap[record._id]) {
              // 正在录制或检查中，跳过
              continue
            }
            // 录制任务设置的检查窗口（间隔）时间
            const checkWindow = Number(record.settings.checkWindow)
            if (!record.lastCheckTime || new Date().getTime() > record.lastCheckTime.getTime() + (checkWindow * 1000)) {
              // 当前时间大于上次检查时间+检查窗口，检查并启动录制
              this.checkAndStartRecord(record._id)
            }
          }
          // 1秒后再次扫描
          await sleep(this.checkScanWindow)
        } catch (e) {
          log.error('录制检查出错:' + e.message)
          await sleep(this.checkScanWindow)
        }
      }
    },
    async fixDatabase () {
      // 只重置上次退出时仍处于「检查中/录制中」的残留状态，不改动正常等待中的任务
      await this.$dbs.record._update_({
        status: {$in: [this.recordStatus.checking, this.recordStatus.recording]}
      }, {$set: {status: this.recordStatus.waitToCheck}}, {multi: true})
      // 修复上次意外退出时卡在「录制中」的历史记录：
      // 文件完好(存在且非空)说明录制其实成功了，只是没走到 end 回调，
      // 用文件最后修改时间作为结束时间恢复为成功；否则才标记为录制异常。
      await this.fixStuckRecordings()
      // 清理同一平台+同一主播的重复任务（历史遗留），只保留最早创建的一条
      await this.dedupeRecords()
    },
    /**
     * 修复意外退出遗留的「录制中」历史记录。
     * 续录会复用同一条记录并临时清空结束时间，若此时软件退出，记录会永久卡在录制中。
     * 文件实际已录好时不应误标为异常。
     */
    async fixStuckRecordings () {
      try {
        const stuck = await this.$dbs.recordHistory._find_({status: this.recordHistoryStatus.recording})
        if (!stuck || stuck.length === 0) return
        let recovered = 0
        const checkedDirs = {}
        const staleThresholdMs = 5 * 60 * 1000
        const now = Date.now()
        for (const h of stuck) {
          const p = h.file && h.file.absolutePath
          if (p) {
            const dir = path.dirname(p)
            if (!checkedDirs[dir]) {
              checkedDirs[dir] = true
              try {
                if (fs.existsSync(dir)) {
                  const entries = fs.readdirSync(dir)
                  for (const entry of entries) {
                    if (/\.concat\.txt$/i.test(entry) || /\.merged\.[^.]+$/i.test(entry)) {
                      const tempFile = path.join(dir, entry)
                      try {
                        const stat = fs.statSync(tempFile)
                        if (now - stat.mtimeMs > staleThresholdMs) {
                          fs.unlinkSync(tempFile)
                        }
                      } catch (e2) {}
                    }
                  }
                }
              } catch (e2) {}
            }
          }
          let ok = false
          let mtime = null
          try {
            if (p && fs.existsSync(p) && fs.statSync(p).size > 1024) {
              mtime = fs.statSync(p).mtime
              ok = !!mtime
            }
          } catch (e) { ok = false }
          if (ok) {
            // 文件完好：恢复为成功，结束时间取文件最后写入时间
            await this.$dbs.recordHistory._update_({_id: h._id}, {
              $set: {status: this.recordHistoryStatus.success, stopRecordTime: mtime, errorMessage: null}
            }, {})
            recovered++
          } else {
            // 文件缺失/为空：才真的标记为异常
            await this.$dbs.recordHistory._update_({_id: h._id}, {
              $set: {status: this.recordHistoryStatus.unexpectedExit, stopRecordTime: new Date()}
            }, {})
          }
        }
        if (recovered > 0) console.log(`[修复] 恢复了 ${recovered} 条意外退出但文件完好的录制记录`)
      } catch (e) {
        // 兜底：出错时按老逻辑全部标记异常，避免卡死
        await this.$dbs.recordHistory._update_({status: this.recordHistoryStatus.recording}, {$set: {status: this.recordHistoryStatus.unexpectedExit, stopRecordTime: new Date()}}, {multi: true})
      }
    },
    /**
     * 自动去重：同平台 + 同主播(user.id) 只保留一个录制任务，删除其余。
     * 重复任务会同时监控同一直播、互相冲突，产生大量短片段。
     */
    async dedupeRecords () {
      try {
        const all = await this.$dbs.record._find_({})
        if (!all || all.length === 0) return
        const groups = {}
        for (const r of all) {
          const code = r.platform && r.platform.code
          const uid = r.user && (r.user.id != null ? r.user.id : r.user.name)
          if (!code || !uid) continue
          const key = code + '|' + uid
          if (!groups[key]) groups[key] = []
          groups[key].push(r)
        }
        // 配置签名：只删除配置完全相同的重复项，避免误删用户有意保留的不同配置
        const signature = r => {
          const s = r.settings || {}
          const q = s.preferenceQuality || {}
          const c = s.preferenceChannel || {}
          return JSON.stringify([
            s.autoCheck, s.checkWindow, s.fileFormat, s.autoFragment, s.fragmentLength,
            q.code, c.code
          ])
        }
        let removed = 0
        for (const key of Object.keys(groups)) {
          const list = groups[key]
          if (list.length <= 1) continue
          // 按创建时间升序，保留最早的一条
          // 兼容 nedb 的日期格式 {"$$date": 时间戳}
          const ts = v => {
            if (!v) return 0
            if (v && typeof v === 'object' && v.$$date) return new Date(v.$$date).getTime()
            const n = new Date(v).getTime()
            return Number.isFinite(n) ? n : 0
          }
          list.sort((a, b) => ts(a.createTime) - ts(b.createTime))
          const keptSig = signature(list[0])
          for (let i = 1; i < list.length; i++) {
            // 配置不同的保留（可能是用户有意的多配置）
            if (signature(list[i]) !== keptSig) continue
            if (this.stopCallbackMap[list[i]._id]) this.stopRecord(list[i]._id)
            await this.$dbs.record._remove_({_id: list[i]._id}, {})
            removed++
          }
        }
        if (removed > 0) console.log(`[去重] 清理了 ${removed} 个配置完全相同的重复录制任务`)
      } catch (e) {
        console.log('去重失败:', e.message)
      }
    },
    async fixUnexpectedRecordHistory () {
      try {
        const docs = await this.$dbs.recordHistory._find_({status: this.recordHistoryStatus.unexpectedExit})
        if (docs && docs.length > 0) {
          // 调用ffmpeg补齐关键帧
        }
      } catch (e) {
        console.log('修复意外退出导致损坏的录制文件失败: ' + e.message)
      }
    },
    newStatusChangeListener () {
      // start/end 只有开播才调用
      const changeListener = {
        startCheck: null,
        endCheck: null,
        start: null,
        doing: null,
        end: null,
        error: null,
        onStartCheck: function (call) {
          this.startCheck = call
          return changeListener
        },
        onEndCheck: function (call) {
          this.endCheck = call
          return changeListener
        },
        onStart: function (call) {
          this.start = call
          return changeListener
        },
        onDoing: function (call) {
          this.doing = call
          return changeListener
        },
        onEnd: function (call) {
          this.end = call
          return changeListener
        },
        onError: function (call) {
          this.error = call
          return changeListener
        }
      }
      return changeListener
    },
    getStatusChangeListenerHandler (listener) {
      return {
        startCheck: function (options, record) {
          if (listener && listener.startCheck) {
            if (!options) {
              options = {}
            }
            listener.startCheck(options, record)
          }
        },
        endCheck: function (options, record, isLive, continueRecord) {
          if (listener && listener.endCheck) {
            if (!options) {
              options = {}
            }
            continueRecord = continueRecord != null ? continueRecord : isLive
            listener.endCheck(options, record, isLive, continueRecord)
          }
        },
        start: function (options, record, recordHistory) {
          if (listener && listener.start) {
            if (!options) {
              options = {}
            }
            listener.start(options, record, recordHistory)
          }
        },
        doing: function (options, record, recordHistory) {
          if (listener && listener.doing) {
            if (!options) {
              options = {}
            }
            listener.doing(options, record, recordHistory)
          }
        },
        end: function (options, record) {
          if (listener && listener.end) {
            if (!options) {
              options = {}
            }
            listener.end(options, record)
          }
        },
        error: function (options, record, e) {
          if (listener && listener.error) {
            if (!options) {
              options = {}
            }
            listener.error(options, record, e)
          }
        }
      }
    },
    setGlobalSettings (globalSettings) {
      this.globalSettings = globalSettings
    },
    getRecordHomePath (record) {
      // 获取平台信息
      const Platform = livePlatform.getPlatform(record.platform.code)
      // 生成文件路径 ${outPutDir}/${platformName}/${userName}
      const fileDir = path.join(record.settings.outPutDir, path.join(illegalPathCharRemove(Platform.platformInfo.name), illegalPathCharRemove(record.user.name)))
      if (!fs.existsSync(fileDir)) {
        fs.mkdirsSync(fileDir)
      }
      return fileDir
    },
    /**
     * 获取正在录制的任务线路名称、清晰度名称
     * @param recordId
     * @return {Promise<unknown>}
     */
    getRecordingQualityAndChannel (recordId) {
      return new Promise(async (resolve, reject) => {
        // 查找最新一条正在录制的记录
        this.$dbs.recordHistory.$find({recordId: recordId, status: this.recordHistoryStatus.recording}).sort({startRecordTime: -1}).limit(1).then((e, docs) => {
          if (e) {
            reject(e)
          } else if (!docs || docs.length === 0) {
            reject(new Error('未找到正在录制的记录'))
          } else {
            resolve({
              qualityName: docs[0].quality.name,
              channelName: docs[0].channel.name
            })
          }
        })
      })
    },
    handlerListener () {
      return this.getStatusChangeListenerHandler(this.statusChangeListener)
    },
    setStatusChangeListener (listener) {
      this.statusChangeListener = listener
    },
    /**
     * 检查并启动录制
     * @param recordId 录制任务id
     * @param options 检查参数，回调时会传回
     * @return {Promise<void>}
     */
    async checkAndStartRecord (recordId, options) {
      if (this.checkingMap[recordId]) {
        return
      }
      this.checkingMap[recordId] = true
      const releaseCheckLock = () => {
        delete this.checkingMap[recordId]
      }
      let record = null
      try {
        // 查询是否正在录制，如是则跳过此次操作并抛出异常提示
        const foundRecords = await this.$dbs.record._find_({_id: recordId})
        record = foundRecords && foundRecords[0]
        if (!record) {
          releaseCheckLock()
          return
        }
        if (record.status === this.recordStatus.recording || this.stopCallbackMap[record._id]) {
          // 不能重复录制
          this.handlerListener().error(options, record, new Error('正在录制中,请勿重复操作'))
          releaseCheckLock()
          return
        }
        // 更新上次检查时间
        this.$dbs.record._update_({_id: record._id}, {$set: {lastCheckTime: new Date()}}, {}).catch(e => {
          if (e) {
            console.log('更新上次检查时间出错: ' + e.message)
          }
        })
        // 检查录制文件存储文件夹是否存在
        if (!fs.existsSync(record.settings.outPutDir)) {
          // 不存在则弹出提示（自动检查也会弹出）
          this.handlerListener().error({showMessage: true}, record, new Error(`路径‘${record.settings.outPutDir}’ 不存在！`))
          releaseCheckLock()
          return
        }
        // 调用开始检查
        this.handlerListener().startCheck(options, record)
        // 获取平台信息
        const Platform = livePlatform.getPlatform(record.platform.code)
        // 获取实例
        const platformRoom = new Platform()
        // 检查开播状态并返回直播流信息
        platformRoom.check(record.user, record.settings.preferenceQuality, record.settings.preferenceChannel).then(async result => {
          try {
            if (!result) {
              // 未开播，调用
              this.handlerListener().endCheck(options, record, false)
              return
            }
            if (this.stopCallbackMap[record._id]) {
              // 已经在录制，放弃本次操作
              this.handlerListener().endCheck(options, record, true, false)
              return
            }
            // 在写入 recordHistory 之前先校验输出格式，避免格式不支持时留下孤立的 recording 记录
            const videoOutPutFormatOptions = Platform.supportVideoOutPutFormats[record.settings.fileFormat]
            if (!videoOutPutFormatOptions) {
              this.handlerListener().error(options, record, Error(`此平台不支持${record.settings.fileFormat}格式视频输出！`))
              return
            }
            this.handlerListener().endCheck(options, record, true)
            if ((await this.$dbs.record._count_({_id: recordId})) <= 0) {
              // 检查过程中任务被删除，放弃
              this.handlerListener().end(options, record)
              return
            }
            // 生成文件路径 ${outPutDir}/${platformName}/${userName}
            const fileDir = path.join(record.settings.outPutDir, path.join(illegalPathCharRemove(Platform.platformInfo.name), illegalPathCharRemove(record.user.name)))
            // 不存在则创建
            fs.mkdirsSync(fileDir)
            const fileName = illegalPathCharRemove(`${new Date().Format('yyyy-MM-dd [HH-mm-ss]')} ${result.title}`) + `.${record.settings.fileFormat}`
            // 输出文件路径
            let outFilePath = path.join(fileDir, fileName)
            let actualOutputPath = outFilePath
            let resumeTarget = null

            // 判断是否可以续录到上次未达分片时长的文件（同时校验格式与清晰度一致性）
            const resumable = await this.findResumableFile(recordId, record.settings, outFilePath, result.quality)
            if (resumable) {
              resumeTarget = resumable.path
              // 续录模式：本次先录到临时文件，结束后合并回目标文件。
              // 注意：临时文件必须保留原扩展名（如 xxx.resuming.flv），否则 ffmpeg 无法推断输出格式而报 EINVAL。
              const ext = path.extname(outFilePath)
              actualOutputPath = outFilePath.slice(0, -ext.length) + '.resuming' + ext
              outFilePath = resumeTarget // 历史记录指向最终的目标文件
              this.resumeState[recordId] = {
                targetPath: resumeTarget,
                tempPath: actualOutputPath,
                targetHistoryId: resumable.historyId,
                prevStopTime: resumable.stopRecordTime || null
              }
              console.log(`续录模式: 临时=${actualOutputPath} 目标=${resumeTarget}`)
            } else {
              delete this.resumeState[recordId]
            }

            if (this.stopCallbackMap[record._id] !== undefined) {
              // 写入历史记录前再次检查并发冲突
              delete this.resumeState[recordId]
              console.log({a: '录制冲突，跳过', b: this.stopCallbackMap})
              return
            }

            // 录制历史记录：
            // - 续录模式：不插入新记录，复用上次那条记录（改回 recording 状态、清空结束时间）。
            //   这样任何时刻历史里对同一个文件都只有一条记录，不会出现"很近的短片段"假象。
            // - 普通模式：插入一条新记录。
            let recordHistoryDoc = null
            let insertHistoryError = null
            if (resumeTarget) {
              // 复用旧记录：状态改回录制中，结束时间清空，更新本次的清晰度/线路
              await this.$dbs.recordHistory._update_({_id: resumable.historyId}, {
                $set: {
                  status: this.recordHistoryStatus.recording,
                  stopRecordTime: null,
                  errorMessage: null,
                  quality: result.quality,
                  channel: result.channel
                }
              }, {}).catch(e => { insertHistoryError = e })
              recordHistoryDoc = await this.$dbs.recordHistory._find_({_id: resumable.historyId}).then(docs => docs[0]).catch(e => {
                insertHistoryError = e
                return null
              })
            } else {
              const recordHistory = {
                recordId: recordId,
                file: {
                  name: path.basename(outFilePath),
                  format: record.settings.fileFormat,
                  absolutePath: outFilePath
                },
                status: this.recordHistoryStatus.recording,
                quality: result.quality,
                channel: result.channel,
                title: result.title,
                startRecordTime: new Date(),
                stopRecordTime: null,
                errorMessage: null
              }
              recordHistoryDoc = await this.$dbs.recordHistory._insert_(recordHistory).catch(e => {
                insertHistoryError = e
              })
            }
            if (insertHistoryError || !recordHistoryDoc) {
              // 出错
              delete this.resumeState[recordId]
              this.handlerListener().error(options, record, insertHistoryError || new Error('录制历史记录操作失败'))
              return
            }
            // 上次自检时间，用于当任务进行中时不断调用回调onDoing
            let lastSelfCheckTime = null
            // 调用ffmpeg录制
            const command = ffmpeg()
            // 设置全局默认输入参数（必须在 -i 之前生效）：
            // IO 超时 60 秒 + HTTP/HLS 自动重连，在 FFmpeg 内部吸收轻微网络抖动，减少断流碎片化
            command.outputOptions('-rw_timeout', 60000000)
            command.outputOptions('-reconnect', '1')
            command.outputOptions('-reconnect_streamed', '1')
            command.outputOptions('-reconnect_on_network_error', '1')
            command.outputOptions('-reconnect_on_http_error', '429,500,502,503,504')
            command.outputOptions('-reconnect_delay_max', '5')
            // 根据不同平台设置不同输出操作
            Platform.setFFmpegOutputOptions(command, result.ffmpegCommandOutputOption)
            // 追加视频输出格式参数FFmpegOutputOptions
            Platform.setFFmpegOutputOptions(command, videoOutPutFormatOptions)
            const recordStartTime = Date.now()
            command.output(actualOutputPath)
              .on('error', async (e) => {
                const isManualStop = !!this.manualStopMap[recordId]
                const duration = Date.now() - recordStartTime
                const errMsg = (e && e.message) || '录制异常中断'
                const isLocalFatal = this.isLocalFatalFfmpegError(errMsg)
                const isStreamEnded = this.isStreamEndedFfmpegError(errMsg)
                const isBackgroundCheck = !options || !options.showMessage
                const rState = this.resumeState[recordId]
                let resumeHandled = false
                if (rState) {
                  // 续录模式下发生网络错误：保留有效临时文件并尝试合并/独立保存，避免丢失已录制内容
                  try {
                    await this.finalizeResumedRecording(recordId, recordHistoryDoc, rState, recordStartTime, result)
                  } catch (e2) {
                    console.log('续录异常收尾失败:', e2)
                  }
                  resumeHandled = true
                  delete this.resumeState[recordId]
                }

                let hasValidFile = false
                try {
                  hasValidFile = !!(actualOutputPath && fs.existsSync(actualOutputPath) && fs.statSync(actualOutputPath).size >= 1024)
                } catch (statErr) {
                  hasValidFile = false
                }
                if (!resumeHandled && !hasValidFile) {
                  // 清理残余的空文件或损坏小文件（<1KB）
                  try {
                    if (actualOutputPath && fs.existsSync(actualOutputPath)) {
                      fs.unlinkSync(actualOutputPath)
                    }
                  } catch (unlinkErr) {}
                }

                const treatAsCleanEnd = isManualStop || (isStreamEnded && hasValidFile && !isLocalFatal && duration >= 2 * 60 * 1000)
                const dropEmptyStreamEnded = !resumeHandled && !hasValidFile && isBackgroundCheck && isStreamEnded

                // 主动/分片停止不触发退避；非主动中断走指数退避防止重连风暴
                let retryAt = new Date()
                let backoff = 0
                if (isManualStop) {
                  delete this.reconnectBackoff[recordId]
                  delete this.lastErrorMap[recordId]
                } else {
                  backoff = this.computeReconnectBackoff(recordId, duration)
                  retryAt = new Date(Date.now() + backoff - (Number(record.settings.checkWindow) || 10) * 1000)
                  if (treatAsCleanEnd || dropEmptyStreamEnded) {
                    delete this.lastErrorMap[recordId]
                  } else {
                    this.lastErrorMap[recordId] = {
                      message: errMsg,
                      retryAt: Date.now() + backoff,
                      updatedAt: Date.now()
                    }
                  }
                }
                console.log({m: 'ffmpeg error!!!', e, durationMs: duration, backoffMs: backoff, isManualStop, isStreamEnded, hasValidFile})

                await this.$dbs.record._update_({_id: recordId}, {$set: {status: this.recordStatus.waitToCheck, lastCheckTime: retryAt}}, {})
                  .then(async _ => {
                    if (!resumeHandled) {
                      if (dropEmptyStreamEnded) {
                        await this.$dbs.recordHistory._remove_({_id: recordHistoryDoc._id}, {})
                      } else if (isManualStop || (hasValidFile && !isLocalFatal)) {
                        await this.$dbs.recordHistory._update_({_id: recordHistoryDoc._id}, {
                          $set: {
                            status: this.recordHistoryStatus.success,
                            stopRecordTime: new Date(),
                            errorMessage: null
                          }
                        }, {})
                      } else {
                        await this.$dbs.recordHistory._update_({_id: recordHistoryDoc._id}, {
                          $set: {
                            status: this.recordHistoryStatus.failed,
                            stopRecordTime: new Date(),
                            errorMessage: errMsg
                          }
                        }, {})
                      }
                    }
                    if (treatAsCleanEnd || dropEmptyStreamEnded) {
                      this.handlerListener().end(options, record)
                    } else {
                      this.handlerListener().error(options, record, e)
                    }
                    this.removeStopCallback(recordId)
                  }).catch(e1 => {
                    this.handlerListener().error(options, record, e1)
                    this.removeStopCallback(recordId)
                  })
              })
              .on('end', async () => {
                const isManualStop = !!this.manualStopMap[recordId]
                const duration = Date.now() - recordStartTime
                // 续录模式：把有效临时文件合并回目标文件，或降级为独立历史记录
                const rState = this.resumeState[recordId]
                let resumeHandled = false
                if (rState) {
                  try {
                    await this.finalizeResumedRecording(recordId, recordHistoryDoc, rState, recordStartTime, result)
                  } catch (e) {
                    console.log('续录合并异常:', e)
                  }
                  resumeHandled = true
                  delete this.resumeState[recordId]
                }

                // 非主动的短时 EOF（如 CDN 闪断/TCP FIN）同样走退避，避免秒断秒重连风暴
                const isShortUnexpectedEof = !isManualStop && duration < 2 * 60 * 1000
                let retryAt = new Date()
                if (isShortUnexpectedEof) {
                  const backoff = this.computeReconnectBackoff(recordId, duration)
                  retryAt = new Date(Date.now() + backoff - (Number(record.settings.checkWindow) || 10) * 1000)
                  this.lastErrorMap[recordId] = {
                    message: '直播流短时断开，等待退避重试',
                    retryAt: Date.now() + backoff,
                    updatedAt: Date.now()
                  }
                } else {
                  delete this.reconnectBackoff[recordId]
                  delete this.lastErrorMap[recordId]
                }

                // 录制结束，重置record状态，recordHistory标记成功
                await this.$dbs.record._update_({_id: recordId}, {$set: {status: this.recordStatus.waitToCheck, lastCheckTime: retryAt, 'user.roomId': (result.roomId ? result.roomId : record.user.roomId)}}, {})
                  .then(async _ => {
                    if (!resumeHandled) {
                      await this.$dbs.recordHistory._update_({_id: recordHistoryDoc._id}, {$set: {status: this.recordHistoryStatus.success, stopRecordTime: new Date()}}, {})
                    }
                    this.handlerListener().end(options, record)
                    this.removeStopCallback(recordId)
                  })
                  .catch(e => {
                    this.handlerListener().error(options, record, e)
                    this.removeStopCallback(recordId)
                  })
                console.log('end!!!')
              })
              .on('stderr', () => {
                // 每5秒调用一次
                if (lastSelfCheckTime === null || new Date().getTime() > lastSelfCheckTime + 5000) {
                  lastSelfCheckTime = new Date().getTime()
                  this.handlerListener().doing(options, record, recordHistoryDoc)
                }
              })
            await this.$dbs.record._update_({_id: recordId}, {$set: {status: this.recordStatus.recording}}, {}).then(_ => {
              delete this.lastErrorMap[recordId]
              delete this.manualStopMap[recordId]
              this.recordingStartTimeMap[record._id] = Date.now()
              command.run()
              let stopRequested = false
              const forceKillFfmpeg = () => {
                try {
                  const proc = command.ffmpegProc
                  if (proc && proc.exitCode === null && !proc.killed) {
                    console.log('强制终止 ffmpeg 进程:', record._id)
                    command.kill('SIGKILL')
                  }
                } catch (killErr) {
                  console.log('强制终止 ffmpeg 失败:', killErr.message)
                }
              }
              this.stopCallbackMap[record._id] = (force) => {
                if (stopRequested || force) {
                  if (this.stopForceTimers[record._id]) {
                    clearTimeout(this.stopForceTimers[record._id])
                    delete this.stopForceTimers[record._id]
                  }
                  forceKillFfmpeg()
                  return
                }
                stopRequested = true
                let wroteQuit = false
                try {
                  if (command.ffmpegProc && command.ffmpegProc.stdin && command.ffmpegProc.stdin.writable) {
                    command.ffmpegProc.stdin.write('q\n')
                    wroteQuit = true
                  }
                } catch (writeErr) {
                  console.log('停止 ffmpeg 写入失败:', writeErr.message)
                }
                if (!wroteQuit) {
                  forceKillFfmpeg()
                  return
                }
                // 8秒内未能优雅退出（例如阻塞在 HTTP I/O 或 HLS 重连中），自动强杀兜底
                this.stopForceTimers[record._id] = setTimeout(() => {
                  delete this.stopForceTimers[record._id]
                  forceKillFfmpeg()
                }, 8000)
              }
              if (record.settings.autoFragment) {
                // 启动分片
                this.startAutoFragment(recordId)
              }
              this.handlerListener().start(options, record, recordHistoryDoc)
            }).catch(e => {
              this.handlerListener().error(options, record, e)
              this.removeStopCallback(recordId)
            })
          } finally {
            releaseCheckLock()
          }
        }).catch(e => {
          releaseCheckLock()
          // 后台自动检查失败（断网/403/429等）时做短退避，避免高频打接口加剧风控
          if (!options || !options.showMessage) {
            const backoff = this.computeReconnectBackoff(recordId, 0)
            const retryAt = new Date(Date.now() + backoff - (Number(record.settings.checkWindow) || 10) * 1000)
            this.lastErrorMap[recordId] = {
              message: (e && e.message) || '开播检查失败',
              retryAt: Date.now() + backoff,
              updatedAt: Date.now()
            }
            this.$dbs.record._update_({_id: recordId}, {$set: {lastCheckTime: retryAt}}, {}).catch(() => {})
          }
          this.handlerListener().error(options, record, e)
        })
      } catch (e) {
        releaseCheckLock()
        if (record) this.handlerListener().error(options, record, e)
      }
    },
    async startAutoFragment (recordId) {
      console.log('分片录制任务')
      const startRecordTime = new Date().getTime()
      while (this.stopCallbackMap[recordId]) {
        const record = (await this.$dbs.record._find_({_id: recordId}))[0]
        if (!record) break
        const fragmentLength = !record.settings.fragmentLength ? 1800 : record.settings.fragmentLength
        if (record.settings.autoFragment && (new Date().getTime() - startRecordTime) > fragmentLength * 1000) {
          console.log('启动分片')
          // 分片停止当前录制，启动新录制(不传递options)
          this.stopRecord(recordId)
          let waitMs = 0
          while (await this.isRecording(recordId) && waitMs < 30000) {
            await sleep(100)
            waitMs += 100
          }
          this.checkAndStartRecord(recordId)
          break
        }
        if (record.status === this.recordStatus.waitToCheck) {
          break
        }
        await sleep(this.checkScanWindow)
      }
    },
    /**
     * 统一处理续录收尾（同时服务于 end 与 error）：
     * - 临时文件无效（<1KB）：删除临时文件，恢复旧记录为 success + 原结束时间；
     * - 合并成功：更新旧记录为 success + 新结束时间；
     * - 合并失败但另存为独立文件：恢复旧记录（避免旧视频从历史中消失），并为新文件新建历史记录。
     */
    async finalizeResumedRecording (recordId, recordHistoryDoc, rState, recordStartTime, result) {
      const revertOldHistory = () => this.$dbs.recordHistory._update_({_id: recordHistoryDoc._id}, {
        $set: {
          status: this.recordHistoryStatus.success,
          stopRecordTime: rState.prevStopTime || new Date(),
          errorMessage: null
        }
      }, {}).catch(() => {})

      let tempValid = false
      try {
        tempValid = fs.existsSync(rState.tempPath) && fs.statSync(rState.tempPath).size >= 1024
      } catch (e) {
        tempValid = false
      }
      if (!tempValid) {
        try { if (fs.existsSync(rState.tempPath)) fs.unlinkSync(rState.tempPath) } catch (e2) {}
        await revertOldHistory()
        return {merged: false, reverted: true}
      }

      const mergeResult = await this.mergeResumedFile(rState.targetPath, rState.tempPath)
      if (mergeResult.ok) {
        await this.$dbs.recordHistory._update_({_id: recordHistoryDoc._id}, {
          $set: {
            status: this.recordHistoryStatus.success,
            stopRecordTime: new Date(),
            errorMessage: null
          }
        }, {})
        console.log(`续录合并完成: ${rState.targetPath}`)
        return {merged: true, reverted: false}
      }

      await revertOldHistory()
      if (mergeResult.standalonePath && fs.existsSync(mergeResult.standalonePath)) {
        const format = path.extname(mergeResult.standalonePath).replace(/^\./, '')
        await this.$dbs.recordHistory._insert_({
          recordId,
          file: {
            name: path.basename(mergeResult.standalonePath),
            format,
            absolutePath: mergeResult.standalonePath
          },
          status: this.recordHistoryStatus.success,
          quality: result.quality,
          channel: result.channel,
          title: result.title,
          startRecordTime: new Date(recordStartTime),
          stopRecordTime: new Date(),
          errorMessage: null
        }).catch(() => {})
        console.log(`续录合并失败，已保留旧记录并新建独立文件记录: ${mergeResult.standalonePath}`)
        return {merged: false, reverted: true, standaloneCreated: true}
      }
      return {merged: false, reverted: true}
    },
    /**
     * 查找可续录的上次录制文件。
     * 条件：同一录制任务、状态为成功或异常中断（文件完好）、格式与清晰度一致、
     *       文件存在且支持 concat、上次时长未达分片时长、间隔在配置阈值内。
     */
    async findResumableFile (recordId, settings, outFilePath, quality) {
      try {
        // 仅 FLV/MP4/MKV/TS 支持 ffmpeg concat -c copy
        const ext = path.extname(outFilePath).toLowerCase()
        if (!['.flv', '.mp4', '.mkv', '.ts'].includes(ext)) return null
        const gapMinutes = Number(this.globalSettings.resumeGapMinutes)
        const maxGapMs = (Number.isFinite(gapMinutes) && gapMinutes > 0 ? gapMinutes : 10) * 60 * 1000
        const fragmentSeconds = Number(settings.fragmentLength) || 1800
        const now = Date.now()

        const histories = await this.$dbs.recordHistory._find_({
          recordId,
          status: {$in: [this.recordHistoryStatus.success, this.recordHistoryStatus.failed]}
        })
        if (!histories || histories.length === 0) return null
        // 取结束时间最近的一条（上次录完的文件）
        const endOf = r => r.stopRecordTime ? new Date(r.stopRecordTime).getTime() : 0
        const sorted = histories.slice().sort((a, b) => endOf(b) - endOf(a))
        const last = sorted[0]
        const startMs = last.startRecordTime ? new Date(last.startRecordTime).getTime() : 0
        const stopMs = endOf(last)
        // 关键：间隔按上次的【结束时间】算，而不是开始时间。
        if (!stopMs || (now - stopMs) > maxGapMs) return null
        const absPath = last.file && last.file.absolutePath
        if (!absPath || !fs.existsSync(absPath) || absPath === outFilePath) return null
        // 校验输出格式一致性
        if (last.file && last.file.format && last.file.format !== settings.fileFormat) return null
        // 校验清晰度一致性（避免跨清晰度 concat -c copy 导致花屏或合并失败）
        if (quality && quality.code && last.quality && last.quality.code && last.quality.code !== quality.code) {
          return null
        }

        // 上次文件时长 = stop - start；未达分片时长才续录
        const durationSec = stopMs && startMs ? (stopMs - startMs) / 1000 : 0
        if (durationSec <= 0 || durationSec >= fragmentSeconds) return null
        // 文件需非空
        if (fs.statSync(absPath).size < 1024) return null
        return {path: absPath, historyId: last._id, stopRecordTime: last.stopRecordTime}
      } catch (e) {
        console.log('查找续录文件出错:', e)
        return null
      }
    },

    fallbackToStandalone (tempPath, mergedPath, listPath) {
      try { if (mergedPath && fs.existsSync(mergedPath)) fs.unlinkSync(mergedPath) } catch (e2) {}
      try { if (listPath && fs.existsSync(listPath)) fs.unlinkSync(listPath) } catch (e2) {}
      let standalonePath = null
      try {
        const ext = path.extname(tempPath)
        standalonePath = tempPath.slice(0, -ext.length - '.resuming'.length) + ext
        // 若同名已存在，加时间戳避免覆盖
        if (fs.existsSync(standalonePath)) {
          standalonePath = tempPath.slice(0, -ext.length - '.resuming'.length) + '_' + Date.now() + ext
        }
        if (fs.existsSync(tempPath)) fs.renameSync(tempPath, standalonePath)
      } catch (e2) {
        standalonePath = null
      }
      return standalonePath
    },

    /**
     * 把本次录制的临时文件用 ffmpeg concat -c copy 合并到目标文件，成功后删除临时文件。
     */
    mergeResumedFile (targetPath, tempPath) {
      return new Promise((resolve, reject) => {
        if (!fs.existsSync(tempPath) || fs.statSync(tempPath).size < 1024) {
          // 临时文件无效，直接删掉，不动原文件
          try { fs.unlinkSync(tempPath) } catch (e) {}
          resolve({ok: false})
          return
        }
        const listPath = tempPath + '.concat.txt'
        // concat 清单里的路径用正斜杠并转义单引号
        const safe = p => p.replace(/\\/g, '/').replace(/'/g, "'\\''")
        fs.writeFileSync(listPath, `file '${safe(targetPath)}'\nfile '${safe(tempPath)}'\n`)
        // 合并结果也必须保留原扩展名，否则 ffmpeg 无法推断 muxer 报 EINVAL
        const ext = path.extname(tempPath)
        const mergedPath = tempPath.slice(0, -ext.length) + '.merged' + ext
        ffmpeg()
          .input(listPath)
          .inputOptions('-f', 'concat', '-safe', '0')
          .outputOptions('-c', 'copy')
          .output(mergedPath)
          .on('end', () => {
            try {
              if (!fs.existsSync(mergedPath) || fs.statSync(mergedPath).size === 0) {
                // 合并产物为空，降级为保留本次临时文件作为独立文件，避免静默丢失
                const standalonePath = this.fallbackToStandalone(tempPath, mergedPath, listPath)
                resolve({ok: false, standalonePath})
                return
              }
              try {
                fs.renameSync(mergedPath, targetPath)
              } catch (renameErr) {
                if (renameErr && renameErr.code === 'EXDEV') {
                  fs.copyFileSync(mergedPath, targetPath)
                  fs.unlinkSync(mergedPath)
                } else if (renameErr && ['EPERM', 'EBUSY', 'EACCES'].includes(renameErr.code)) {
                  // 目标文件正被播放器或系统占用时安全降级为独立文件，不残留垃圾临时文件
                  const standalonePath = this.fallbackToStandalone(tempPath, mergedPath, listPath)
                  console.log('目标文件被占用，本次内容另存为独立文件:', standalonePath, renameErr.code)
                  resolve({ok: false, standalonePath})
                  return
                } else {
                  throw renameErr
                }
              }
              if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
              if (fs.existsSync(listPath)) fs.unlinkSync(listPath)
              resolve({ok: true})
            } catch (e) {
              const standalonePath = this.fallbackToStandalone(tempPath, mergedPath, listPath)
              resolve({ok: false, standalonePath})
            }
          })
          .on('error', e => {
            // 合并失败：不能丢掉本次录制内容。把临时文件改名成独立文件返回，
            // 由调用方保留旧记录并为新文件新建历史记录。
            const standalonePath = this.fallbackToStandalone(tempPath, mergedPath, listPath)
            console.log('续录合并失败，本次内容另存为独立文件:', standalonePath, e.message)
            resolve({ok: false, standalonePath})
          })
          .run()
      })
    },

    isLocalFatalFfmpegError (errMsg) {
      return /No space left on device|ENOSPC|Permission denied|EACCES|Invalid argument|Unable to find a suitable output format|Read-only file system/i.test(errMsg || '')
    },
    isStreamEndedFfmpegError (errMsg) {
      return /404 Not Found|410 Gone|code 3419392776/i.test(errMsg || '')
    },
    /**
     * 计算录制异常中断后的重连退避时间（毫秒）。
     * 短时中断视为网络异常，连续异常时指数退避；录制较久后中断则视为偶发，重置计数。
     */
    computeReconnectBackoff (recordId, durationMs) {
      const MIN_DURATION = 2 * 60 * 1000 // 低于 2 分钟视为异常中断
      const BASE = 30 * 1000 // 基础退避 30 秒
      const MAX = 5 * 60 * 1000 // 最大退避 5 分钟
      let info = this.reconnectBackoff[recordId] || {failures: 0, lastFailTime: 0}
      // 距上次失败超过 10 分钟，认为已经恢复，重置计数
      if (Date.now() - info.lastFailTime > 10 * 60 * 1000) info.failures = 0
      if (durationMs >= MIN_DURATION) {
        // 录制了较久才断，属于偶发网络波动，重置计数，短暂退避
        info.failures = 0
      } else {
        info.failures += 1
      }
      info.lastFailTime = Date.now()
      this.reconnectBackoff[recordId] = info
      const backoff = info.failures === 0 ? BASE : Math.min(BASE * info.failures, MAX)
      return backoff
    },
    isRecording (recordId) {
      return new Promise(async resolve => {
        let docs = []
        if (recordId) {
          docs = await this.$dbs.record._find_({_id: recordId, status: this.recordStatus.recording})
        } else {
          docs = await this.$dbs.record._find_({status: this.recordStatus.recording})
        }
        if (docs && docs.length > 0) {
          return resolve(true)
        } else {
          return resolve(false)
        }
      })
    },
    removeStopCallback (recordId) {
      if (this.stopForceTimers[recordId]) {
        clearTimeout(this.stopForceTimers[recordId])
        delete this.stopForceTimers[recordId]
      }
      delete this.stopCallbackMap[recordId]
      delete this.recordingStartTimeMap[recordId]
      delete this.manualStopMap[recordId]
    },
    stopRecord (recordId, force) {
      const stopCallback = this.stopCallbackMap[recordId]
      if (stopCallback) {
        this.manualStopMap[recordId] = true
        stopCallback(force)
      }
    },
    stopAll () {
      const recordIds = []
      for (const recordId of Object.keys(this.stopCallbackMap)) {
        recordIds.push(recordId)
      }
      for (const recordId of recordIds) {
        this.stopRecord(recordId)
      }
    },
    onAllRecordsStopped () {
      return new Promise(async resolve => {
        let time = 0
        while (await this.$manager.recordManager.isRecording()) {
          await sleep(100)
          time += 100
          if (time > 300000) {
            // 等待超过5分钟直接退出
            break
          }
        }
        resolve()
      })
    }
  },
  beforeDestroy () {
    this.checkRunning = false
    this.stopAll()
  }
})

export default recordManager
