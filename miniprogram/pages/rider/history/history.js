const {
  formatPriceYuan,
  formatTime,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  PAGE_SIZE
} = require('../../../utils/util.js');

function formatTimeText(value) {
  if (!value) {
    return '';
  }

  const date = new Date(value);

  if (isNaN(date.getTime())) {
    return String(value);
  }

  return formatTime(date);
}

// 骑手配送记录：只显示自己已完成（completed）的订单，纯只读，没有任何接单/取餐/送达按钮
Page({
  data: {
    orders: [],
    loading: true,
    errorMessage: '',
    page: 1,
    total: 0,
    hasMore: false,
    loadingMore: false
  },

  onLoad() {
    this.loadHistory();
  },

  onReachBottom() {
    this.loadMore();
  },

  loadMore() {
    if (this.data.loadingMore || !this.data.hasMore) {
      return;
    }

    this.fetchHistory(this.data.page + 1, true);
  },

  loadHistory() {
    this.fetchHistory(1, false);
  },

  fetchHistory(page, append) {
    this.setData(append
      ? { loadingMore: true }
      : { loading: true, errorMessage: '' });

    wx.request({
      url: API_BASE + '/api/rider/history?page=' + page + '&page_size=' + PAGE_SIZE,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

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

          const decorated = (data.list || []).map((item) =>
            Object.assign({}, item, {
              totalYuan: formatPriceYuan(item.total_cents),
              // 本单冻结的骑手配送费：不是顾客付的配送费，也不是钱包余额
              riderFeeYuan: formatPriceYuan(item.rider_fee_cents || 0),
              completedAtText: formatTimeText(item.completed_at)
            })
          );

          this.setData({
            orders: append ? (this.data.orders || []).concat(decorated) : decorated,
            page: data.page || page,
            total: data.total || 0,
            hasMore: !!data.has_more,
            loading: false,
            loadingMore: false
          });
          return;
        }

        // 403 表示没有骑手权限，把后端原因直接展示出来
        this.setData(append
          ? { loadingMore: false }
          : { orders: [], total: 0, hasMore: false, errorMessage: body.message || '加载失败，状态码：' + res.statusCode, loading: false });

        if (append) {
          wx.showToast({
            title: body.message || '加载失败，状态码：' + res.statusCode,
            icon: 'none'
          });
        }
      },

      fail: (error) => {
        console.error('配送记录请求失败：', error);

        if (append) {
          this.setData({ loadingMore: false });
          wx.showToast({
            title: '无法连接后端，请检查 node index.js 是否正在运行',
            icon: 'none'
          });
          return;
        }

        this.setData({
          orders: [],
          total: 0,
          hasMore: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  }
});
