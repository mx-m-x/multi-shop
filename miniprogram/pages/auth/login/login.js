const { saveAuth, API_BASE, getWechatCode } = require('../../../utils/util.js');

// 中文输入法很容易把 ! 打成 ！、把引号打成 “”，密码里混进全角字符后
// 后端一定判「用户名或密码错误」，用户会以为是账号坏了。
// 这里只做提示，不偷偷替换字符（替换等于改密码，那才是真坑）。
const hasFullWidthChar = (text) => {
  if (typeof text !== 'string') {
    return false;
  }

  return /[\uFF01-\uFF5E\u3000]/.test(text);
}

Page({
  data: {
    username: '',
    password: '',
    submitting: false,
    // 微信登录进行中：与账号密码登录的 submitting 分开，两个按钮各自禁用
    wechatLogging: false
  },

  onLoad(query) {
    // 从注册页跳回来时带出用户名
    const username = (query && query.username) || '';

    if (username) {
      this.setData({
        username: decodeURIComponent(username)
      });
    }
  },

  onUsernameInput(e) {
    this.setData({
      username: e.detail.value
    });
  },

  onPasswordInput(e) {
    this.setData({
      password: e.detail.value
    });
  },

  goToRegister() {
    wx.navigateTo({
      url: '/pages/auth/register/register'
    });
  },

  // 微信登录：wx.login 拿临时 code -> 后端换 openid -> 后端决定新建账号还是登录已有账号
  wechatLogin() {
    if (this.data.wechatLogging || this.data.submitting) {
      return;
    }

    this.setData({
      wechatLogging: true
    });

    getWechatCode().then((codeResult) => {
      if (codeResult.error) {
        wx.showToast({
          title: codeResult.error,
          icon: 'none'
        });

        this.setData({
          wechatLogging: false
        });
        return;
      }

      wx.request({
        url: API_BASE + '/api/auth/wechat/login',
        method: 'POST',
        header: {
          'content-type': 'application/json'
        },
        timeout: 10000,

        // 只提交 code：openid 由后端向微信换取，前端永远不碰
        data: {
          code: codeResult.code
        },

        success: (res) => {
          const body = res.data || {};

          if (res.statusCode === 200 && body.code === 0) {
            const data = body.data || {};

            saveAuth(data.token, data.user);

            wx.showToast({
              title: '登录成功',
              icon: 'success'
            });

            setTimeout(() => {
              const pages = getCurrentPages();

              if (pages.length > 1) {
                wx.navigateBack();
              } else {
                wx.redirectTo({
                  url: '/pages/role/index'
                });
              }
            }, 600);
            return;
          }

          // 失败一律用后端的中文提示（未开通 / code 无效 / 账号被禁用 等）
          wx.showToast({
            title: body.message || '微信登录失败，状态码：' + res.statusCode,
            icon: 'none'
          });

          this.setData({
            wechatLogging: false
          });
        },

        fail: (error) => {
          console.error('微信登录请求失败：', error);

          wx.showToast({
            title: '无法连接后端，请检查 node index.js 是否正在运行',
            icon: 'none'
          });

          this.setData({
            wechatLogging: false
          });
        }
      });
    });
  },

  submit() {
    if (this.data.submitting) {
      return;
    }

    const username = (this.data.username || '').trim();
    const password = this.data.password || '';

    // 前端校验不通过不发请求
    if (username === '') {
      wx.showToast({
        title: '请输入用户名',
        icon: 'none'
      });
      return;
    }

    if (password === '') {
      wx.showToast({
        title: '请输入密码',
        icon: 'none'
      });
      return;
    }

    this.setData({
      submitting: true
    });

    wx.request({
      url: API_BASE + '/api/auth/login',
      method: 'POST',
      header: {
        'content-type': 'application/json'
      },
      timeout: 8000,

      data: {
        username,
        password
      },

      success: (res) => {
        const body = res.data || {};

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};

          // 只保存 token 和安全用户字段，不保存密码
          saveAuth(data.token, data.user);

          wx.showToast({
            title: '登录成功',
            icon: 'success'
          });

          setTimeout(() => {
            const pages = getCurrentPages();

            if (pages.length > 1) {
              wx.navigateBack();
            } else {
              wx.redirectTo({
                url: '/pages/role/index'
              });
            }
          }, 600);
        } else {
          // 登录失败直接显示后端 message（用户名或密码错误）
          let message = body.message || '登录失败，状态码：' + res.statusCode;

          if (res.statusCode === 401 && hasFullWidthChar(password)) {
            message = '密码里有全角字符，请切到英文输入法重试';
          }

          wx.showToast({
            title: message,
            icon: 'none'
          });

          this.setData({
            submitting: false
          });
        }
      },

      fail: (error) => {
        console.error('登录请求失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          submitting: false
        });
      }
    });
  }
});
