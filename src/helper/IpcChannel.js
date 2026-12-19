// app进程和renderer进程通信channel定义
const IpcChannel = {
  stopAllTasks: 'stopAllTasks',
  stopAllTasksAck: 'stopAllTasksAck',
  getDouyinRoomData: 'getDouyinRoomData',
  getDouyinRoomDataReply: 'getDouyinRoomDataReply',
  getDouyuSign: 'getDouyuSign',
  getDouyuSignReply: 'getDouyuSignReply',
  checkUpdate: 'checkUpdate',
  checkUpdateReply: 'checkUpdateReply',
  downloadUpdate: 'downloadUpdate',
  cancelUpdateDownload: 'cancelUpdateDownload',
  downloadUpdateProgress: 'downloadUpdateProgress',
  downloadUpdateReply: 'downloadUpdateReply',
  installUpdate: 'installUpdate'
}

export default IpcChannel
