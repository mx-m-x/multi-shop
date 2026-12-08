const {
  formatPriceYuan,
  formatTime,
  formatOrderStatus,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  getAuthToken,
  PAGE_SIZE
} = require('../../../utils/util.js');

function formatCreatedAt(value) {
  if (!value) {
    return '';
  }

  const date = new Date(value);

  if (isNaN(date.getTime())) {
    return String(value);
  }

  return formatTime(date);
}

Page({
  data: {
    orders: [],
    loading: true,
    errorMessage: '',
    // 分页状态
    page: 1,
    total: 0,
    hasMore: false,
    loadingMore: false
  },

  onLoad() {
    this.loadOrders();
  },

  onShow() {
    // 首次 onShow 紧跟 onLoad，跳过；之后从详情页返回时刷新（重置到第一页）
    if (this.hasShown) {
      this.loadOrders();
    }

    this.hasShown = true;
  },

  // 触底加载下一页；没有更多或正在加载时直接忽略，避免重复请求
  onReachBottom() {
    this.loadMore();
  },

  loadMore() {
    if (this.data.loadingMore || !this.data.hasMore) {
      return;
    }

    this.fetchOrders(this.data.page + 1, true);
  },

  goToDetail(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id) {
      return;
    }

    wx.navigateTo({
      url: '/pages/order/detail/detail?id=' + id
    });
  },

  // 首屏加载 / 从详情返回刷新：重置到第一页
  loadOrders() {
    // 没登录就不发请求，直接提示去登录
    if (!getAuthToken()) {
      this.setData({
        orders: [],
        total: 0,
        hasMore: false,
        loading: false,
        errorMessage: '未登录，请先登录后查看我的订单'
      });
      return;
    }

    this.fetchOrders(1, false);
  },

  // append=true 表示「加载更多」，否则是重置列表
  fetchOrders(page, append) {
    this.setData(append
      ? { loadingMore: true }
      : { loading: true, errorMessage: '' });

    wx.request({
      url: API_BASE + '/api/orders?page=' + page + '&page_size=' + PAGE_SIZE,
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
              statusText: formatOrderStatus(item.status),
              createdAtText: formatCreatedAt(item.created_at)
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

        // 加载更多失败时保留已有列表，只在首屏失败时清空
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
        console.error('订单列表请求失败：', error);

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
