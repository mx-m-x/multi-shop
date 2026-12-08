const {
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  formatPriceYuan
} = require('../../../utils/util.js');

// 平台费用规则管理（权限码 order:fee:manage）
//   - 配送费：顾客支付的每单配送费，首版归平台
//   - 抽佣比例：只按「商品金额」抽佣，单位是基点（10000 = 100%）
//   - 骑手配送费：给骑手的每单配送费，由平台承担，与配送费是两个字段
// 包装费归商家，本页只展示、不修改。
const PAGE_SIZE = 10;

// 最多两位小数的非负十进制串 → 放大 100 倍后的整数（元→分 或 %→基点），全整数运算无浮点误差
function decimalToHundredths(raw) {
  const parts = raw.split('.');
  const value = Number(parts[0]) * 100 + Number((parts[1] || '').padEnd(2, '0'));
  return Number.isSafeInteger(value) ? value : null;
}

Page({
  data: {
    list: [],
    page: 1,
    total: 0,
    hasMore: false,
    loading: true,
    loadingMore: false,
    errorMessage: '',
    // 正在编辑的店铺
    editingId: 0,
    editingName: '',
    deliveryYuan: '',
    commissionPercent: '',
    riderFeeYuan: '',
    saving: false,
    commissionMaxBp: 10000,
    commissionMaxPercent: '100'
  },

  onShow() {
    this.loadList(1);
  },

  loadList(page) {
    const targetPage = page || 1;
    const isFirstPage = targetPage === 1;

    this.setData(
      isFirstPage ? { loading: true, errorMessage: '' } : { loadingMore: true, errorMessage: '' }
    );

    wx.request({
      url:
        API_BASE + '/api/admin/shop-fees?page=' + targetPage + '&page_size=' + PAGE_SIZE,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loading: false, loadingMore: false });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const rows = (data.list || []).map((row) =>
            Object.assign({}, row, {
              packagingYuan: formatPriceYuan(row.packaging_fee_cents),
              deliveryYuan: formatPriceYuan(row.delivery_fee_cents),
              riderFeeYuan: formatPriceYuan(row.rider_fee_cents),
              commissionPercent: formatPriceYuan(row.commission_rate_bp || 0)
            })
          );
          const maxBp = Number(data.commission_rate_bp_max || 10000);

          this.setData({
            list: isFirstPage ? rows : this.data.list.concat(rows),
            page: targetPage,
            total: Number(data.total || 0),
            hasMore: Boolean(data.has_more),
            commissionMaxBp: Number.isInteger(maxBp) && maxBp > 0 ? maxBp : 10000,
            commissionMaxPercent: String((Number.isInteger(maxBp) && maxBp > 0 ? maxBp : 10000) / 100),
            loading: false,
            loadingMore: false
          });
          return;
        }

        const errMsg = body.message || '加载失败，状态码：' + res.statusCode;

        if (!isFirstPage) {
          this.setData({ loadingMore: false });
          wx.showToast({ title: errMsg, icon: 'none' });
          return;
        }

        this.setData({
          list: [],
          loading: false,
          loadingMore: false,
          errorMessage: errMsg
        });
      },

      fail: (error) => {
        console.error('加载店铺费用规则失败：', error);

        if (!isFirstPage) {
          this.setData({ loadingMore: false });
          wx.showToast({
            title: '无法连接后端，请检查 node index.js 是否正在运行',
            icon: 'none'
          });
          return;
        }

        this.setData({
          loading: false,
          loadingMore: false,
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行'
        });
      }
    });
  },

  loadMore() {
    if (!this.data.hasMore || this.data.loadingMore || this.data.loading) {
      return;
    }

    this.loadList(this.data.page + 1);
  },

  openEditor(e) {
    const shopId = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);
    const row = this.data.list.find((item) => item.shop_id === shopId);

    if (!row) {
      return;
    }

    this.setData({
      editingId: shopId,
      editingName: row.shop_name,
      deliveryYuan: row.deliveryYuan,
      commissionPercent: row.commissionPercent,
      riderFeeYuan: row.riderFeeYuan
    });
  },

  closeEditor() {
    this.setData({
      editingId: 0,
      editingName: '',
      deliveryYuan: '',
      commissionPercent: '',
      riderFeeYuan: '',
      saving: false
    });
  },

  onDeliveryInput(e) {
    this.setData({ deliveryYuan: e.detail.value });
  },

  onCommissionInput(e) {
    this.setData({ commissionPercent: e.detail.value });
  },

  onRiderFeeInput(e) {
    this.setData({ riderFeeYuan: e.detail.value });
  },

  // 元 → 整数分；非法输入返回 null（交给调用方提示）
  toCents(text) {
    const raw = String(text === undefined || text === null ? '' : text).trim();

    if (raw === '') {
      return 0;
    }

    if (!/^\d+(\.\d{1,2})?$/.test(raw)) {
      return null;
    }

    return decimalToHundredths(raw);
  },

  save() {
    if (this.data.saving || !this.data.editingId) {
      return;
    }

    const deliveryCents = this.toCents(this.data.deliveryYuan);
    const riderCents = this.toCents(this.data.riderFeeYuan);
    const percentRaw = String(this.data.commissionPercent || '').trim();

    if (deliveryCents === null || riderCents === null) {
      wx.showToast({ title: '配送费与骑手配送费最多两位小数', icon: 'none' });
      return;
    }

    if (!/^\d+(\.\d{1,2})?$/.test(percentRaw)) {
      wx.showToast({ title: '抽佣比例最多两位小数', icon: 'none' });
      return;
    }

    // 百分比 → 基点：1% = 100 基点（全整数运算）
    const commissionBp = decimalToHundredths(percentRaw);
    const maxBp = this.data.commissionMaxBp || 10000;

    if (commissionBp === null || commissionBp > maxBp) {
      wx.showToast({ title: '抽佣比例不能超过 ' + this.data.commissionMaxPercent + '%', icon: 'none' });
      return;
    }

    this.setData({ saving: true });

    wx.request({
      url: API_BASE + '/api/admin/shops/' + this.data.editingId + '/fee-rules',
      method: 'PATCH',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {
        delivery_fee_cents: deliveryCents,
        commission_rate_bp: commissionBp,
        rider_fee_cents: riderCents,
        reason: '管理员在骑手/店铺费用页调整平台费用规则'
      },

      success: (res) => {
        const body = res.data || {};

        this.setData({ saving: false });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({ title: '已保存（只影响新订单）', icon: 'success' });
          this.closeEditor();
          this.loadList(1);
          return;
        }

        wx.showToast({
          title: body.message || '保存失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('保存费用规则失败：', error);
        this.setData({ saving: false });
        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  }
});
