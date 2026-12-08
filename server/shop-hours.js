// 店铺营业时间与「现在能不能下单」的统一判断。
//
// 为什么单独一个文件：
//   1. 店铺列表、店铺详情、创建订单三处必须用同一套口径，不允许各写一套；
//   2. 纯函数、不依赖数据库和进程本地时区，可以在 TZ=UTC 下单独跑单元测试。
//
// 时区规则：一律按 Asia/Shanghai（UTC+8，中国不实行夏令时）判断，
// 即使部署在 UTC 的云服务器上，营业结果也不会变。

const SHOP_TZ_OFFSET_MINUTES = 8 * 60;
const MINUTES_PER_DAY = 24 * 60;

// 营业时间配置异常（只有一端有值 / 两端相等 / 解析失败）时的统一文案
const INVALID_HOURS_TEXT = '营业时间配置异常';

// 把任意时刻换算成「上海时间的当天第几分钟」（0 = 00:00，1439 = 23:59）
function shanghaiMinutesOfDay(now) {
  const source = now instanceof Date ? now : now === undefined || now === null ? new Date() : new Date(now);
  const shifted = new Date(source.getTime() + SHOP_TZ_OFFSET_MINUTES * 60 * 1000);

  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

// 解析 "HH:MM" 或 "HH:MM:SS"（数据库 TIME 列读出来带秒）
function parseHhMm(value) {
  if (typeof value !== 'string') {
    return { ok: false };
  }

  const matched = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());

  if (!matched) {
    return { ok: false };
  }

  const hour = Number(matched[1]);
  const minute = Number(matched[2]);
  const second = matched[3] === undefined ? 0 : Number(matched[3]);

  if (hour > 23 || minute > 59 || second > 59) {
    return { ok: false };
  }

  return { ok: true, minutes: hour * 60 + minute };
}

// 分钟数 -> "HH:MM"
function minutesToHhMm(minutes) {
  const safe = ((Math.round(Number(minutes) || 0) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour = Math.floor(safe / 60);
  const minute = safe % 60;

  return (hour < 10 ? '0' + hour : String(hour)) + ':' + (minute < 10 ? '0' + minute : String(minute));
}

// 给顾客/商家展示的营业时间文本
//   09:00-21:00        -> "09:00-21:00"
//   18:00-02:00（跨天） -> "18:00-次日 02:00"
function formatShopHoursText(openTime, closeTime) {
  const open = parseHhMm(openTime);
  const close = parseHhMm(closeTime);

  if (!open.ok || !close.ok) {
    return '';
  }

  const openText = minutesToHhMm(open.minutes);
  const closeText = minutesToHhMm(close.minutes);

  if (open.minutes === close.minutes) {
    return '';
  }

  return open.minutes < close.minutes
    ? openText + '-' + closeText
    : openText + '-次日 ' + closeText;
}

// 统一的「店铺现在可不可以接单」判断
// 返回：{ is_open, shop_status_text, hours_text, reason_code }
//   reason_code: null（正常营业） / 'manual_closed' / 'outside_hours' / 'invalid_hours'
function evaluateShopAvailability(shop, now) {
  const source = shop || {};
  const manualStatus = source.status !== undefined ? source.status : source.STATUS;
  const openTime = source.open_time === undefined ? null : source.open_time;
  const closeTime = source.close_time === undefined ? null : source.close_time;
  const hoursText = formatShopHoursText(openTime, closeTime);

  // 1. 商家手动休息优先：不看时间，一律不可下单
  if (manualStatus !== 'online') {
    return {
      is_open: false,
      shop_status_text: '休息中',
      hours_text: hoursText,
      reason_code: 'manual_closed'
    };
  }

  const hasOpen = openTime !== null && openTime !== undefined && openTime !== '';
  const hasClose = closeTime !== null && closeTime !== undefined && closeTime !== '';

  // 2. 没配置营业时间：沿用原有「只看手动状态」的行为
  if (!hasOpen && !hasClose) {
    return { is_open: true, shop_status_text: '营业中', hours_text: '', reason_code: null };
  }

  const open = hasOpen ? parseHhMm(openTime) : { ok: false };
  const close = hasClose ? parseHhMm(closeTime) : { ok: false };

  // 3. 只配了一端 / 解析失败 / 开始==结束：当作配置异常，保守判定为不可下单
  //    （后端保存时就会拦掉这些情况，这里只防御历史脏数据）
  if (!open.ok || !close.ok || open.minutes === close.minutes) {
    return {
      is_open: false,
      shop_status_text: INVALID_HOURS_TEXT,
      hours_text: hoursText,
      reason_code: 'invalid_hours'
    };
  }

  const current = shanghaiMinutesOfDay(now);

  // 4. 开始早于结束：当天区间 [open, close)
  //    开始晚于结束：跨午夜，[open, 24:00) ∪ [00:00, close)
  const isOpen =
    open.minutes < close.minutes
      ? current >= open.minutes && current < close.minutes
      : current >= open.minutes || current < close.minutes;

  return {
    is_open: isOpen,
    shop_status_text: isOpen ? '营业中' : '休息中',
    hours_text: hoursText,
    reason_code: isOpen ? null : 'outside_hours'
  };
}

// 校验商家提交的营业时间：返回 { ok, openTime, closeTime } 或 { ok:false, message }
//   两个都不传 -> 关闭时间限制（写 NULL）
//   只传一个   -> 400
//   格式非法   -> 400
//   开始==结束 -> 400（不解释为全天营业）
function validateBusinessHours(rawOpen, rawClose) {
  const openText = typeof rawOpen === 'string' ? rawOpen.trim() : '';
  const closeText = typeof rawClose === 'string' ? rawClose.trim() : '';

  if (openText === '' && closeText === '') {
    return { ok: true, openTime: null, closeTime: null };
  }

  if (openText === '' || closeText === '') {
    return { ok: false, message: '营业开始时间与结束时间必须同时填写，或同时留空' };
  }

  const open = parseHhMm(openText);
  const close = parseHhMm(closeText);

  if (!open.ok || !close.ok) {
    return { ok: false, message: '营业时间格式应为 HH:MM（例如 09:00）' };
  }

  if (open.minutes === close.minutes) {
    return {
      ok: false,
      message: '营业开始时间不能等于结束时间；需要全天营业请关闭营业时间限制'
    };
  }

  // 统一落库成 HH:MM:00，避免 "9:00" / "09:00:00" 这类写法造成展示不一致
  return {
    ok: true,
    openTime: minutesToHhMm(open.minutes) + ':00',
    closeTime: minutesToHhMm(close.minutes) + ':00'
  };
}

module.exports = {
  SHOP_TZ_OFFSET_MINUTES,
  INVALID_HOURS_TEXT,
  shanghaiMinutesOfDay,
  parseHhMm,
  minutesToHhMm,
  formatShopHoursText,
  evaluateShopAvailability,
  validateBusinessHours
};
