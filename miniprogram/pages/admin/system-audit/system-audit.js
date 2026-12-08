const { API_BASE, getAuthHeader, handleAuthFailure, PAGE_SIZE } = require('../../../utils/util.js');

// 审计日志：只读列表 + 按动作过滤 + 分页。
// 页面本身不提供任何删除/修改入口——后端也没有这样的接口。
const ACTION_OPTIONS = [
  { value: '', label: '全部动作' },
  { value: 'user:status', label: '启用/禁用用户' },
  { value: 'admin:grant', label: '授予管理员' },
  { value: 'admin:revoke', label: '回收管理员' },
  { value: 'order:read', label: '查看订单' },
  { value: 'audit:read', label: '查看审计日志' }
];

Page({
  data: {
    actions: ACTION_OPTIONS,
    actionIndex: 0,
    list: [],
    page: 1,
    hasMore: true,
    loading: true,
    loadingMore: false,
    errorMessage: ''
  },

  onShow() {
    this.reload();
  },

  onReachBottom() {
    this.loadMore();
  },

  onPullDownRefresh() {
    this.reload();
    wx.stopPullDownRefresh();
  },

  onActionChange(e) {
    const index = Number(e.detail.value) || 0;

    this.setData({
      actionIndex: index
    });

    this.reload();
  },

  reload() {
    this.setData({
      list: [],
      page: 1,
      hasMore: true,
      loading: true,
      errorMessage: ''
    });

    this.fetchPage(1);
  },

  loadMore() {
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore) {
      return;
    }

    this.setData({
      loadingMore: true
    });

    this.fetchPage(this.data.page + 1);
  },

  fetchPage(page) {
    const action = (ACTION_OPTIONS[this.data.actionIndex] || {}).value || '';
    let url = API_BASE + '/api/super-admin/audit-logs?page=' + page + '&page_size=' + PAGE_SIZE;

    if (action !== '') {
      url += '&action=' + encodeURIComponent(action);
    }

    wx.request({
      url,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 6000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            loading: false,
            loadingMore: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const incoming = (data.list || []).map((row) => {
            return Object.assign({}, row, {
              target_text: row.target_type
                ? row.target_type + (row.target_id ? '#' + row.target_id : '')
                : '—',
              reason_text: row.reason || '—'
            });
          });
          const merged = page === 1 ? incoming : this.data.list.concat(incoming);

          this.setData({
            list: merged,
            page: data.page || page,
            hasMore: Boolean(data.has_more),
            loading: false,
            loadingMore: false,
            errorMessage: ''
          });
          return;
        }

        const errMsg = body.message || '加载失败，状态码：' + res.statusCode;

        if (page > 1) {
          this.setData({ loadingMore: false });
          wx.showToast({ title: errMsg, icon: 'none' });
          return;
        }

        this.setData({
          loading: false,
          loadingMore: false,
          errorMessage: errMsg
        });
      },

      fail: (error) => {
        console.error('加载审计日志失败：', error);

        if (page > 1) {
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
  }
});
