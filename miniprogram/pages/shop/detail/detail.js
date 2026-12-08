const { API_BASE, formatPriceYuan, getAuthToken, toImageUrl } = require('../../../utils/util.js');

const QUANTITY_MAX = 999;

Page({
  data: {
    shopId: 0,
    shop: null,
    products: [],
    loading: true,
    errorMessage: '',
    // 店铺停业：后端返回「店铺休息中」，这里单独用中性样式提示，不当作错误
    closed: false,
    selectedCount: 0,
    totalYuan: '0.00',
    // 店铺营业状态（后端按 Asia/Shanghai 计算）
    shopOpenText: '',
    shopHoursText: ''
  },

  onLoad(query) {
    const shopId = Number((query && query.shop_id) || 0);

    this.setData({
      shopId
    });

    this.loadDetail();
  },

  onShow() {
    // 从订单确认页返回时，把数量清零，避免上次的选择残留
    if (this.hasShown) {
      this.resetQuantity();
    }

    this.hasShown = true;
  },

  resetQuantity() {
    const products = (this.data.products || []).map((item) =>
      Object.assign({}, item, { quantity: 0 })
    );

    this.setData({
      products,
      selectedCount: 0,
      totalYuan: '0.00'
    });
  },

  loadDetail() {
    if (!this.data.shopId) {
      this.setData({
        loading: false,
        errorMessage: '缺少店铺参数'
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

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const list = data.products || [];

          const products = list.map((item) =>
            Object.assign({}, item, {
              priceYuan: formatPriceYuan(item.price_cents),
              imageUrl: toImageUrl(item.image_url),
              // 售罄商品仍然展示，但不能选数量
              isSoldOut: Boolean(item.is_sold_out),
              // 以「店铺营业 + 商品未售罄」作为能否选择数量的依据
              canBuy: item.can_buy === true,
              quantity: 0
            })
          );

          const shop = data.shop || null;
          const isOpen = Boolean(shop && shop.is_open);

          this.setData({
            closed: !isOpen,
            shopOpenText: shop ? shop.shop_status_text || '' : '',
            shopHoursText: shop ? shop.business_hours_text || '' : '',
            shop: shop
              ? Object.assign({}, shop, { logoUrl: toImageUrl(shop.logo_url) })
              : null,
            products,
            selectedCount: 0,
            totalYuan: '0.00',
            loading: false
          });
        } else {
          // 店铺不存在 / 停业休息：显示后端 message，不崩溃
          const message = body.message || '加载失败，状态码：' + res.statusCode;

          this.setData({
            shop: null,
            products: [],
            closed: message === '店铺休息中',
            selectedCount: 0,
            totalYuan: '0.00',
            errorMessage: message,
            loading: false
          });
        }
      },

      fail: (error) => {
        console.error('店铺详情请求失败：', error);

        this.setData({
          shop: null,
          products: [],
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  },

  // 图片加载失败就隐藏，不显示破图
  onLogoError() {
    this.setData({
      'shop.logoUrl': ''
    });
  },

  onProductImageError(e) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));

    if (!Number.isInteger(index) || index < 0) {
      return;
    }

    this.setData({
      ['products[' + index + '].imageUrl']: ''
    });
  },

  decrease(e) {
    this.changeQuantity(e, -1);
  },

  increase(e) {
    this.changeQuantity(e, 1);
  },

  changeQuantity(e, delta) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));
    const products = this.data.products || [];

    if (!products[index]) {
      return;
    }

    // 售罄商品或休息中的店铺，不允许调整数量
    if (products[index].isSoldOut) {
      wx.showToast({ title: '该商品已售罄', icon: 'none' });
      return;
    }

    if (this.data.closed) {
      wx.showToast({ title: '店铺休息中，暂时无法下单', icon: 'none' });
      return;
    }

    const current = products[index].quantity || 0;
    let next = current + delta;

    // 不能减到负数
    if (next < 0) {
      next = 0;
    }

    if (next > QUANTITY_MAX) {
      next = QUANTITY_MAX;
    }

    if (next === current) {
      return;
    }

    this.setData({
      ['products[' + index + '].quantity']: next
    });

    this.refreshSummary();
  },

  // 合计只用于页面展示，最终金额以后端计算为准
  refreshSummary() {
    const products = this.data.products || [];
    let count = 0;
    let cents = 0;

    for (const item of products) {
      const quantity = item.quantity || 0;

      if (quantity > 0) {
        count += quantity;
        cents += item.price_cents * quantity;
      }
    }

    this.setData({
      selectedCount: count,
      totalYuan: formatPriceYuan(cents)
    });
  },

  goToConfirm() {
    const products = this.data.products || [];
    const items = [];

    for (const item of products) {
      const quantity = item.quantity || 0;

      if (quantity > 0) {
        // 只传 product_id 和 quantity，不传任何金额
        items.push({
          product_id: item.id,
          quantity
        });
      }
    }

    if (items.length === 0) {
      wx.showToast({
        title: '请先选择商品',
        icon: 'none'
      });
      return;
    }

    // 页面上的状态可能是几分钟前拉的：进结算前再挡一次，后端还会最终裁决
    if (this.data.closed) {
      wx.showToast({
        title: '店铺休息中，暂时无法下单',
        icon: 'none'
      });
      this.loadDetail();
      return;
    }

    const soldOut = products.filter((item) => item.isSoldOut && (item.quantity || 0) > 0);

    if (soldOut.length > 0) {
      wx.showToast({
        title: '「' + soldOut[0].name + '」已售罄，请取消选择',
        icon: 'none'
      });
      this.loadDetail();
      return;
    }

    // 浏览店铺和商品不需要登录，但结算下单必须登录
    if (!getAuthToken()) {
      wx.showModal({
        title: '需要先登录',
        content: '登录后才能结算下单',
        confirmText: '去登录',
        success: (res) => {
          if (res.confirm) {
            wx.navigateTo({
              url: '/pages/auth/login/login'
            });
          }
        }
      });
      return;
    }

    wx.navigateTo({
      url:
        '/pages/order/confirm/confirm?shop_id=' +
        this.data.shopId +
        '&items=' +
        encodeURIComponent(JSON.stringify(items))
    });
  }
});
