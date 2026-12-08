// 第 16 轮页面逻辑测试（mock wx）：营业状态展示、售罄不可选、商家设置营业时间、下单被拒处理

const path = require('path');
const MINI = process.platform === 'win32' ? path.join(__dirname, '..', '..', 'miniprogram') : '/mnt/d/code/multi-shop/miniprogram';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const storage = {};
const calls = { requests: [], toasts: [], nav: [], modals: [] };
let routes = {};
let modalAnswer = { confirm: true };

global.wx = {
  getStorageSync: (k) => (k in storage ? storage[k] : ''),
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  request: (o) => {
    calls.requests.push({ url: o.url, method: o.method, data: o.data });
    const handler = routes[o.url] || routes[String(o.url).split('?')[0]];
    o.success && o.success(handler ? handler(o) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
  },
  showToast: (o) => { calls.toasts.push(o.title); },
  showModal: (o) => { calls.modals.push({ title: o.title, content: o.content }); o.success && o.success(modalAnswer); },
  redirectTo: (o) => calls.nav.push('redirectTo:' + o.url),
  navigateTo: (o) => calls.nav.push('navigateTo:' + o.url),
  navigateBack: () => calls.nav.push('back'),
  setNavigationBarTitle: () => {},
  stopPullDownRefresh: () => {}
};

global.getCurrentPages = () => [{}, {}];

let cfg = null;
global.Page = (c) => { cfg = c; };

function loadPage(rel) {
  cfg = null;
  const full = path.join(MINI, rel);
  delete require.cache[require.resolve(full)];
  require(full);
  const conf = cfg;
  // 支持 'products[0].quantity' 这种路径写法（真实小程序 setData 支持）
  function applyPath(target, key, value) {
    const normalized = key.replace(/\[(\d+)\]/g, '.$1');
    const parts = normalized.split('.');
    let cursor = target;

    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i];
      if (cursor[part] === undefined || cursor[part] === null) {
        cursor[part] = {};
      }
      cursor = cursor[part];
    }

    cursor[parts[parts.length - 1]] = value;
  }

  return Object.assign({}, conf, {
    data: JSON.parse(JSON.stringify(conf.data || {})),
    setData(p) {
      Object.keys(p).forEach((key) => {
        if (key.indexOf('.') >= 0 || key.indexOf('[') >= 0) {
          applyPath(this.data, key, p[key]);
        } else {
          this.data[key] = p[key];
        }
      });
    }
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const API = 'http://127.1:3000';

async function main() {
  // ---------- 顾客店铺列表：营业中/休息中 + 营业时间 ----------
  routes = {
    [API + '/api/shops']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: 'success',
        data: [
          { id: 1, name: '营业店', shop_status: 'online', open_time: '09:00:00', close_time: '21:00:00', business_hours_text: '09:00-21:00', is_open: true, shop_status_text: '营业中', can_order: true },
          { id: 2, name: '休息店', shop_status: 'online', open_time: '18:00:00', close_time: '02:00:00', business_hours_text: '18:00-次日 02:00', is_open: false, shop_status_text: '休息中', can_order: false }
        ]
      }
    })
  };

  let page = loadPage('pages/index/index.js');
  page.loadShops();
  await wait(60);
  record('店铺列表显示营业中/休息中', page.data.shops[0].statusText === '营业中' && page.data.shops[1].statusText === '休息中', JSON.stringify(page.data.shops.map((s) => s.statusText)));
  record('店铺列表展示营业时间文本', page.data.shops[0].hoursText === '09:00-21:00' && page.data.shops[1].hoursText === '18:00-次日 02:00', JSON.stringify(page.data.shops.map((s) => s.hoursText)));

  // ---------- 店铺详情：售罄可见不可选 ----------
  routes = {
    [API + '/api/shop-detail']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          shop: { id: 1, name: '营业店', is_open: true, shop_status_text: '营业中', business_hours_text: '09:00-21:00', can_order: true },
          products: [
            { id: 1, name: '正常菜', price_cents: 2000, image_url: '', description: '', status: 'on_sale', is_sold_out: false, can_buy: true },
            { id: 2, name: '售罄菜', price_cents: 1000, image_url: '', description: '', status: 'on_sale', is_sold_out: true, can_buy: false }
          ],
          payment_timeout_seconds: 900
        }
      }
    })
  };

  let shopPage = loadPage('pages/shop/detail/detail.js');
  shopPage.setData({ shopId: 1 });
  shopPage.loadDetail();
  await wait(60);
  record('售罄商品仍然展示在列表里', shopPage.data.products.length === 2, String(shopPage.data.products.length));
  record('售罄商品被标记 isSoldOut 且不可购买', shopPage.data.products[1].isSoldOut === true && shopPage.data.products[1].canBuy === false, JSON.stringify(shopPage.data.products[1]));

  // 给售罄商品加数量应被拦住
  calls.toasts.length = 0;
  shopPage.increase({ currentTarget: { dataset: { index: 1 } } });
  record('售罄商品不能增加数量', shopPage.data.products[1].quantity === 0 && calls.toasts.indexOf('该商品已售罄') >= 0, calls.toasts.join(','));

  // 正常商品可以加
  shopPage.increase({ currentTarget: { dataset: { index: 0 } } });
  record('正常商品可以增加数量', shopPage.data.products[0].quantity === 1, String(shopPage.data.products[0].quantity));

  // ---------- 店铺休息：不能进结算 ----------
  routes = {
    [API + '/api/shop-detail']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          shop: { id: 2, name: '休息店', is_open: false, shop_status_text: '休息中', business_hours_text: '18:00-次日 02:00', can_order: false },
          products: [{ id: 3, name: '菜', price_cents: 1000, image_url: '', description: '', status: 'on_sale', is_sold_out: false, can_buy: false }],
          payment_timeout_seconds: 900
        }
      }
    })
  };
  shopPage = loadPage('pages/shop/detail/detail.js');
  shopPage.setData({ shopId: 2 });
  shopPage.loadDetail();
  await wait(60);
  record('休息中店铺页面标记 closed 并可展示状态文案', shopPage.data.closed === true && shopPage.data.shopOpenText === '休息中', 'closed=' + shopPage.data.closed + ' text=' + shopPage.data.shopOpenText);

  calls.toasts.length = 0;
  shopPage.increase({ currentTarget: { dataset: { index: 0 } } });
  record('休息中店铺不能选数量', shopPage.data.products[0].quantity === 0 && calls.toasts.indexOf('店铺休息中，暂时无法下单') >= 0, calls.toasts.join(','));

  // ---------- 商家商品列表：售罄按钮 ----------
  routes = {
    [API + '/api/merchant/products']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          shop: { id: 1, name: '营业店', shop_status: 'online', is_open: true, shop_status_text: '营业中', business_hours_text: '09:00-21:00' },
          products: [
            { id: 1, name: '菜A', price_cents: 1000, image_url: '', description: '', status: 'on_sale', is_sold_out: false },
            { id: 2, name: '菜B', price_cents: 1000, image_url: '', description: '', status: 'on_sale', is_sold_out: true }
          ]
        }
      }
    }),
    [API + '/api/merchant/products/1/sold-out']: () => ({
      statusCode: 200,
      data: { code: 0, message: '已标记售罄', data: { id: 1, status: 'on_sale', is_sold_out: true } }
    })
  };

  calls.requests.length = 0;
  const listPage = loadPage('pages/merchant/product-list/product-list.js');
  listPage.setData({ shopId: 1 });
  listPage.loadProducts();
  await wait(60);
  record('商家商品列表映射售罄状态', listPage.data.products[0].isSoldOut === false && listPage.data.products[1].isSoldOut === true, JSON.stringify(listPage.data.products.map((p) => p.isSoldOut)));
  record('商家店铺主页显示实际营业状态', listPage.data.shopStatusText === '营业中' && listPage.data.shopHoursText === '09:00-21:00', listPage.data.shopStatusText + ' / ' + listPage.data.shopHoursText);

  calls.requests.length = 0;
  await listPage.toggleSoldOut({ currentTarget: { dataset: { id: 1, soldOut: false } } });
  await wait(60);
  const soldOutReq = calls.requests.find((r) => String(r.url).indexOf('/sold-out') > 0) || {};
  record('标记售罄请求打到 PATCH /sold-out 且带 is_sold_out', soldOutReq.method === 'PATCH' && soldOutReq.data.is_sold_out === true, JSON.stringify(soldOutReq));

  // ---------- 商家编辑店铺：营业时间提交 ----------
  storage.auth_token = 'token';
  routes = {
    [API + '/api/merchant/shops']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: [{ id: 5, name: '测试店', address: '', phone: '', status: 'online', open_time: '18:00:00', close_time: '02:00:00' }]
      }
    })
  };

  const shopAdd = loadPage('pages/admin/shop-add/shop-add.js');
  shopAdd.setData({ shopId: 5, editing: true });
  shopAdd.onLoad({ id: 5 });
  await wait(60);
  record('编辑店铺回填营业时间（HH:MM）与启用状态', shopAdd.data.hoursEnabled === true && shopAdd.data.openTime === '18:00' && shopAdd.data.closeTime === '02:00', JSON.stringify({ e: shopAdd.data.hoursEnabled, o: shopAdd.data.openTime, c: shopAdd.data.closeTime }));

  shopAdd.onOpenTimeChange({ detail: { value: '19:00' } });
  record('跨午夜时给出「营业到次日」提示', /次日凌晨 02:00/.test(shopAdd.data.hoursHint), shopAdd.data.hoursHint);

  // 关闭时间限制后提交时两个字段都传空
  calls.requests.length = 0;
  routes[API + '/api/merchant/shops/5'] = () => ({ statusCode: 200, data: { code: 0, message: '保存成功', data: { id: 5 } } });
  shopAdd.onHoursToggle({ detail: { value: false } });
  shopAdd.setData({ name: '测试店' });
  shopAdd.submit();
  await wait(60);
  const saveReq = calls.requests.find((r) => String(r.url).indexOf('/api/merchant/shops/5') > 0) || {};
  record('关闭时间限制时提交空营业时间', saveReq.data && saveReq.data.open_time === '' && saveReq.data.close_time === '', JSON.stringify(saveReq.data));

  // 开始==结束 时前端拦截
  calls.requests.length = 0;
  calls.toasts.length = 0;
  shopAdd.onHoursToggle({ detail: { value: true } });
  shopAdd.setData({ openTime: '10:00', closeTime: '10:00' });
  shopAdd.submit();
  await wait(30);
  record('开始==结束被前端拦截（不发请求）', calls.requests.length === 0 && calls.toasts.indexOf('营业开始时间不能等于结束时间') >= 0, calls.toasts.join(','));

  // ---------- 确认页：后端拒绝后回店铺刷新 ----------
  storage.auth_token = 'token';
  routes = {
    [API + '/api/orders']: () => ({
      statusCode: 409,
      data: { code: 409, message: '「售罄菜」已售罄，请刷新后重新选择商品', data: { error_code: 'PRODUCT_SOLD_OUT' } }
    })
  };
  const confirmPage = loadPage('pages/order/confirm/confirm.js');
  confirmPage.requestedItems = [{ product_id: 2, quantity: 1 }];
  confirmPage.setData({ shopId: 1, receiverName: '张三', receiverPhone: '13000000000', deliveryAddress: '地址' });
  calls.modals.length = 0;
  calls.nav.length = 0;
  modalAnswer = { confirm: true };
  confirmPage.submit();
  await wait(60);
  record('下单被后端拒绝时弹出明确原因', calls.modals.length === 1 && /已售罄/.test(calls.modals[0].content), JSON.stringify(calls.modals));
  record('确认后回到店铺详情页刷新状态', calls.nav.indexOf('redirectTo:/pages/shop/detail/detail?shop_id=1') >= 0, calls.nav.join(','));

  const failed = results.filter((r) => !r.ok).length;
  require('fs').writeFileSync(
    path.join(__dirname,'result-shop-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  process.exit(1);
});
