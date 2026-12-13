/**
 * QM 用户基础资料模块
 *
 * 优先使用已验证可用的 userInfo.BaseUserInfoServer / get_user_baseinfo_v2 与
 * userInfo.VipQueryServer / SRFVipQuery_V2，必要时回退旧接口
 */

import { clearQQMusicCookies, getQQMusicCookies, getQQMusicUin, qmRequest } from "../core/request";
import { hasQQMusicVipPayload, normalizeQQMusicVip, type QQMusicVipData } from "../core/vip";
import { coreLog } from "@main/utils/logger";
import type { QMModule } from "../core/types";

interface ProfileCreator {
  nick?: string;
  headpic?: string;
}

/**
 * 获取用户信息（优先新版 BaseUserInfoServer，失败后回退 GetLoginUserInfo）
 * @param uin - 当前登录用户的数字 UIN
 * @returns 昵称与头像信息
 */
const fetchCgiProfile = async (uin: string): Promise<ProfileCreator | null> => {
  try {
    const baseData = await qmRequest<{
      map_userinfo?: Record<
        string,
        {
          nick?: string;
          nickname?: string;
          headurl?: string;
          logo?: string;
        }
      >;
    }>("userInfo.BaseUserInfoServer", "get_user_baseinfo_v2", { vec_uin: [uin] });
    const entry =
      baseData?.map_userinfo?.[uin] ?? Object.values(baseData?.map_userinfo ?? {})[0];
    if (entry && (entry.nick || entry.nickname || entry.headurl || entry.logo)) {
      return {
        nick: entry.nick || entry.nickname,
        headpic: entry.headurl || entry.logo,
      };
    }
  } catch (err) {
    coreLog.warn("[qm-user-detail] get_user_baseinfo_v2 接口请求失败:", err);
  }

  try {
    const data = await qmRequest<{
      info?: {
        nick?: string;
        nickname?: string;
        name?: string;
        logo?: string;
      };
    }>("music.UserInfo.userInfoServer", "GetLoginUserInfo", {});
    const info = data?.info;
    if (info && (info.nick || info.nickname || info.name || info.logo)) {
      return {
        nick: info.nick || info.nickname || info.name,
        headpic: info.logo,
      };
    }
  } catch (err) {
    coreLog.warn("[qm-user-detail] GetLoginUserInfo 接口请求失败:", err);
  }
  return null;
};

/**
 * 获取当前账号的会员播放权限（优先 SRFVipQuery_V2，避免 vip_login_base 空对象误判）
 * @param uin - 当前登录用户的数字 UIN
 * @returns 会员状态载荷
 */
const fetchVipStatus = async (uin: string): Promise<QQMusicVipData | null> => {
  try {
    const v2 = await qmRequest<{
      infoMap?: Record<string, QQMusicVipData>;
    }>("userInfo.VipQueryServer", "SRFVipQuery_V2", { uin_list: [uin] });
    const entry = v2?.infoMap?.[uin] ?? Object.values(v2?.infoMap ?? {})[0];
    if (hasQQMusicVipPayload(entry)) return entry ?? null;
  } catch (err) {
    coreLog.warn("[qm-user-detail] SRFVipQuery_V2 接口请求失败:", err);
  }

  try {
    const legacy = await qmRequest<QQMusicVipData>("VipLogin.VipLoginInter", "vip_login_base", {});
    return hasQQMusicVipPayload(legacy) ? legacy : null;
  } catch (err) {
    coreLog.warn("[qm-user-detail] vip_login_base 接口请求失败:", err);
    return null;
  }
};

const userDetail: QMModule = async (_params) => {
  const uin = getQQMusicUin();
  const cookies = getQQMusicCookies();

  const hasKey = !!(
    cookies.qm_keyst ||
    cookies.qqmusic_key ||
    cookies.musickey ||
    cookies.pskey ||
    cookies.p_skey ||
    cookies.skey
  );

  if (!uin || uin === "0" || !hasKey) {
    return {
      code: 301,
      loggedIn: false,
      message: "未登录 QM 账号",
    };
  }

  const [creator, vipData] = await Promise.all([fetchCgiProfile(uin), fetchVipStatus(uin)]);

  // 若接口双双彻底失败（说明凭据已过期且自动续期失败）
  if (!creator && !vipData) {
    coreLog.warn("[qm-user-detail] 凭据已失效，清除 QM 会话");
    clearQQMusicCookies();
    return {
      code: 301,
      loggedIn: false,
      message: "QM 登录已过期，请重新登录",
    };
  }

  const avatarUrl = creator?.headpic?.replace(/^http:\/\//, "https://");
  const nickname = creator?.nick || `QM ${uin}`;
  const vip = normalizeQQMusicVip(vipData);

  return {
    code: 200,
    loggedIn: true,
    profile: {
      userId: uin,
      nickname,
      avatarUrl: avatarUrl || "",
      isVip: vip.isVip,
      vipLevel: vip.vipLevel,
    },
  };
};

export default userDetail;
