const { API_BASE, getAuthHeader, handleAuthFailure, PAGE_SIZE } = require('../../../utils/util.js');

// 用户管理：列表 + 启用/禁用（必须写原因）+ 授予/回收普通管理员。
// 注意：这里不提供「授予系统所有者」的入口——超管账号只能在服务器上用
// init-accounts.js 初始化，页面上永远做不到。
Page({
  data: {
    list: [],
    page: 1,
    hasMore: true,
    loading: true,
    loadingMore: false,
    errorMessage: '',
    actingId: 0
  },

  onShow() {
    this.reload();
  },

  onReachBottom() {
    this.loadMore();
  },

  onPullDownRefresh() {
    this.reload();
    wx.stopPullDownRefresh();
  },

  reload() {
    this.setData({
      list: [],
      page: 1,
      hasMore: true,
      loading: true,
      errorMessage: ''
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

  fetchPage(page) {
    wx.request({
      url: API_BASE + '/api/super-admin/users?page=' + page + '&page_size=' + PAGE_SIZE,
      method: 'GET',
      header: getAuthHeader(),
      timeout: 6000,

      success: (res) => {
        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            loading: false,
            loadingMore: false
          });
          return;
        }

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};
          const incoming = (data.list || []).map((user) => {
            // WXML 里不能调用 indexOf 之类的方法，所以展示用的字段在这里算好
            const roles = Array.isArray(user.roles) ? user.roles : [];
            const isAdminRole = roles.indexOf('admin') >= 0;

            return Object.assign({}, user, {
              display_name: user.username || user.nickname || '用户' + user.id,
              roles_text: roles.length > 0 ? roles.join('、') : '无',
              roles_param: roles.join(','),
              is_admin_role: isAdminRole,
              status_text: user.status === 'active' ? '正常' : '已禁用'
            });
          });
          const merged = page === 1 ? incoming : this.data.list.concat(incoming);

          this.setData({
            list: merged,
            page: data.page || page,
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
        console.error('加载用户列表失败：', error);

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

  // 启用 / 禁用：原因必填，交给后端再校验一次
  toggleStatus(e) {
    const dataset = e.currentTarget.dataset || {};
    const id = Number(dataset.id || 0);
    const currentStatus = dataset.status;
    const nextStatus = currentStatus === 'active' ? 'disabled' : 'active';

    if (!id || this.data.actingId) {
      return;
    }

    const title = nextStatus === 'disabled' ? '禁用账号' : '启用账号';

    wx.showModal({
      title,
      editable: true,
      placeholderText: '请填写操作原因（必填，会写入审计日志）',
      confirmText: nextStatus === 'disabled' ? '禁用' : '启用',
      success: (res) => {
        if (!res.confirm) {
          return;
        }

        const reason = (res.content || '').trim();

        if (reason === '') {
          wx.showToast({
            title: '必须填写操作原因',
            icon: 'none'
          });
          return;
        }

        this.submitStatus(id, nextStatus, reason);
      }
    });
  },

  submitStatus(id, status, reason) {
    this.setData({
      actingId: id
    });

    wx.request({
      url: API_BASE + '/api/super-admin/users/' + id + '/status',
      method: 'PATCH',
      header: getAuthHeader(),
      timeout: 6000,
      data: {
        status,
        reason
      },

      success: (res) => {
        const body = res.data || {};

        this.setData({
          actingId: 0
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        wx.showToast({
          title: body.code === 0 ? body.message || '操作成功' : body.message || '操作失败',
          icon: 'none'
        });

        if (body.code === 0) {
          this.reload();
        }
      },

      fail: (error) => {
        console.error('修改账号状态失败：', error);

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

  // 授予 / 回收普通管理员
  toggleAdmin(e) {
    const dataset = e.currentTarget.dataset || {};
    const id = Number(dataset.id || 0);
    const rolesParam = dataset.roles || '';

    if (!id || this.data.actingId) {
      return;
    }

    const isAdmin = String(rolesParam).split(',').indexOf('admin') >= 0;
    const title = isAdmin ? '回收管理员' : '授予管理员';

    wx.showModal({
      title,
      editable: true,
      placeholderText: '请填写操作原因（会写入审计日志）',
      confirmText: isAdmin ? '回收' : '授予',
      success: (res) => {
        if (!res.confirm) {
          return;
        }

        this.submitAdmin(id, isAdmin, (res.content || '').trim());
      }
    });
  },

  submitAdmin(id, isAdmin, reason) {
    this.setData({
      actingId: id
    });

    wx.request({
      url: API_BASE + '/api/super-admin/users/' + id + '/roles/admin',
      method: isAdmin ? 'DELETE' : 'POST',
      header: getAuthHeader(),
      timeout: 6000,
      data: {
        reason
      },

      success: (res) => {
        const body = res.data || {};

        this.setData({
          actingId: 0
        });

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        wx.showToast({
          title: body.code === 0 ? body.message || '操作成功' : body.message || '操作失败',
          icon: 'none'
        });

        if (body.code === 0) {
          this.reload();
        }
      },

      fail: (error) => {
        console.error('修改管理员角色失败：', error);

        this.setData({
          actingId: 0
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  }
});
