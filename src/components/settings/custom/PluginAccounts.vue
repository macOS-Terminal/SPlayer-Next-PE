<script setup lang="ts">
import type { QrLoginAdapter } from "@/apis/login/platform";
import { toast } from "@/composables/useToast";
import { usePluginAccountStore, type PluginAccountEntry } from "@/stores/pluginAccount";
import { REPO_NAME } from "@/utils/config";

defineOptions({ inheritAttrs: false });

const { t } = useI18n();
const pluginAccount = usePluginAccountStore();

/** 正在扫码登录的插件账号 */
const qrAccount = shallowRef<PluginAccountEntry | null>(null);
/** 等待确认退出的插件账号 */
const logoutAccount = shallowRef<PluginAccountEntry | null>(null);

const qrOpen = computed({
  get: () => qrAccount.value !== null,
  set: (open: boolean) => {
    if (!open) qrAccount.value = null;
  },
});

const logoutOpen = computed({
  get: () => logoutAccount.value !== null,
  set: (open: boolean) => {
    if (!open) logoutAccount.value = null;
  },
});

const qrAdapter = computed<QrLoginAdapter | null>(() => {
  const account = qrAccount.value;
  if (!account) return null;
  return {
    create: () => window.api.plugins.accountQr(account.pluginId),
    check: (key) => window.api.plugins.accountQrCheck(account.pluginId, key),
  };
});

/** 二维码登录成功后同步账号资料 */
const handleQrSuccess = async (): Promise<void> => {
  const account = qrAccount.value;
  if (!account) return;
  const profile = await pluginAccount.refreshProfile(account.pluginId).catch(() => null);
  if (!profile) {
    toast.error(t("settings.platformLogin.toast.loginFailed", { name: account.name }));
    return;
  }
  qrAccount.value = null;
  toast.success(
    t("settings.platformLogin.toast.loginSuccess", { name: account.name, user: profile.nickname }),
  );
};

/** 退出当前确认的插件账号 */
const handleLogout = async (): Promise<void> => {
  const account = logoutAccount.value;
  if (!account) return;
  logoutAccount.value = null;
  try {
    await pluginAccount.logout(account.pluginId);
    toast.success(t("settings.platformLogin.toast.logoutDone", { name: account.name }));
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
};
</script>

<template>
  <div v-if="pluginAccount.accounts.length > 0" class="flex flex-col gap-3">
    <div
      v-for="account in pluginAccount.accounts"
      :key="account.pluginId"
      class="flex items-center justify-between gap-4 rounded-xl bg-surface-panel border border-solid border-outline-variant/15 px-4 py-3.5"
    >
      <div class="flex items-center gap-3 min-w-0 flex-1">
        <span
          v-if="pluginAccount.profiles[account.pluginId]?.avatarUrl"
          class="size-10 rounded-full overflow-hidden bg-on-surface/10 flex items-center justify-center shrink-0 border border-solid border-outline-variant/20"
        >
          <img
            :src="pluginAccount.profiles[account.pluginId].avatarUrl"
            alt="avatar"
            class="size-full object-cover"
            referrerpolicy="no-referrer"
          />
        </span>
        <div
          v-else
          class="size-10 rounded-xl bg-on-surface/6 flex items-center justify-center text-on-surface-variant shrink-0"
        >
          <IconLucideMusic class="size-5" />
        </div>
        <div class="min-w-0">
          <div class="flex items-center gap-2 text-base">
            <STag size="small">{{ account.name }}</STag>
            <span class="truncate">
              {{
                pluginAccount.profiles[account.pluginId]?.nickname ??
                t("settings.platformLogin.title", { name: account.name })
              }}
            </span>
            <STag v-if="pluginAccount.profiles[account.pluginId]?.isVip" size="small" round>
              VIP
            </STag>
          </div>
          <div class="text-sm text-on-surface-variant/70 mt-0.5 truncate">
            {{
              pluginAccount.profiles[account.pluginId]
                ? `${account.userIdLabel}: ${pluginAccount.profiles[account.pluginId].userId}`
                : t("settings.platformLogin.desc")
            }}
          </div>
        </div>
      </div>
      <div class="shrink-0 flex items-center gap-2">
        <SButton
          v-if="pluginAccount.profiles[account.pluginId]"
          variant="secondary"
          size="small"
          type="error"
          @click="logoutAccount = account"
        >
          <template #icon><IconLucideUnplug class="size-4" /></template>
          {{ t("settings.platformLogin.logout") }}
        </SButton>
        <SButton
          v-else
          variant="secondary"
          size="small"
          type="primary"
          @click="qrAccount = account"
        >
          <template #icon><IconLucideQrCode class="size-4" /></template>
          {{ t("settings.platformLogin.loginQr") }}
        </SButton>
      </div>
    </div>

    <SDialog
      v-model:open="logoutOpen"
      :title="t('settings.platformLogin.logoutTitle', { name: logoutAccount?.name ?? '' })"
      width="400px"
    >
      <p class="text-sm text-on-surface-variant">
        {{
          t("settings.platformLogin.logoutConfirm", {
            name: logoutAccount?.name ?? "",
            user: logoutAccount
              ? (pluginAccount.profiles[logoutAccount.pluginId]?.nickname ?? "")
              : "",
          })
        }}
      </p>
      <template #footer="{ close }">
        <SButton variant="tertiary" @click="close">{{ t("common.cancel") }}</SButton>
        <SButton variant="secondary" type="error" @click="handleLogout">
          {{ t("common.confirm") }}
        </SButton>
      </template>
    </SDialog>

    <SDialog v-if="qrAdapter" v-model:open="qrOpen" :closable="false" width="380px">
      <div class="flex flex-col items-center gap-4 py-3">
        <div class="flex flex-col items-center gap-2">
          <SLogo :size="48" />
          <div class="text-xl font-semibold text-on-surface">{{ REPO_NAME }}</div>
          <div class="text-xs text-on-surface-variant font-medium">
            {{ t("settings.platformLogin.title", { name: qrAccount?.name ?? "" }) }}
          </div>
        </div>
        <QrLoginPanel
          :key="qrAccount?.pluginId"
          class="mt-2"
          :active="qrOpen"
          :adapter="qrAdapter"
          @success="handleQrSuccess"
        />
      </div>
      <template #footer="{ close }">
        <SButton variant="tertiary" class="mx-auto" @click="close">
          <template #icon><IconLucideX /></template>
          {{ t("common.cancel") }}
        </SButton>
      </template>
    </SDialog>
  </div>
</template>
