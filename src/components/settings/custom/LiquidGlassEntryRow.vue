<script setup lang="ts">
import type { Ref } from "vue";
import { useSettingsStore } from "@/stores/settings";

const { t } = useI18n();
const settings = useSettingsStore();
const activeSubpage = inject<Ref<string | null> | null>("settings-subpage", null);
const isCompact = inject<Ref<boolean>>(
  "settings-compact",
  computed(() => false),
);

const percent = computed(() => Math.round((settings.appearance.liquidGlassOpacity ?? 0.5) * 100));

const openSubpage = (): void => {
  if (activeSubpage) activeSubpage.value = "liquidGlass";
};
</script>

<template>
  <button
    type="button"
    class="w-full appearance-none text-left flex items-center justify-between gap-4 rounded-xl bg-surface-panel border border-solid border-outline-variant/15 hover:bg-on-surface/5 active:bg-on-surface/8 cursor-pointer transition-colors duration-200"
    :class="isCompact ? 'px-3.5 py-3' : 'px-4 py-3.5'"
    @click="openSubpage"
  >
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-2 text-base text-on-surface">
        <span>Liquid Glass</span>
        <STag type="primary" size="tiny" class="tabular-nums">{{ percent }}%</STag>
      </div>
      <div class="text-sm text-on-surface-variant/70 mt-0.5">
        {{ t("settings.liquidGlassOpacity.description") }}
      </div>
    </div>
    <IconLucideChevronRight class="size-4.5 text-on-surface-variant/55 shrink-0" />
  </button>
</template>
