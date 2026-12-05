<script setup lang="ts">
import IconMusic from "~icons/lucide/music";
import IconFolder from "~icons/lucide/folder";
import IconServer from "~icons/lucide/server";
import IconSparkles from "~icons/lucide/sparkles";
import IconArrowRight from "~icons/lucide/arrow-right";

const { t } = useI18n();
const emit = defineEmits<{ (e: "next"): void }>();

const FEATURES = [
  { icon: IconFolder, key: "local" },
  { icon: IconMusic, key: "quality" },
  { icon: IconServer, key: "streaming" },
  { icon: IconSparkles, key: "lyrics" },
];
</script>

<template>
  <div class="flex flex-col items-center text-center w-full max-w-2xl mx-auto my-auto">
    <div class="relative mb-5 flex items-center justify-center">
      <div
        class="absolute inset-0 rounded-full bg-primary/20 blur-2xl scale-125"
        aria-hidden="true"
      />
      <SLogo :size="88" class="relative drop-shadow-md" />
    </div>
    <span
      class="inline-flex items-center px-3 py-0.5 mb-2.5 rounded-full text-[11px] font-semibold tracking-wide bg-primary/14 text-primary border border-solid border-primary/20"
    >
      Professional Edition
    </span>
    <h1 class="text-2xl sm:text-3xl font-bold mb-2 text-balance">
      {{ t("onboarding.welcome.title") }}
    </h1>
    <p class="text-sm sm:text-base text-on-surface-variant/75 mb-7 max-w-lg leading-relaxed">
      {{ t("onboarding.welcome.subtitle") }}
    </p>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full mb-8">
      <div
        v-for="feature in FEATURES"
        :key="feature.key"
        class="flex items-center gap-3 px-4 py-3.5 bg-on-surface/4 border border-solid border-primary/12 rounded-2xl text-left transition-colors hover:bg-on-surface/6"
      >
        <div
          class="size-9 rounded-xl bg-primary/12 text-primary flex items-center justify-center shrink-0"
        >
          <component :is="feature.icon" class="size-5" />
        </div>
        <div class="flex-1 min-w-0">
          <div class="text-sm font-semibold">
            {{ t(`onboarding.welcome.features.${feature.key}.title`) }}
          </div>
          <div class="text-xs text-on-surface-variant/65 truncate mt-0.5">
            {{ t(`onboarding.welcome.features.${feature.key}.desc`) }}
          </div>
        </div>
      </div>
    </div>
    <SButton type="primary" round size="large" @click="emit('next')">
      {{ t("onboarding.welcome.start") }}
      <template #icon><IconArrowRight /></template>
    </SButton>
  </div>
</template>
