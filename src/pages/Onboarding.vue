<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { CURRENT_AGREEMENT_VERSION } from "@shared/constants/agreement";
import WindowControls from "@/components/layout/WindowControls.vue";
import StepWelcome from "@/components/onboarding/StepWelcome.vue";
import StepPreferences from "@/components/onboarding/StepPreferences.vue";
import StepAgreement from "@/components/onboarding/StepAgreement.vue";
import StepLibrary from "@/components/onboarding/StepLibrary.vue";
import StepStreaming from "@/components/onboarding/StepStreaming.vue";
import StepHotkeys from "@/components/onboarding/StepHotkeys.vue";

const { t } = useI18n();
const router = useRouter();
const settings = useSettingsStore();

const STEPS = [
  { key: "welcome", component: StepWelcome },
  { key: "agreement", component: StepAgreement },
  { key: "preferences", component: StepPreferences },
  { key: "library", component: StepLibrary },
  { key: "streaming", component: StepStreaming },
  { key: "hotkeys", component: StepHotkeys },
] as const;

const currentIndex = ref(0);
const direction = ref<"forward" | "backward">("forward");

const currentStep = computed(() => STEPS[currentIndex.value]);
const isFirst = computed(() => currentIndex.value === 0);
const isLast = computed(() => currentIndex.value === STEPS.length - 1);

const goNext = async (): Promise<void> => {
  if (isLast.value) {
    await complete();
    return;
  }
  direction.value = "forward";
  currentIndex.value += 1;
};

const goBack = (): void => {
  if (isFirst.value) return;
  direction.value = "backward";
  currentIndex.value -= 1;
};

const completing = ref(false);

/** 保存协议版本和引导状态后进入主页 */
const complete = async (): Promise<void> => {
  if (completing.value) return;
  completing.value = true;
  try {
    if (!(await settings.setSystem("system.agreedAgreementVersion", CURRENT_AGREEMENT_VERSION)))
      return;
    if (!(await settings.setSystem("system.onboardingCompleted", true))) return;
    await router.replace("/");
  } finally {
    completing.value = false;
  }
};
</script>

<template>
  <div class="relative flex flex-col h-screen w-screen bg-app text-on-surface overflow-hidden">
    <!-- 柔和环境背景光晕 -->
    <div
      class="pointer-events-none absolute -top-36 left-1/2 -translate-x-1/2 w-[780px] h-[360px] rounded-full bg-primary/14 blur-3xl opacity-70"
      aria-hidden="true"
    />

    <div
      class="app-drag-region relative z-10 h-15 shrink-0 flex items-center justify-between px-4 sm:px-6"
    >
      <div class="flex items-center gap-2.5 app-no-drag">
        <SLogo :size="24" />
        <span class="text-sm font-semibold tracking-tight text-on-surface/85">
          SPlayer-Next: Professional Edition
        </span>
      </div>
      <WindowControls direct-quit />
    </div>

    <div class="relative z-10 flex-1 min-h-0 flex flex-col items-center px-5 sm:px-8 py-4 sm:py-6">
      <div
        class="w-full max-w-2xl flex-1 min-h-0 flex flex-col rounded-3xl bg-surface-panel/75 border border-solid border-on-surface/8 px-6 sm:px-8 py-6 shadow-xl backdrop-blur-xl lg-glass-surface"
      >
        <header class="flex items-center gap-4 mb-6 shrink-0">
          <div class="flex-1 flex items-center gap-1.5">
            <span
              v-for="(step, index) in STEPS"
              :key="step.key"
              class="h-1.5 rounded-full transition-all duration-300"
              :class="
                index === currentIndex
                  ? 'flex-2 bg-primary shadow-[0_0_10px_rgb(var(--s-primary)/0.4)]'
                  : index < currentIndex
                    ? 'flex-1 bg-primary/60'
                    : 'flex-1 bg-on-surface/12'
              "
            />
          </div>
          <span
            class="text-xs font-medium text-on-surface-variant/70 px-2.5 py-0.5 rounded-full bg-on-surface/6 tabular-nums shrink-0"
          >
            {{ currentIndex + 1 }} / {{ STEPS.length }}
          </span>
        </header>

        <div class="relative flex-1 min-h-0 flex flex-col overflow-y-auto pr-1">
          <Transition :name="direction === 'forward' ? 'slide-fwd' : 'slide-back'" mode="out-in">
            <component
              :is="currentStep.component"
              :key="currentStep.key"
              :loading="completing"
              @next="goNext"
              @back="goBack"
            />
          </Transition>
        </div>
      </div>

      <p class="mt-4 text-xs text-on-surface-variant/50 shrink-0">{{ t("onboarding.footer") }}</p>
    </div>
  </div>
</template>

<style scoped>
.slide-fwd-enter-active,
.slide-fwd-leave-active,
.slide-back-enter-active,
.slide-back-leave-active {
  transition:
    opacity 0.24s ease,
    transform 0.24s ease;
}
.slide-fwd-enter-from {
  opacity: 0;
  transform: translateX(24px);
}
.slide-fwd-leave-to {
  opacity: 0;
  transform: translateX(-24px);
}
.slide-back-enter-from {
  opacity: 0;
  transform: translateX(-24px);
}
.slide-back-leave-to {
  opacity: 0;
  transform: translateX(24px);
}
</style>
