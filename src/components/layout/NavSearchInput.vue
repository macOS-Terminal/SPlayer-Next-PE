<script setup lang="ts">
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import { useCopyText } from "@/composables/useCopyText";
import IconLucideCopy from "~icons/lucide/copy";
import IconLucideClipboardPaste from "~icons/lucide/clipboard-paste";
import IconLucideSearch from "~icons/lucide/search";

const props = withDefaults(
  defineProps<{
    /** 输入值 */
    modelValue: string;
    /** 占位文案 */
    placeholder: string;
    /** 全圆角胶囊样式 */
    round?: boolean;
  }>(),
  { round: true },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  keydown: [event: KeyboardEvent];
  search: [value: string];
  focus: [];
  blur: [];
}>();

const { t } = useI18n();
const { copy } = useCopyText();

type SearchInputMenuKey = "copy" | "paste" | "pasteSearch";

/** 搜索输入包装容器，用于定位内部 input 元素 */
const wrapRef = ref<HTMLElement | null>(null);
/** 右键时的输入选区 */
const inputSelection = ref({ start: 0, end: 0 });
/** 触发右键菜单的输入框 */
const inputEl = ref<HTMLInputElement | null>(null);

/**
 * 聚焦搜索输入框并按需全选内容
 * @param select - 是否全选已有内容
 */
const focus = (select = false): void => {
  const el = wrapRef.value?.querySelector<HTMLInputElement>("input");
  if (!el) return;
  el.focus();
  if (select && el.value.length > 0) el.select();
};

/**
 * 使搜索输入框失焦
 */
const blur = (): void => {
  wrapRef.value?.querySelector<HTMLInputElement>("input")?.blur();
};

defineExpose({ focus, blur });

const selectedText = computed(() =>
  props.modelValue.slice(inputSelection.value.start, inputSelection.value.end),
);

const menuItems = computed<DropdownMenuItem[]>(() => [
  {
    key: "copy",
    label: t("nav.searchMenu.copy"),
    icon: markRaw(IconLucideCopy),
    disabled: selectedText.value.length === 0,
  },
  {
    key: "paste",
    label: t("nav.searchMenu.paste"),
    icon: markRaw(IconLucideClipboardPaste),
  },
  {
    key: "pasteSearch",
    label: t("nav.searchMenu.pasteSearch"),
    icon: markRaw(IconLucideSearch),
  },
]);

/**
 * 优先通过主进程读取剪贴板文本，规避无焦点权限限制
 * @returns 剪贴板中的纯文本
 */
const readClipboardText = async (): Promise<string> => {
  const nativeRead = window.api?.system?.readClipboardText;
  if (typeof nativeRead === "function") {
    try {
      return await nativeRead();
    } catch {
      // 回退到浏览器剪贴板接口
    }
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return "";
  }
};

/**
 * 把文本插入当前输入选区
 * @param text - 剪贴板文本
 * @param restoreFocus - 是否恢复输入焦点
 * @returns 插入后的完整输入值
 */
const applyPaste = (text: string, restoreFocus = true): string => {
  const { start, end } = inputSelection.value;
  const value = props.modelValue;
  const next = `${value.slice(0, start)}${text}${value.slice(end)}`;
  emit("update:modelValue", next);
  if (!restoreFocus) return next;
  nextTick(() => {
    const caret = start + text.length;
    inputEl.value?.focus();
    inputEl.value?.setSelectionRange(caret, caret);
  });
  return next;
};

const onContextMenu = (event: MouseEvent): void => {
  const target =
    event.target instanceof HTMLInputElement
      ? event.target
      : event.currentTarget instanceof HTMLElement
        ? event.currentTarget.querySelector("input")
        : null;
  if (!target) return;
  inputEl.value = target;
  inputSelection.value = {
    start: target.selectionStart ?? 0,
    end: target.selectionEnd ?? 0,
  };
};

const onMenuSelect = async (key: string): Promise<void> => {
  switch (key as SearchInputMenuKey) {
    case "copy":
      await copy(selectedText.value);
      break;
    case "paste": {
      const text = await readClipboardText();
      if (text) applyPaste(text);
      break;
    }
    case "pasteSearch": {
      const text = await readClipboardText();
      if (!text) return;
      emit("search", applyPaste(text, false));
      break;
    }
  }
};
</script>

<template>
  <div ref="wrapRef" class="w-full">
    <SContextMenu :items="menuItems" @select="onMenuSelect">
      <SInput
        :model-value="modelValue"
        :placeholder="placeholder"
        :round="round"
        size="large"
        clearable
        class="lg-search-pill"
        @update:model-value="emit('update:modelValue', $event)"
        @focus="emit('focus')"
        @blur="emit('blur')"
        @contextmenu="onContextMenu"
        @keydown="emit('keydown', $event)"
      >
        <template #prefix>
          <IconLucideSearch class="size-4 text-on-surface-variant/50 shrink-0" />
        </template>
      </SInput>
    </SContextMenu>
  </div>
</template>
