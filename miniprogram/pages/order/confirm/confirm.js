const {
  formatPriceYuan,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  getAuthToken,
  toImageUrl
} = require('../../../utils/util.js');

// 把后端返回的超时秒数变成「15 分钟」「45 秒」这种人话
function formatPayTimeout(seconds) {
  const value = Number(seconds);

  if (!Number.isFinite(value) || value <= 0) {
    return '';
  }

  if (value % 60 === 0) {
    return Math.round(value / 60) + ' 分钟';
  }

  return Math.round(value) + ' 秒';
}

Page({
  data: {
    shopId: 0,
    shop: null,
    lines: [],
    selectedCount: 0,
    // 费用明细：商品金额 + 包装费 + 配送费 = 实付（都来自后端店铺详情，前端只做展示）
    goodsYuan: '0.00',
    packagingYuan: '0.00',
    deliveryYuan: '0.00',
    payableCents: 0,
    totalYuan: '0.00',
    receiverName: '',
    receiverPhone: '',
    deliveryAddress: '',
    remark: '',
    loading: true,
    errorMessage: '',
    submitting: false,
    // 下单后多久内必须支付（来自后端，纯展示；真正的超时判断在后端）
    payTimeoutText: ''
  },

  onLoad(query) {
    // 下单必须有登录态，没有就到此为止，不发任何下单请求
    if (!getAuthToken()) {
      this.setData({
        loading: false,
        errorMessage: '未登录，请先登录后再下单'
      });
      return;
    }

    const shopId = Number((query && query.shop_id) || 0);

    let items = [];

    try {
      const raw = decodeURIComponent((query && query.items) || '[]');
      const parsed = JSON.parse(raw);

      if (Array.isArray(parsed)) {
        items = parsed;
      }
    } catch (error) {
      console.error('解析下单商品失败：', error);
      items = [];
    }

    // 只保存 product_id 和 quantity，页面上不保留任何前端传入的金额
    this.requestedItems = items
      .map((item) => ({
        product_id: Number(item && item.product_id),
        quantity: Number(item && item.quantity)
      }))
      .filter(
        (item) =>
          Number.isInteger(item.product_id) &&
          item.product_id > 0 &&
          Number.isInteger(item.quantity) &&
          item.quantity > 0
      );

    this.setData({
      shopId
    });

    this.loadDetail();
  },

  loadDetail() {
    if (!this.data.shopId) {
      this.setData({
        loading: false,
        errorMessage: '缺少店铺参数'
      });
      return;
    }

    if (!this.requestedItems || this.requestedItems.length === 0) {
      this.setData({
        loading: false,
        errorMessage: '没有可下单的商品，请返回重新选择'
      });
      return;
    }

    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/shop-detail?shop_id=' + this.data.shopId,
      method: 'GET',
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (res.statusCode !== 200 || body.code !== 0) {
          this.setData({
            loading: false,
            errorMessage: body.message || '加载失败，状态码：' + res.statusCode
          });
          return;
        }

        const data = body.data || {};
        const products = data.products || [];
        const productMap = new Map(products.map((p) => [p.id, p]));

        const lines = [];
        let count = 0;
        let cents = 0;
        let missing = false;

        for (const item of this.requestedItems) {
          const product = productMap.get(item.product_id);

          if (!product) {
            missing = true;
            break;
          }

          const subtotalCents = product.price_cents * item.quantity;

          count += item.quantity;
          cents += subtotalCents;

          lines.push({
            product_id: product.id,
            name: product.name,
            // 老商品可能没有图片，toImageUrl 对空值返回空字符串，页面据此隐藏图片区
            imageUrl: toImageUrl(product.image_url),
            unitYuan: formatPriceYuan(product.price_cents),
            quantity: item.quantity,
            subtotalYuan: formatPriceYuan(subtotalCents)
          });
        }

        if (missing) {
          this.setData({
            loading: false,
            errorMessage: '部分商品已下架，请返回重新选择'
          });
          return;
        }

        // 费用规则来自后端店铺详情：包装费与配送费都是每单固定值。
        // 这里算出来的只是「预览」，下单时后端会在事务里用最新规则重新计算。
        const shop = data.shop || null;
        const packagingCents = Number(shop && shop.packaging_fee_cents) || 0;
        const deliveryCents = Number(shop && shop.delivery_fee_cents) || 0;
        const payableCents = cents + packagingCents + deliveryCents;

        this.setData({
          shop,
          lines,
          selectedCount: count,
          goodsYuan: formatPriceYuan(cents),
          packagingYuan: formatPriceYuan(packagingCents),
          deliveryYuan: formatPriceYuan(deliveryCents),
          payableCents,
          totalYuan: formatPriceYuan(payableCents),
          payTimeoutText: formatPayTimeout(data.payment_timeout_seconds),
          loading: false
        });
      },

      fail: (error) => {
        console.error('确认页加载失败：', error);

        this.setData({
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  onLineImageError(e) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));

    if (!Number.isInteger(index) || index < 0) {
      return;
    }

    this.setData({
      ['lines[' + index + '].imageUrl']: ''
    });
  },

  onReceiverNameInput(e) {
    this.setData({
      receiverName: e.detail.value
    });
  },

  onReceiverPhoneInput(e) {
    this.setData({
      receiverPhone: e.detail.value
    });
  },

  onDeliveryAddressInput(e) {
    this.setData({
      deliveryAddress: e.detail.value
    });
  },

  onRemarkInput(e) {
    this.setData({
      remark: e.detail.value
    });
  },

  submit() {
    if (this.data.submitting) {
      return;
    }

    const receiverName = (this.data.receiverName || '').trim();
    const receiverPhone = (this.data.receiverPhone || '').trim();
    const deliveryAddress = (this.data.deliveryAddress || '').trim();
    const remark = (this.data.remark || '').trim();

    // 前端校验不通过时不发请求
    if (!this.requestedItems || this.requestedItems.length === 0) {
      wx.showToast({
        title: '没有可下单的商品',
        icon: 'none'
      });
      return;
    }

    if (receiverName === '') {
      wx.showToast({
        title: '请输入收货人',
        icon: 'none'
      });
      return;
    }

    if (receiverPhone === '') {
      wx.showToast({
        title: '请输入手机号',
        icon: 'none'
      });
      return;
    }

    if (!/^\d{6,20}$/.test(receiverPhone)) {
      wx.showToast({
        title: '手机号格式不正确',
        icon: 'none'
      });
      return;
    }

    if (deliveryAddress === '') {
      wx.showToast({
        title: '请输入配送地址',
        icon: 'none'
      });
      return;
    }

    this.setData({
      submitting: true
    });

    wx.request({
      url: API_BASE + '/api/orders',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 8000,

      // 不传 user_id：订单归属完全由后端根据 token 决定
      data: {
        shop_id: this.data.shopId,
        receiver_name: receiverName,
        receiver_phone: receiverPhone,
        delivery_address: deliveryAddress,
        remark,
        // 只提交商品 id 和数量，金额一律由后端计算
        items: this.requestedItems.map((item) => ({
          product_id: item.product_id,
          quantity: item.quantity
        }))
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
          const order = body.data || {};

          // 下单时费用可能已经变了（商家改包装费 / 平台改配送费）：
          // 以后端返回的实付为准，若与页面预览不一致，必须明确告知并让用户确认，
          // 绝不「静默按新价格下单」。
          const actualPayable = Number(order.total_cents);
          const previewPayable = Number(this.data.payableCents) || 0;

          if (Number.isFinite(actualPayable) && actualPayable !== previewPayable) {
            const fees = order.fees || {};

            wx.showModal({
              title: '费用已更新',
              content:
                '下单金额与页面预览不一致（已按最新费用下单）：\n' +
                '商品 ' + formatPriceYuan(fees.goods_amount_cents || 0) + ' 元' +
                ' + 包装 ' + formatPriceYuan(fees.packaging_fee_cents || 0) + ' 元' +
                ' + 配送 ' + formatPriceYuan(fees.delivery_fee_cents || 0) + ' 元' +
                ' = 实付 ' + formatPriceYuan(actualPayable) + ' 元' +
                '\n如不接受可在订单详情里取消未支付订单。',
              showCancel: false,
              confirmText: '知道了',
              success: () => {
                wx.redirectTo({
                  url: '/pages/order/detail/detail?id=' + order.id
                });
              }
            });

            this.setData({ submitting: false });
            return;
          }

          wx.showToast({
            title: '下单成功',
            icon: 'success'
          });

          // 用 redirectTo 替换掉确认页，避免返回后重复下单
          setTimeout(() => {
            wx.redirectTo({
              url: '/pages/order/detail/detail?id=' + order.id
            });
          }, 600);
        } else {
          const errorCode = body.data && body.data.error_code;
          const needRefresh =
            errorCode === 'SHOP_CLOSED' ||
            errorCode === 'PRODUCT_SOLD_OUT' ||
            errorCode === 'PRODUCT_OFF_SHELF';

          wx.showModal({
            title: '无法下单',
            content: body.message || '下单失败，状态码：' + res.statusCode,
            showCancel: needRefresh,
            confirmText: needRefresh ? '返回店铺' : '知道了',
            cancelText: '留在本页',
            success: (modalRes) => {
              if (needRefresh && modalRes.confirm) {
                // 回店铺详情页重新拉取最新营业/售罄状态，避免反复提交无效订单
                wx.redirectTo({
                  url: '/pages/shop/detail/detail?shop_id=' + this.data.shopId
                });
              }
            }
          });

          this.setData({
            submitting: false
          });
        }
      },

      fail: (error) => {
        console.error('下单请求失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          submitting: false
        });
      }
    });
  }
});
