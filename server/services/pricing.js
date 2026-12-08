// 订单金额计算与账务快照：全项目唯一的算钱入口。
//
// 口径（改之前先读完，并在 README 第十九章同步）：
//   商品金额 goods_amount   = Σ（下单时的商品快照单价 × 数量）
//   包装费   packaging_fee  = 店铺配置，每单固定
//   配送费   delivery_fee   = 平台配置，每单固定，下单时冻结（首版归平台）
//   优惠     discount       = 首版固定 0，不做优惠券
//   顾客实付 payable        = goods + packaging + delivery   （写入 orders.total_cents）
//   平台服务费 platform_fee = 商品金额 × 抽佣基点 / 10000，四舍五入到分
//                            **抽佣基数只有商品金额**，不含包装费与配送费
//   商家应结 merchant_income = goods + packaging − platform_fee
//   骑手配送费 rider_fee    = 平台配置，每单固定；首版由平台承担，
//                            不从 merchant_income 里重复扣除
//   配送费 ≠ 骑手收入：delivery_fee 是顾客付的配送费，rider_fee 是给骑手的单费，
//   两者数值可以不同，必须分开记录。
//
// 三条硬约束：
//   1. 全部用「安全整数分」计算，不出现浮点数；
//   2. 抽佣用整数四舍五入（+5000 再整除 10000），不用 Math.round(浮点乘除)；
//   3. 任何校验失败都抛错中止下单，绝不写半套快照。
//
// 注意：这里只产出账务快照，不代表发生了真实支付、结算或提现。

const { businessError } = require('../lib/errors');

// 计算规则版本：写进 orders.fee_rule_version，历史订单是 legacy_v0
const FEE_RULE_VERSION = 'v1';
const LEGACY_FEE_RULE_VERSION = 'legacy_v0';

// 抽佣比例用整数基点表示：10000 = 100%，1000 = 10%，1 = 0.01%
const COMMISSION_RATE_BP_MAX = 10000;

// 单项费用上限：与 orders/order_items 的金额列（int unsigned）一致
const FEE_CENTS_MAX = 4294967295;

const FEE_ERROR_CODE = 'ORDER_FEE_INVALID';

function isSafeCents(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= FEE_CENTS_MAX;
}

// 解析「非负整数分」类型的配置值。
// 只接受 JSON number：字符串、浮点数、负数、NaN、超出 int unsigned 一律拒绝。
function parseCentsField(value, fieldLabel) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false, message: fieldLabel + '必须是非负整数（单位：分）' };
  }

  if (value > FEE_CENTS_MAX) {
    return { ok: false, message: fieldLabel + '超出可存储范围' };
  }

  return { ok: true, value };
}

// 解析抽佣基点：整数，0—10000
function parseCommissionRateBp(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }

  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    return { ok: false, message: '抽佣比例必须是整数基点（10000 表示 100%）' };
  }

  if (value < 0 || value > COMMISSION_RATE_BP_MAX) {
    return { ok: false, message: '抽佣比例必须在 0—' + COMMISSION_RATE_BP_MAX + ' 基点之间' };
  }

  return { ok: true, value };
}

// 抽佣：商品金额 × 基点 / 10000，四舍五入到分。
// 用整数运算（+5000 后整除 10000），避免浮点误差；上限 4.29e13 仍在安全整数内。
function computeCommissionCents(goodsAmountCents, commissionRateBp) {
  if (commissionRateBp === 0) {
    return 0;
  }

  return Math.floor((goodsAmountCents * commissionRateBp + 5000) / 10000);
}

// 从店铺行里取费用规则（缺列时按 0 处理，兼容未迁移的库）
function readShopFeeRules(shopRow) {
  return {
    packagingFeeCents: Number(shopRow.packaging_fee_cents || 0),
    deliveryFeeCents: Number(shopRow.delivery_fee_cents || 0),
    commissionRateBp: Number(shopRow.commission_rate_bp || 0),
    riderFeeCents: Number(shopRow.rider_fee_cents || 0)
  };
}

// 计算订单金额。
// items: [{ unitPriceCents, quantity }]（价格必须来自数据库里的商品快照，不听前端）
// rules: { packagingFeeCents, deliveryFeeCents, commissionRateBp, riderFeeCents }
function computeOrderAmounts(items, rules) {
  if (!Array.isArray(items) || items.length === 0) {
    throw businessError(500, '费用计算失败：没有可计算的商品', FEE_ERROR_CODE);
  }

  const source = rules || {};

  // 1) 商品金额：逐行累加，任何一行不合法就中止
  let goodsAmountCents = 0;

  for (let i = 0; i < items.length; i++) {
    const line = items[i] || {};
    const unitPriceCents = line.unitPriceCents;
    const quantity = line.quantity;

    if (!isSafeCents(unitPriceCents) || unitPriceCents <= 0) {
      throw businessError(500, '费用计算失败：商品单价不合法', FEE_ERROR_CODE);
    }

    if (!Number.isSafeInteger(quantity) || quantity <= 0) {
      throw businessError(500, '费用计算失败：商品数量不合法', FEE_ERROR_CODE);
    }

    const subtotal = unitPriceCents * quantity;

    if (!Number.isSafeInteger(subtotal)) {
      throw businessError(500, '费用计算失败：商品小计超出安全整数范围', FEE_ERROR_CODE);
    }

    goodsAmountCents += subtotal;

    if (!isSafeCents(goodsAmountCents)) {
      throw businessError(500, '费用计算失败：商品金额不在可接受范围', FEE_ERROR_CODE);
    }
  }

  // 2) 各项费用：规则值必须是非负整数分
  const packagingFeeCents = Number(source.packagingFeeCents || 0);
  const deliveryFeeCents = Number(source.deliveryFeeCents || 0);
  const commissionRateBp = Number(source.commissionRateBp || 0);
  const riderFeeCents = Number(source.riderFeeCents || 0);

  for (const [label, value] of [
    ['包装费', packagingFeeCents],
    ['配送费', deliveryFeeCents],
    ['骑手配送费', riderFeeCents]
  ]) {
    if (!isSafeCents(value)) {
      throw businessError(500, '费用计算失败：' + label + '不是合法的非负整数分', FEE_ERROR_CODE);
    }
  }

  if (!Number.isSafeInteger(commissionRateBp) || commissionRateBp < 0 || commissionRateBp > COMMISSION_RATE_BP_MAX) {
    throw businessError(500, '费用计算失败：抽佣比例不合法', FEE_ERROR_CODE);
  }

  // 3) 抽佣与商家应结
  const platformFeeCents = computeCommissionCents(goodsAmountCents, commissionRateBp);
  const merchantIncomeCents = goodsAmountCents + packagingFeeCents - platformFeeCents;
  const payableCents = goodsAmountCents + packagingFeeCents + deliveryFeeCents;

  // 4) 一致性校验：任一不过就中止下单，不写任何快照
  if (!isSafeCents(goodsAmountCents) || goodsAmountCents <= 0) {
    throw businessError(500, '费用计算失败：商品金额不在可接受范围', FEE_ERROR_CODE);
  }

  if (!isSafeCents(payableCents) || payableCents <= 0) {
    throw businessError(500, '费用计算失败：顾客实付金额不在可接受范围', FEE_ERROR_CODE);
  }

  if (payableCents !== goodsAmountCents + packagingFeeCents + deliveryFeeCents) {
    throw businessError(500, '费用计算失败：实付金额与明细不一致', FEE_ERROR_CODE);
  }

  if (merchantIncomeCents !== goodsAmountCents + packagingFeeCents - platformFeeCents) {
    throw businessError(500, '费用计算失败：商家应结与明细不一致', FEE_ERROR_CODE);
  }

  // 平台服务费不能超过抽佣基数（商品金额本身）
  if (platformFeeCents > goodsAmountCents) {
    throw businessError(500, '费用计算失败：平台服务费超过抽佣基数', FEE_ERROR_CODE);
  }

  if (!isSafeCents(merchantIncomeCents) || merchantIncomeCents < 0) {
    throw businessError(500, '费用计算失败：商家应结不能为负', FEE_ERROR_CODE);
  }

  return {
    fee_rule_version: FEE_RULE_VERSION,
    goods_amount_cents: goodsAmountCents,
    packaging_fee_cents: packagingFeeCents,
    delivery_fee_cents: deliveryFeeCents,
    discount_cents: 0,
    commission_rate_bp: commissionRateBp,
    platform_fee_cents: platformFeeCents,
    merchant_income_cents: merchantIncomeCents,
    rider_fee_cents: riderFeeCents,
    payable_cents: payableCents
  };
}

// 把快照转成给顾客看的明细（不含平台抽佣与商家应结——顾客不需要也不应该看到）
function toCustomerFeeDetail(snapshot) {
  return {
    goods_amount_cents: snapshot.goods_amount_cents,
    packaging_fee_cents: snapshot.packaging_fee_cents,
    delivery_fee_cents: snapshot.delivery_fee_cents,
    discount_cents: snapshot.discount_cents || 0,
    payable_cents: snapshot.total_cents !== undefined ? snapshot.total_cents : snapshot.payable_cents
  };
}

// 商家视角：看到自己的应结与平台服务费，但看不到骑手配送费（那是平台与骑手之间的事）
function toMerchantFeeDetail(snapshot) {
  return {
    goods_amount_cents: snapshot.goods_amount_cents,
    packaging_fee_cents: snapshot.packaging_fee_cents,
    commission_rate_bp: snapshot.commission_rate_bp,
    platform_fee_cents: snapshot.platform_fee_cents,
    merchant_income_cents: snapshot.merchant_income_cents,
    payable_cents: snapshot.total_cents !== undefined ? snapshot.total_cents : snapshot.payable_cents
  };
}

// 骑手视角：只关心这一单冻结的 rider_fee
function toRiderFeeDetail(snapshot) {
  return {
    rider_fee_cents: snapshot.rider_fee_cents || 0,
    delivery_fee_cents: snapshot.delivery_fee_cents || 0
  };
}

module.exports = {
  FEE_RULE_VERSION,
  LEGACY_FEE_RULE_VERSION,
  COMMISSION_RATE_BP_MAX,
  FEE_CENTS_MAX,
  FEE_ERROR_CODE,
  isSafeCents,
  parseCentsField,
  parseCommissionRateBp,
  computeCommissionCents,
  readShopFeeRules,
  computeOrderAmounts,
  toCustomerFeeDetail,
  toMerchantFeeDetail,
  toRiderFeeDetail
};
