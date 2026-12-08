const { API_BASE } = require('../../../utils/util.js');

const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

Page({
  data: {
    username: '',
    password: '',
    confirmPassword: '',
    submitting: false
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

  onConfirmPasswordInput(e) {
    this.setData({
      confirmPassword: e.detail.value
    });
  },

  submit() {
    if (this.data.submitting) {
      return;
    }

    const username = (this.data.username || '').trim().toLowerCase();
    const password = this.data.password || '';
    const confirmPassword = this.data.confirmPassword || '';

    // 前端校验不通过不发请求
    if (username === '') {
      wx.showToast({
        title: '请输入用户名',
        icon: 'none'
      });
      return;
    }

    if (!USERNAME_PATTERN.test(username)) {
      wx.showToast({
        title: '用户名需为 3~20 位字母、数字或下划线',
        icon: 'none'
      });
      return;
    }

    if (password.length < 8) {
      wx.showToast({
        title: '密码不能少于 8 位',
        icon: 'none'
      });
      return;
    }

    if (password.length > 72) {
      wx.showToast({
        title: '密码不能超过 72 位',
        icon: 'none'
      });
      return;
    }

    if (password !== confirmPassword) {
      wx.showToast({
        title: '两次输入的密码不一致',
        icon: 'none'
      });
      return;
    }

    this.setData({
      submitting: true
    });

    wx.request({
      url: API_BASE + '/api/auth/register',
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
          wx.showToast({
            title: '注册成功',
            icon: 'success'
          });

          // 返回登录页并带出用户名
          setTimeout(() => {
            wx.redirectTo({
              url: '/pages/auth/login/login?username=' + encodeURIComponent(username)
            });
          }, 600);
        } else {
          wx.showToast({
            title: body.message || '注册失败，状态码：' + res.statusCode,
            icon: 'none'
          });

          this.setData({
            submitting: false
          });
        }
      },

      fail: (error) => {
        console.error('注册请求失败：', error);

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
