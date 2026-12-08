// 店铺：顾客端只读列表，商家端新增/修改（归属只认 shops.merchant_id）。
// /api/shops 是历史兼容入口，与 /api/merchant/shops 走完全相同的鉴权与写库逻辑。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireApprovedMerchant, findMerchantByUserId } = require('../middleware/merchant');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { evaluateShopAvailability, formatShopHoursText, validateBusinessHours } = require('../shop-hours');
const { findOwnedShop } = require('../services/ownership');
const { parseCentsField } = require('../services/pricing');
const { normalizeUploadPath } = require('../middleware/upload');

const SHOP_NAME_MAX_LENGTH = 50; // 业务要求 1~50

const SHOP_ADDRESS_MAX_LENGTH = 255;

const SHOP_PHONE_MAX_LENGTH = 30;

async function createShopHandler(req, res) {
  const body = req.body || {};

  const name = normalizeText(body.name);
  const address = normalizeText(body.address);
  const phone = normalizeText(body.phone);

  if (name === '') {
    return res.status(400).json({
      code: 400,
      message: '店铺名称不能为空',
      data: null
    });
  }

  // 店铺头像选填；只接受本站上传返回的相对路径
  const logo = normalizeUploadPath(body.logo_url);

  if (!logo.ok) {
    return res.status(400).json({
      code: 400,
      message: '店铺头像地址不合法，请重新上传图片',
      data: null
    });
  }

  if (countChars(name) > SHOP_NAME_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '店铺名称不能超过' + SHOP_NAME_MAX_LENGTH + '个字符',
      data: null
    });
  }

  if (countChars(address) > SHOP_ADDRESS_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '店铺地址不能超过' + SHOP_ADDRESS_MAX_LENGTH + '个字符',
      data: null
    });
  }

  if (countChars(phone) > SHOP_PHONE_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '联系电话不能超过' + SHOP_PHONE_MAX_LENGTH + '个字符',
      data: null
    });
  }

  // 营业时间：两个都填 = 启用限制；两个都不填 = 不限制；只填一个 = 400
  const hours = validateBusinessHours(body.open_time, body.close_time);

  if (!hours.ok) {
    return res.status(400).json({ code: 400, message: hours.message, data: null });
  }

  // 包装费：商家自己能改，非负整数分；不传按 0 处理。
  // 配送费 / 抽佣比例 / 骑手配送费属于平台规则，这里一律不读（管理员接口才能改）。
  const packagingFee = parseCentsField(body.packaging_fee_cents, '包装费');

  if (!packagingFee.ok) {
    return res.status(400).json({ code: 400, message: packagingFee.message, data: null });
  }

  try {
    // owner_user_id 只作历史留痕，鉴权与查询永远走 merchant_id
    const [result] = await pool.execute(
      'INSERT INTO shops (name, logo_url, address, phone, status, open_time, close_time, packaging_fee_cents, owner_user_id, merchant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        name,
        logo.value,
        address,
        phone,
        'online',
        hours.openTime,
        hours.closeTime,
        packagingFee.value === null ? 0 : packagingFee.value,
        req.user.id,
        req.merchant.id
      ]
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
}

const SHOP_ALLOWED_STATUSES = ['online', 'offline'];

async function updateShopHandler(req, res) {
  const body = req.body || {};
  const shopId = parsePositiveId(req.params.id);

  if (shopId === null) {
    return res.status(400).json({ code: 400, message: '店铺 id 不合法', data: null });
  }

  const name = normalizeText(body.name);
  const address = normalizeText(body.address);
  const phone = normalizeText(body.phone);

  if (name === '') {
    return res.status(400).json({ code: 400, message: '店铺名称不能为空', data: null });
  }

  if (countChars(name) > SHOP_NAME_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '店铺名称不能超过' + SHOP_NAME_MAX_LENGTH + '个字符',
      data: null
    });
  }

  if (countChars(address) > SHOP_ADDRESS_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '店铺地址不能超过' + SHOP_ADDRESS_MAX_LENGTH + '个字符',
      data: null
    });
  }

  if (countChars(phone) > SHOP_PHONE_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '联系电话不能超过' + SHOP_PHONE_MAX_LENGTH + '个字符',
      data: null
    });
  }

  const logo = normalizeUploadPath(body.logo_url);

  if (!logo.ok) {
    return res.status(400).json({
      code: 400,
      message: '店铺头像地址不合法，请重新上传图片',
      data: null
    });
  }

  const status = normalizeText(body.status);

  if (!SHOP_ALLOWED_STATUSES.includes(status)) {
    return res.status(400).json({
      code: 400,
      message: '营业状态只能是 online 或 offline',
      data: null
    });
  }

  // 营业时间：两个都填 = 启用限制；两个都不填 = 不限制；只填一个 = 400
  const hours = validateBusinessHours(body.open_time, body.close_time);

  if (!hours.ok) {
    return res.status(400).json({ code: 400, message: hours.message, data: null });
  }

  // 包装费：只有这一项费用商家能改；配送费/抽佣/骑手配送费交给管理员的平台规则接口
  const packagingFee = parseCentsField(body.packaging_fee_cents, '包装费');

  if (!packagingFee.ok) {
    return res.status(400).json({ code: 400, message: packagingFee.message, data: null });
  }

  try {
    // 先校验归属：不存在或不属于当前商家一律 403，沿用项目既有口径
    const shop = await findOwnedShop(shopId, req.merchant.id);

    if (!shop) {
      return res.status(403).json({
        code: 403,
        message: '店铺不存在或不属于当前商家',
        data: null
      });
    }

    // 显式列出可更新字段：merchant_id / owner_user_id / 平台费用规则都不在其中。
    // 包装费不传（null）时保持库里原值，避免商家只改店名却把包装费清零。
    await pool.execute(
      'UPDATE shops SET name = ?, logo_url = ?, address = ?, phone = ?, status = ?, open_time = ?, close_time = ?, ' +
        'packaging_fee_cents = COALESCE(?, packaging_fee_cents) WHERE id = ? AND merchant_id = ?',
      [
        name,
        logo.value,
        address,
        phone,
        status,
        hours.openTime,
        hours.closeTime,
        packagingFee.value,
        shopId,
        req.merchant.id
      ]
    );

    const [rows] = await pool.execute(
      'SELECT id, name, logo_url, address, phone, status, open_time, close_time, ' +
        'packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents ' +
        'FROM shops WHERE id = ? AND merchant_id = ?',
      [shopId, req.merchant.id]
    );

    const saved = rows[0] || null;
    const availability = evaluateShopAvailability(saved || {}, new Date());

    res.json({
      code: 0,
      message: '保存成功',
      data: saved
        ? Object.assign({}, saved, {
            shop_status: saved.status,
            business_hours_text: availability.hours_text,
            is_open: availability.is_open,
            shop_status_text: availability.shop_status_text,
            // 平台规则：商家只读，改不了
            platform_fee_rules_readonly: {
              delivery_fee_cents: Number(saved.delivery_fee_cents || 0),
              commission_rate_bp: Number(saved.commission_rate_bp || 0),
              rider_fee_cents: Number(saved.rider_fee_cents || 0)
            }
          })
        : null
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
}

function register(app) {
app.get('/api/shops', async (req, res) => {
  try {
    // 仍然只列出「手动营业中」的店铺（沿用原有口径），
    // 但每条都会带上按当前时间算出来的真实营业状态。
    const [rows] = await pool.query(
      "SELECT id, name, logo_url, address, phone, status, open_time, close_time FROM shops WHERE status = 'online' ORDER BY id LIMIT 200"
    );

    const now = new Date();
    const list = rows.map((row) => {
      const availability = evaluateShopAvailability(row, now);

      return {
        id: row.id,
        name: row.name,
        logo_url: row.logo_url,
        address: row.address,
        phone: row.phone,
        // 手动营业状态（商家自己设置的原值）
        shop_status: row.status,
        // 营业时间原值 + 展示文本（未配置时为空字符串）
        open_time: row.open_time,
        close_time: row.close_time,
        business_hours_text: availability.hours_text,
        // 按 Asia/Shanghai 当前时间算出的真实状态
        is_open: availability.is_open,
        shop_status_text: availability.shop_status_text,
        // 顾客端能不能下单（列表页用这个决定是「进店点单」还是「休息中」）
        can_order: availability.is_open
      };
    });

    res.json({
      code: 0,
      message: 'success',
      data: list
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

app.post('/api/shops', requireAuth, requireApprovedMerchant, createShopHandler);

app.post('/api/merchant/shops', requireAuth, requireApprovedMerchant, createShopHandler);

app.put('/api/merchant/shops/:id', requireAuth, requireApprovedMerchant, updateShopHandler);

app.patch('/api/merchant/shops/:id', requireAuth, requireApprovedMerchant, updateShopHandler);

app.get('/api/merchant/shops', requireAuth, requireApprovedMerchant, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      'SELECT id, name, logo_url, address, phone, status, open_time, close_time, ' +
        'packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents ' +
        'FROM shops WHERE merchant_id = ? ORDER BY id',
      [req.merchant.id]
    );

    // 商家店铺主页要显示「当前实际营业状态」（手动营业 + 营业时间综合结果）
    const now = new Date();

    res.json({
      code: 0,
      message: '成功',
      data: rows.map((row) => {
        const availability = evaluateShopAvailability(row, now);

        return Object.assign({}, row, {
          shop_status: row.status,
          business_hours_text: availability.hours_text,
          is_open: availability.is_open,
          shop_status_text: availability.shop_status_text
        });
      })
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
