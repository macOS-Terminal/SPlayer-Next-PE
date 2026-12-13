interface QQMusicVipIdentity {
  vip?: number;
  HugeVip?: number;
  huge_vip?: number;
  ExpVip?: number;
  exp_vip?: number;
  GroupVipFlag?: number;
  group_vip_flag?: number;
  CPLoverFlag?: number;
  cp_lover_flag?: number;
  level?: number;
}

interface QQMusicVipBaseInfo {
  vip_flag?: number;
  super_vip_flag?: number;
  luxury_flag?: number;
  s_flag?: number;
  vip_type?: number;
  vip_level?: number;
  svip_level?: number;
}

export interface QQMusicVipData {
  svip?: number;
  identity?: QQMusicVipIdentity;
  userinfo?: {
    music_level?: number;
  };
  base?: QQMusicVipBaseInfo;
}

/**
 * 判断 QM 会员响应是否确实包含有效的业务载荷，避免空 `{}` 响应被误判为已登录
 * @param data - 会员查询响应
 * @returns 是否包含有效会员/用户信息字段
 */
export const hasQQMusicVipPayload = (data: QQMusicVipData | null | undefined): boolean =>
  Boolean(data && (data.base || data.identity || data.userinfo || data.svip !== undefined));

/**
 * 将 QM 会员响应归一为播放权限状态
 * @param data - SRFVipQuery_V2 或 vip_login_base 响应
 * @returns 是否具有会员播放权限及会员等级
 */
export const normalizeQQMusicVip = (
  data: QQMusicVipData | null,
): { isVip: boolean; vipLevel: number } => {
  const identity = data?.identity;
  const base = data?.base;
  const flags = [
    data?.svip,
    base?.vip_flag,
    base?.super_vip_flag,
    base?.luxury_flag,
    base?.s_flag,
    identity?.vip,
    identity?.HugeVip,
    identity?.huge_vip,
    identity?.ExpVip,
    identity?.exp_vip,
    identity?.GroupVipFlag,
    identity?.group_vip_flag,
    identity?.CPLoverFlag,
    identity?.cp_lover_flag,
  ];
  return {
    isVip: flags.some((value) => Number(value) > 0),
    vipLevel: Number(
      base?.svip_level ||
        base?.vip_level ||
        identity?.level ||
        data?.userinfo?.music_level ||
        0,
    ),
  };
};
