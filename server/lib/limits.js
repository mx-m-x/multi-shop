// 全项目共用的数值上限：
// PRICE_CENTS_MAX 在「商家保存商品单价」和「顾客下单金额校验」两处都要用，
// 放在这里保证两端永远是同一个数，不会各写一份。
const PRICE_CENTS_MAX = 4294967295;

module.exports = { PRICE_CENTS_MAX };
