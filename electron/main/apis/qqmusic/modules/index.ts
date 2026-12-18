/**
 * QM 模块注册表
 */

import type { QMModule } from "../core/types";

import leaderboard from "./leaderboard";
import lyric from "./lyric";
import match from "./match";
import search from "./search";
import album from "./album";
import artist from "./artist";
import song_info from "./song_info";
import song_list from "./song_list";
import user_detail from "./user_detail";
import song_url from "./song_url";
import comment from "./comment";
import dynamic_cover from "./dynamic_cover";
import recommend_playlists from "./recommend_playlists";
import { login_qr_key, login_qr_check } from "./login_qr";
import { mv_detail, mv_url, mv_simi, mv_comment } from "./mv";

export const modules: Record<string, QMModule> = {
  leaderboard,
  lyric,
  match,
  search,
  album,
  artist,
  song_info,
  song_list,
  user_detail,
  song_url,
  comment,
  dynamic_cover,
  recommend_playlists,
  login_qr_key,
  login_qr_check,
  mv_detail,
  mv_url,
  mv_simi,
  mv_comment,
};
