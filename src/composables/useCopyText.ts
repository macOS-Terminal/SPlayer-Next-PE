import { toast } from "@/composables/useToast";

/**
 * 借助临时文本域兜底执行复制，仅在非 Electron 环境且 Clipboard API 不可用时使用
 * @param text - 要复制的纯文本
 * @returns 是否成功触发复制命令
 */
const copyWithExecCommand = (text: string): boolean => {
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
};

/**
 * 优先走主进程原生剪贴板通道写入纯文本，规避渲染进程焦点检查与 Wayland/niri 切工作区失效
 * @param text - 要复制的纯文本
 * @returns 是否写入成功
 */
export const writeTextToClipboard = async (text: string): Promise<boolean> => {
  const nativeWrite = window.api?.system?.writeClipboardText;
  if (typeof nativeWrite === "function") {
    try {
      if (await nativeWrite(text)) return true;
    } catch {
      // 主进程通道异常时回退到浏览器接口
    }
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 渲染页失焦时 Clipboard API 会抛出 NotAllowedError，继续尝试兜底
    }
  }
  return copyWithExecCommand(text);
};

/**
 * 复制文本到剪贴板，自动 toast 反馈
 * @returns 包含 copy 方法的对象
 */
export const useCopyText = () => {
  const { t } = useI18n();

  /**
   * 复制文本并弹出提示
   * @param text - 要复制的内容
   */
  const copy = async (text: string | null | undefined): Promise<void> => {
    if (!text) {
      toast.error(t("common.copyFailed"));
      return;
    }
    const ok = await writeTextToClipboard(text);
    if (ok) toast.success(t("common.copied"));
    else toast.error(t("common.copyFailed"));
  };

  return { copy };
};
