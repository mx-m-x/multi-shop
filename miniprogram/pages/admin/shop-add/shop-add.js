const {
  formatPriceYuan,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  chooseAndUploadImage,
  toImageUrl
} = require('../../../utils/util.js');

// 数据库 TIME -> HH:MM
function toHhMm(value) {
  if (typeof value !== 'string') {
    return '';
  }

  const matched = /^(\d{1,2}):(\d{2})/.exec(value.trim());

  if (!matched) {
    return '';
  }

  const hour = Number(matched[1]);
  const minute = Number(matched[2]);

  if (hour > 23 || minute > 59) {
    return '';
  }

  return (hour < 10 ? '0' + hour : String(hour)) + ':' + (minute < 10 ? '0' + minute : String(minute));
}

// 跨午夜提示：18:00-02:00 表示营业到次日凌晨 2 点
function buildHoursHint(openTime, closeTime) {
  const open = toHhMm(openTime);
  const close = toHhMm(closeTime);

  if (open === '' || close === '') {
    return '';
  }

  if (open === close) {
    return '开始时间不能等于结束时间，请修改';
  }

  return open > close ? open + '—' + close + ' 表示营业到次日凌晨 ' + close : open + '—' + close + ' 当天营业';
}

Page({
  data: {
    name: '',
    address: '',
    phone: '',
    // 店铺头像：logoPath 存相对路径，logoPreviewUrl 存可直接显示的地址
    logoPath: '',
    logoPreviewUrl: '',
    uploadingLogo: false,
    submitting: false,
    // 编辑态：shopId > 0 表示编辑已有店铺，否则是新增
    shopId: 0,
    editing: false,
    status: 'online',
    // 营业时间：hoursEnabled=false 表示不启用时间限制（全天可下单）
    hoursEnabled: false,
    openTime: '09:00',
    closeTime: '21:00',
    hoursHint: '',
    // 包装费：商家自己能改；配送费/抽佣/骑手配送费是平台规则，只读展示
    packagingFeeYuan: '',
    platformRules: null,
    loadingShop: false
  },

  // 同一个页面同时承担「新增店铺」和「编辑店铺」，避免两套重复代码。
  // 带 ?id= 就是编辑态：先拉自己的店铺列表，取出这一家回填表单。
  onLoad(query) {
    const shopId = Number((query && query.id) || 0);

    if (!Number.isInteger(shopId) || shopId <= 0) {
      return;
    }

    this.setData({
      shopId,
      editing: true,
      loadingShop: true
    });

    wx.setNavigationBarTitle({
      title: '编辑店铺'
    });

    wx.request({
      url: API_BASE + '/api/merchant/shops',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loadingShop: false });
          return;
        }

        if (res.statusCode !== 200 || body.code !== 0) {
          this.setData({ loadingShop: false });
          wx.showToast({
            title: body.message || '加载店铺失败',
            icon: 'none'
          });
          return;
        }

        const shop = (body.data || []).find((item) => item.id === shopId);

        if (!shop) {
          this.setData({ loadingShop: false });
          wx.showToast({
            title: '店铺不存在或不属于当前商家',
            icon: 'none'
          });
          return;
        }

        this.setData({
          name: shop.name || '',
          address: shop.address || '',
          phone: shop.phone || '',
          status: shop.status === 'offline' ? 'offline' : 'online',
          // 后端 TIME 是 HH:MM:SS，页面用 HH:MM
          hoursEnabled: Boolean(shop.open_time && shop.close_time),
          // 包装费按「元」编辑，提交时换算成整数分
          packagingFeeYuan:
            shop.packaging_fee_cents === undefined || shop.packaging_fee_cents === null
              ? ''
              : formatPriceYuan(shop.packaging_fee_cents),
          platformRules: {
            deliveryYuan: formatPriceYuan(shop.delivery_fee_cents || 0),
            commissionText: (Number(shop.commission_rate_bp || 0) / 100).toFixed(2),
            riderFeeYuan: formatPriceYuan(shop.rider_fee_cents || 0)
          },
          openTime: toHhMm(shop.open_time) || '09:00',
          closeTime: toHhMm(shop.close_time) || '21:00',
          hoursHint: buildHoursHint(toHhMm(shop.open_time), toHhMm(shop.close_time)),
          logoPath: shop.logo_url || '',
          logoPreviewUrl: toImageUrl(shop.logo_url),
          loadingShop: false
        });
      },

      fail: () => {
        this.setData({ loadingShop: false });
        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  // 是否启用营业时间（关闭 = 全天可下单，沿用只按手动状态判断的老行为）
  onHoursToggle(e) {
    const enabled = Boolean(e && e.detail && e.detail.value);

    this.setData({
      hoursEnabled: enabled,
      hoursHint: enabled ? buildHoursHint(this.data.openTime, this.data.closeTime) : ''
    });
  },

  onOpenTimeChange(e) {
    const value = toHhMm(e.detail.value) || this.data.openTime;

    this.setData({
      openTime: value,
      hoursHint: buildHoursHint(value, this.data.closeTime)
    });
  },

  onCloseTimeChange(e) {
    const value = toHhMm(e.detail.value) || this.data.closeTime;

    this.setData({
      closeTime: value,
      hoursHint: buildHoursHint(this.data.openTime, value)
    });
  },

  // 营业 / 停业切换（仅编辑态可用）
  onStatusChange(e) {
    const value = e && e.detail && e.detail.value;

    this.setData({
      status: value ? 'online' : 'offline'
    });
  },

  toggleStatus() {
    this.setData({
      status: this.data.status === 'online' ? 'offline' : 'online'
    });
  },

  // 选图并上传；上传中禁止重复点击
  chooseLogo() {
    if (this.data.uploadingLogo || this.data.submitting) {
      return;
    }

    this.setData({
      uploadingLogo: true
    });

    chooseAndUploadImage()
      .then((result) => {
        this.setData({
          uploadingLogo: false
        });

        if (result.cancelled) {
          return;
        }

        if (result.error) {
          // 401 交给统一登录失效处理，其余直接展示后端原因（含 403 无商家权限）
          if (handleAuthFailure(result.statusCode)) {
            return;
          }

          wx.showToast({
            title: result.error,
            icon: 'none'
          });
          return;
        }

        // 只保存相对路径，显示时再拼 API_BASE
        this.setData({
          logoPath: result.url,
          logoPreviewUrl: toImageUrl(result.url)
        });
      })
      .catch(() => {
        this.setData({
          uploadingLogo: false
        });

        wx.showToast({
          title: '上传失败，请重试',
          icon: 'none'
        });
      });
  },

  removeLogo() {
    if (this.data.uploadingLogo) {
      return;
    }

    this.setData({
      logoPath: '',
      logoPreviewUrl: ''
    });
  },

  onNameInput(e) {
    this.setData({
      name: e.detail.value
    });
  },

  onAddressInput(e) {
    this.setData({
      address: e.detail.value
    });
  },

  onPhoneInput(e) {
    this.setData({
      phone: e.detail.value
    });
  },

  onPackagingFeeInput(e) {
    this.setData({ packagingFeeYuan: e.detail.value });
  },

  submit() {
    // 提交中、图片上传中或编辑态正在加载店铺时直接忽略，避免重复提交或覆盖原值
    if (this.data.submitting || this.data.uploadingLogo || this.data.loadingShop) {
      return;
    }

    const name = (this.data.name || '').trim();

    // 名称为空：只提示，不发请求
    if (name === '') {
      wx.showToast({
        title: '请输入店铺名称',
        icon: 'none'
      });
      return;
    }

    this.setData({
      submitting: true
    });

    // 归属由后端根据 token 解析出的商家决定，前端不再传 owner_id
    const payload = {
      name,
      address: (this.data.address || '').trim(),
      phone: (this.data.phone || '').trim(),
      // 头像选填；只提交相对路径，绝不提交绝对地址
      logo_url: this.data.logoPath || ''
    };

    if (this.data.editing) {
      payload.status = this.data.status;
    }

    // 包装费：按「元」输入，转成整数分提交；空 = 0。
    // 只做格式校验，具体上限与类型仍由后端把关（前端校验只是体验）。
    const packagingInput = String(this.data.packagingFeeYuan || '').trim();

    if (packagingInput !== '') {
      if (!/^\d+(\.\d{1,2})?$/.test(packagingInput)) {
        this.setData({ submitting: false });
        wx.showToast({ title: '包装费最多两位小数', icon: 'none' });
        return;
      }

      const parts = packagingInput.split('.');
      const packagingCents = Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0'));
      payload.packaging_fee_cents = packagingCents;
    } else {
      payload.packaging_fee_cents = 0;
    }

    // 营业时间：启用才提交两个值；关闭就都传空，表示不启用时间限制
    if (this.data.hoursEnabled) {
      const open = toHhMm(this.data.openTime);
      const close = toHhMm(this.data.closeTime);

      if (open === '' || close === '') {
        this.setData({ submitting: false });
        wx.showToast({ title: '请选择完整的营业开始与结束时间', icon: 'none' });
        return;
      }

      if (open === close) {
        this.setData({ submitting: false });
        wx.showToast({ title: '营业开始时间不能等于结束时间', icon: 'none' });
        return;
      }

      payload.open_time = open;
      payload.close_time = close;
    } else {
      payload.open_time = '';
      payload.close_time = '';
    }

    const editing = this.data.editing && this.data.shopId > 0;

    wx.request({
      url: API_BASE + (editing ? '/api/merchant/shops/' + this.data.shopId : '/api/merchant/shops'),
      method: editing ? 'PUT' : 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: payload,

      success: (res) => {
        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            submitting: false
          });
          return;
        }

        if (res.statusCode === 200 && res.data && res.data.code === 0) {
          wx.showToast({
            title: editing ? '保存成功' : '添加成功',
            icon: 'success'
          });

          // 成功后也把提交态复位：万一返回失败，按钮不会一直转圈
          this.setData({ submitting: false });

          // 等提示显示完再返回，上一页 onShow 会自动刷新列表
          setTimeout(() => {
            wx.navigateBack();
          }, 800);
        } else {
          const message =
            (res.data && res.data.message) ||
            '添加失败，状态码：' + res.statusCode;

          wx.showToast({
            title: message,
            icon: 'none'
          });

          this.setData({
            submitting: false
          });
        }
      },

      fail: (error) => {
        console.error('添加店铺请求失败：', error);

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
