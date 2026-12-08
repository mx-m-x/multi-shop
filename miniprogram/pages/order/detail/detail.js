const {
  formatPriceYuan,
  formatTime,
  formatOrderStatus,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  toImageUrl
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

// 倒计时展示：秒 -> mm:ss
function formatCountdown(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;

  return (minutes < 10 ? '0' + minutes : String(minutes)) + ':' + (seconds < 10 ? '0' + seconds : String(seconds));
}

// 退款记录只做展示：金额转元、状态文案来自后端（开发环境会明确写「模拟退款」）
function formatRefund(refund) {
  return Object.assign({}, refund, {
    amountYuan: formatPriceYuan(refund.amount_cents || 0),
    // 顾客只关心「退多少、退到哪一步」，反向账务属于平台内部，不在页面展示
    createdText: formatCreatedAt(refund.created_at),
    finishedText: refund.finished_at ? formatCreatedAt(refund.finished_at) : ''
  });
}

Page({
  data: {
    orderId: 0,
    order: null,
    items: [],
    loading: true,
    errorMessage: '',
    paying: false,
    canPay: false,
    completing: false,
    canComplete: false,
    // 取消订单
    cancelling: false,
    canCancel: false,
    // 已支付未接单：可以「取消并申请退款」
    canCancelPaid: false,
    // 退款记录（取消后展示金额/状态/退款单号）
    refund: null,
    refundAmountYuan: '',
    refundStatusText: '',
    refundIsSimulated: false,
    // 支付倒计时（只做展示；订单是否超时以后端返回的 is_expired 为准）
    payCountdownText: '',
    payRemainingSeconds: 0,
    isExpired: false,
    expiredText: '',
    // 配送异常提示：只有 open / processing 时后端才下发，resolved 后自动消失
    deliveryIssueNotice: '',
    // 支付模式：wechat = 真实微信支付；dev_mock = 开发模拟；unavailable = 未接入
    paymentMode: 'dev_mock',
    // 取消申请（商家已接单、骑手还没接单这段窗口）：
    // 注意它不是订单状态，订单仍然是「商家制作中」或「待骑手接单」
    afterSale: null,
    canApplyCancel: false,
    cancelApplyPending: false,
    cancelApplyRejected: false,
    cancelApplyNote: '',
    // 状态时间线（后端只给展示字段）
    timeline: []
  },

  onLoad(query) {
    const orderId = Number((query && query.id) || 0);

    this.setData({
      orderId
    });

    this.loadAppConfig();
    this.loadOrder();
  },

  // 支付模式由后端配置决定（真实微信 / 开发模拟），前端不写死文案
  loadAppConfig() {
    wx.request({
      url: API_BASE + '/api/app/config',
      method: 'GET',
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};

          this.setData({
            paymentMode: data.payment_mode || 'dev_mock'
          });
        }
      },

      fail: () => {
        // 拿不到配置就按「未接入真实支付」处理，避免把开发模拟说成真实支付
        this.setData({
          paymentMode: 'dev_mock'
        });
      }
    });
  },

  // silent=true 时用于倒计时归零后的刷新：不整页 loading，避免界面闪一下
  loadOrder(options) {
    const silent = Boolean(options && options.silent);

    if (!this.data.orderId) {
      this.setData({
        loading: false,
        errorMessage: '缺少订单参数'
      });
      return;
    }

    if (!silent) {
      this.setData({
        loading: true,
        errorMessage: ''
      });
    }

    wx.request({
      url: API_BASE + '/api/orders/' + this.data.orderId,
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
              // 旧订单没有图片快照时为空，页面会隐藏图片区
              imageUrl: toImageUrl(item.product_image_url),
              unitYuan: formatPriceYuan(item.unit_price_cents),
              subtotalYuan: formatPriceYuan(item.subtotal_cents)
            })
          );

          const isExpired = Boolean(order && order.is_expired);
          const refund = data.refund || null;
          // 配送异常提示：后端只给一句通用文案（open/processing 才有，resolved 后消失），
          // 这里不做任何推断，也不展示异常类型或内部处理信息
          const issueNotice = data.delivery_issue && data.delivery_issue.notice
            ? String(data.delivery_issue.notice)
            : '';
          // 取消申请：待审核 / 已同意 / 已拒绝。已同意时订单会变成已取消（走现有取消 + 退款展示）
          const afterSale = data.after_sale || null;
          const afterSalePending = Boolean(afterSale && afterSale.status === 'pending');
          const afterSaleRejected = Boolean(afterSale && afterSale.status === 'rejected');
          const timeline = (data.status_timeline || []).map((node) =>
            Object.assign({}, node, {
              timeText: formatCreatedAt(node.created_at)
            })
          );

          // 是否显示「订单已超时取消」：状态已取消且原因就是超时
          let expiredText = '';

          if (order && order.status === 'cancelled' && order.cancel_reason === 'payment_timeout') {
            expiredText = '订单已超时取消';
          } else if (order && order.status === 'pending_payment' && isExpired) {
            expiredText = '支付已超时，订单即将自动取消';
          }

          this.setData({
            order: order
              ? Object.assign({}, order, {
                  totalYuan: formatPriceYuan(order.total_cents),
                  // 下单时冻结的费用明细（后端只下发顾客视角的四项）
                  goodsYuan: formatPriceYuan(order.goods_amount_cents || 0),
                  packagingYuan: formatPriceYuan(order.packaging_fee_cents || 0),
                  deliveryYuan: formatPriceYuan(order.delivery_fee_cents || 0),
                  statusText: formatOrderStatus(order.status),
                  createdAtText: formatCreatedAt(order.created_at),
                  cancelReasonText: order.cancel_reason_text || ''
                })
              : null,
            items,
            timeline,
            isExpired,
            expiredText,
            deliveryIssueNotice: issueNotice,
            payRemainingSeconds: order ? Number(order.pay_remaining_seconds || 0) : 0,
            // 只有「待支付且未过期」才显示支付按钮
            canPay: !!(order && order.status === 'pending_payment' && !isExpired),
            canComplete: !!(order && order.status === 'delivered'),
            // 待支付且未过期才显示取消按钮
            canCancel: !!(order && order.status === 'pending_payment' && !isExpired),
            // 已支付、商家还没接单：本轮允许取消并全额退款；商家接单后按钮消失
            canCancelPaid: !!(order && order.status === 'paid_pending_accept'),
            afterSale,
            // 商家已接单、骑手还没接单且没有待审核申请时，才能发起取消申请
            canApplyCancel: Boolean(
              order &&
                (order.status === 'preparing' || order.status === 'ready_for_pickup') &&
                !afterSalePending
            ),
            cancelApplyPending: afterSalePending,
            cancelApplyRejected: afterSaleRejected,
            cancelApplyNote: afterSaleRejected && afterSale ? afterSale.merchant_note || '' : '',
            refund: refund ? formatRefund(refund) : null,
            refundAmountYuan: refund ? formatPriceYuan(refund.amount_cents) : '',
            refundStatusText: refund ? refund.status_text : '',
            refundIsSimulated: Boolean(refund && refund.is_simulated && refund.status === 'success'),
            loading: false
          });

          this.syncCountdown();
        } else {
          this.setData({
            order: null,
            items: [],
            errorMessage: body.message || '加载失败，状态码：' + res.statusCode,
            loading: false
          });
        }
      },

      fail: (error) => {
        console.error('订单详情请求失败：', error);

        this.setData({
          order: null,
          items: [],
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  },

  // 倒计时只用于展示：真正能不能付、有没有超时，全部以后端返回为准
  syncCountdown() {
    this.stopCountdown();

    const seconds = Number(this.data.payRemainingSeconds || 0);
    const status = this.data.order && this.data.order.status;

    if (!seconds || status !== 'pending_payment' || this.data.isExpired) {
      this.setData({
        payCountdownText: ''
      });
      return;
    }

    this.countdownDeadline = Date.now() + seconds * 1000;
    this.tickCountdown();

    this.countdownTimer = setInterval(() => {
      this.tickCountdown();
    }, 1000);
  },

  tickCountdown() {
    const left = Math.max(0, Math.round((this.countdownDeadline - Date.now()) / 1000));

    this.setData({
      payCountdownText: formatCountdown(left)
    });

    if (left <= 0) {
      this.stopCountdown();
      // 归零后立刻重新查询：订单可能已被系统自动取消
      this.loadOrder({ silent: true });
    }
  },

  stopCountdown() {
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  },

  onShow() {
    // 首次 onShow 紧跟 onLoad，跳过；切回前台时静默刷新状态并恢复倒计时
    if (this.hasShown && this.data.orderId) {
      this.loadOrder({ silent: true });
    }

    this.hasShown = true;
  },

  onHide() {
    this.stopCountdown();
  },

  onUnload() {
    this.stopCountdown();
  },

  onItemImageError(e) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));

    if (!Number.isInteger(index) || index < 0) {
      return;
    }

    this.setData({
      ['items[' + index + '].imageUrl']: ''
    });
  },

  // 取消订单：
  //   未支付     → 普通取消，不产生退款
  //   已支付未接单 → 取消并全额退款（二次确认里明确写出退款金额）
  cancelOrder() {
    if (this.data.cancelling || (!this.data.canCancel && !this.data.canCancelPaid)) {
      return;
    }

    const isPaidCancel = this.data.canCancelPaid;
    const amountText = this.data.order ? this.data.order.totalYuan : '';
    const isRealWechatPay = this.data.paymentMode === 'wechat';

    wx.showModal({
      title: isPaidCancel ? '取消订单并申请退款' : '取消订单',
      content: isPaidCancel
        ? '确认取消这笔订单？将按订单实付金额 ' +
          amountText +
          ' 元发起全额退款' +
          (isRealWechatPay ? '，将原路退回微信支付账户。' : '（开发环境为模拟退款，不会产生真实资金退款）。')
        : '确认取消这笔未支付订单？取消后不可恢复',
      // confirmText / cancelText 最多 4 个汉字（wx.showModal 的硬限制）：
      // 超长时微信既不弹窗也不报错，点按钮会「毫无反应」，请求自然发不出去
      confirmText: isPaidCancel ? '确认退款' : '确认取消',
      cancelText: '再想想',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.doCancel(isPaidCancel);
      }
    });
  },

  doCancel(isPaidCancel) {
    if (this.data.cancelling) {
      return;
    }

    this.setData({
      cancelling: true
    });

    wx.request({
      url: API_BASE + '/api/orders/' + this.data.orderId + '/cancel',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {},

      success: (res) => {
        const body = res.data || {};

        this.setData({
          cancelling: false
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const refund = data.refund || null;

          wx.showToast({
            // 已支付取消：区分开发模拟与真实渠道，绝不把模拟写成已到账
            title: isPaidCancel
              ? refund && refund.status === 'success'
                ? refund.is_simulated
                  ? '已取消，模拟退款成功'
                  : '已取消，退款已处理'
                : '已取消，退款处理中'
              : '订单已取消',
            icon: 'success'
          });

          // 重新拉取：状态变「已取消」，支付与取消按钮都会消失
          this.loadOrder();
          return;
        }

        wx.showToast({
          title: body.message || '取消失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('取消订单请求失败：', error);

        this.setData({
          cancelling: false
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  // 申请取消（商家已接单、骑手还没接单）：
  //   1. 先填原因（wx.showModal editable），原因必填；
  //   2. 再二次确认；
  //   3. 提交后订单状态不变，等商家审核。
  applyCancel() {
    if (this.data.cancelling || !this.data.canApplyCancel) {
      return;
    }

    wx.showModal({
      title: '申请取消原因',
      editable: true,
      placeholderText: '请说明取消原因（商家据此审核）',
      confirmText: '下一步',
      cancelText: '取消',

      success: (inputRes) => {
        if (!inputRes.confirm) {
          return;
        }

        const reason = (inputRes.content || '').trim();

        if (reason === '') {
          wx.showToast({ title: '请填写取消原因', icon: 'none' });
          return;
        }

        wx.showModal({
          title: '确认提交申请',
          content: '取消原因：' + (reason.length > 40 ? reason.slice(0, 40) + '…' : reason),
          confirmText: '确认申请',
          cancelText: '返回修改',

          success: (confirmRes) => {
            if (!confirmRes.confirm) {
              return;
            }

            this.submitCancelApply(reason);
          }
        });
      }
    });
  },

  submitCancelApply(reason) {
    if (this.data.cancelling) {
      return;
    }

    this.setData({
      cancelling: true
    });

    wx.request({
      url: API_BASE + '/api/orders/' + this.data.orderId + '/after-sales',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,
      // 只提交类型与原因，订单 id 在路径里，其它字段后端一律不读
      data: { type: 'cancel_full', reason },

      success: (res) => {
        const body = res.data || {};

        this.setData({
          cancelling: false
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: '已提交，等待商家审核', icon: 'none' });
          this.loadOrder();
          return;
        }

        if (res.statusCode === 409) {
          // 已有待审核申请 / 状态已变化：都按后端文案提示，并刷新真实状态
          wx.showToast({
            title: body.message || '申请失败，请刷新后重试',
            icon: 'none'
          });
          this.loadOrder();
          return;
        }

        wx.showToast({
          title: body.message || '申请失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('取消申请请求失败：', error);

        this.setData({
          cancelling: false
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  // 发起支付：先明确告知支付方式，再调用统一支付接口
  pay() {
    if (this.data.paying) {
      return;
    }

    if (this.data.paymentMode === 'unavailable') {
      wx.showToast({
        title: '当前暂未开通在线支付',
        icon: 'none'
      });
      return;
    }

    const isWechat = this.data.paymentMode === 'wechat';

    wx.showModal({
      title: isWechat ? '确认支付' : '模拟支付（开发测试）',
      content: isWechat
        ? '将调起微信支付，金额以订单实付为准。确认继续？'
        : '仅用于本地开发，不会发生真实扣款。确认继续？',
      confirmText: '确认支付',
      cancelText: '取消',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.doPay();
      }
    });
  },

  doPay() {
    if (this.data.paying) {
      return;
    }

    this.setData({
      paying: true
    });

    // 统一支付入口：后端根据 WECHAT_PAY_ENABLED 决定走微信还是开发模拟
    wx.request({
      url: API_BASE + '/api/orders/' + this.data.orderId + '/pay',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 8000,

      // 只带 token，不传 user_id / 金额，金额永远以后端订单快照为准
      data: {},

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            paying: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};

          // 真实微信支付：调起收银台，期间保持 paying=true 防止重复发起。不打印任何支付响应内容
          if (data.mode === 'wechat' && data.pay_params) {
            this.invokeWechatPay(data.pay_params);
            return;
          }

          // 开发模拟支付
          wx.showToast({
            title: '模拟支付成功',
            icon: 'success'
          });

          this.setData({
            paying: false
          });
          this.loadOrder();
          return;
        }

        wx.showToast({
          title: body.message || '支付失败，状态码：' + res.statusCode,
          icon: 'none'
        });

        this.setData({
          paying: false
        });
      },

      fail: (error) => {
        console.error('支付下单请求失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          paying: false
        });
      }
    });
  },

  // 调起微信收银台。用户取消支付属于正常操作：订单保持待支付，不报错、不 toast 失败
  invokeWechatPay(payParams) {
    wx.requestPayment({
      timeStamp: payParams.timeStamp,
      nonceStr: payParams.nonceStr,
      package: payParams.package,
      signType: payParams.signType || 'RSA',
      paySign: payParams.paySign,

      success: () => {
        this.setData({
          paying: false
        });

        wx.showToast({
          title: '支付成功，正在确认结果',
          icon: 'success'
        });

        // 支付结果最终以微信回调为准：稍等一下再拉一次详情
        setTimeout(() => {
          this.loadOrder();
        }, 1200);
      },

      fail: (error) => {
        this.setData({
          paying: false
        });

        const errMsg = String((error && error.errMsg) || '');
        // 用户主动取消：明确提示但不算失败，订单仍是待支付
        const canceled = errMsg.indexOf('cancel') >= 0;

        wx.showToast({
          title: canceled ? '已取消支付，订单仍待支付' : '支付未完成，请重试',
          icon: 'none'
        });

        this.loadOrder();
      }
    });
  },

  // 顾客确认收货：仅 delivered 状态可操作
  complete() {
    if (this.data.completing) {
      return;
    }

    wx.showModal({
      title: '确认收货',
      content: '确认已经收到该订单的商品？',
      confirmText: '确认收货',
      cancelText: '取消',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.doComplete();
      }
    });
  },

  doComplete() {
    if (this.data.completing) {
      return;
    }

    this.setData({
      completing: true
    });

    wx.request({
      url: API_BASE + '/api/orders/' + this.data.orderId + '/complete',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      // 只带 token，不再传 user_id
      data: {},

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            completing: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: '已确认收货',
            icon: 'success'
          });

          // 重新拉取，状态变「已完成」，按钮消失
          this.loadOrder();
        } else {
          wx.showToast({
            title: body.message || '确认收货失败，状态码：' + res.statusCode,
            icon: 'none'
          });
        }

        this.setData({
          completing: false
        });
      },

      fail: (error) => {
        console.error('确认收货请求失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          completing: false
        });
      }
    });
  }
});
