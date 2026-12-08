// 第 19 轮：金额拆分与账务快照的页面逻辑测试（mock wx，不连后端）
const fs = require('fs');
const path = require('path');

const MINI =
  process.platform === 'win32'
    ? path.join(__dirname, '..', '..', 'miniprogram')
    : '/mnt/d/code/multi-shop/miniprogram';
const API = 'http://127.1:3000';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const storage = {};
const calls = { requests: [], toasts: [], nav: [], modals: [] };
let routes = {};

global.wx = {
  getStorageSync: (k) => (k in storage ? storage[k] : ''),
  setStorageSync: (k, v) => {
    storage[k] = v;
  },
  removeStorageSync: (k) => {
    delete storage[k];
  },
  request: (o) => {
    calls.requests.push({ url: o.url, method: o.method, data: o.data });
    const handler = routes[o.url] || routes[String(o.url).split('?')[0]];
    o.success &&
      o.success(handler ? handler(o) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
  },
  showToast: (o) => calls.toasts.push(o.title),
  showModal: (o) => {
    calls.modals.push({ title: o.title, content: o.content });
    o.success && o.success({ confirm: true });
  },
  navigateTo: (o) => calls.nav.push('navigateTo:' + o.url),
  redirectTo: (o) => calls.nav.push('redirectTo:' + o.url),
  navigateBack: () => calls.nav.push('back'),
  setNavigationBarTitle: () => {},
  stopPullDownRefresh: () => {},
  chooseImage: () => {},
  uploadFile: () => {}
};

global.getCurrentPages = () => [{}];

let cfg = null;
global.Page = (c) => {
  cfg = c;
};

function loadPage(rel) {
  cfg = null;
  const full = path.join(MINI, rel);
  delete require.cache[require.resolve(full)];
  require(full);
  const conf = cfg;

  return Object.assign({}, conf, {
    data: JSON.parse(JSON.stringify(conf.data || {})),
    setData(p) {
      Object.keys(p).forEach((key) => {
        this.data[key] = p[key];
      });
    }
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function resetCalls() {
  calls.requests.length = 0;
  calls.toasts.length = 0;
  calls.nav.length = 0;
  calls.modals.length = 0;
}

async function main() {
  storage.auth_token = 'token-cust';
  storage.auth_user = { id: 9, username: 'cust01' };

  // ================= 确认订单页 =================
  routes = {
    [API + '/api/shop-detail']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          shop: {
            id: 1,
            name: '测试店铺',
            is_open: true,
            can_order: true,
            packaging_fee_cents: 200,
            delivery_fee_cents: 300
          },
          products: [{ id: 5, name: '招牌包子', price_cents: 5000, image_url: '', status: 'on_sale', is_sold_out: false, can_buy: true }],
          payment_timeout_seconds: 900
        }
      }
    })
  };

  let confirmPage = loadPage('pages/order/confirm/confirm.js');
  confirmPage.requestedItems = [{ product_id: 5, quantity: 1 }];
  confirmPage.setData({ shopId: 1 });
  confirmPage.loadDetail();
  await wait(50);

  record(
    'C1 确认页展示商品金额 50.00',
    confirmPage.data.goodsYuan === '50.00',
    confirmPage.data.goodsYuan
  );
  record('C2 确认页展示包装费 2.00', confirmPage.data.packagingYuan === '2.00', confirmPage.data.packagingYuan);
  record('C3 确认页展示配送费 3.00', confirmPage.data.deliveryYuan === '3.00', confirmPage.data.deliveryYuan);
  record(
    'C4 确认页实付 = 50 + 2 + 3 = 55.00',
    confirmPage.data.totalYuan === '55.00' && confirmPage.data.payableCents === 5500,
    confirmPage.data.totalYuan + '/' + confirmPage.data.payableCents
  );

  // 提交时后端实付与预览一致：直接成功跳转
  resetCalls();
  routes[API + '/api/orders'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '下单成功', data: { id: 777, total_cents: 5500, fees: { goods_amount_cents: 5000, packaging_fee_cents: 200, delivery_fee_cents: 300, payable_cents: 5500 } } }
  });
  confirmPage.setData({ receiverName: '张三', receiverPhone: '13000001111', deliveryAddress: '测试地址' });
  confirmPage.submit();
  // 下单成功后页面有 600ms 的延迟跳转，这里等足够久再断言
  await wait(700);
  record(
    'C5 金额一致时直接下单并跳详情',
    calls.requests.some((r) => r.url.indexOf('/api/orders') >= 0) && calls.nav.some((n) => n.indexOf('/pages/order/detail/detail?id=777') >= 0),
    JSON.stringify(calls.nav)
  );

  // 提交时后端实付变了：必须弹窗提示，不静默
  const confirmPage2 = loadPage('pages/order/confirm/confirm.js');
  confirmPage2.requestedItems = [{ product_id: 5, quantity: 1 }];
  confirmPage2.setData({
    shopId: 1,
    receiverName: '张三',
    receiverPhone: '13000001111',
    deliveryAddress: '测试地址',
    goodsYuan: '50.00',
    packagingYuan: '2.00',
    deliveryYuan: '3.00',
    payableCents: 5500,
    totalYuan: '55.00'
  });
  resetCalls();
  routes[API + '/api/orders'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '下单成功', data: { id: 888, total_cents: 6000, fees: { goods_amount_cents: 5000, packaging_fee_cents: 700, delivery_fee_cents: 300, payable_cents: 6000 } } }
  });
  confirmPage2.submit();
  await wait(50);
  record(
    'C6 费用变化时弹「费用已更新」而不是静默下单',
    calls.modals.length === 1 && calls.modals[0].title === '费用已更新' && calls.modals[0].content.indexOf('6000') < 0 && calls.modals[0].content.indexOf('60.00') >= 0,
    JSON.stringify(calls.modals)
  );
  record(
    'C7 费用变化提示里列出了新的三项明细',
    calls.modals.length === 1 && calls.modals[0].content.indexOf('包装 7.00') >= 0,
    calls.modals.length ? calls.modals[0].content : 'no modal'
  );

  // ================= 顾客订单详情 =================
  routes = {
    [API + '/api/orders/777']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: {
            id: 777,
            order_no: 'MO777',
            status: 'pending_payment',
            total_cents: 5500,
            goods_amount_cents: 5000,
            packaging_fee_cents: 200,
            delivery_fee_cents: 300,
            created_at: '2026-11-12 10:00:00',
            is_expired: false,
            pay_remaining_seconds: 600
          },
          items: [{ id: 1, product_name: '招牌包子', product_image_url: '', unit_price_cents: 5000, quantity: 1, subtotal_cents: 5000 }],
          status_timeline: [],
          fees: { goods_amount_cents: 5000, packaging_fee_cents: 200, delivery_fee_cents: 300, payable_cents: 5500 }
        }
      }
    })
  };

  const detailPage = loadPage('pages/order/detail/detail.js');
  detailPage.setData({ orderId: 777 });
  detailPage.onLoad({ id: '777' });
  await wait(120);
  record(
    'D1 顾客订单详情展示商品金额/包装费/配送费/实付',
    detailPage.data.order.goodsYuan === '50.00' &&
      detailPage.data.order.packagingYuan === '2.00' &&
      detailPage.data.order.deliveryYuan === '3.00' &&
      detailPage.data.order.totalYuan === '55.00',
    JSON.stringify({
      goods: detailPage.data.order.goodsYuan,
      pack: detailPage.data.order.packagingYuan,
      delivery: detailPage.data.order.deliveryYuan,
      total: detailPage.data.order.totalYuan
    })
  );

  // ================= 商家订单详情账务 =================
  storage.auth_token = 'token-merchant';
  routes = {
    [API + '/api/merchant/orders/777']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: { id: 777, status: 'paid_pending_accept', total_cents: 5500, created_at: '2026-11-12 10:00:00' },
          items: [],
          accounting: {
            goods_amount_cents: 5000,
            packaging_fee_cents: 200,
            commission_rate_bp: 1000,
            platform_fee_cents: 500,
            merchant_income_cents: 4700,
            payable_cents: 5500
          }
        }
      }
    })
  };

  const merchantDetail = loadPage('pages/merchant/order-detail/order-detail.js');
  merchantDetail.setData({ orderId: 777 });
  merchantDetail.loadOrder();
  await wait(120);
  record(
    'M1 商家订单详情展示商品金额与包装费',
    merchantDetail.data.accounting.goodsYuan === '50.00' && merchantDetail.data.accounting.packagingYuan === '2.00',
    JSON.stringify(merchantDetail.data.accounting)
  );
  record(
    'M2 商家订单详情展示平台服务费与商家应结',
    merchantDetail.data.accounting.platformFeeYuan === '5.00' &&
      merchantDetail.data.accounting.incomeYuan === '47.00' &&
      merchantDetail.data.accounting.commissionText === '10.00',
    JSON.stringify(merchantDetail.data.accounting)
  );
  record(
    'M3 商家账务里没有骑手配送费字段',
    merchantDetail.data.accounting.riderFeeYuan === undefined,
    JSON.stringify(merchantDetail.data.accounting)
  );

  // ================= 商家店铺表单：包装费 =================
  storage.auth_token = 'token-merchant';
  routes = {
    [API + '/api/merchant/shops']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: [
          {
            id: 1,
            name: '测试店铺',
            logo_url: '',
            address: '地址',
            phone: '电话',
            status: 'online',
            open_time: null,
            close_time: null,
            packaging_fee_cents: 250,
            delivery_fee_cents: 350,
            commission_rate_bp: 800,
            rider_fee_cents: 180
          }
        ]
      }
    })
  };

  const shopForm = loadPage('pages/admin/shop-add/shop-add.js');
  shopForm.onLoad({ id: '1' });
  await wait(60);
  record(
    'S1 店铺表单回填包装费与平台规则（只读）',
    shopForm.data.packagingFeeYuan === '2.50' &&
      shopForm.data.platformRules &&
      shopForm.data.platformRules.commissionText === '8.00',
    JSON.stringify({ pack: shopForm.data.packagingFeeYuan, rules: shopForm.data.platformRules })
  );

  resetCalls();
  routes[API + '/api/merchant/shops/1'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '保存成功', data: { id: 1 } }
  });
  shopForm.setData({ packagingFeeYuan: '3.20' });
  shopForm.submit();
  await wait(50);
  const shopReq = calls.requests.find((r) => r.url.indexOf('/api/merchant/shops/1') >= 0);
  record(
    'S2 提交时包装费换算为整数分（3.20 → 320）',
    Boolean(shopReq) && shopReq.data.packaging_fee_cents === 320,
    shopReq ? JSON.stringify(shopReq.data) : 'no request'
  );
  record(
    'S3 提交内容不含平台费用字段（配送费/抽佣/骑手费）',
    Boolean(shopReq) &&
      shopReq.data.delivery_fee_cents === undefined &&
      shopReq.data.commission_rate_bp === undefined &&
      shopReq.data.rider_fee_cents === undefined,
    shopReq ? Object.keys(shopReq.data).join(',') : 'no request'
  );

  resetCalls();
  shopForm.setData({ packagingFeeYuan: '1.234' });
  shopForm.submit();
  await wait(30);
  record(
    'S4 包装费超过两位小数被本地拦住（不发请求）',
    calls.requests.length === 0 && calls.toasts.indexOf('包装费最多两位小数') >= 0,
    calls.toasts.join(',')
  );

  // ================= 骑手端：配送费展示 =================
  storage.auth_token = 'token-rider';
  routes = {
    [API + '/api/rider/tasks']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          available: [{ id: 901, shop_name: '店铺', item_count: 1, status: 'ready_for_pickup', order_no: 'MO901', rider_fee_cents: 200, total_cents: 5500 }],
          mine: [{ id: 902, shop_name: '店铺', item_count: 1, status: 'rider_accepted', order_no: 'MO902', rider_fee_cents: 180, total_cents: 5500 }],
          rider: { active_orders: 1, max_active_orders: 6, status: 'approved', status_text: '可接单', can_accept: true, can_finish_existing: true }
        }
      }
    })
  };
  const riderHome = loadPage('pages/rider/home/home.js');
  riderHome.loadTasks();
  await wait(50);
  record(
    'R1 骑手工作页展示每单冻结的配送费',
    riderHome.data.available[0].riderFeeYuan === '2.00' && riderHome.data.mine[0].riderFeeYuan === '1.80',
    JSON.stringify({ available: riderHome.data.available[0].riderFeeYuan, mine: riderHome.data.mine[0].riderFeeYuan })
  );

  routes = {
    [API + '/api/rider/history']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { list: [{ id: 903, shop_name: '店铺', item_count: 2, order_no: 'MO903', total_cents: 5500, rider_fee_cents: 150, completed_at: '2026-11-12 11:00:00' }], page: 1, page_size: 10, total: 1, has_more: false }
      }
    })
  };
  const riderHistory = loadPage('pages/rider/history/history.js');
  riderHistory.onLoad();
  await wait(120);
  record(
    'R2 骑手配送记录展示本单配送费',
    (riderHistory.data.orders || []).length > 0 && riderHistory.data.orders[0].riderFeeYuan === '1.50',
    JSON.stringify((riderHistory.data.orders || []).map((o) => o.riderFeeYuan))
  );

  // ================= 角色页：费用管理入口 =================
  storage.auth_token = 'token-admin';
  storage.auth_user = { id: 7, username: 'admin01', roles: ['admin'], permissions: ['order:fee:manage'] };
  routes = {
    [API + '/api/auth/me']: () => ({
      statusCode: 200,
      data: { code: 0, message: 'ok', data: { id: 7, username: 'admin01', roles: ['admin'], permissions: ['order:fee:manage'] } }
    })
  };
  const rolePage = loadPage('pages/role/index.js');
  rolePage.refreshAuth();
  await wait(50);
  record('P1 有 order:fee:manage 时显示平台费用规则入口', rolePage.data.canManageShopFees === true, String(rolePage.data.canManageShopFees));
  resetCalls();
  rolePage.goToShopFees();
  record(
    'P2 点击入口跳到平台费用规则页',
    calls.nav.indexOf('navigateTo:/pages/admin/shop-fee/shop-fee') >= 0,
    calls.nav.join(',')
  );

  storage.auth_user = { id: 9, username: 'cust01', roles: [], permissions: [] };
  routes = {
    [API + '/api/auth/me']: () => ({
      statusCode: 200,
      data: { code: 0, message: 'ok', data: { id: 9, username: 'cust01', roles: [], permissions: [] } }
    })
  };
  const rolePage2 = loadPage('pages/role/index.js');
  rolePage2.refreshAuth();
  await wait(50);
  record('P3 顾客没有费用规则入口', rolePage2.data.canManageShopFees === false, String(rolePage2.data.canManageShopFees));

  // ================= 管理端费用规则页 =================
  storage.auth_token = 'token-admin';
  routes = {
    [API + '/api/admin/shop-fees?page=1&page_size=10']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            {
              shop_id: 1,
              shop_name: '测试店铺',
              shop_status: 'online',
              merchant_name: '测试商家',
              packaging_fee_cents: 250,
              delivery_fee_cents: 350,
              commission_rate_bp: 800,
              rider_fee_cents: 180
            }
          ],
          page: 1,
          page_size: 10,
          total: 1,
          has_more: false,
          commission_rate_bp_max: 10000
        }
      }
    })
  };
  const feePage = loadPage('pages/admin/shop-fee/shop-fee.js');
  feePage.onShow();
  await wait(50);
  record(
    'F1 费用规则页展示包装费/配送费/抽佣/骑手配送费',
    feePage.data.list.length === 1 &&
      feePage.data.list[0].packagingYuan === '2.50' &&
      feePage.data.list[0].deliveryYuan === '3.50' &&
      feePage.data.list[0].commissionPercent === '8.00' &&
      feePage.data.list[0].riderFeeYuan === '1.80',
    JSON.stringify(feePage.data.list[0])
  );

  feePage.openEditor({ currentTarget: { dataset: { id: 1 } } });
  record(
    'F2 打开编辑面板时带出当前值',
    feePage.data.editingId === 1 && feePage.data.deliveryYuan === '3.50' && feePage.data.commissionPercent === '8.00',
    JSON.stringify({ id: feePage.data.editingId, delivery: feePage.data.deliveryYuan })
  );

  resetCalls();
  routes[API + '/api/admin/shops/1/fee-rules'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '已保存费用规则', data: { shop_id: 1 } }
  });
  feePage.setData({ deliveryYuan: '4.00', commissionPercent: '12.5', riderFeeYuan: '2.00' });
  feePage.save();
  await wait(50);
  const feeReq = calls.requests.find((r) => r.url.indexOf('/fee-rules') >= 0);
  record(
    'F3 保存时把元换成整数分、百分比换成基点',
    Boolean(feeReq) &&
      feeReq.data.delivery_fee_cents === 400 &&
      feeReq.data.commission_rate_bp === 1250 &&
      feeReq.data.rider_fee_cents === 200,
    feeReq ? JSON.stringify(feeReq.data) : 'no request'
  );

  resetCalls();
  // 上一次保存成功后编辑面板已关闭，这里重新打开再测非法输入
  feePage.openEditor({ currentTarget: { dataset: { id: 1 } } });
  feePage.setData({ commissionPercent: '120' });
  feePage.save();
  await wait(30);
  record(
    'F4 抽佣超过 100% 被本地拦住（不发请求）',
    calls.requests.length === 0 && calls.toasts.indexOf('抽佣比例不能超过 100%') >= 0,
    calls.toasts.join(',')
  );

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-amount-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);

  // 订单详情页会启动倒计时定时器，测试结束前显式停掉，避免进程挂住
  try {
    if (typeof detailPage.onUnload === 'function') {
      detailPage.onUnload();
    }
  } catch (error) {
    /* 忽略清理异常 */
  }

  process.exit(0);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-amount-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
