const { API_BASE, getAuthHeader, handleAuthFailure } = require('../../../utils/util.js');

// 系统管理首页：只做两件事——看一眼全局数字、进各个管理功能。
// 这里的入口只是界面；每个接口真正能不能调，由后端 requirePermission 决定。
Page({
  data: {
    loading: true,
    errorMessage: '',
    overview: null
  },

  onShow() {
    this.loadOverview();
  },

  loadOverview() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/super-admin/overview',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            loading: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          this.setData({
            overview: body.data || null,
            loading: false
          });
          return;
        }

        this.setData({
          overview: null,
          loading: false,
          errorMessage: body.message || '加载失败，状态码：' + res.statusCode
        });
      },

      fail: (error) => {
        console.error('加载系统概览失败：', error);

        this.setData({
          overview: null,
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  goUsers() {
    wx.navigateTo({
      url: '/pages/admin/system-users/system-users'
    });
  },

  goAudit() {
    wx.navigateTo({
      url: '/pages/admin/system-audit/system-audit'
    });
  },

  goOrder() {
    wx.navigateTo({
      url: '/pages/admin/system-order/system-order'
    });
  }
});
