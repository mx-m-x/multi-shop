const {
  formatPriceYuan,
  formatTime,
  formatOrderStatus,
  API_BASE,
  getAuthHeader,
  handleAuthFailure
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
    orderId: 0,
    order: null,
    items: [],
    loading: true,
    errorMessage: '',
    acting: false,
    canAccept: false,
    canReady: false,
    // 接单前拒单：需要填理由，二次确认
    canReject: false,
    showRejectPanel: false,
    rejectReason: '',
    // 顾客发起的取消申请（待审核 / 已同意 / 已拒绝）
    afterSale: null,
    hasPendingAfterSale: false,
    afterSaleStatusText: '',
    afterSaleReason: '',
    afterSaleNote: '',
    // 取消/拒单产生的退款信息
    refund: null,
    refundAmountYuan: '',
    refundStatusText: '',
    refundIsSimulated: false
  },

  onLoad(query) {
    const orderId = Number((query && query.id) || 0);

    this.setData({
      orderId
    });

    this.loadOrder();
  },

  loadOrder() {
    if (!this.data.orderId) {
      this.setData({
        loading: false,
        errorMessage: '缺少订单参数'
      });
      return;
    }

    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/merchant/orders/' + this.data.orderId,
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
          const data = body.data || {};
          const order = data.order || null;
          const list = data.items || [];

          const items = list.map((item) =>
            Object.assign({}, item, {
              unitYuan: formatPriceYuan(item.unit_price_cents),
              subtotalYuan: formatPriceYuan(item.subtotal_cents)
            })
          );

          const status = order ? order.status : '';
          const refundView = data.refund || null;
          // 取消申请：pending 时必须先审核，不能点「制作完成」
          const afterSale = data.after_sale || null;
          const hasPendingAfterSale = Boolean(afterSale && afterSale.status === 'pending');
          // 商家视角账务：商品金额 + 包装费 − 平台服务费 = 商家应结
          // （骑手配送费不会下发到这里，那是平台与骑手之间的事）
          const accounting = data.accounting || null;

          this.setData({
            accounting: accounting
              ? {
                  goodsYuan: formatPriceYuan(accounting.goods_amount_cents || 0),
                  packagingYuan: formatPriceYuan(accounting.packaging_fee_cents || 0),
                  platformFeeYuan: formatPriceYuan(accounting.platform_fee_cents || 0),
                  incomeYuan: formatPriceYuan(accounting.merchant_income_cents || 0),
                  commissionText: (Number(accounting.commission_rate_bp || 0) / 100).toFixed(2)
                }
              : null,
            order: order
              ? Object.assign({}, order, {
                  totalYuan: formatPriceYuan(order.total_cents),
                  statusText: formatOrderStatus(order.status),
                  createdAtText: formatCreatedAt(order.created_at)
                })
              : null,
            items,
            // 只有对应状态才显示操作按钮
            canAccept: status === 'paid_pending_accept',
            // 已支付未接单才允许拒单；接单后按钮不再出现
            canReject: status === 'paid_pending_accept',
            canReady: status === 'preparing' && !hasPendingAfterSale,
            afterSale,
            hasPendingAfterSale,
            afterSaleStatusText: afterSale ? afterSale.status_text : '',
            afterSaleReason: afterSale ? afterSale.reason || '' : '',
            afterSaleNote: afterSale ? afterSale.merchant_note || '' : '',
            refund: refundView,
            refundAmountYuan: refundView ? formatPriceYuan(refundView.amount_cents || 0) : '',
            refundStatusText: refundView ? refundView.status_text : '',
            refundIsSimulated: Boolean(refundView && refundView.is_simulated),
            loading: false
          });
        } else {
          this.setData({
            order: null,
            accounting: null,
            items: [],
            canAccept: false,
            canReject: false,
            canReady: false,
            afterSale: null,
            hasPendingAfterSale: false,
            refund: null,
            errorMessage: body.message || '加载失败，状态码：' + res.statusCode,
            loading: false
          });
        }
      },

      fail: (error) => {
        console.error('商家订单详情请求失败：', error);

        this.setData({
          order: null,
          items: [],
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  },

  // 状态推进统一走这里：带状态条件的后端更新，重复操作会被后端拒绝
  advanceState(actionPath, successTitle) {
    if (this.data.acting) {
      return;
    }

    this.setData({
      acting: true
    });

    wx.request({
      url: API_BASE + '/api/merchant/orders/' + this.data.orderId + '/' + actionPath,
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {},

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            acting: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: successTitle,
            icon: 'success'
          });

          // 重新拉取，按钮会随新状态消失，避免重复推进
          this.loadOrder();
        } else {
          wx.showToast({
            title: body.message || '操作失败，状态码：' + res.statusCode,
            icon: 'none'
          });
        }

        this.setData({
          acting: false
        });
      },

      fail: (error) => {
        console.error('商家订单操作请求失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          acting: false
        });
      }
    });
  },

  // 打开拒单面板（必须填理由）
  openRejectPanel() {
    if (this.data.acting || !this.data.canReject) {
      return;
    }

    this.setData({
      showRejectPanel: true,
      rejectReason: ''
    });
  },

  onRejectReasonInput(e) {
    this.setData({ rejectReason: e.detail.value });
  },

  cancelReject() {
    this.setData({ showRejectPanel: false, rejectReason: '' });
  },

  // 同意顾客的取消申请：二次确认后由后端取消订单并生成全额退款
  approveAfterSale() {
    if (this.data.acting || !this.data.hasPendingAfterSale) {
      return;
    }

    const afterSaleId = this.data.afterSale ? this.data.afterSale.id : 0;

    if (!afterSaleId) {
      return;
    }

    wx.showModal({
      title: '同意取消申请',
      content: '同意后订单会被取消，并按订单实付金额发起全额退款。',
      confirmText: '确认取消',
      cancelText: '再想想',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.submitAfterSaleReview(afterSaleId, 'approve', {});
      }
    });
  },

  // 拒绝取消申请：必须填写理由，订单继续原流程
  rejectAfterSale() {
    if (this.data.acting || !this.data.hasPendingAfterSale) {
      return;
    }

    const afterSaleId = this.data.afterSale ? this.data.afterSale.id : 0;

    if (!afterSaleId) {
      return;
    }

    wx.showModal({
      title: '填写拒绝理由',
      editable: true,
      placeholderText: '说明为什么不能取消（顾客会看到）',
      confirmText: '确定拒绝',
      cancelText: '返回',

      success: (inputRes) => {
        if (!inputRes.confirm) {
          return;
        }

        const note = (inputRes.content || '').trim();

        if (note === '') {
          wx.showToast({ title: '拒绝取消必须填写理由', icon: 'none' });
          return;
        }

        this.submitAfterSaleReview(afterSaleId, 'reject', { merchant_note: note });
      }
    });
  },

  submitAfterSaleReview(afterSaleId, action, payload) {
    if (this.data.acting) {
      return;
    }

    this.setData({
      acting: true
    });

    wx.request({
      url: API_BASE + '/api/merchant/after-sales/' + afterSaleId + '/' + action,
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,
      data: payload || {},

      success: (res) => {
        const body = res.data || {};

        this.setData({
          acting: false
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: action === 'approve' ? '已同意取消' : '已拒绝取消',
            icon: 'success'
          });
          this.loadOrder();
          return;
        }

        wx.showToast({
          title: body.message || '操作失败，状态码：' + res.statusCode,
          icon: 'none'
        });
        this.loadOrder();
      },

      fail: (error) => {
        console.error('审核取消申请请求失败：', error);

        this.setData({
          acting: false
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  submitReject() {
    const reason = (this.data.rejectReason || '').trim();

    if (this.data.acting) {
      return;
    }

    if (reason === '') {
      wx.showToast({ title: '请填写拒单理由', icon: 'none' });
      return;
    }

    wx.showModal({
      title: '确认拒单',
      content: '拒单将取消该订单，并按订单实付金额发起全额退款。确认继续？',
      confirmText: '确认拒单',
      cancelText: '再想想',
      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.setData({ acting: true, showRejectPanel: false });

        wx.request({
          url: API_BASE + '/api/merchant/orders/' + this.data.orderId + '/reject',
          method: 'POST',
          header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
          timeout: 5000,
          data: { reason },

          success: (response) => {
            const body = response.data || {};

            this.setData({ acting: false });

            if (handleAuthFailure(response.statusCode)) {
              return;
            }

            if (response.statusCode === 200 && body.code === 0) {
              const refund = body.data && body.data.refund;
              wx.showToast({
                title:
                  refund && refund.status === 'success'
                    ? refund.is_simulated
                      ? '已拒单，模拟退款成功'
                      : '已拒单，退款已处理'
                    : '已拒单，退款处理中',
                icon: 'none'
              });
              this.loadOrder();
              return;
            }

            wx.showToast({
              title: body.message || '拒单失败，状态码：' + response.statusCode,
              icon: 'none'
            });
            this.loadOrder();
          },

          fail: (error) => {
            console.error('拒单请求失败：', error);
            this.setData({ acting: false });
            wx.showToast({
              title: '无法连接后端，请检查 node index.js 是否正在运行',
              icon: 'none'
            });
          }
        });
      }
    });
  },

  accept() {
    this.advanceState('accept', '接单成功');
  },

  ready() {
    this.advanceState('ready', '制作完成');
  }
});
