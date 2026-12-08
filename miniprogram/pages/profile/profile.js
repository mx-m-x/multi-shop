const { API_BASE, getAuthHeader, handleAuthFailure, getAuthToken } = require('../../utils/util.js');

// 个人资料：所有角色都能进。目前只有一件事——维护自己的手机号。
//
// 为什么需要：平台给商家开店/绑定时是按手机号找账号的，
// 账号里没有手机号就会提示「该用户未在个人资料登记手机号」。
// 手机号只本人可改，接口是 PATCH /api/users/me/phone（用户身份来自 token）。

const PHONE_PATTERN = /^1[3-9]\d{9}$/;

Page({
  data: {
    loading: true,
    errorMessage: '',
    // 账号信息（来自 /api/auth/me）
    account: null,
    phoneInput: '',
    saving: false
  },

  onLoad() {
    this.loadProfile();
  },

  onPullDownRefresh() {
    this.loadProfile();
    wx.stopPullDownRefresh();
  },

  loadProfile() {
    if (!getAuthToken()) {
      this.setData({
        loading: false,
        errorMessage: '请先登录'
      });
      return;
    }

    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/auth/me',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 6000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loading: false });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};

          this.setData({
            account: {
              id: data.id,
              nickname: data.nickname || '',
              username: data.username || '',
              role: data.role || '',
              // 自己的手机号可以完整显示（就是本人资料）；不在日志里打印
              phone: data.phone || '',
              wechatBound: Boolean(data.wechat_bound),
              status: data.status || ''
            },
            phoneInput: data.phone || '',
            loading: false
          });
          return;
        }

        this.setData({
          loading: false,
          errorMessage: body.message || '加载失败，状态码：' + res.statusCode
        });
      },

      fail: (error) => {
        console.error('加载个人资料失败：', error);

        this.setData({
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  onPhoneInput(e) {
    this.setData({
      phoneInput: e.detail.value
    });
  },

  savePhone() {
    if (this.data.saving) {
      return;
    }

    const phone = String(this.data.phoneInput || '').trim();

    if (phone === '') {
      wx.showToast({ title: '请填写手机号', icon: 'none' });
      return;
    }

    if (!PHONE_PATTERN.test(phone)) {
      wx.showToast({ title: '请填写 11 位手机号', icon: 'none' });
      return;
    }

    this.setData({ saving: true });

    wx.request({
      url: API_BASE + '/api/users/me/phone',
      method: 'PATCH',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 6000,
      // 只提交手机号：用户身份来自 token，前端不传 user_id
      data: { phone },

      success: (res) => {
        const body = res.data || {};

        this.setData({ saving: false });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: '手机号已保存', icon: 'success' });
          this.setData({
            ['account.phone']: phone
          });
          return;
        }

        // 409（已被其他账号占用）等错误原样展示后端文案
        wx.showToast({
          title: body.message || '保存失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('保存手机号请求失败：', error);

        this.setData({ saving: false });
        wx.showToast({ title: '无法连接后端，请稍后重试', icon: 'none' });
      }
    });
  }
});
