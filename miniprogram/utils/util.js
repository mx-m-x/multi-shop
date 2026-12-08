const formatTime = date => {
  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hour = date.getHours()
  const minute = date.getMinutes()
  const second = date.getSeconds()

  return `${[year, month, day].map(formatNumber).join('/')} ${[hour, minute, second].map(formatNumber).join(':')}`
}

const formatNumber = n => {
  n = n.toString()
  return n[1] ? n : `0${n}`
}

// 把「分」整数格式化成「元」字符串，例如 1850 -> "18.50"
// 全整数运算，不经过浮点数，避免 18.5*100 这类误差
const formatPriceYuan = cents => {
  const value = Number(cents)

  if (!Number.isInteger(value) || value < 0) {
    return '0.00'
  }

  const yuan = Math.floor(value / 100)
  const fen = value % 100

  return `${yuan}.${fen < 10 ? '0' + fen : fen}`
}

// 订单状态中文映射：顾客端与商家端共用，避免各页面各写一份
const ORDER_STATUS_TEXT = {
  pending_payment: '待支付',
  paid_pending_accept: '待商家接单',
  preparing: '商家制作中',
  ready_for_pickup: '待骑手接单',
  rider_accepted: '骑手已接单，待取餐',
  delivering: '已取餐，配送中',
  delivered: '已送达，待顾客确认',
  completed: '已完成',
  cancelled: '已取消'
}

const formatOrderStatus = status => ORDER_STATUS_TEXT[status] || status || ''

// 登录态本地存储：只存后端返回的 token 与安全用户字段
const AUTH_TOKEN_KEY = 'auth_token'
const AUTH_USER_KEY = 'auth_user'

const getAuthToken = () => wx.getStorageSync(AUTH_TOKEN_KEY) || ''

const getAuthUser = () => {
  const user = wx.getStorageSync(AUTH_USER_KEY)
  return user && typeof user === 'object' ? user : null
}

const saveAuth = (token, user) => {
  wx.setStorageSync(AUTH_TOKEN_KEY, token)
  wx.setStorageSync(AUTH_USER_KEY, user)
}

const clearAuth = () => {
  wx.removeStorageSync(AUTH_TOKEN_KEY)
  wx.removeStorageSync(AUTH_USER_KEY)
}

// 后端地址：根据小程序运行环境自动区分（开发版走本机，体验/正式版改 PROD_API_BASE 为正式 HTTPS 域名）
const DEV_API_BASE = 'http://127.1:3000'
const PROD_API_BASE = 'https://api.example.com'

const resolveApiBase = () => {
  try {
    if (typeof wx !== 'undefined' && typeof wx.getAccountInfoSync === 'function') {
      const info = wx.getAccountInfoSync()
      const envVersion = info && info.miniProgram && info.miniProgram.envVersion
      if (envVersion === 'release' || envVersion === 'trial') {
        return PROD_API_BASE
      }
    }
  } catch (error) {
    // 模拟器或测试环境无 getAccountInfoSync 时回落开发地址
  }
  return DEV_API_BASE
}

const API_BASE = resolveApiBase()

// 列表分页：与后端约定一致（page 从 1 开始，page_size 最大 20）
const PAGE_SIZE = 10

// 带登录态的请求头。未登录时返回空对象，交给后端统一返回 401，
// 前端不自己判断“有没有权限”，避免前后端口径不一致。
const getAuthHeader = () => {
  const token = getAuthToken()
  return token ? { authorization: 'Bearer ' + token } : {}
}

// 防止同页并发多个 401 时重复弹窗和重复 reLaunch
let authRedirecting = false

// 登录态失效统一处理：清本地缓存并回到登录页。
// 返回 true 表示已经接管，调用方不要再弹“接口异常”，否则会误导用户。
const handleAuthFailure = statusCode => {
  if (statusCode !== 401) {
    return false
  }

  clearAuth()

  if (authRedirecting) {
    return true
  }

  authRedirecting = true

  wx.showToast({
    title: '登录已过期，请重新登录',
    icon: 'none'
  })

  setTimeout(() => {
    authRedirecting = false
    wx.reLaunch({
      url: '/pages/auth/login/login'
    })
  }, 800)

  return true
}

// 把库里的整数「分」转成价格输入框里的文本，例如 1850 -> "18.50"
// 全整数运算，不经过浮点数
const centsToYuanText = cents => {
  const value = Number(cents)

  if (!Number.isInteger(value) || value < 0) {
    return ''
  }

  const yuan = Math.floor(value / 100)
  const fen = value % 100

  return `${yuan}.${fen < 10 ? '0' + fen : fen}`
}

// 上传大小上限，与后端保持一致（后端才是真正的强制校验）
const UPLOAD_MAX_BYTES = 5 * 1024 * 1024

// 取一次微信登录临时凭证（code）。
// 说明：前端只拿 code，绝不接触 openid / session_key —— 换 openid 只能由后端做。
// 返回 Promise：成功 { code }，失败 { error }（中文提示，页面直接 showToast 即可）
const getWechatCode = () => {
  return new Promise(resolve => {
    wx.login({
      success: res => {
        const code = (res && res.code) || ''

        if (code === '') {
          resolve({ error: '微信登录失败，请重试' })
          return
        }

        resolve({ code })
      },
      fail: err => {
        console.error('wx.login 失败：', err)
        resolve({ error: '无法获取微信登录凭证，请重试' })
      }
    })
  })
}

// 把数据库里的相对路径（/uploads/xxx.png）拼成可显示的地址。
// 数据库只存相对路径，绝对主机地址由前端按 API_BASE 拼，方便以后换域名。
const toImageUrl = value => {
  if (typeof value !== 'string') {
    return ''
  }

  const text = value.trim()

  if (text === '') {
    return ''
  }

  // 兼容历史上可能存在的绝对地址
  if (/^https?:\/\//i.test(text)) {
    return text
  }

  return API_BASE + (text.charAt(0) === '/' ? text : '/' + text)
}

// 选图并上传，返回 Promise：
//   成功        -> { url: '/uploads/xxx.jpg' }
//   用户取消    -> { cancelled: true }
//   失败/被拒   -> { error: '可直接展示的中文提示', statusCode }
// 不在这里弹 toast，交给页面统一处理，方便页面配合 loading 与预览状态。
const chooseAndUploadImage = () =>
  new Promise(resolve => {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: res => {
        const file = (res.tempFiles || [])[0]

        if (!file || !file.tempFilePath) {
          resolve({ cancelled: true })
          return
        }

        // 前端先挡一次，省一次无效上传；后端仍会强制校验
        if (typeof file.size === 'number' && file.size > UPLOAD_MAX_BYTES) {
          resolve({ error: '图片不能超过 5MB' })
          return
        }

        const token = getAuthToken()

        wx.uploadFile({
          url: API_BASE + '/api/uploads/image',
          filePath: file.tempFilePath,
          name: 'image',
          // 只带 token，不带 owner_id / merchant_id 这类多余身份字段
          header: token ? { authorization: 'Bearer ' + token } : {},
          formData: {},
          timeout: 20000,
          success: uploadRes => {
            let body = {}

            try {
              body = JSON.parse(uploadRes.data)
            } catch (error) {
              body = {}
            }

            if (uploadRes.statusCode === 200 && body.code === 0 && body.data && body.data.url) {
              resolve({ url: body.data.url })
              return
            }

            resolve({
              error: body.message || '上传失败，状态码：' + uploadRes.statusCode,
              statusCode: uploadRes.statusCode
            })
          },
          fail: () => {
            resolve({ error: '无法连接后端，请检查 node index.js 是否正在运行' })
          }
        })
      },
      fail: err => {
        const msg = String((err && err.errMsg) || '')

        // 用户主动取消不算错误
        if (/cancel/i.test(msg)) {
          resolve({ cancelled: true })
          return
        }

        resolve({ error: '选择图片失败，请重试' })
      }
    })
  })

module.exports = {
  formatTime,
  formatPriceYuan,
  formatOrderStatus,
  getAuthToken,
  getAuthUser,
  saveAuth,
  clearAuth,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  PAGE_SIZE,
  UPLOAD_MAX_BYTES,
  toImageUrl,
  chooseAndUploadImage,
  centsToYuanText,
  getWechatCode
}
