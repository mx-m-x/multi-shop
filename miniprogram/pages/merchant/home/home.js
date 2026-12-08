const { API_BASE, getAuthHeader, handleAuthFailure, toImageUrl } = require('../../../utils/util.js');

Page({
  data: {
    shops: [],
    loading: true,
    errorMessage: '',
    // 正在切换营业状态的店铺 id，避免重复点击
    togglingId: 0
  },

  onLoad() {
    this.loadShops();
  },

  onShow() {
    // 首次 onShow 紧跟 onLoad，跳过；之后从添加店铺页返回时自动刷新
    if (this.hasShown) {
      this.loadShops();
    }

    this.hasShown = true;
  },

  // 编辑店铺：复用添加店铺页，带 id 即进入编辑态
  goToEditShop(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!shopId) {
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/shop-add/shop-add?id=' + shopId
    });
  },

  // 快速切换营业 / 休息：把该店铺现有字段原样带回，只改 status
  toggleShopStatus(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!shopId || this.data.togglingId) {
      return;
    }

    const shop = (this.data.shops || []).find((item) => item.id === shopId);

    if (!shop) {
      return;
    }

    const nextStatus = shop.status === 'online' ? 'offline' : 'online';

    this.setData({
      togglingId: shopId
    });

    wx.request({
      url: API_BASE + '/api/merchant/shops/' + shopId,
      method: 'PUT',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {
        name: shop.name,
        logo_url: shop.logo_url || '',
        address: shop.address || '',
        phone: shop.phone || '',
        status: nextStatus,
        open_time: shop.open_time || '',
        close_time: shop.close_time || ''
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
            title: nextStatus === 'online' ? '已开始营业' : '已设为休息',
            icon: 'success'
          });
          this.loadShops();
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

  goToAddShop() {
    wx.navigateTo({
      url: '/pages/admin/shop-add/shop-add'
    });
  },

  onLogoError(e) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));

    if (!Number.isInteger(index) || index < 0) {
      return;
    }

    this.setData({
      ['shops[' + index + '].logoUrl']: ''
    });
  },

  goToProducts(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!shopId) {
      return;
    }

    wx.navigateTo({
      url: '/pages/merchant/product-list/product-list?shop_id=' + shopId
    });
  },

  goToOrderList() {
    wx.navigateTo({
      url: '/pages/merchant/order-list/order-list'
    });
  },

  loadShops() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/merchant/shops',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            loading: false
          });
          return;
        }

        if (res.statusCode === 200 && res.data && res.data.code === 0) {
          const shops = (res.data.data || []).map((item) =>
            Object.assign({}, item, {
              logoUrl: toImageUrl(item.logo_url)
            })
          );

          this.setData({
            shops,
            loading: false
          });
        } else {
          // 403 说明当前账号没有商家资格，直接显示后端给出的原因
          this.setData({
            shops: [],
            errorMessage: (res.data && res.data.message) || '接口返回异常，状态码：' + res.statusCode,
            loading: false
          });
        }
      },

      fail: (error) => {
        console.error('商家店铺请求失败：', error);

        this.setData({
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  }
});
