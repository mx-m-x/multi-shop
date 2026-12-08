const { API_BASE, getAuthToken, toImageUrl } = require('../../utils/util.js');

Page({
  data: {
    shops: [],
    loading: true,
    errorMessage: ''
  },

  onLoad() {
    this.loadShops();
  },

  onShow() {
    // 首次 onShow 紧跟在 onLoad 之后，跳过以免重复请求；
    // 之后每次回到本页都重新拉取列表
    if (this.hasShown) {
      this.loadShops();
    }

    this.hasShown = true;
  },

  // 我的订单需要登录：未登录先进登录流程，公开浏览店铺不受影响
  goToOrders() {
    if (!getAuthToken()) {
      wx.showModal({
        title: '需要先登录',
        content: '登录后才能查看我的订单',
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
      url: '/pages/order/list/list'
    });
  },

  // 图片加载失败就把它隐藏掉，不显示破图
  onLogoError(e) {
    const index = Number((e.currentTarget.dataset && e.currentTarget.dataset.index));

    if (!Number.isInteger(index) || index < 0) {
      return;
    }

    this.setData({
      ['shops[' + index + '].logoUrl']: ''
    });
  },

  goToShopDetail(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!shopId) {
      return;
    }

    wx.navigateTo({
      url: '/pages/shop/detail/detail?shop_id=' + shopId
    });
  },

  loadShops() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/shops',
      method: 'GET',
      timeout: 5000,

      success: (res) => {
        if (res.statusCode === 200 && res.data && res.data.code === 0) {
          // logo_url 只存相对路径，显示时拼成完整地址；没有头像时不渲染图片
          const shops = (res.data.data || []).map((item) =>
            Object.assign({}, item, {
              logoUrl: toImageUrl(item.logo_url),
              // 营业状态由后端按 Asia/Shanghai 计算，前端只负责展示
              isOpen: Boolean(item.is_open),
              statusText: item.shop_status_text || (item.is_open ? '营业中' : '休息中'),
              hoursText: item.business_hours_text || ''
            })
          );

          this.setData({
            shops,
            loading: false
          });
        } else {
          this.setData({
            errorMessage: '接口返回异常，状态码：' + res.statusCode,
            loading: false
          });
        }
      },

      fail: (error) => {
        console.error('接口请求失败：', error);

        this.setData({
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  }
});