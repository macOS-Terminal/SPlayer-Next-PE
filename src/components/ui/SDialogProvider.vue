<script setup lang="ts">
import { useDialog, type DialogItem, type DialogType } from "@/composables/useDialog";
import { useSettingsStore } from "@/stores/settings";
import { LiquidGlassUI, type AlertAction } from "@/vendor/liquid-glass-ui";

const { t } = useI18n();
const { dialogs, settle } = useDialog();
const settings = useSettingsStore();

const isLiquidGlass = computed(() => settings.appearance.uiStyle === "liquidGlass");

type GlassAlertHandle = ReturnType<typeof LiquidGlassUI.GlassAlert>;
const activeGlassAlerts = new Map<number, GlassAlertHandle>();

/** DialogType 到 SButton type 的映射：default 走默认按钮色，其他透传 */
const resolveButtonType = (
  type?: DialogType,
): "default" | "info" | "success" | "warning" | "error" => {
  if (!type || type === "default") return "default";
  return type;
};

/**
 * 判断该对话框是否适合使用原生 Liquid Glass Alert 呈现
 * @param item - 对话框队列条目
 * @returns 无自定义 VNode body 且当前为液态玻璃预设时返回 true
 */
const shouldUseGlassAlert = (item: DialogItem): boolean =>
  isLiquidGlass.value && !item.options.body;

const nativeDialogs = computed(() => dialogs.filter((item) => !shouldUseGlassAlert(item)));

/** 同步纯文本 Alert / Confirm 队列到 Liquid Glass GlassAlert Portal */
const syncGlassAlerts = (): void => {
  const glassItems = dialogs.filter((item) => shouldUseGlassAlert(item));
  const keepIds = new Set(glassItems.map((item) => item.id));

  for (const [id, handle] of activeGlassAlerts.entries()) {
    const target = glassItems.find((item) => item.id === id);
    if (!keepIds.has(id) || (target && !target.open.value)) {
      handle.close();
      setTimeout(() => handle.destroy?.(), 260);
      activeGlassAlerts.delete(id);
    }
  }

  for (const item of glassItems) {
    if (!item.open.value || activeGlassAlerts.has(item.id)) continue;
    const message = [item.options.description, item.options.content].filter(Boolean).join("\n");
    const primaryRole: AlertAction["role"] =
      item.options.type === "error" ? "destructive" : "primary";
    const actions: AlertAction[] =
      item.kind === "confirm"
        ? [
            {
              label: item.options.cancelText ?? t("common.cancel"),
              role: "cancel",
              onPress: () => settle(item.id, false),
            },
            {
              label: item.options.confirmText ?? t("common.confirm"),
              role: primaryRole,
              onPress: () => settle(item.id, true),
            },
          ]
        : [
            {
              label: item.options.confirmText ?? t("common.confirm"),
              role: primaryRole,
              onPress: () => settle(item.id, true),
            },
          ];

    const handle = LiquidGlassUI.GlassAlert({
      title: item.options.title ?? t("common.confirm"),
      message: message || undefined,
      dismissOnBackdrop: item.options.closable ?? true,
      actions,
    });
    // 阻断指针按下事件向上冒泡，避免底层 Reka 模态弹窗（如设置页）误判外部点击而被提前关闭
    const stopPortalPointer = (e: Event): void => {
      e.stopPropagation();
    };
    handle.el.addEventListener("pointerdown", stopPortalPointer);
    handle.el.addEventListener("mousedown", stopPortalPointer);
    // 监听遮罩点击与 Esc 关闭，确保 dialog.confirm Promise 始终安全结算为 false
    const onDismiss = (): void => {
      settle(item.id, false);
    };
    const backdropEl = handle.el.querySelector(".lg-alert-backdrop");
    if (item.options.closable !== false && backdropEl) {
      backdropEl.addEventListener("click", onDismiss, { once: true });
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && handle.el.classList.contains("open")) {
        settle(item.id, false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const origDestroy = handle.destroy?.bind(handle);
    handle.destroy = () => {
      handle.el.removeEventListener("pointerdown", stopPortalPointer);
      handle.el.removeEventListener("mousedown", stopPortalPointer);
      window.removeEventListener("keydown", onKeyDown);
      origDestroy?.();
    };
    activeGlassAlerts.set(item.id, handle);
    handle.open();
  }
};

watch(
  [() => dialogs.map((d) => `${d.id}:${d.open.value}`).join("|"), isLiquidGlass],
  syncGlassAlerts,
  { immediate: true, flush: "post" },
);

onBeforeUnmount(() => {
  for (const handle of activeGlassAlerts.values()) {
    handle.close();
    handle.destroy?.();
  }
  activeGlassAlerts.clear();
});

/** v-model:open 变 false 时视为点击关闭按钮 / 遮罩 / Esc，统一 resolve false */
const handleOpenUpdate = (id: number, value: boolean): void => {
  if (!value) settle(id, false);
};
</script>

<template>
  <SDialog
    v-for="item in nativeDialogs"
    :key="item.id"
    :open="item.open.value"
    :title="item.options.title"
    :description="item.options.description"
    :closable="item.options.closable ?? true"
    width="420px"
    @update:open="(value: boolean) => handleOpenUpdate(item.id, value)"
  >
    <component :is="item.options.body" v-if="item.options.body" />
    <p
      v-else-if="item.options.content"
      class="text-sm text-on-surface-variant m-0 whitespace-pre-line"
    >
      {{ item.options.content }}
    </p>

    <template #footer>
      <SButton v-if="item.kind === 'confirm'" variant="secondary" @click="settle(item.id, false)">
        {{ item.options.cancelText ?? t("common.cancel") }}
      </SButton>
      <SButton :type="resolveButtonType(item.options.type)" @click="settle(item.id, true)">
        {{ item.options.confirmText ?? t("common.confirm") }}
      </SButton>
    </template>
  </SDialog>
</template>
