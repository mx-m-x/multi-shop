const {
  formatPriceYuan,
  formatTime,
  formatOrderStatus,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  PAGE_SIZE
} = require('../../../utils/util.js');

// 商家订单三个页签，与后端 scope 一一对应
const SCOPES = [
  { value: 'processing', label: '待处理' },
  { value: 'delivering', label: '配送中' },
  { value: 'completed', label: '已完成' },
  // 第 20 轮新增：已支付后「顾客取消」或「商家拒单」的订单仍要能被查到
  { value: 'cancelled', label: '已取消' }
];

// 退款状态文案：开发环境成功也只说「模拟退款」
const REFUND_STATUS_TEXT = {
  pending: '退款处理中',
  success: '已退款（开发模拟）',
  failed: '退款失败'
};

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
    scopes: SCOPES,
    scope: 'processing',
    scopeLabel: '待处理',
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
    // 首次 onShow 紧跟 onLoad，跳过；之后每次回到本页都刷新
    if (this.hasShown) {
      this.loadOrders();
    }

    this.hasShown = true;
  },

  // 切换页签：重置分页并重新拉第一页
  switchScope(e) {
    const scope = e.currentTarget.dataset && e.currentTarget.dataset.scope;

    if (!scope || scope === this.data.scope) {
      return;
    }

    const matched = SCOPES.find((item) => item.value === scope);

    this.setData({
      scope,
      scopeLabel: matched ? matched.label : '',
      orders: [],
      page: 1,
      total: 0,
      hasMore: false,
      loadingMore: false,
      errorMessage: ''
    });

    this.loadOrders();
  },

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
      url: '/pages/merchant/order-detail/order-detail?id=' + id
    });
  },

  loadOrders() {
    this.fetchOrders(1, false);
  },

  // append=true 为加载更多，否则重置列表
  fetchOrders(page, append) {
    const requestedScope = this.data.scope;

    this.setData(append
      ? { loadingMore: true }
      : { loading: true, errorMessage: '' });

    wx.request({
      url:
        API_BASE + '/api/merchant/orders?scope=' + requestedScope +
        '&page=' + page + '&page_size=' + PAGE_SIZE,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        if (this.data.scope !== requestedScope) {
          return;
        }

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
              createdAtText: formatCreatedAt(item.created_at),
              // 取消/拒单的订单带上退款状态，商家一眼能看到钱退到哪一步
              refundAmountYuan:
                item.refund_amount_cents === null || item.refund_amount_cents === undefined
                  ? ''
                  : formatPriceYuan(item.refund_amount_cents),
              refundText: item.refund_status
                ? (item.refund_status === 'success' && item.refund_channel && item.refund_channel !== 'dev_mock'
                  ? '已退款'
                  : (REFUND_STATUS_TEXT[item.refund_status] || item.refund_status))
                : '',
              // 待处理的取消申请：列表上直接标出来，避免商家漏审
              hasPendingAfterSale: Boolean(item.after_sales_pending_id)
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
        if (this.data.scope !== requestedScope) {
          return;
        }

        console.error('商家订单请求失败：', error);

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
