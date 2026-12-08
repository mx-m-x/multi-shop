const { API_BASE, getAuthHeader, handleAuthFailure } = require('../../../utils/util.js');

// 骑手申请页：
//   没有资料        → 显示表单
//   status=pending  → 显示审核中，不能重复提交
//   status=rejected → 显示驳回原因，可修改后重新提交
//   status=approved → 显示已通过，可进入骑手工作页
//   status=suspended→ 显示已暂停，不能通过申请页恢复
Page({
  data: {
    loading: true,
    errorMessage: '',
    application: null,
    status: '',
    statusText: '',
    rejectReason: '',
    phone: '',
    displayName: '',
    submitting: false
  },

  onShow() {
    this.loadStatus();
  },

  onPhoneInput(e) {
    this.setData({
      phone: e.detail.value
    });
  },

  onDisplayNameInput(e) {
    this.setData({
      displayName: e.detail.value
    });
  },

  loadStatus() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/rider/me',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loading: false });
          return;
        }

        if (res.statusCode !== 200 || body.code !== 0) {
          this.setData({
            loading: false,
            errorMessage: body.message || '加载失败，状态码：' + res.statusCode
          });
          return;
        }

        const data = body.data || {};
        const application = data.profile || null;

        this.setData({
          application,
          status: data.status || '',
          statusText: data.status_text || '',
          rejectReason: data.reject_reason || '',
          // 被驳回时把上一条手机号/称呼填回去，方便直接改了重提
          phone: application && application.phone ? application.phone : this.data.phone,
          displayName:
            application && application.display_name
              ? application.display_name
              : this.data.displayName,
          loading: false
        });
      },

      fail: (error) => {
        console.error('查询骑手申请状态失败：', error);

        this.setData({
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  submit() {
    if (this.data.submitting) {
      return;
    }

    const phone = (this.data.phone || '').trim();
    const displayName = (this.data.displayName || '').trim();

    if (phone === '') {
      wx.showToast({ title: '请填写联系手机号', icon: 'none' });
      return;
    }

    if (!/^1[3-9]\d{9}$/.test(phone)) {
      wx.showToast({ title: '手机号格式不正确', icon: 'none' });
      return;
    }

    this.setData({ submitting: true });

    wx.request({
      url: API_BASE + '/api/rider/applications',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      // 只提交手机号与称呼：状态、审核人等字段一律不由前端提交
      data: {
        phone,
        display_name: displayName
      },

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ submitting: false });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: '已提交，等待审核', icon: 'success' });
          this.setData({ submitting: false });
          this.loadStatus();
          return;
        }

        wx.showToast({
          title: body.message || '提交失败，状态码：' + res.statusCode,
          icon: 'none'
        });

        this.setData({ submitting: false });
        // 状态可能已经变了（例如刚被审核），拉一次最新的
        this.loadStatus();
      },

      fail: (error) => {
        console.error('提交骑手申请失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({ submitting: false });
      }
    });
  },

  goToRiderHome() {
    wx.redirectTo({
      url: '/pages/rider/home/home'
    });
  }
});
