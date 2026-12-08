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

// 我上报的配送异常：只读，显示处理状态。
// 注意：这里看不到管理员的处理备注（admin_note）——那是平台内部信息，
// 骑手只需要知道「待处理 / 处理中 / 已处理完成」。
const STATUS_TABS = [
  { value: 'all', label: '全部' },
  { value: 'open', label: '待处理' },
  { value: 'processing', label: '处理中' },
  { value: 'resolved', label: '已处理' }
];

Page({
  data: {
    tabs: STATUS_TABS,
    statusIndex: 0,
    list: [],
    loading: true,
    errorMessage: '',
    page: 1,
    total: 0,
    hasMore: false,
    loadingMore: false
  },

  onLoad() {
    this.loadIssues();
  },

  onReachBottom() {
    this.loadMore();
  },

  onPullDownRefresh() {
    this.loadIssues();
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

    this.loadIssues();
  },

  loadMore() {
    if (this.data.loadingMore || !this.data.hasMore) {
      return;
    }

    this.fetchIssues(this.data.page + 1, true);
  },

  loadIssues() {
    this.fetchIssues(1, false);
  },

  fetchIssues(page, append) {
    const status = (STATUS_TABS[this.data.statusIndex] || {}).value || 'all';
    let url = API_BASE + '/api/rider/issues?page=' + page + '&page_size=' + PAGE_SIZE;

    if (status !== 'all') {
      url += '&status=' + status;
    }

    this.setData(
      append
        ? { loadingMore: true }
        : { loading: true, errorMessage: '', list: [] }
    );

    wx.request({
      url,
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
              descriptionText: row.description || '',
              // 未处理/处理中时给出统一的行动提示，已处理只显示状态
              hintText: row.is_active ? '异常已上报，请按平台处理结果操作' : ''
            })
          );
          const list = append ? this.data.list.concat(incoming) : incoming;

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

        if (append) {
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
        console.error('加载配送异常记录失败：', error);

        if (append) {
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
  }
});
