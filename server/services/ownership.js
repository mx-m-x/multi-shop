// 归属校验：店铺/商品/订单属于哪个商家。只认 shops.merchant_id 与 orders.shop_id。

const pool = require('../db');

async function findOwnedShop(shopId, merchantId) {
  const [rows] = await pool.execute(
    'SELECT id, name FROM shops WHERE id = ? AND merchant_id = ?',
    [shopId, merchantId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function findOwnedProduct(productId, merchantId) {
  const [rows] = await pool.execute(
    'SELECT p.id, p.shop_id, p.name, p.price_cents, p.image_url, p.description, p.status, p.is_sold_out ' +
      'FROM products p INNER JOIN shops s ON s.id = p.shop_id ' +
      'WHERE p.id = ? AND s.merchant_id = ?',
    [productId, merchantId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function findMerchantOrder(orderId, merchantId) {
  const [rows] = await pool.execute(
    'SELECT o.id, o.status FROM orders o INNER JOIN shops s ON s.id = o.shop_id WHERE o.id = ? AND s.merchant_id = ?',
    [orderId, merchantId]
  );

  return rows.length > 0 ? rows[0] : null;
}

module.exports = { findOwnedShop, findOwnedProduct, findMerchantOrder };
