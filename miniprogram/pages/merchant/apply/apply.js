const { API_BASE, getAuthHeader, handleAuthFailure } = require('../../../utils/util.js');

// 商家入驻申请页：
//   没有申请记录      → 显示表单
//   status=pending    → 显示审核中，不能再提交
//   status=rejected   → 显示驳回原因，可改名重新提交
//   status=approved   → 显示已通过，可进入商家中心
Page({
  data: {
    loading: true,
    errorMessage: '',
    application: null,
    name: '',
    submitting: false,
    // 后端开关：false 时整页只显示「暂未开放申请」，不显示表单
    shopApplyEnabled: true,
    configLoaded: false
  },

  onShow() {
    this.loadConfig();
  },

  // 入驻开关从后端读，不在前端写死
  loadConfig() {
    wx.request({
      url: API_BASE + '/api/app/config',
      method: 'GET',
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};
        const data = res.statusCode === 200 && body.code === 0 ? body.data || {} : {};

        this.setData({
          shopApplyEnabled: Boolean(data.shop_self_apply_enabled),
          configLoaded: true
        });

        // 无论开关开没开都要查自己的申请状态：
        // 开关关闭时「已经是商家」的账号仍然要看到「进入商家中心」（第 27 轮修复项 1）
        this.loadStatus();
      },

      fail: () => {
        // 拿不到配置按「未开放」处理，但仍去查一次申请状态：
        // 已是商家的账号不能因为读不到配置就被挡在门外
        this.setData({
          shopApplyEnabled: false,
          configLoaded: true
        });

        this.loadStatus();
      }
    });
  },

  onNameInput(e) {
    this.setData({
      name: e.detail.value
    });
  },

  loadStatus() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/merchant-applications/me',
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

        if (res.statusCode !== 200 || body.code !== 0) {
          this.setData({
            loading: false,
            errorMessage: body.message || '加载失败，状态码：' + res.statusCode
          });
          return;
        }

        const application = body.data || null;

        this.setData({
          application,
          // 被驳回时把上一次的名称填回去，方便直接改名重提
          name: application && application.name ? application.name : this.data.name,
          loading: false
        });
      },

      fail: (error) => {
        console.error('查询商家申请失败：', error);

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

    const name = (this.data.name || '').trim();

    if (name === '') {
      wx.showToast({
        title: '请输入商家名称',
        icon: 'none'
      });
      return;
    }

    this.setData({
      submitting: true
    });

    wx.request({
      url: API_BASE + '/api/merchant-applications',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {
        name
      },

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            submitting: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: '已提交，等待审核',
            icon: 'success'
          });

          this.setData({
            submitting: false
          });

          this.loadStatus();
          return;
        }

        wx.showToast({
          title: body.message || '提交失败，状态码：' + res.statusCode,
          icon: 'none'
        });

        this.setData({
          submitting: false
        });
      },

      fail: (error) => {
        console.error('提交商家申请失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          submitting: false
        });
      }
    });
  },

  goToMerchantHome() {
    wx.redirectTo({
      url: '/pages/merchant/home/home'
    });
  }
});
