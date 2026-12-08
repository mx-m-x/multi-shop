const {
  getAuthToken,
  getAuthUser,
  clearAuth,
  saveAuth,
  API_BASE,
  getAuthHeader,
  handleAuthFailure,
  getWechatCode
} = require('../../utils/util.js');

// 顾客是纯本地入口；商家、骑手都必须走「登录 → 资格 → 分流」，
// 所以不再放在这张静态映射表里。
const ROLE_HOME = {
  customer: '/pages/index/index'
};

// 判断权限 / 角色：数据来自 /api/auth/me（后端查 RBAC 表得到），
// 前端只用来决定显示哪个入口，不做任何「放行」判断。
const hasPermission = (user, code) => {
  return Boolean(user && Array.isArray(user.permissions) && user.permissions.indexOf(code) >= 0)
}

const hasRole = (user, roleCode) => {
  return Boolean(user && Array.isArray(user.roles) && user.roles.indexOf(roleCode) >= 0)
}

// 把 RBAC 角色码翻译成中文，供账号区展示（没有角色就返回空字符串）
const ROLE_LABELS = {
  admin: '普通管理员',
  super_admin: '系统所有者'
}

const describeRoles = (user) => {
  if (!user || !Array.isArray(user.roles) || user.roles.length === 0) {
    return ''
  }

  return user.roles.map((code) => ROLE_LABELS[code] || code).join('、')
}

Page({
  data: {
    user: null,
    hasToken: false,
    loggingOut: false,
    checkingMerchant: false,
    checkingRider: false,
    // 是否已绑定微信：只用来决定显示「已绑定」还是「绑定当前微信」按钮，
    // 后端只下发布尔值，不下发 openid
    wechatBound: false,
    bindingWechat: false,
    // 管理入口完全由后端返回的 roles / permissions 决定：
    //   canReviewMerchant = 有 merchant:review 权限（普通管理员即可）
    //   canManageRider    = 有 rider:manage 权限（普通管理员即可）
    //   isSuperAdmin      = 角色里有 super_admin（系统所有者）
    // 这里只控制「显不显示按钮」，接口能不能调由后端 requirePermission 决定。
    canReviewMerchant: false,
    canManageRider: false,
    canManageShopFees: false,
    //   canManageIssues   = 有 order:issue:manage 权限（配送异常处理）
    canManageIssues: false,
    // 商家自助入驻开关（来自后端 /api/app/config，前端不写死）
    shopApplyEnabled: false,
    // 是否已是审核通过的商家（后端 /api/auth/me 下发）：
    // 开关关闭时，已通过的商家仍然必须能进自己的商家中心（第 27 轮修复项 1）
    isApprovedMerchant: false,
    isSuperAdmin: false,
    // 展示用的管理角色文本（来自 RBAC，不是 users.role）
    roleText: ''
  },

  onLoad() {
    this.loadAppConfig();
    this.refreshAuth();
  },

  onShow() {
    // 从登录页 / 商家申请页返回时刷新登录态
    this.refreshAuth();
  },

  // 后端配置：商家入驻开关等界面开关都从接口读，避免前后端各写一份
  loadAppConfig() {
    wx.request({
      url: API_BASE + '/api/app/config',
      method: 'GET',
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (res.statusCode === 200 && body.code === 0) {
          const data = body.data || {};

          this.setData({
            shopApplyEnabled: Boolean(data.shop_self_apply_enabled)
          });
        }
      },

      fail: () => {
        // 拿不到配置就按「未开放」处理，宁可不显示入口也不要误导用户去申请
        this.setData({
          shopApplyEnabled: false
        });
      }
    });
  },

  refreshAuth() {
    const token = getAuthToken();

    if (!token) {
      this.setData({
        hasToken: false,
        user: null,
        wechatBound: false,
        canReviewMerchant: false,
        canManageRider: false,
        canManageShopFees: false,
        canManageIssues: false,
        isApprovedMerchant: false,
        isSuperAdmin: false,
        roleText: ''
      });
      return;
    }

    // 先用本地缓存渲染，避免闪烁
    const cachedUser = getAuthUser();

    this.setData({
      hasToken: true,
      user: cachedUser,
      wechatBound: Boolean(cachedUser && cachedUser.wechat_bound),
      canReviewMerchant: hasPermission(cachedUser, 'merchant:review'),
      canManageRider: hasPermission(cachedUser, 'rider:manage'),
      canManageShopFees: hasPermission(cachedUser, 'order:fee:manage'),
      canManageIssues: hasPermission(cachedUser, 'order:issue:manage'),
      isApprovedMerchant: Boolean(cachedUser && cachedUser.is_approved_merchant),
      isSuperAdmin: hasRole(cachedUser, 'super_admin'),
      roleText: describeRoles(cachedUser)
    });

    // 再静默拉一次最新用户信息：is_admin 这类字段不能只信本地缓存
    wx.request({
      url: API_BASE + '/api/auth/me',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        if (res.statusCode === 200 && body.code === 0) {
          saveAuth(token, body.data);
          this.setData({
            user: body.data,
            wechatBound: Boolean(body.data && body.data.wechat_bound),
            canReviewMerchant: hasPermission(body.data, 'merchant:review'),
            canManageRider: hasPermission(body.data, 'rider:manage'),
            canManageShopFees: hasPermission(body.data, 'order:fee:manage'),
            canManageIssues: hasPermission(body.data, 'order:issue:manage'),
            isApprovedMerchant: Boolean(body.data && body.data.is_approved_merchant),
            isSuperAdmin: hasRole(body.data, 'super_admin'),
            roleText: describeRoles(body.data)
          });
          return;
        }

        if (handleAuthFailure(res.statusCode)) {
          this.setData({
            hasToken: false,
            user: null,
            wechatBound: false,
            canReviewMerchant: false,
            canManageRider: false,
            canManageShopFees: false,
            canManageIssues: false,
            isApprovedMerchant: false,
            isSuperAdmin: false,
            roleText: ''
          });
        }
      },

      // 网络失败时保留本地缓存，不打扰用户
      fail: (error) => {
        console.error('刷新用户信息失败：', error);
      }
    });
  },

  // 绑定当前微信到登录中的账号。
  // 只提交 code；绑定到哪个账号由后端按 token 判断，前端传 user_id 也不认。
  bindWechat() {
    if (this.data.bindingWechat) {
      return;
    }

    if (!getAuthToken()) {
      wx.showToast({
        title: '请先登录账号',
        icon: 'none'
      });
      return;
    }

    this.setData({
      bindingWechat: true
    });

    getWechatCode().then((codeResult) => {
      if (codeResult.error) {
        wx.showToast({
          title: codeResult.error,
          icon: 'none'
        });

        this.setData({
          bindingWechat: false
        });
        return;
      }

      wx.request({
        url: API_BASE + '/api/auth/wechat/bind',
        method: 'POST',
        header: getAuthHeader(),
        timeout: 10000,

        data: {
          code: codeResult.code
        },

        success: (res) => {
          const body = res.data || {};

          if (res.statusCode === 200 && body.code === 0) {
            wx.showToast({
              title: '绑定成功',
              icon: 'success'
            });

            this.setData({
              bindingWechat: false
            });

            // 重新拉一次 /api/auth/me，以后端为准刷新绑定状态
            this.refreshAuth();
            return;
          }

          this.setData({
            bindingWechat: false
          });

          if (handleAuthFailure(res.statusCode)) {
            this.refreshAuth();
            return;
          }

          // 409（已绑其他账号 / 已绑其他微信）、400、502 等统一显示后端中文提示
          wx.showToast({
            title: body.message || '绑定失败，状态码：' + res.statusCode,
            icon: 'none'
          });
        },

        fail: (error) => {
          console.error('绑定微信请求失败：', error);

          wx.showToast({
            title: '无法连接后端，请检查 node index.js 是否正在运行',
            icon: 'none'
          });

          this.setData({
            bindingWechat: false
          });
        }
      });
    });
  },

  goToLogin() {
    wx.navigateTo({
      url: '/pages/auth/login/login'
    });
  },

  logout() {
    if (this.data.loggingOut) {
      return;
    }

    const token = getAuthToken();

    if (!token) {
      clearAuth();
      this.refreshAuth();
      return;
    }

    this.setData({
      loggingOut: true
    });

    wx.request({
      url: API_BASE + '/api/auth/logout',
      method: 'POST',
      header: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + token
      },
      timeout: 5000,

      success: (res) => {
        const body = res.data || {};

        // 退出是用户明确意图，无论后端返回什么，本地登录态一律清掉
        clearAuth();

        this.setData({
          loggingOut: false
        });
        this.refreshAuth();

        wx.showToast({
          title:
            res.statusCode === 200 && body.code === 0
              ? '已退出登录'
              : body.message || '已清除本地登录状态',
          icon: 'none'
        });
      },

      fail: (error) => {
        console.error('退出登录请求失败：', error);

        clearAuth();

        this.setData({
          loggingOut: false
        });
        this.refreshAuth();

        wx.showToast({
          title: '已清除本地登录状态',
          icon: 'none'
        });
      }
    });
  },

  chooseRole(e) {
    const role = e.currentTarget.dataset.role;

    if (role === 'merchant') {
      // 已经是审核通过的商家：无论自助入驻开关开没开，都直接进商家中心
      if (this.data.isApprovedMerchant) {
        wx.setStorageSync('role', 'merchant');
        wx.navigateTo({
          url: '/pages/merchant/home/home'
        });
        return;
      }

      // 入口在开关关闭时不显示；这里再兜一层，防止旧页面缓存点进来
      if (!this.data.shopApplyEnabled) {
        wx.showToast({
          title: '暂未开放商家入驻',
          icon: 'none'
        });
        return;
      }

      this.enterMerchant();
      return;
    }

    if (role === 'rider') {
      this.enterRider();
      return;
    }

    const url = ROLE_HOME[role];

    // 没有配置的入口直接忽略，避免跳到不存在的页面
    if (!url) {
      return;
    }

    wx.setStorageSync('role', role);

    wx.navigateTo({
      url,

      fail: (error) => {
        console.error('角色跳转失败：', error);

        wx.showToast({
          title: '页面跳转失败',
          icon: 'none'
        });
      }
    });
  },

  // 商家入口：未登录 → 去登录；已登录 → 查商家资格决定去哪里
  enterMerchant() {
    if (this.data.checkingMerchant) {
      return;
    }

    if (!getAuthToken()) {
      wx.showModal({
        title: '需要先登录',
        content: '商家功能需要登录账号，登录后再进入商家中心',
        confirmText: '去登录',
        success: (res) => {
          if (res.confirm) {
            this.goToLogin();
          }
        }
      });
      return;
    }

    this.setData({
      checkingMerchant: true
    });

    wx.request({
      url: API_BASE + '/api/merchant-applications/me',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        this.setData({
          checkingMerchant: false
        });

        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode !== 200 || body.code !== 0) {
          wx.showToast({
            title: body.message || '获取商家状态失败，状态码：' + res.statusCode,
            icon: 'none'
          });
          return;
        }

        wx.setStorageSync('role', 'merchant');

        const application = body.data;

        // 没申请过 → 去提交申请
        if (!application) {
          wx.navigateTo({
            url: '/pages/merchant/apply/apply'
          });
          return;
        }

        if (application.status === 'approved') {
          wx.navigateTo({
            url: '/pages/merchant/home/home'
          });
          return;
        }

        if (application.status === 'pending') {
          wx.showModal({
            title: '审核中',
            content: '你的商家申请（' + application.name + '）正在审核，通过后即可使用商家功能',
            showCancel: false,
            confirmText: '知道了'
          });
          return;
        }

        if (application.status === 'rejected') {
          wx.showModal({
            title: '申请未通过',
            content: application.reject_reason
              ? '驳回原因：' + application.reject_reason
              : '申请未通过审核，可以修改后重新提交',
            confirmText: '重新申请',
            success: (result) => {
              if (result.confirm) {
                wx.navigateTo({
                  url: '/pages/merchant/apply/apply'
                });
              }
            }
          });
          return;
        }

        // 兜底：状态不认识时去申请页看详情
        wx.navigateTo({
          url: '/pages/merchant/apply/apply'
        });
      },

      fail: (error) => {
        console.error('查询商家状态失败：', error);

        this.setData({
          checkingMerchant: false
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  // 骑手入口：按后端返回的骑手资格分流，未登录先登录。
  //   未申请      → 申请成为骑手
  //   pending     → 提示审核中，不能重复申请
  //   rejected    → 显示驳回理由，允许重新申请
  //   approved    → 进入骑手工作页
  //   suspended   → 提示已暂停接单，但仍可进入处理已有配送
  // 这里只决定「跳哪个页面」，能不能接单永远是后端说了算。
  enterRider() {
    if (this.data.checkingRider) {
      return;
    }

    if (!getAuthToken()) {
      wx.showModal({
        title: '需要先登录',
        content: '骑手功能需要登录账号，登录后再申请成为骑手',
        confirmText: '去登录',
        success: (res) => {
          if (res.confirm) {
            this.goToLogin();
          }
        }
      });
      return;
    }

    this.setData({
      checkingRider: true
    });

    wx.request({
      url: API_BASE + '/api/rider/me',
      method: 'GET',
      header: getAuthHeader(),
      timeout: 5000,

      success: (res) => {
        this.setData({
          checkingRider: false
        });

        const body = res.data || {};

        if (handleAuthFailure(res.statusCode)) {
          return;
        }

        if (res.statusCode !== 200 || body.code !== 0) {
          wx.showToast({
            title: body.message || '获取骑手状态失败，状态码：' + res.statusCode,
            icon: 'none'
          });
          return;
        }

        const data = body.data || {};
        const status = data.status || '';

        // 还没申请过
        if (!data.applied) {
          wx.showModal({
            title: '申请成为骑手',
            content: '需要先提交申请，管理员审核通过后才能接取配送订单',
            confirmText: '去申请',
            success: (confirmRes) => {
              if (confirmRes.confirm) {
                wx.navigateTo({
                  url: '/pages/rider/apply/apply'
                });
              }
            }
          });
          return;
        }

        if (status === 'pending') {
          wx.showModal({
            title: '申请审核中',
            content: '你的骑手申请正在审核，通过后即可接单',
            showCancel: false,
            confirmText: '知道了'
          });
          return;
        }

        if (status === 'rejected') {
          wx.showModal({
            title: '申请未通过',
            content: data.reject_reason
              ? '驳回原因：' + data.reject_reason
              : '申请未通过审核，可以修改信息后重新提交',
            confirmText: '重新申请',
            success: (result) => {
              if (result.confirm) {
                wx.navigateTo({
                  url: '/pages/rider/apply/apply'
                });
              }
            }
          });
          return;
        }

        if (status === 'suspended') {
          wx.showModal({
            title: '接单资格已暂停',
            content: '暂停期间不能接新订单，但手上已有的配送仍需要完成',
            // confirmText 最多 4 个汉字（wx.showModal 硬限制），超长时弹窗不出现
            confirmText: '处理配送',
            cancelText: '知道了',
            success: (result) => {
              if (result.confirm) {
                wx.setStorageSync('role', 'rider');
                wx.navigateTo({
                  url: '/pages/rider/home/home'
                });
              }
            }
          });
          return;
        }

        if (status === 'approved') {
          wx.setStorageSync('role', 'rider');
          wx.navigateTo({
            url: '/pages/rider/home/home'
          });
          return;
        }

        // 兜底：状态不认识时去申请页看详情
        wx.navigateTo({
          url: '/pages/rider/apply/apply'
        });
      },

      fail: (error) => {
        console.error('查询骑手状态失败：', error);

        this.setData({
          checkingRider: false
        });

        wx.showToast({
          title: '无法连接后端，请检查 node index.js 是否正在运行',
          icon: 'none'
        });
      }
    });
  },

  goToShopFees() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/shop-fee/shop-fee'
    });
  },

  goToRiderManage() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/rider-manage/rider-manage'
    });
  },

  // 店铺管理（仅系统所有者）
  goToShopManage() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/shop-manage/shop-manage'
    });
  },

  // 个人资料（所有角色都可以改自己的手机号）
  goToProfile() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/profile/profile'
    });
  },

  goToDeliveryIssues() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/delivery-issues/delivery-issues'
    });
  },

  goToSystem() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/system/system'
    });
  },

  goToAdminReview() {
    if (!getAuthToken()) {
      this.goToLogin();
      return;
    }

    wx.navigateTo({
      url: '/pages/admin/merchant-review/merchant-review'
    });
  }
});
