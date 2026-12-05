<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useSpatialStore } from "@/stores/spatial";
import { useMediaStore } from "@/stores/media";
import { useAlbumCoversStore } from "@/stores/albumCovers";

const SpatialScene = defineAsyncComponent(
  () => import("@/components/player/SpatialScene/SpatialScene.vue"),
);
const spatial = useSpatialStore();

const settings = useSettingsStore();
const media = useMediaStore();
const albumCovers = useAlbumCoversStore();

watch(
  () => media.track,
  (track) => {
    if (!track) return;
    const patched = albumCovers.withAppliedOverride(track);
    if (patched !== track) {
      media.track = patched;
    }
    void albumCovers.ensureLoaded(patched);
  },
  { immediate: true },
);

watchEffect(() => {
  document.documentElement.toggleAttribute("data-reduced-motion", settings.reducedMotion);
  const v = settings.appearance.fontFamily;
  const root = document.documentElement.style;
  if (v) root.setProperty("--user-font", `${v}, var(--app-font)`);
  else root.removeProperty("--user-font");
});
</script>

<template>
  <LiquidGlassProvider>
    <AppBackground />
    <RouterView />
    <SDialogProvider />
    <SpatialScene v-if="spatial.open" />
  </LiquidGlassProvider>
</template>
