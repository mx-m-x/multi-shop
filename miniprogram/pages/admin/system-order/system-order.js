const { API_BASE, getAuthHeader, handleAuthFailure, formatPriceYuan } = require('../../../utils/util.js');

// 订单排查：按订单 id 查看全站任意店铺的订单（只读）。
// 后端每次查看都会写一条 order:read 审计日志，审计写不进去就不会返回数据。
// 返回内容里刻意没有 openid / token / 收货人手机号与地址。
Page({
  data: {
    orderId: '',
    reason: '',
    loading: false,
    errorMessage: '',
    order: null,
    fees: null,
    refund: null,
    afterSales: [],
    items: []
  },

  onOrderIdInput(e) {
    this.setData({
      orderId: e.detail.value
    });
  },

  onReasonInput(e) {
    this.setData({
      reason: e.detail.value
    });
  },

  search() {
    if (this.data.loading) {
      return;
    }

    const orderId = Number((this.data.orderId || '').trim());

    if (!Number.isInteger(orderId) || orderId <= 0) {
      wx.showToast({
        title: '请输入正确的订单 ID',
        icon: 'none'
      });
      return;
    }

    this.setData({
      loading: true,
      errorMessage: '',
      order: null,
      fees: null,
      refund: null,
      afterSales: [],
      items: []
    });

    let url = API_BASE + '/api/super-admin/orders/' + orderId;
    const reason = (this.data.reason || '').trim();

    if (reason !== '') {
      url += '?reason=' + encodeURIComponent(reason);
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
            loading: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const items = (data.items || []).map((item) => {
            return Object.assign({}, item, {
              unit_yuan: formatPriceYuan(item.unit_price_cents),
              subtotal_yuan: formatPriceYuan(item.subtotal_cents)
            });
          });

          // 完整费用快照：管理员排查订单金额与抽佣时用（历史订单是 legacy_v0，费用为 0）
          const fees = data.fees || null;
          // 退款记录（接单前取消/拒单、接单后取消申请被同意时产生）；管理员只读，没有强制退款入口
          const refund = data.refund || null;
          // 取消申请记录：只读排查，本轮不提供管理员强制同意/强制退款
          const afterSales = (data.after_sales || []).map((row) => ({
            id: row.id,
            statusText: row.status_text,
            reason: row.reason || '',
            note: row.merchant_note || '',
            requestedBy: row.requested_by_name || '—',
            reviewedBy: row.reviewed_by_name || '—',
            createdAt: row.created_at || ''
          }));

          this.setData({
            fees: fees
              ? {
                  goodsYuan: formatPriceYuan(fees.goods_amount_cents || 0),
                  packagingYuan: formatPriceYuan(fees.packaging_fee_cents || 0),
                  deliveryYuan: formatPriceYuan(fees.delivery_fee_cents || 0),
                  discountYuan: formatPriceYuan(fees.discount_cents || 0),
                  platformFeeYuan: formatPriceYuan(fees.platform_fee_cents || 0),
                  merchantIncomeYuan: formatPriceYuan(fees.merchant_income_cents || 0),
                  riderFeeYuan: formatPriceYuan(fees.rider_fee_cents || 0),
                  commissionPercent: (Number(fees.commission_rate_bp || 0) / 100).toFixed(2),
                  version: fees.fee_rule_version || ''
                }
              : null,
            refund: refund
              ? {
                  refund_no: refund.refund_no,
                  amountYuan: formatPriceYuan(refund.amount_cents || 0),
                  statusText: refund.status_text,
                  channelText: refund.channel_text,
                  reason: refund.reason || '',
                  initiator: refund.initiator_type,
                  reversalCustomerYuan: formatPriceYuan(refund.reversal ? refund.reversal.customer_cents : 0),
                  reversalMerchantYuan: formatPriceYuan(refund.reversal ? refund.reversal.merchant_income_cents : 0),
                  reversalPlatformYuan: formatPriceYuan(refund.reversal ? refund.reversal.platform_fee_cents : 0),
                  reversalRiderYuan: formatPriceYuan(refund.reversal ? refund.reversal.rider_fee_cents : 0),
                  riderFeeIncurred: refund.rider_fee_incurred
                }
              : null,
            afterSales,
            order: Object.assign({}, data, {
              total_yuan: formatPriceYuan(data.total_cents)
            }),
            items,
            loading: false
          });
          return;
        }

        this.setData({
          loading: false,
          errorMessage: body.message || '查询失败，状态码：' + res.statusCode
        });
      },

      fail: (error) => {
        console.error('查询订单失败：', error);

        this.setData({
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  }
});
