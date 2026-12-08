const {
  formatOrderStatus,
  formatPriceYuan,
  API_BASE,
  getAuthHeader,
  handleAuthFailure
} = require('../../../utils/util.js');

// 骑手身份完全由 token 决定，前端不再保存任何骑手 id

// 配送异常类型：与后端 services/delivery-issues.js 的枚举一一对应。
// 「其他异常」必须填写说明，其余类型说明可留空。
const ISSUE_OPTIONS = [
  { type: 'merchant_not_ready', label: '商家未出餐或无法取餐' },
  { type: 'customer_unreachable', label: '联系不上顾客' },
  { type: 'address_problem', label: '地址不清或找不到位置' },
  { type: 'food_damaged', label: '包装或食品异常' },
  { type: 'other', label: '其他异常（需填写说明）' }
];

Page({
  data: {
    available: [],
    mine: [],
    loading: true,
    errorMessage: '',
    // 正在操作的订单 id，用于只禁用该订单的按钮
    actingId: 0,
    // 当前配送单数 / 上限，全部来自后端，前端不自己算也不算
    activeOrders: 0,
    maxActiveOrders: 0,
    remainingOrders: 0,
    limitReached: false,
    // 骑手资格：approved 才能抢新单；suspended 只能把手上的单送完
    riderStatus: '',
    riderStatusText: '',
    canAccept: true,
    canFinishExisting: true
  },

  onLoad() {
    this.loadTasks();
  },

  onShow() {
    // 每次回到页面都重新加载
    if (this.hasShown) {
      this.loadTasks();
    }

    this.hasShown = true;
  },

  loadTasks() {
    this.setData({
      loading: true,
      errorMessage: ''
    });

    wx.request({
      url: API_BASE + '/api/rider/tasks',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            loading: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};

          const decorate = (list) =>
            (list || []).map((item) =>
              Object.assign({}, item, {
                statusText: formatOrderStatus(item.status),
                // 本单冻结的骑手配送费（账务快照，不是钱包余额、也不代表已结算）
                riderFeeYuan: formatPriceYuan(item.rider_fee_cents || 0)
              })
            );

          const riderInfo = data.rider || {};
          const activeOrders = Number(riderInfo.active_orders || 0);
          const maxActiveOrders = Number(riderInfo.max_active_orders || 0);
          // 有没有接单资格只认后端：suspended 时后端会把公共池直接返回空数组
          const canAccept = riderInfo.can_accept !== false;

          this.setData({
            available: decorate(data.available),
            mine: decorate(data.mine),
            activeOrders,
            maxActiveOrders,
            remainingOrders: Math.max(0, maxActiveOrders - activeOrders),
            riderStatus: riderInfo.status || '',
            riderStatusText: riderInfo.status_text || '',
            canAccept,
            canFinishExisting: riderInfo.can_finish_existing !== false,
            // 只有后端给出有效上限且确实已满时才算达上限，避免上限为 0 时误禁用
            limitReached: canAccept && maxActiveOrders > 0 && activeOrders >= maxActiveOrders,
            loading: false
          });
          return;
        }

        // 403：还没有接单资格（未申请 / 审核中 / 已驳回），只显示后端给出的原因
        const errorData = (body && body.data) || {};

        this.setData({
          available: [],
          mine: [],
          activeOrders: 0,
          maxActiveOrders: 0,
          limitReached: false,
          canAccept: false,
          canFinishExisting: false,
          riderStatus: errorData.rider_status || '',
          riderStatusText: '',
          errorMessage: body.message || '加载失败，状态码：' + res.statusCode,
          loading: false
        });
      },

      fail: (error) => {
        console.error('骑手任务请求失败：', error);

        this.setData({
          available: [],
          mine: [],
          errorMessage: '无法连接后端，请检查 node index.js 是否正在运行',
          loading: false
        });
      }
    });
  },

  // 配送记录（历史已完成订单，只读）
  goToHistory() {
    wx.navigateTo({
      url: '/pages/rider/history/history'
    });
  },

  // 我上报的配送异常及处理状态
  goToIssues() {
    wx.navigateTo({
      url: '/pages/rider/issues/issues'
    });
  },

  // 上报配送异常：先选类型，再填说明（「其他异常」必须填）
  // 注意：上报不会改订单状态，原来的取餐/送达按钮仍然按订单状态保留
  reportIssue(e) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id || this.data.actingId) {
      return;
    }

    wx.showActionSheet({
      itemList: ISSUE_OPTIONS.map((option) => option.label),

      success: (sheetRes) => {
        const option = ISSUE_OPTIONS[sheetRes.tapIndex];

        if (!option) {
          return;
        }

        wx.showModal({
          title: option.label,
          editable: true,
          placeholderText:
            option.type === 'other' ? '请说明具体情况（必填）' : '补充说明（可留空）',
          confirmText: '提交',
          cancelText: '取消',

          success: (modalRes) => {
            if (!modalRes.confirm) {
              return;
            }

            const description = (modalRes.content || '').trim();

            if (option.type === 'other' && description === '') {
              wx.showToast({
                title: '选择「其他异常」时必须填写说明',
                icon: 'none'
              });
              return;
            }

            this.submitIssue(id, option.type, description);
          }
        });
      }
    });
  },

  submitIssue(orderId, issueType, description) {
    if (this.data.actingId) {
      return;
    }

    this.setData({
      actingId: orderId
    });

    wx.request({
      url: API_BASE + '/api/rider/orders/' + orderId + '/issues',
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,
      // 只提交类型与说明：骑手 id、状态、处理备注都由后端决定
      data: { issue_type: issueType, description },

      success: (res) => {
        const body = res.data || {};

        this.setData({
          actingId: 0
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const issue = data.issue || {};

          wx.showToast({
            title: data.reused
              ? '该订单已有未处理异常，请按平台处理结果操作'
              : '已上报，' + (issue.status_text || '待处理'),
            icon: 'none'
          });

          // 重新拉取：卡片上会显示「异常已上报，请按平台处理结果操作」
          this.loadTasks();
          return;
        }

        wx.showToast({
          title: body.message || '上报失败，状态码：' + res.statusCode,
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('上报配送异常请求失败：', error);

        this.setData({
          actingId: 0
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  accept(e) {
    // 没有接单资格时连请求都不发（后端同样会拒）
    if (!this.data.canAccept) {
      wx.showToast({
        title: this.data.riderStatusText
          ? '当前状态：' + this.data.riderStatusText + '，不能接新订单'
          : '当前不能接新订单',
        icon: 'none'
      });
      return;
    }

    // 前端先拦一次只是体验优化，真正的上限判定在后端事务里
    if (this.data.limitReached) {
      wx.showToast({
        title: '当前配送任务已达 ' + this.data.maxActiveOrders + ' 单上限',
        icon: 'none'
      });
      return;
    }

    this.doAction(e, 'accept', '接单成功');
  },

  pickup(e) {
    this.doAction(e, 'pickup', '已取餐');
  },

  deliver(e) {
    this.doAction(e, 'deliver', '已送达');
  },

  doAction(e, actionPath, successTitle) {
    const id = Number((e.currentTarget.dataset && e.currentTarget.dataset.id) || 0);

    if (!id) {
      return;
    }

    // 已有操作在进行时忽略，防止重复提交
    if (this.data.actingId) {
      return;
    }

    this.setData({
      actingId: id
    });

    wx.request({
      url: API_BASE + '/api/rider/orders/' + id + '/' + actionPath,
      method: 'POST',
      header: Object.assign({ 'content-type': 'application/json' }, getAuthHeader()),
      timeout: 5000,

      data: {},

      success: (res) => {
        const body = res.data || {};

        this.setData({
          actingId: 0
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          wx.showToast({
            title: successTitle,
            icon: 'success'
          });
        } else {
          // 后端失败必须显示后端 message，不能假装成功
          wx.showToast({
            title: body.message || '操作失败，状态码：' + res.statusCode,
            icon: 'none'
          });
        }

        // 成功或失败都重新加载，保证页面与后端状态一致
        this.loadTasks();
      },

      fail: (error) => {
        console.error('骑手操作请求失败：', error);

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });

        this.setData({
          actingId: 0
        });
      }
    });
  }
});
