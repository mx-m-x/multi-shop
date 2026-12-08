const {
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  chooseAndUploadImage,
  toImageUrl,
  centsToYuanText
} = require('../../../utils/util.js');

// 与 products.price_cents（INT UNSIGNED）保持一致
const PRICE_CENTS_MAX = 4294967295;

// 把「元」输入转成整数「分」，全程不使用浮点数。
// 做法是按字符串拆出整数位和小数位，再拼成整数分：
//   "18.50" -> 18 * 100 + 50 = 1850
//   "18.5"  -> 18 * 100 + 50 = 1850
//   "18"    -> 18 * 100 + 0  = 1800
function yuanInputToCents(input) {
  const text = String(input === null || input === undefined ? '' : input).trim();

  // 只接受「若干位数字」或「若干位数字 + 小数点 + 1~2 位数字」
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    return null;
  }

  const parts = text.split('.');
  const yuanPart = parts[0];

  let fenPart = parts[1] || '';
  if (fenPart.length === 0) {
    fenPart = '00';
  } else if (fenPart.length === 1) {
    fenPart = fenPart + '0';
  }

  const cents = Number(yuanPart) * 100 + Number(fenPart);

  if (!Number.isSafeInteger(cents)) {
    return null;
  }

  return cents;
}

Page({
  data: {
    shopId: 0,
    name: '',
    priceYuan: '',
    // 商品图片：imagePath 存相对路径，imagePreviewUrl 存可直接显示的地址
    imagePath: '',
    imagePreviewUrl: '',
    uploadingImage: false,
    description: '',
    submitting: false,
    // 编辑态：productId > 0 表示编辑已有商品，否则是新增
    productId: 0,
    editing: false,
    status: 'on_sale',
    loadingProduct: false
  },

  // 同一个页面同时承担「新增商品」和「编辑商品」。
  // 带 ?id=&shop_id= 就是编辑态：拉该店铺商品列表，取出这一条回填。
  onLoad(query) {
    const shopId = Number((query && query.shop_id) || 0);
    const productId = Number((query && query.id) || 0);

    this.setData({
      shopId
    });

    if (!Number.isInteger(productId) || productId <= 0) {
      return;
    }

    this.setData({
      productId,
      editing: true,
      loadingProduct: true
    });

    wx.setNavigationBarTitle({
      title: '编辑商品'
    });

    wx.request({
      url: API_BASE + '/api/merchant/products?shop_id=' + shopId,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loadingProduct: false });
          return;
        }

        if (res.statusCode !== 200 || body.code !== 0) {
          this.setData({ loadingProduct: false });
          wx.showToast({
            title: body.message || '加载商品失败',
            icon: 'none'
          });
          return;
        }

        const data = body.data || {};
        const product = (data.products || []).find((item) => item.id === productId);

        if (!product) {
          this.setData({ loadingProduct: false });
          wx.showToast({
            title: '商品不存在或不属于当前商家',
            icon: 'none'
          });
          return;
        }

        this.setData({
          name: product.name || '',
          priceYuan: centsToYuanText(product.price_cents),
          description: product.description || '',
          status: product.status === 'off_sale' ? 'off_sale' : 'on_sale',
          imagePath: product.image_url || '',
          imagePreviewUrl: toImageUrl(product.image_url),
          loadingProduct: false
        });
      },

      fail: () => {
        this.setData({ loadingProduct: false });
        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  onStatusChange(e) {
    const value = e && e.detail && e.detail.value;

    this.setData({
      status: value ? 'on_sale' : 'off_sale'
    });
  },

  // 选图并上传；上传中禁止重复点击
  chooseImage() {
    if (this.data.uploadingImage || this.data.submitting) {
      return;
    }

    this.setData({
      uploadingImage: true
    });

    chooseAndUploadImage()
      .then((result) => {
        this.setData({
          uploadingImage: false
        });

        if (result.cancelled) {
          return;
        }

        if (result.error) {
          if (handleAuthFailure(result.statusCode)) {
            return;
          }

          wx.showToast({
            title: result.error,
            icon: 'none'
          });
          return;
        }

        this.setData({
          imagePath: result.url,
          imagePreviewUrl: toImageUrl(result.url)
        });
      })
      .catch(() => {
        this.setData({
          uploadingImage: false
        });

        wx.showToast({
          title: '上传失败，请重试',
          icon: 'none'
        });
      });
  },

  removeImage() {
    if (this.data.uploadingImage) {
      return;
    }

    this.setData({
      imagePath: '',
      imagePreviewUrl: ''
    });
  },

  onNameInput(e) {
    this.setData({
      name: e.detail.value
    });
  },

  onPriceInput(e) {
    this.setData({
      priceYuan: e.detail.value
    });
  },

  onDescriptionInput(e) {
    this.setData({
      description: e.detail.value
    });
  },

  submit() {
    if (this.data.submitting || this.data.uploadingImage) {
      return;
    }

    const shopId = this.data.shopId;
    const name = (this.data.name || '').trim();
    const priceText = (this.data.priceYuan || '').trim();

    if (!shopId) {
      wx.showToast({
        title: '缺少店铺参数',
        icon: 'none'
      });
      return;
    }

    if (name === '') {
      wx.showToast({
        title: '请输入商品名称',
        icon: 'none'
      });
      return;
    }

    if (priceText === '') {
      wx.showToast({
        title: '请输入商品价格',
        icon: 'none'
      });
      return;
    }

    // 前端校验不通过时不发请求
    const priceCents = yuanInputToCents(priceText);

    if (priceCents === null) {
      wx.showToast({
        title: '价格格式不正确，最多两位小数',
        icon: 'none'
      });
      return;
    }

    if (priceCents <= 0) {
      wx.showToast({
        title: '价格必须大于 0',
        icon: 'none'
      });
      return;
    }

    if (priceCents > PRICE_CENTS_MAX) {
      wx.showToast({
        title: '价格超出可存储范围',
        icon: 'none'
      });
      return;
    }

    this.setData({
      submitting: true
    });

    const editing = this.data.editing && this.data.productId > 0;

    const payload = {
      name,
      price_cents: priceCents,
      // 只提交相对路径，绝不提交绝对地址
      image_url: this.data.imagePath || '',
      description: (this.data.description || '').trim()
    };

    if (editing) {
      // 编辑时不提交 shop_id：后端也不读它，商品不会被移动到别的店铺
      payload.status = this.data.status;
    } else {
      payload.shop_id = shopId;
    }

    wx.request({
      url: API_BASE + (editing ? '/api/merchant/products/' + this.data.productId : '/api/merchant/products'),
      method: editing ? 'PUT' : 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: payload,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            submitting: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: editing ? '保存成功' : '添加成功',
            icon: 'success'
          });

          // 等提示显示完再返回，期间按钮保持禁用
          setTimeout(() => {
            wx.navigateBack();
          }, 800);
        } else {
          // 后端失败必须显示后端 message，不能假装成功
          wx.showToast({
            title: body.message || '添加失败，状态码：' + res.statusCode,
            icon: 'none'
          });

          this.setData({
            submitting: false
          });
        }
      },

      fail: (error) => {
        console.error('添加商品请求失败：', error);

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
