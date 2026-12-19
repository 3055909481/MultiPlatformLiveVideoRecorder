<template>
  <common-page>
    <h1 slot="header">{{$route.meta.title}}</h1>
    <template slot="main">
      <el-form label-width="110px">
        <el-form-item label="作者：">
          ZuoBro
        </el-form-item>
        <el-form-item label="Github：">
          <s-link href="https://github.com/zbfzn"></s-link>
        </el-form-item>
        <el-form-item label="当前版本：">
          {{currentVersion}}
        </el-form-item>
        <el-form-item label="检查更新：">
          <el-button type="primary" size="mini" :loading="checking" @click="checkUpdate">检查更新</el-button>
          <span v-if="updateInfo && !updateInfo.hasUpdate && checked" style="margin-left:12px;color:#67c23a">已是最新版本</span>
        </el-form-item>
      </el-form>

      <el-alert
          v-if="updateInfo && updateInfo.hasUpdate"
          :title="`发现新版本 ${updateInfo.latestVersion}`"
          type="success"
          show-icon
          style="margin:10px 0">
        <template slot="default">
          <div v-if="updateInfo.releaseNotes" style="max-height:160px;overflow:auto;white-space:pre-wrap;margin-bottom:10px">{{updateInfo.releaseNotes}}</div>
          <div v-if="updateInfo.assetName" style="color:#909399;margin-bottom:10px">
            安装包：{{updateInfo.assetName}}<span v-if="updateInfo.assetSize > 0">（{{formatSize(updateInfo.assetSize)}}）</span>
          </div>
          <div v-if="downloading" style="max-width:420px;margin-bottom:10px">
            <el-progress :percentage="downloadPercent" :stroke-width="14"></el-progress>
            <div v-if="downloadTotal > 0" style="color:#606266;font-size:12px;margin-top:4px">
              {{formatSize(downloadReceived)}} / {{formatSize(downloadTotal)}}
            </div>
          </div>
          <template v-if="updateInfo.downloadUrl">
            <el-button type="primary" size="mini" v-if="!downloadedPath && !downloading" @click="downloadUpdate">下载并安装</el-button>
            <el-button type="warning" size="mini" v-else-if="downloading" @click="cancelDownload">取消下载</el-button>
            <el-button type="success" size="mini" v-else @click="installUpdate">立即安装</el-button>
          </template>
          <el-button v-else type="primary" size="mini" @click="openReleasePage">前往发布页手动下载</el-button>
          <el-button type="text" size="mini" @click="openReleasePage">查看发布页</el-button>
        </template>
      </el-alert>

      <el-alert
          v-if="checkError"
          :title="checkError"
          type="error"
          show-icon
          style="margin:10px 0">
      </el-alert>
    </template>
  </common-page>
</template>

<script>
import CommonPage from '../../CommonPage'
import SLink from '../../SLink'
import IpcChannel from '../../../../helper/IpcChannel'
import ipcRendererUtil from '../../../../helper/ipcRendererUtil'
import {remote, shell} from 'electron'

export default {
  name: 'Index',
  components: {SLink, CommonPage},
  data () {
    return {
      currentVersion: '',
      checking: false,
      checked: false,
      downloading: false,
      downloadPercent: 0,
      downloadReceived: 0,
      downloadTotal: 0,
      downloadedPath: null,
      updateInfo: null,
      checkError: ''
    }
  },
  mounted () {
    this.currentVersion = remote.app.getVersion()
    ipcRendererUtil.on(IpcChannel.checkUpdateReply, this.onCheckUpdateReply)
    ipcRendererUtil.on(IpcChannel.downloadUpdateProgress, this.onDownloadProgress)
    ipcRendererUtil.on(IpcChannel.downloadUpdateReply, this.onDownloadReply)
    this.checkUpdate()
  },
  beforeDestroy () {
    ipcRendererUtil.removeListener(IpcChannel.checkUpdateReply, this.onCheckUpdateReply)
    ipcRendererUtil.removeListener(IpcChannel.downloadUpdateProgress, this.onDownloadProgress)
    ipcRendererUtil.removeListener(IpcChannel.downloadUpdateReply, this.onDownloadReply)
  },
  methods: {
    checkUpdate () {
      this.checking = true
      this.checked = false
      this.checkError = ''
      ipcRendererUtil.sendToMain(IpcChannel.checkUpdate)
    },
    onCheckUpdateReply (event, success, data) {
      this.checking = false
      this.checked = true
      if (!success) {
        this.checkError = '检查更新失败：' + (data && data.message ? data.message : '未知错误')
        return
      }
      this.updateInfo = data
    },
    downloadUpdate () {
      if (!this.updateInfo || !this.updateInfo.downloadUrl) return
      this.checkError = ''
      this.downloading = true
      this.downloadPercent = 0
      this.downloadReceived = 0
      this.downloadTotal = this.updateInfo.assetSize || 0
      ipcRendererUtil.sendToMain(
        IpcChannel.downloadUpdate,
        this.updateInfo.downloadUrl,
        this.updateInfo.assetName,
        this.updateInfo.sha512 || ''
      )
    },
    cancelDownload () {
      ipcRendererUtil.sendToMain(IpcChannel.cancelUpdateDownload)
    },
    onDownloadProgress (event, percent, received, total) {
      this.downloadPercent = percent
      this.downloadReceived = received || 0
      this.downloadTotal = total || this.downloadTotal
    },
    onDownloadReply (event, success, data) {
      this.downloading = false
      if (!success) {
        const msg = data && data.message ? data.message : '未知错误'
        if (msg === '下载已取消') {
          this.downloadPercent = 0
          this.downloadReceived = 0
          this.$message.info('已取消下载')
          return
        }
        this.checkError = '下载更新失败：' + msg
        return
      }
      this.downloadPercent = 100
      this.downloadedPath = data
      this.$message.success('下载完成，点击「立即安装」开始更新')
    },
    async installUpdate () {
      if (!this.downloadedPath) return
      this.checkError = ''
      const hasRunning = this.$manager && (
        await this.$manager.recordManager.isRecording() ||
        await this.$manager.downloadManager.isDownloading()
      )
      if (hasRunning) {
        try {
          await this.$confirm('当前有录制或下载任务正在进行，立即安装将停止所有任务并重启软件，是否继续？', '提示', {
            confirmButtonText: '停止并安装',
            cancelButtonText: '取消',
            type: 'warning'
          })
        } catch (e) {
          return
        }
        this.$manager.recordManager.checkRunning = false
        this.$manager.recordManager.stopAll()
        this.$manager.downloadManager.downloadListenerRunning = false
        this.$manager.downloadManager.stopAll()
        await Promise.all([
          this.$manager.recordManager.onAllRecordsStopped(),
          this.$manager.downloadManager.onAllDownloadRecordsStopped()
        ])
      }
      ipcRendererUtil.sendToMain(IpcChannel.installUpdate, this.downloadedPath)
    },
    openReleasePage () {
      if (this.updateInfo && this.updateInfo.releaseUrl) {
        shell.openExternal(this.updateInfo.releaseUrl)
      }
    },
    formatSize (bytes) {
      if (!bytes) return ''
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB'
      return (bytes / 1024 / 1024).toFixed(1) + ' MB'
    }
  }
}
</script>

<style scoped>
</style>
