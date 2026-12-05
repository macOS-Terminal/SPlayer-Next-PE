import type { Ref } from "vue";
import type { Artist, Track } from "@shared/types/player";
import {
  canNavigateToResource,
  navigateToResource,
  type ResourceNavigationTarget,
} from "@/utils/navigate";
import { setPlayerExpanded } from "@/services/playerTransition";

/** 播放栏和两种播放器布局共用资源身份与导航 */
export const usePlayerResources = (
  displayTrack: Readonly<Ref<Track | null | undefined>>,
  collapse = false,
) => {
  const artistTarget = (artist: Artist): ResourceNavigationTarget => ({
    type: "artist",
    source: displayTrack.value?.source,
    serverId: artist.serverId ?? displayTrack.value?.serverId,
    id: artist.id,
    name: artist.name,
  });
  const albumTarget = computed<ResourceNavigationTarget | null>(() => {
    const track = displayTrack.value;
    if (!track?.album?.name) return null;
    return {
      type: "album",
      source: track.source,
      serverId: track.album.serverId ?? track.serverId,
      id: track.album.id,
      name: track.album.name,
    };
  });
  const isLinkable = (target: ResourceNavigationTarget | null): boolean =>
    Boolean(target && canNavigateToResource(target));
  const isArtistLinkable = (artist: Artist): boolean => isLinkable(artistTarget(artist));
  const isAlbumLinkable = computed(() => isLinkable(albumTarget.value));

  const goToResource = async (resource: ResourceNavigationTarget | null): Promise<void> => {
    if (!isLinkable(resource) || !resource) return;
    if (navigateToResource(resource) && collapse) setPlayerExpanded(false);
  };

  return { artistTarget, albumTarget, isArtistLinkable, isAlbumLinkable, goToResource };
};
