const { API_BASE, getAuthHeader, handleAuthFailure } = require('../../../utils/util.js');

// 骑手资格管理：审核申请、暂停/恢复接单。
// 能不能进这一页由后端 rider:manage 权限决定；入口只在角色页按权限显示。
const TABS = [
  { value: 'pending', label: '待审核' },
  { value: 'approved', label: '可接单' },
  { value: 'rejected', label: '已驳回' },
  { value: 'suspended', label: '已暂停' },
  { value: 'all', label: '全部' }
];

const PAGE_SIZE = 10;

Page({
  data: {
    tabs: TABS,
    status: 'pending',
    list: [],
    page: 1,
    total: 0,
    hasMore: false,
    loading: true,
    loadingMore: false,
    errorMessage: '',
    actingId: 0,
    rejectId: 0,
    rejectReason: '',
    showRejectPanel: false
  },

  onShow() {
    this.loadList(1);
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

    this.loadList(1);
  },

  loadList(page) {
    const targetPage = page || 1;
    const isFirstPage = targetPage === 1;

    this.setData(
      isFirstPage
        ? { loading: true, errorMessage: '' }
        : { loadingMore: true, errorMessage: '' }
    );

    wx.request({
      url:
        API_BASE +
        '/api/admin/riders?status=' +
        this.data.status +
        '&page=' +
        targetPage +
        '&page_size=' +
        PAGE_SIZE,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loading: false, loadingMore: false });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const rows = data.list || [];

          this.setData({
            list: isFirstPage ? rows : this.data.list.concat(rows),
            page: targetPage,
            total: Number(data.total || 0),
            hasMore: Boolean(data.has_more),
            loading: false,
            loadingMore: false
          });
          return;
        }

        const errMsg = body.message || '加载失败，状态码：' + res.statusCode;

        if (!isFirstPage) {
          this.setData({ loadingMore: false });
          wx.showToast({ title: errMsg, icon: 'none' });
          return;
        }

        this.setData({
          list: [],
          loading: false,
          loadingMore: false,
          errorMessage: errMsg
        });
      },

      fail: (error) => {
        console.error('加载骑手列表失败：', error);

        if (!isFirstPage) {
          this.setData({ loadingMore: false });
          wx.showToast({
            title: '无法连接后端，请检查 node index.js 是否正在运行',
            icon: 'none'
          });
          return;
        }

        this.setData({
          loading: false,
          loadingMore: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  loadMore() {
    if (!this.data.hasMore || this.data.loadingMore || this.data.loading) {
      return;
    }

    this.loadList(this.data.page + 1);
  },

  approve(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id || this.data.actingId) {
      return;
    }

    wx.showModal({
      title: '通过申请',
      content: '确认通过该骑手的申请？通过后该账号可以接取配送订单',
      confirmText: '通过',
      success: (res) => {
        if (res.confirm) {
          this.doAction(id, 'approve', {}, '已通过');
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
      wx.showToast({ title: '请填写驳回理由', icon: 'none' });
      return;
    }

    this.doAction(id, 'reject', { reason }, '已驳回');
  },

  // 暂停：二次确认后执行。暂停只影响抢新单，不取消已有配送。
  suspend(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);
    const activeOrders = Number((e.currentTarget.dataset && e.currentTarget.dataset.active) || 0);

    if (!id || this.data.actingId) {
      return;
    }

    const extra =
      activeOrders > 0
        ? '该骑手当前还有 ' + activeOrders + ' 单在配送中，暂停后仍需送完，不会被取消。'
        : '暂停后该骑手不能接新订单。';

    wx.showModal({
      title: '暂停接单',
      content: '确认暂停该骑手接单？' + extra,
      confirmText: '暂停',
      confirmColor: '#d93026',
      success: (res) => {
        if (res.confirm) {
          this.doAction(id, 'suspend', { reason: '管理员暂停接单' }, '已暂停接单');
        }
      }
    });
  },

  // 恢复：二次确认后执行
  resume(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id || this.data.actingId) {
      return;
    }

    wx.showModal({
      title: '恢复接单',
      content: '确认恢复该骑手的接单资格？恢复后可以继续抢新订单',
      confirmText: '恢复',
      success: (res) => {
        if (res.confirm) {
          this.doAction(id, 'resume', {}, '已恢复接单');
        }
      }
    });
  },

  doAction(id, action, payload, successText) {
    this.setData({ actingId: id });

    wx.request({
      url: API_BASE + '/api/admin/riders/' + id + '/' + action,
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: payload || {},

      success: (res) => {
        const body = res.data || {};

        this.setData({ actingId: 0 });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: successText, icon: 'success' });

          this.setData({
            showRejectPanel: false,
            rejectId: 0,
            rejectReason: ''
          });

          this.loadList(1);
          return;
        }

        // 重复操作 / 状态已变化等：直接显示后端提示，不假装成功
        wx.showToast({
          title: body.message || '操作失败，状态码：' + res.statusCode,
          icon: 'none'
        });

        this.loadList(1);
      },

      fail: (error) => {
        console.error('骑手管理操作失败：', error);

        this.setData({ actingId: 0 });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  }
});
