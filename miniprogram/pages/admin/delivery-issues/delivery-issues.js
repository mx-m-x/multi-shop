const {
  formatTime,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  PAGE_SIZE
} = require('../../../utils/util.js');

function formatTimeText(value) {
  if (!value) {
    return '';
  }

  const date = new Date(value);

  if (isNaN(date.getTime())) {
    return String(value);
  }

  return formatTime(date);
}

// 配送异常管理：筛选 + 分页 + 详情 + 标记处理中 / 处理完成。
//
// 这个页面**只有人工处理记录**：没有自动退款、没有自动改派、没有强制送达，
// 也不会有任何按钮去改订单状态——后端同样没有这样的接口。
const STATUS_TABS = [
  { value: 'open', label: '待处理' },
  { value: 'processing', label: '处理中' },
  { value: 'resolved', label: '已处理' },
  { value: 'all', label: '全部' }
];

const TYPE_OPTIONS = [
  { value: 'all', label: '全部类型' },
  { value: 'merchant_not_ready', label: '商家未出餐/无法取餐' },
  { value: 'customer_unreachable', label: '联系不上顾客' },
  { value: 'address_problem', label: '地址不清/找不到位置' },
  { value: 'food_damaged', label: '包装或食品异常' },
  { value: 'other', label: '其他异常' }
];

const ADMIN_NOTE_MIN_TIP = '处理完成必须填写处理结果';

Page({
  data: {
    tabs: STATUS_TABS,
    statusIndex: 0,
    typeOptions: TYPE_OPTIONS,
    typeIndex: 0,
    dateFrom: '',
    dateTo: '',
    list: [],
    loading: true,
    loadingMore: false,
    hasMore: false,
    page: 1,
    total: 0,
    errorMessage: '',
    detail: null,
    detailId: 0,
    detailLoading: false,
    acting: false
  },

  onLoad() {
    this.reload();
  },

  onShow() {
    // 从其它页面返回时刷新，保证处理状态是最新的
    if (this.hasShown) {
      this.reload();
    }

    this.hasShown = true;
  },

  onReachBottom() {
    this.loadMore();
  },

  onPullDownRefresh() {
    this.reload();
    wx.stopPullDownRefresh();
  },

  onTabChange(e) {
    const index = Number(e.currentTarget.dataset.index) || 0;

    if (index === this.data.statusIndex) {
      return;
    }

    this.setData({
      statusIndex: index
    });

    this.reload();
  },

  onTypeChange(e) {
    this.setData({
      typeIndex: Number(e.detail.value) || 0
    });

    this.reload();
  },

  onDateFromInput(e) {
    this.setData({
      dateFrom: (e.detail.value || '').trim()
    });
  },

  onDateToInput(e) {
    this.setData({
      dateTo: (e.detail.value || '').trim()
    });
  },

  applyDateFilter() {
    this.reload();
  },

  resetFilters() {
    this.setData({
      statusIndex: 0,
      typeIndex: 0,
      dateFrom: '',
      dateTo: ''
    });

    this.reload();
  },

  reload() {
    this.setData({
      list: [],
      page: 1,
      hasMore: false,
      loading: true,
      errorMessage: '',
      detailId: 0,
      detail: null,
      detailLoading: false
    });

    this.fetchPage(1);
  },

  loadMore() {
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore) {
      return;
    }

    this.setData({
      loadingMore: true
    });

    this.fetchPage(this.data.page + 1);
  },

  buildQuery(page) {
    const status = (STATUS_TABS[this.data.statusIndex] || {}).value || 'open';
    const type = (TYPE_OPTIONS[this.data.typeIndex] || {}).value || 'all';
    let query = '?page=' + page + '&page_size=' + PAGE_SIZE;

    if (status !== 'all') {
      query += '&status=' + status;
    }

    if (type !== 'all') {
      query += '&issue_type=' + type;
    }

    if (this.data.dateFrom !== '') {
      query += '&date_from=' + encodeURIComponent(this.data.dateFrom);
    }

    if (this.data.dateTo !== '') {
      query += '&date_to=' + encodeURIComponent(this.data.dateTo);
    }

    return query;
  },

  fetchPage(page) {
    wx.request({
      url: API_BASE + '/api/admin/delivery-issues' + this.buildQuery(page),
      method: 'GET',
      header: getAuthHeader(),
      timeout: 6000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({ loading: false, loadingMore: false });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const incoming = (data.list || []).map((row) =>
            Object.assign({}, row, {
              createdText: formatTimeText(row.created_at),
              processedText: row.processed_at ? formatTimeText(row.processed_at) : '',
              resolvedText: row.resolved_at ? formatTimeText(row.resolved_at) : '',
              // 只有 open 能标记处理中；open / processing 都能处理完成
              canMarkProcessing: row.status === 'open',
              canResolve: row.status === 'open' || row.status === 'processing'
            })
          );
          const list = page === 1 ? incoming : this.data.list.concat(incoming);

          this.setData({
            list,
            page: data.page || page,
            total: Number(data.total || 0),
            hasMore: Boolean(data.has_more),
            loading: false,
            loadingMore: false,
            errorMessage: ''
          });
          return;
        }

        const errMsg = body.message || '加载失败，状态码：' + res.statusCode;

        if (page > 1) {
          this.setData({ loadingMore: false });
          wx.showToast({ title: errMsg, icon: 'none' });
          return;
        }

        this.setData({
          loading: false,
          loadingMore: false,
          errorMessage: errMsg
        });
      },

      fail: (error) => {
        console.error('加载配送异常列表失败：', error);

        if (page > 1) {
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

  openDetail(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id) {
      return;
    }

    if (this.data.detailId === id && this.data.detail) {
      this.setData({ detailId: 0, detail: null });
      return;
    }

    this.setData({
      detailId: id,
      detailLoading: true,
      detail: null
    });

    wx.request({
      url: API_BASE + '/api/admin/delivery-issues/' + id,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 6000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          if (this.data.detailId === id) {
            this.setData({ detailLoading: false });
          }
          return;
        }

        // 防止快速切换详情时旧请求覆盖新选中的卡片
        if (this.data.detailId !== id) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const issue = (body.data || {}).issue || null;

          this.setData({
            detail: issue
              ? Object.assign({}, issue, {
                  createdText: formatTimeText(issue.created_at),
                  processedText: issue.processed_at ? formatTimeText(issue.processed_at) : '',
                  resolvedText: issue.resolved_at ? formatTimeText(issue.resolved_at) : '',
                  canMarkProcessing: issue.status === 'open',
                  canResolve: issue.status === 'open' || issue.status === 'processing'
                })
              : null,
            detailLoading: false
          });
          return;
        }

        this.setData({ detailLoading: false });

        wx.showToast({
          title: body.message || '加载详情失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('加载配送异常详情失败：', error);

        if (this.data.detailId !== id) {
          return;
        }

        this.setData({ detailLoading: false });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  // open → processing：可以只标记、不写备注
  markProcessing(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id || this.data.acting) {
      return;
    }

    wx.showModal({
      title: '标记为处理中',
      content: '标记后会记录处理人，异常记录本身不会改动订单、退款或骑手。',
      confirmText: '确认接手',
      cancelText: '取消',

      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.submitAction(id, 'processing', {});
      }
    });
  },

  // open / processing → resolved：必须填写处理结果，并且二次确认
  resolveIssue(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id || this.data.acting) {
      return;
    }

    wx.showModal({
      title: '填写处理结果',
      editable: true,
      placeholderText: '说明这次异常怎么处理的（必填）',
      confirmText: '下一步',
      cancelText: '取消',

      success: (inputRes) => {
        if (!inputRes.confirm) {
          return;
        }

        const note = (inputRes.content || '').trim();

        if (note === '') {
          wx.showToast({ title: ADMIN_NOTE_MIN_TIP, icon: 'none' });
          return;
        }

        // 二次确认：把即将提交的处理结果再念一遍
        wx.showModal({
          title: '确认处理完成',
          content: '处理结果：' + (note.length > 40 ? note.slice(0, 40) + '…' : note),
          confirmText: '确认完成',
          cancelText: '返回修改',

          success: (confirmRes) => {
            if (!confirmRes.confirm) {
              return;
            }

            this.submitAction(id, 'resolve', { admin_note: note });
          }
        });
      }
    });
  },

  submitAction(id, action, payload) {
    if (this.data.acting) {
      return;
    }

    this.setData({ acting: true });

    wx.request({
      url: API_BASE + '/api/admin/delivery-issues/' + id + '/' + action,
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 6000,
      data: payload || {},

      success: (res) => {
        const body = res.data || {};

        this.setData({ acting: false });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: action === 'resolve' ? '已处理完成' : '已标记处理中',
            icon: 'success'
          });

          // 处理成功：关掉详情面板并刷新列表（状态已变）
          this.setData({ detailId: 0, detail: null });
          this.reload();
          return;
        }

        wx.showToast({
          title: body.message || '操作失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('配送异常处理请求失败：', error);

        this.setData({ acting: false });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  }
});
