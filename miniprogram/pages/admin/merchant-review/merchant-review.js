const { API_BASE, getAuthHeader, handleAuthFailure } = require('../../../utils/util.js');

const TABS = [
  { value: 'pending', label: '待审核' },
  { value: 'approved', label: '已通过' },
  { value: 'rejected', label: '已驳回' }
];

Page({
  data: {
    tabs: TABS,
    status: 'pending',
    list: [],
    loading: true,
    errorMessage: '',
    actingId: 0,
    rejectId: 0,
    rejectReason: '',
    showRejectPanel: false
  },

  onShow() {
    this.loadList();
  },

  switchTab(e) {
    const status = e.currentTarget.dataset.status;

    if (!status || status === this.data.status) {
      return;
    }

    this.setData({
      status,
      showRejectPanel: false,
      rejectId: 0,
      rejectReason: ''
    });

    this.loadList();
  },

  loadList() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/admin/merchant-applications?status=' + this.data.status,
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
            list: body.data || [],
            loading: false
          });
          return;
        }

        this.setData({
          list: [],
          loading: false,
          errorMessage: body.message || '加载失败，状态码：' + res.statusCode
        });
      },

      fail: (error) => {
        console.error('加载商家申请失败：', error);

        this.setData({
          list: [],
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  approve(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id || this.data.actingId) {
      return;
    }

    wx.showModal({
      title: '通过审核',
      content: '确认通过该商家申请？通过后该账号即可使用商家功能',
      confirmText: '通过',
      success: (res) => {
        if (res.confirm) {
          this.doReview(id, 'approve', '');
        }
      }
    });
  },

  openRejectPanel(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id) {
      return;
    }

    this.setData({
      showRejectPanel: true,
      rejectId: id,
      rejectReason: ''
    });
  },

  onRejectReasonInput(e) {
    this.setData({
      rejectReason: e.detail.value
    });
  },

  cancelReject() {
    this.setData({
      showRejectPanel: false,
      rejectId: 0,
      rejectReason: ''
    });
  },

  submitReject() {
    const id = this.data.rejectId;
    const reason = (this.data.rejectReason || '').trim();

    if (!id || this.data.actingId) {
      return;
    }

    if (reason === '') {
      wx.showToast({
        title: '请填写驳回原因',
        icon: 'none'
      });
      return;
    }

    this.doReview(id, 'reject', reason);
  },

  doReview(id, action, reason) {
    this.setData({
      actingId: id
    });

    const payload = action === 'reject' ? { reason } : {};

    wx.request({
      url: API_BASE + '/api/admin/merchant-applications/' + id + '/' + action,
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: payload,

      success: (res) => {
        const body = res.data || {};

        this.setData({
          actingId: 0
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: action === 'approve' ? '已通过' : '已驳回',
            icon: 'success'
          });

          this.setData({
            showRejectPanel: false,
            rejectId: 0,
            rejectReason: ''
          });

          this.loadList();
          return;
        }

        wx.showToast({
          title: body.message || '操作失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('审核操作失败：', error);

        this.setData({
          actingId: 0
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  }
});
