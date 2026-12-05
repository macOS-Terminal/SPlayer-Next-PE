import type { Track } from "@shared/types/player";
import type { ContentScope } from "@/types/collection";
import { useUserStore } from "@/stores/user";

/**
 * 添加到歌单选择器
 * 支持全平台曲目（NCM / QM / KG / 云盘 / 灰色 / 未购数字专辑 / 本地）加入本地歌单；
 * 已登录网易云且所选曲目来自网易云时，可同时在“本地歌单 / 在线歌单”间切换
 */
export const usePlaylistPicker = () => {
  const user = useUserStore();

  /** 弹窗开关 */
  const open = ref(false);
  /** 待添加曲目 */
  const tracks = shallowRef<Track[]>([]);
  /** 本地 / 在线 */
  const mode = ref<ContentScope>("local");
  /** 是否允许切换到在线歌单 */
  const allowOnline = computed(
    () =>
      user.isLoggedIn &&
      tracks.value.length > 0 &&
      tracks.value.every((t) => t.source === "netease"),
  );

  /**
   * 打开添加到歌单弹窗
   * @param items - 待添加曲目
   */
  const openPicker = (items: Track[]): void => {
    if (items.length === 0) return;
    tracks.value = items;
    // 始终默认允许加入多平台本地歌单；已登录网易云时亦可选择添加到在线歌单
    mode.value = "local";
    open.value = true;
  };

  return { open, tracks, mode, allowOnline, openPicker };
};
