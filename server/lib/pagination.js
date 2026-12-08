// 分页参数解析与统一分页响应结构。参数名固定 page / page_size，非法值一律 400。

const DEFAULT_PAGE = 1;

const DEFAULT_PAGE_SIZE = 10;

const MAX_PAGE_SIZE = 20;

function parsePagination(query) {
  const rawPage = query.page;
  const rawSize = query.page_size;

  let page = DEFAULT_PAGE;
  let pageSize = DEFAULT_PAGE_SIZE;

  if (rawPage !== undefined && rawPage !== '') {
    const num = Number(rawPage);

    if (!Number.isSafeInteger(num) || num < 1) {
      return { ok: false, message: 'page 必须是大于 0 的整数' };
    }

    page = num;
  }

  if (rawSize !== undefined && rawSize !== '') {
    const num = Number(rawSize);

    if (!Number.isInteger(num) || num < 1 || num > MAX_PAGE_SIZE) {
      return { ok: false, message: 'page_size 必须是 1~' + MAX_PAGE_SIZE + ' 的整数' };
    }

    pageSize = num;
  }

  const offset = (page - 1) * pageSize;

  if (!Number.isSafeInteger(offset)) {
    return { ok: false, message: 'page 超出可接受范围' };
  }

  return { ok: true, page, pageSize, offset };
}

function buildPageResult(list, page, pageSize, total) {
  return {
    list,
    page,
    page_size: pageSize,
    total,
    has_more: page * pageSize < total
  };
}

module.exports = {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  parsePagination,
  buildPageResult
};
