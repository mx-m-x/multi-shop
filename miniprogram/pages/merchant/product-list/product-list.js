const {
  formatPriceYuan,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  toImageUrl
} = require('../../../utils/util.js');

Page({
  data: {
    shopId: 0,
    shopName: '',
    shopStatusText: '',
    shopHoursText: '',
    products: [],
    loading: true,
    errorMessage: '',
    // 正在切换上下架的商品 id，避免重复点击
    togglingId: 0,
    soldOutId: 0
  },

  onLoad(query) {
    const shopId = Number((query && query.shop_id) || 0);

    this.setData({
      shopId
    });

    this.loadProducts();
  },

  onShow() {
    // 首次 onShow 紧跟 onLoad，跳过；之后从添加商品页返回时自动刷新
    if (this.hasShown) {
      this.loadProducts();
    }

    this.hasShown = true;
  },

  // 图片加载失败就隐藏，不显示破图
  onImageError(e) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));

    if (!Number.isInteger(index) || index < 0) {
      return;
    }

    this.setData({
      ['products[' + index + '].imageUrl']: ''
    });
  },

  // 编辑商品：复用添加商品页，带 id 即进入编辑态
  goToEditProduct(e) {
    const productId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!productId || !this.data.shopId) {
      return;
    }

    wx.navigateTo({
      url: '/pages/merchant/product-add/product-add?shop_id=' + this.data.shopId + '&id=' + productId
    });
  },

  // 标记售罄 / 恢复销售：和上下架完全独立，只改 is_sold_out 一个字段
  toggleSoldOut(e) {
    const dataset = e.currentTarget.dataset || {};
    const productId = Number(dataset.id || 0);
    const current = dataset.soldOut === true || dataset.soldOut === 'true';

    if (!productId || this.data.soldOutId) {
      return;
    }

    this.setData({
      soldOutId: productId
    });

    wx.request({
      url: API_BASE + '/api/merchant/products/' + productId + '/sold-out',
      method: 'PATCH',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,
      data: {
        is_sold_out: !current
      },

      success: (res) => {
        this.setData({
          soldOutId: 0
        });

        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: current ? '已恢复销售' : '已标记售罄',
            icon: 'success'
          });
          // 成功后再拉一次列表，页面以后端数据为准
          this.loadProducts();
          return;
        }

        // 失败时保留现有列表数据，只提示后端错误
        wx.showToast({
          title: body.message || '操作失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('售罄操作失败：', error);

        this.setData({
          soldOutId: 0
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  // 快速上架 / 下架：把该商品现有字段原样带回，只改 status
  toggleProductStatus(e) {
    const productId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!productId || this.data.togglingId) {
      return;
    }

    const product = (this.data.products || []).find((item) => item.id === productId);

    if (!product) {
      return;
    }

    const nextStatus = product.status === 'on_sale' ? 'off_sale' : 'on_sale';

    this.setData({
      togglingId: productId
    });

    wx.request({
      url: API_BASE + '/api/merchant/products/' + productId,
      method: 'PUT',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {
        name: product.name,
        price_cents: product.price_cents,
        image_url: product.image_url || '',
        description: product.description || '',
        status: nextStatus
      },

      success: (res) => {
        this.setData({
          togglingId: 0
        });

        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: nextStatus === 'on_sale' ? '已上架' : '已下架',
            icon: 'success'
          });
          this.loadProducts();
          return;
        }

        wx.showToast({
          title: body.message || '操作失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: () => {
        this.setData({
          togglingId: 0
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  goToAddProduct() {
    wx.navigateTo({
      url: '/pages/merchant/product-add/product-add?shop_id=' + this.data.shopId
    });
  },

  loadProducts() {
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
      url: API_BASE + '/api/merchant/products?shop_id=' + this.data.shopId,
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
          const list = data.products || [];

          const products = list.map((item) =>
            Object.assign({}, item, {
              priceYuan: formatPriceYuan(item.price_cents),
              imageUrl: toImageUrl(item.image_url),
              // 售罄与上下架是两件事，页面上分开显示
              isSoldOut: Boolean(item.is_sold_out)
            })
          );

          this.setData({
            shopName: (data.shop && data.shop.name) || '',
            // 商家店铺主页要显示「当前实际营业状态」
            shopStatusText: (data.shop && data.shop.shop_status_text) || '',
            shopHoursText: (data.shop && data.shop.business_hours_text) || '',
            products,
            loading: false
          });
        } else {
          this.setData({
            errorMessage:
              body.message || '接口返回异常，状态码：' + res.statusCode,
            loading: false
          });
        }
      },

      fail: (error) => {
        console.error('商家商品请求失败：', error);

        this.setData({
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  }
});
