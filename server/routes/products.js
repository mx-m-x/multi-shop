// 商品：商家端增删改（改状态、标记售罄），顾客端店铺详情（含可售状态）。
// 售罄与下架是两个独立维度，判断逻辑集中在 shop-hours.js 与店铺详情接口。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireApprovedMerchant } = require('../middleware/merchant');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId, parseStrictPositiveInt } = require('../lib/ids');
const { findOwnedShop, findOwnedProduct } = require('../services/ownership');
const { evaluateShopAvailability, formatShopHoursText } = require('../shop-hours');
const { PRICE_CENTS_MAX } = require('../lib/limits');
const { normalizeUploadPath } = require('../middleware/upload');
const { ORDER_PAYMENT_TIMEOUT_SECONDS } = require('../config');

const PRODUCT_NAME_MAX_LENGTH = 100;

const PRODUCT_DESCRIPTION_MAX_LENGTH = 500;


function parsePriceCents(value) {
  if (typeof value !== 'number') {
    return null;
  }

  if (!Number.isInteger(value)) {
    return null;
  }

  if (value <= 0) {
    return null;
  }

  return value;
}

const PRODUCT_ALLOWED_STATUSES = ['on_sale', 'off_sale'];

async function updateProductHandler(req, res) {
  const body = req.body || {};
  const productId = parsePositiveId(req.params.id);

  if (productId === null) {
    return res.status(400).json({ code: 400, message: '商品 id 不合法', data: null });
  }

  const name = normalizeText(body.name);

  if (name === '') {
    return res.status(400).json({ code: 400, message: '商品名称不能为空', data: null });
  }

  if (countChars(name) > PRODUCT_NAME_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '商品名称不能超过' + PRODUCT_NAME_MAX_LENGTH + '个字符',
      data: null
    });
  }

  const priceCents = parsePriceCents(body.price_cents);

  if (priceCents === null) {
    return res.status(400).json({
      code: 400,
      message: '商品价格必须是大于 0 的整数（单位：分）',
      data: null
    });
  }

  if (priceCents > PRICE_CENTS_MAX) {
    return res.status(400).json({
      code: 400,
      message: '商品价格超出可存储范围',
      data: null
    });
  }

  const image = normalizeUploadPath(body.image_url);

  if (!image.ok) {
    return res.status(400).json({
      code: 400,
      message: '商品图片地址不合法，请重新上传图片',
      data: null
    });
  }

  const description = normalizeText(body.description);

  if (countChars(description) > PRODUCT_DESCRIPTION_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '商品描述不能超过' + PRODUCT_DESCRIPTION_MAX_LENGTH + '个字符',
      data: null
    });
  }

  const status = normalizeText(body.status);

  if (!PRODUCT_ALLOWED_STATUSES.includes(status)) {
    return res.status(400).json({
      code: 400,
      message: '商品状态只能是 on_sale 或 off_sale',
      data: null
    });
  }

  try {
    const product = await findOwnedProduct(productId, req.merchant.id);

    if (!product) {
      return res.status(403).json({
        code: 403,
        message: '商品不存在或不属于当前商家',
        data: null
      });
    }

    // 显式列出可更新字段：shop_id 不在其中，商品无法被移到别的店铺；
    // 归属条件写进 UPDATE，防止检查与更新之间店铺归属变更导致的越权；
    // 只更新 products 行，历史订单的 order_items 快照不受影响
    const [updateResult] = await pool.execute(
      'UPDATE products p INNER JOIN shops s ON s.id = p.shop_id ' +
        'SET p.name = ?, p.price_cents = ?, p.image_url = ?, p.description = ?, p.status = ? ' +
        'WHERE p.id = ? AND s.merchant_id = ?',
      [name, priceCents, image.value, description, status, productId, req.merchant.id]
    );

    if (updateResult.affectedRows === 0) {
      return res.status(403).json({
        code: 403,
        message: '商品不存在或不属于当前商家',
        data: null
      });
    }

    const [rows] = await pool.execute(
      'SELECT p.id, p.shop_id, p.name, p.price_cents, p.image_url, p.description, p.status ' +
        'FROM products p INNER JOIN shops s ON s.id = p.shop_id WHERE p.id = ? AND s.merchant_id = ?',
      [productId, req.merchant.id]
    );

    res.json({ code: 0, message: '保存成功', data: rows[0] || null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
}

function register(app) {
app.get('/api/merchant/products', requireAuth, requireApprovedMerchant, async (req, res) => {
  const shopId = parsePositiveId(req.query.shop_id);

  if (shopId === null) {
    return res.status(400).json({
      code: 400,
      message: 'shop_id 参数不合法',
      data: null
    });
  }

  try {
    const shop = await findOwnedShop(shopId, req.merchant.id);

    if (!shop) {
      return res.status(403).json({
        code: 403,
        message: '店铺不存在或不属于当前商家',
        data: null
      });
    }

    const [products] = await pool.execute(
      'SELECT id, shop_id, name, price_cents, image_url, description, status, is_sold_out, created_at FROM products WHERE shop_id = ? ORDER BY id',
      [shopId]
    );

    // 商家店铺主页要显示「当前实际营业状态」，所以这里带上营业时间与计算结果
    const [shopRows] = await pool.execute(
      'SELECT id, name, logo_url, address, phone, status, open_time, close_time FROM shops WHERE id = ? AND merchant_id = ?',
      [shopId, req.merchant.id]
    );
    const availability = evaluateShopAvailability(shopRows[0] || {}, new Date());

    res.json({
      code: 0,
      message: '成功',
      data: {
        shop: Object.assign({}, shop, {
          shop_status: shopRows[0] ? shopRows[0].status : null,
          open_time: shopRows[0] ? shopRows[0].open_time : null,
          close_time: shopRows[0] ? shopRows[0].close_time : null,
          business_hours_text: availability.hours_text,
          is_open: availability.is_open,
          shop_status_text: availability.shop_status_text
        }),
        products: products.map((product) => ({
          id: product.id,
          shop_id: product.shop_id,
          name: product.name,
          price_cents: product.price_cents,
          image_url: product.image_url,
          description: product.description,
          status: product.status,
          is_sold_out: product.is_sold_out === 1 || product.is_sold_out === true,
          created_at: product.created_at
        }))
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      code: 500,
      message: '服务器错误',
      data: null
    });
  }
});

app.post('/api/merchant/products', requireAuth, requireApprovedMerchant, async (req, res) => {
  const body = req.body || {};

  const shopId = parsePositiveId(body.shop_id);

  if (shopId === null) {
    return res.status(400).json({
      code: 400,
      message: 'shop_id 参数不合法',
      data: null
    });
  }

  const name = normalizeText(body.name);

  if (name === '') {
    return res.status(400).json({
      code: 400,
      message: '商品名称不能为空',
      data: null
    });
  }

  if (countChars(name) > PRODUCT_NAME_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '商品名称不能超过' + PRODUCT_NAME_MAX_LENGTH + '个字符',
      data: null
    });
  }

  const priceCents = parsePriceCents(body.price_cents);

  if (priceCents === null) {
    return res.status(400).json({
      code: 400,
      message: '商品价格必须是大于 0 的整数（单位：分）',
      data: null
    });
  }

  if (priceCents > PRICE_CENTS_MAX) {
    return res.status(400).json({
      code: 400,
      message: '商品价格超出可存储范围',
      data: null
    });
  }

  // 商品图片选填；只接受本站上传返回的相对路径
  const image = normalizeUploadPath(body.image_url);

  if (!image.ok) {
    return res.status(400).json({
      code: 400,
      message: '商品图片地址不合法，请重新上传图片',
      data: null
    });
  }

  const imageUrl = image.value;

  const description = normalizeText(body.description);

  if (countChars(description) > PRODUCT_DESCRIPTION_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '商品描述不能超过' + PRODUCT_DESCRIPTION_MAX_LENGTH + '个字符',
      data: null
    });
  }

  try {
    // 写入前必须确认店铺归属，否则不落库
    const shop = await findOwnedShop(shopId, req.merchant.id);

    if (!shop) {
      return res.status(403).json({
        code: 403,
        message: '店铺不存在或不属于当前商家',
        data: null
      });
    }

    const [result] = await pool.execute(
      'INSERT INTO products (shop_id, name, price_cents, image_url, description, status) VALUES (?, ?, ?, ?, ?, ?)',
      [shopId, name, priceCents, imageUrl, description, 'on_sale']
    );

    res.json({
      code: 0,
      message: '添加成功',
      data: { id: result.insertId }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      code: 500,
      message: '服务器错误',
      data: null
    });
  }
});

app.put('/api/merchant/products/:id', requireAuth, requireApprovedMerchant, updateProductHandler);

app.patch('/api/merchant/products/:id/sold-out', requireAuth, requireApprovedMerchant, async (req, res) => {
  const productId = parsePositiveId(req.params.id);

  if (productId === null) {
    return res.status(400).json({ code: 400, message: '商品 id 不合法', data: null });
  }

  const body = req.body || {};
  const rawValue = body.is_sold_out;

  // 只接受布尔值或 0/1，其它类型一律 400，避免 "false" 字符串被当成真
  let isSoldOut = null;

  if (rawValue === true || rawValue === 1 || rawValue === '1') {
    isSoldOut = true;
  } else if (rawValue === false || rawValue === 0 || rawValue === '0') {
    isSoldOut = false;
  }

  if (isSoldOut === null) {
    return res.status(400).json({ code: 400, message: 'is_sold_out 只能是 true 或 false', data: null });
  }

  try {
    const product = await findOwnedProduct(productId, req.merchant.id);

    if (!product) {
      return res.status(403).json({ code: 403, message: '商品不存在或不属于当前商家', data: null });
    }

    // 归属条件写进 UPDATE，防止越权；重复设置同一个值也不会产生副作用
    const [soldOutResult] = await pool.execute(
      'UPDATE products p INNER JOIN shops s ON s.id = p.shop_id SET p.is_sold_out = ? WHERE p.id = ? AND s.merchant_id = ?',
      [isSoldOut ? 1 : 0, productId, req.merchant.id]
    );

    if (soldOutResult.affectedRows === 0) {
      return res.status(403).json({ code: 403, message: '商品不存在或不属于当前商家', data: null });
    }

    const [rows] = await pool.execute(
      'SELECT p.id, p.shop_id, p.name, p.price_cents, p.image_url, p.description, p.status, p.is_sold_out ' +
        'FROM products p INNER JOIN shops s ON s.id = p.shop_id WHERE p.id = ? AND s.merchant_id = ?',
      [productId, req.merchant.id]
    );

    const saved = rows[0] || {};

    res.json({
      code: 0,
      message: isSoldOut ? '已标记售罄' : '已恢复销售',
      data: {
        id: saved.id,
        name: saved.name,
        status: saved.status,
        is_sold_out: saved.is_sold_out === 1 || saved.is_sold_out === true,
        // 售罄不影响上下架：status 仍是原值
        can_buy: saved.status === 'on_sale' && !(saved.is_sold_out === 1 || saved.is_sold_out === true)
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.patch('/api/merchant/products/:id', requireAuth, requireApprovedMerchant, updateProductHandler);

app.get('/api/shop-detail', async (req, res) => {
  const shopId = parsePositiveId(req.query.shop_id);

  if (shopId === null) {
    return res.status(400).json({
      code: 400,
      message: 'shop_id 参数不合法',
      data: null
    });
  }

  try {
    const [shops] = await pool.execute(
      'SELECT id, name, logo_url, address, phone, status, open_time, close_time, ' +
        'packaging_fee_cents, delivery_fee_cents FROM shops WHERE id = ?',
      [shopId]
    );

    if (shops.length === 0) {
      return res.status(404).json({
        code: 404,
        message: '店铺不存在',
        data: null
      });
    }

    const shopRow = shops[0];
    const availability = evaluateShopAvailability(shopRow, new Date());

    // 注意：这里不再用「手动休息」直接 404——详情页要能显示「休息中」，
    // 是否可下单统一看 is_open / can_order，真正的拦截在创建订单接口里。
    const [products] = await pool.execute(
      'SELECT id, name, price_cents, image_url, description, status, is_sold_out FROM products WHERE shop_id = ? AND status = ? ORDER BY id',
      [shopId, 'on_sale']
    );

    const productList = products.map((product) => ({
      id: product.id,
      name: product.name,
      price_cents: product.price_cents,
      image_url: product.image_url,
      description: product.description,
      status: product.status,
      is_sold_out: product.is_sold_out === 1 || product.is_sold_out === true,
      // 顾客端能不能直接选数量下单：店铺在营业 + 商品未售罄
      can_buy: availability.is_open && !(product.is_sold_out === 1 || product.is_sold_out === true)
    }));

    res.json({
      code: 0,
      message: '成功',
      data: {
        shop: {
          id: shopRow.id,
          name: shopRow.name,
          logo_url: shopRow.logo_url,
          address: shopRow.address,
          phone: shopRow.phone,
          shop_status: shopRow.status,
          open_time: shopRow.open_time,
          close_time: shopRow.close_time,
          business_hours_text: availability.hours_text,
          is_open: availability.is_open,
          shop_status_text: availability.shop_status_text,
          can_order: availability.is_open,
          // 顾客确认页用来显示「商品金额 + 包装费 + 配送费 = 实付」，
          // 只是预览；最终金额以后端下单结果为准（下单时在事务内重新读取规则）
          packaging_fee_cents: Number(shopRow.packaging_fee_cents || 0),
          delivery_fee_cents: Number(shopRow.delivery_fee_cents || 0)
        },
        products: productList,
        // 顾客确认页用来提示「下单后多久内必须支付」，纯展示用，不参与任何判定
        payment_timeout_seconds: ORDER_PAYMENT_TIMEOUT_SECONDS
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      code: 500,
      message: '服务器错误',
      data: null
    });
  }
});

}

module.exports = { register };
