const { API_BASE, getAuthHeader, handleAuthFailure, formatPriceYuan } = require('../../../utils/util.js');

// 店铺管理（仅系统所有者）：店铺列表 + 开店表单 + 按手机号绑定商家
//
// 说明：
//   1. 这里所有金额输入都以「元」为单位，提交前换算成「分」，避免在小程序里手输分出错。
//   2. 开店与绑定都复用后端已有接口（POST /api/super-admin/shops、.../bind-merchant），
//      本页不新增任何后端能力。
//   3. 页面不做任何订单/支付/退款操作。

// 元字符串 -> 分（整数）。非法返回 null：不做四舍五入，避免把 0.005 元悄悄变成 1 分
function yuanToCents(value) {
  const text = String(value === undefined || value === null ? '' : value).trim();

  if (text === '') {
    return null;
  }

  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    return null;
  }

  const parts = text.split('.');
  const yuanPart = parts[0];
  const centPart = (parts[1] || '').padEnd(2, '0');

  const cents = Number(yuanPart) * 100 + Number(centPart);

  return Number.isSafeInteger(cents) ? cents : null;
}

Page({
  data: {
    loading: true,
    errorMessage: '',
    shops: [],
    // 开店表单（金额都是「元」的字符串，提交时换算）
    form: {
      name: '',
      address: '',
      contactPhone: '',
      openTime: '',
      closeTime: '',
      packagingFeeYuan: '',
      deliveryFeeYuan: '',
      commissionPercent: '',
      riderFeeYuan: '',
      phone: '',
      merchantName: ''
    },
    submitting: false,
    // 绑定商家
    bindingShopId: 0,
    bindPhone: '',
    binding: false
  },

  onLoad() {
    this.loadShops();
  },

  onShow() {
    if (this.hasShown) {
      this.loadShops();
    }

    this.hasShown = true;
  },

  onPullDownRefresh() {
    this.loadShops();
    wx.stopPullDownRefresh();
  },

  // ---------- 列表 ----------
  loadShops() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/super-admin/shops',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 6000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loading: false });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const shops = (data.list || []).map((row) =>
            Object.assign({}, row, {
              packagingFeeText: formatPriceYuan(row.packaging_fee_cents || 0),
              deliveryFeeText: formatPriceYuan(row.delivery_fee_cents || 0),
              riderFeeText: formatPriceYuan(row.rider_fee_cents || 0),
              commissionText: (Number(row.commission_rate_bp || 0) / 100).toFixed(2),
              hoursText:
                row.open_time && row.close_time ? String(row.open_time).slice(0, 5) + '-' + String(row.close_time).slice(0, 5) : '不限时段',
              merchantText: row.merchant_name
                ? row.merchant_name + (row.merchant_account ? '（' + row.merchant_account + '）' : '')
                : '未绑定商家'
            })
          );

          this.setData({
            shops,
            loading: false,
            errorMessage: ''
          });
          return;
        }

        this.setData({
          loading: false,
          errorMessage: body.message || '加载失败，状态码：' + res.statusCode
        });
      },

      fail: (error) => {
        console.error('加载店铺列表失败：', error);

        this.setData({
          loading: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  // ---------- 开店表单 ----------
  onFieldInput(e) {
    const field = e.currentTarget.dataset.field;

    if (!field) {
      return;
    }

    this.setData({
      ['form.' + field]: e.detail.value
    });
  },

  resetForm() {
    this.setData({
      form: {
        name: '',
        address: '',
        contactPhone: '',
        openTime: '',
        closeTime: '',
        packagingFeeYuan: '',
        deliveryFeeYuan: '',
        commissionPercent: '',
        riderFeeYuan: '',
        phone: '',
        merchantName: ''
      }
    });
  },

  submitCreate() {
    if (this.data.submitting) {
      return;
    }

    const form = this.data.form || {};
    const name = String(form.name || '').trim();
    const address = String(form.address || '').trim();
    const phone = String(form.phone || '').trim();

    if (name === '') {
      wx.showToast({ title: '请填写店铺名称', icon: 'none' });
      return;
    }

    if (phone === '') {
      wx.showToast({ title: '请填写要绑定的商家手机号', icon: 'none' });
      return;
    }

    if (!/^1[3-9]\d{9}$/.test(phone)) {
      wx.showToast({ title: '手机号格式不正确', icon: 'none' });
      return;
    }

    // 金额：留空按 0 处理；填了就必须是合法非负金额（元，最多两位小数）
    const feeFields = [
      ['packagingFeeYuan', '包装费'],
      ['deliveryFeeYuan', '配送费'],
      ['riderFeeYuan', '骑手配送费']
    ];
    const payloadCents = {};

    for (const [field, label] of feeFields) {
      const raw = String(form[field] === undefined || form[field] === null ? '' : form[field]).trim();

      if (raw === '') {
        payloadCents[field] = 0;
        continue;
      }

      const cents = yuanToCents(raw);

      if (cents === null) {
        wx.showToast({ title: label + '请填写非负金额（最多两位小数）', icon: 'none' });
        return;
      }

      payloadCents[field] = cents;
    }

    // 抽佣按「百分比」输入，换算成基点（1% = 100 基点）
    const percentRaw = String(form.commissionPercent === undefined || form.commissionPercent === null ? '' : form.commissionPercent).trim();
    let commissionRateBp = 0;

    if (percentRaw !== '') {
      if (!/^\d+(\.\d{1,2})?$/.test(percentRaw)) {
        wx.showToast({ title: '抽佣请填写非负百分比', icon: 'none' });
        return;
      }

      const bp = Math.round(Number(percentRaw) * 100);

      if (!Number.isSafeInteger(bp) || bp < 0 || bp > 10000) {
        wx.showToast({ title: '抽佣比例需在 0-100% 之间', icon: 'none' });
        return;
      }

      commissionRateBp = bp;
    }

    const openTime = String(form.openTime || '').trim();
    const closeTime = String(form.closeTime || '').trim();

    if ((openTime === '') !== (closeTime === '')) {
      wx.showToast({ title: '营业时间要么都填要么都不填', icon: 'none' });
      return;
    }

    const payload = {
      name,
      address,
      contact_phone: String(form.contactPhone || '').trim(),
      phone,
      merchant_name: String(form.merchantName || '').trim(),
      packaging_fee_cents: payloadCents.packagingFeeYuan,
      delivery_fee_cents: payloadCents.deliveryFeeYuan,
      rider_fee_cents: payloadCents.riderFeeYuan,
      commission_rate_bp: commissionRateBp
    };

    if (openTime !== '') {
      payload.open_time = openTime;
      payload.close_time = closeTime;
    }

    wx.showModal({
      title: '确认开店',
      content: '店铺「' + name + '」将绑定手机号 ' + phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') + ' 的账号，确认创建？',
      confirmText: '确认创建',
      cancelText: '再检查',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.doCreate(payload);
      }
    });
  },

  doCreate(payload) {
    if (this.data.submitting) {
      return;
    }

    this.setData({ submitting: true });

    wx.request({
      url: API_BASE + '/api/super-admin/shops',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 8000,
      data: payload,

      success: (res) => {
        const body = res.data || {};

        this.setData({ submitting: false });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: '店铺已创建', icon: 'success' });
          this.resetForm();
          this.loadShops();
          return;
        }

        const errCode = body.data && body.data.error_code;
        if (res.statusCode === 404 && (errCode === 'USER_NOT_FOUND' || (!errCode && String(body.message || '').indexOf('手机号') >= 0))) {
          wx.showToast({ title: '该用户未在个人资料登记手机号', icon: 'none' });
          return;
        }

        wx.showToast({
          title: body.message || '创建失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('创建店铺请求失败：', error);

        this.setData({ submitting: false });
        wx.showToast({ title: '无法连接后端，请稍后重试', icon: 'none' });
      }
    });
  },

  // ---------- 绑定商家 ----------
  startBind(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!shopId) {
      return;
    }

    this.setData({
      bindingShopId: shopId,
      bindPhone: ''
    });
  },

  cancelBind() {
    this.setData({
      bindingShopId: 0,
      bindPhone: ''
    });
  },

  onBindPhoneInput(e) {
    this.setData({
      bindPhone: e.detail.value
    });
  },

  submitBind(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0) || this.data.bindingShopId;
    const phone = String(this.data.bindPhone || '').trim();

    if (!shopId || this.data.binding) {
      return;
    }

    if (!/^1[3-9]\d{9}$/.test(phone)) {
      wx.showToast({ title: '手机号格式不正确', icon: 'none' });
      return;
    }

    const shop = (this.data.shops || []).find((item) => item.id === shopId);
    const shopName = shop ? shop.name : 'ID ' + shopId;
    const maskedPhone = phone.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2');

    wx.showModal({
      title: '确认换绑商家',
      content: '确认将店铺「' + shopName + '」换绑至手机号 ' + maskedPhone + ' 的账号？',
      confirmText: '确认换绑',
      cancelText: '取消',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.doBind(shopId, phone);
      }
    });
  },

  doBind(shopId, phone) {
    if (this.data.binding) {
      return;
    }

    this.setData({ binding: true });

    wx.request({
      url: API_BASE + '/api/super-admin/shops/' + shopId + '/bind-merchant',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 8000,
      data: { phone },

      success: (res) => {
        const body = res.data || {};

        this.setData({ binding: false });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: body.data && body.data.merchant_created ? '已创建并绑定' : '已绑定商家', icon: 'success' });
          this.cancelBind();
          this.loadShops();
          return;
        }

        const errCode = body.data && body.data.error_code;
        if (res.statusCode === 404 && (errCode === 'USER_NOT_FOUND' || (!errCode && String(body.message || '').indexOf('手机号') >= 0))) {
          wx.showToast({ title: '该用户未在个人资料登记手机号', icon: 'none' });
          return;
        }

        // 409（已绑定其他店）等错误原样展示后端文案
        wx.showToast({
          title: body.message || '绑定失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('绑定商家请求失败：', error);

        this.setData({ binding: false });
        wx.showToast({ title: '无法连接后端，请稍后重试', icon: 'none' });
      }
    });
  }
});
