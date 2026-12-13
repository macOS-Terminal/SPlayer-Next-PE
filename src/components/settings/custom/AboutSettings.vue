<script setup lang="ts">
import { getContributors, type Contributor } from "@/apis/github";
import { useCopyText } from "@/composables/useCopyText";
import { updateSection } from "@/settings/sections/update";
import { useUpdateStore } from "@/stores/update";
import { openExternal } from "@/utils/url";
import {
  APP_VERSION,
  REPO_URL,
  REPO_NAME,
  COPYRIGHT_HOLDER,
  HOMEPAGE_URL,
  IS_APPX,
  COMMIT_HASH,
  COMMIT_DATE,
} from "@/utils/config";
import IconLucideGithub from "~icons/lucide/github";
import IconLucideGlobe from "~icons/lucide/globe";
import IconLucideArrowUpRight from "~icons/lucide/arrow-up-right";
import IconLucideChevronDown from "~icons/lucide/chevron-down";

const props = defineProps<{ highlightKey?: string }>();

/**
 * 与通用设置区块保持相同的入场节奏，搜索定位时取消延迟
 * @param index - 标题或内容组在页面中的动画顺序
 * @returns 入场动画的延迟和填充方式
 */
const itemStyle = (index: number) => ({
  animationDelay: props.highlightKey ? "0s" : `${index * 0.03}s`,
  animationFillMode: "backwards" as const,
});

const { t } = useI18n();
const { copy } = useCopyText();
const update = useUpdateStore();

/** 提交时间 */
const commitTimeAgo = useTimeAgo(new Date(COMMIT_DATE));
/** 当前版本 */
const versions = window.electron.process.versions;
/** 操作系统信息 */
const osInfo = window.api.system.osInfo;

/** 检查更新中 */
const checking = computed(() => update.phase === "checking");

/** 打开日志目录 */
const handleOpenLogs = (): void => void window.api.system.openLogsDir();

interface EnvItem {
  label: string;
  value?: string;
  url?: string;
}

/** 环境信息列表 */
const envItems = computed<EnvItem[]>(() => [
  {
    label: t("settings.about.commit"),
    value: COMMIT_HASH,
    url: `${REPO_URL}/commit/${COMMIT_HASH}`,
  },
  {
    label: t("settings.about.date"),
    value: `${COMMIT_DATE} (${commitTimeAgo.value})`,
  },
  { label: "Electron", value: versions.electron },
  { label: "Chromium", value: versions.chrome },
  { label: "Node.js", value: versions.node },
  { label: "V8", value: versions.v8 },
  { label: "OS", value: `${osInfo.type} ${osInfo.arch} ${osInfo.release}` },
]);

/** 复制环境信息 */
const handleCopyEnvInfo = (): void => {
  const info = envItems.value.map((item) => `${item.label}: ${item.value}`).join("\n");
  copy(info);
};

interface Dependency {
  name: string;
  descriptionKey: string;
  url: string;
}

/** 依赖与致谢的开源项目 */
const dependencies: Dependency[] = [
  {
    name: "SPlayer-Dev/SPlayer-Next",
    descriptionKey: "settings.about.dependencies.upstream",
    url: "https://github.com/SPlayer-Dev/SPlayer-Next",
  },
  {
    name: "kid141252010/SPlayer-Next",
    descriptionKey: "settings.about.dependencies.dolbyAtmos",
    url: "https://github.com/kid141252010/SPlayer-Next",
  },
  {
    name: "applemusic-like-lyrics",
    descriptionKey: "settings.about.dependencies.lyrics",
    url: "https://github.com/Steve-xmh/applemusic-like-lyrics",
  },
  {
    name: "NeteaseCloudMusicApiEnhanced",
    descriptionKey: "settings.about.dependencies.neteaseApi",
    url: "https://github.com/neteasecloudmusicapienhanced/api-enhanced",
  },
  {
    name: "zhr166/SPlayer-Next & Lyricify",
    descriptionKey: "settings.about.dependencies.amBg",
    url: "https://github.com/zhr166/SPlayer-Next",
  },
];

/** 社区与资讯入口 */
const community = computed(() => [
  { name: t("settings.about.officialSite"), url: HOMEPAGE_URL, icon: IconLucideGlobe },
  { name: REPO_NAME, url: REPO_URL, icon: IconLucideGithub },
]);

const developers = ref<Contributor[]>([]);
const showAllDevelopers = ref(false);

/**
 * 判断贡献者是否为项目维护者账号 macOS-Terminal
 * @param login - GitHub 用户名
 * @returns 是否匹配维护者账号
 */
const isMaintainerLogin = (login: string): boolean => login.toLowerCase() === "macos-terminal";

/**
 * 格式化开发人员展示名称
 * @param dev - 贡献者信息
 * @returns 展示给用户的名称
 */
const formatDeveloperName = (dev: Contributor): string =>
  isMaintainerLogin(dev.login) ? "macOS终端" : dev.login;

/**
 * 格式化开发人员职责标签
 * @param dev - 贡献者信息
 * @returns Author / Maintainer / Contributor 标签
 */
const formatDeveloperRole = (dev: Contributor): string => {
  if (dev.login === COPYRIGHT_HOLDER) return "Author";
  if (isMaintainerLogin(dev.login)) return "Maintainer";
  return "Contributor";
};

/**
 * 将维护者 macOS-Terminal 固定排序到第二位，其余贡献者保持原有顺序
 * @param list - 原始贡献者列表
 * @returns 重排后的贡献者列表
 */
const arrangeDevelopers = (list: Contributor[]): Contributor[] => {
  const index = list.findIndex((item) => isMaintainerLogin(item.login));
  if (index === -1 || index === 1) return list;
  const next = [...list];
  const [maintainer] = next.splice(index, 1);
  next.splice(Math.min(1, next.length), 0, maintainer);
  return next;
};

/** 默认仅展示前 6 位，其余折叠 */
const visibleDevelopers = computed(() =>
  showAllDevelopers.value ? developers.value : developers.value.slice(0, 6),
);
const hasMoreDevelopers = computed(() => developers.value.length > 6);

onMounted(async () => {
  try {
    developers.value = arrangeDevelopers(await getContributors());
  } catch (error) {
    console.error("获取贡献者失败:", error);
  }
});
</script>

<template>
  <div class="flex flex-col gap-8">
    <!-- 关于软件 -->
    <section>
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(0)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.aboutApp") }}
      </h3>
      <SCard
        variant="settings"
        :bordered="false"
        radius="xl"
        class="animate-slide-in-item flex flex-wrap items-center gap-4"
        :style="itemStyle(1)"
      >
        <SLogo :size="34" />
        <div class="flex items-center gap-2 mr-auto">
          <span class="text-lg font-logo text-on-surface">{{ REPO_NAME }}</span>
          <STag type="primary" size="small" round>v{{ APP_VERSION }}</STag>
          <STag v-if="IS_APPX" type="primary" size="small" round>
            {{ t("settings.storeVersion") }}
          </STag>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <SButton
            variant="secondary"
            :loading="checking"
            :disabled="['checking', 'cancelling', 'installing'].includes(update.phase)"
            @click="update.checkManually()"
          >
            <template #icon><IconLucideRefreshCw /></template>
            {{
              IS_APPX
                ? t("update.goStore")
                : update.hasUpdate
                  ? t("settings.about.newVersion")
                  : checking
                    ? t("settings.about.checking")
                    : t("settings.about.checkUpdate")
            }}
          </SButton>
          <SButton variant="secondary" @click="handleOpenLogs">
            {{ t("settings.about.openLogs") }}
          </SButton>
        </div>
      </SCard>
    </section>
    <SettingsSection
      class="!mb-0"
      :section="updateSection"
      :highlight-key="highlightKey"
      :start-index="2"
    />
    <!-- 特别致谢 -->
    <section>
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(5)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.specialThanks") }}
      </h3>
      <div
        class="animate-slide-in-item grid grid-cols-1 sm:grid-cols-2 gap-2.5"
        :style="itemStyle(6)"
      >
        <SCard
          v-for="dep in dependencies"
          :key="dep.name"
          variant="settings"
          hoverable
          :bordered="false"
          class="group text-left"
          @click="openExternal(dep.url)"
        >
          <div class="flex items-center gap-1.5">
            <span class="text-sm font-medium text-on-surface truncate">{{ dep.name }}</span>
            <IconLucideArrowUpRight
              class="size-3.5 text-on-surface-variant/40 group-hover:text-primary transition-colors"
            />
          </div>
          <div class="text-xs text-on-surface-variant/70 mt-0.5 line-clamp-1">
            {{ t(dep.descriptionKey) }}
          </div>
        </SCard>
      </div>
    </section>

    <!-- 开发人员 -->
    <section v-if="developers.length > 0">
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(7)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.developers") }}
      </h3>
      <div
        class="animate-slide-in-item grid grid-cols-2 sm:grid-cols-3 gap-2.5"
        :style="itemStyle(8)"
      >
        <SCard
          v-for="dev in visibleDevelopers"
          :key="dev.login"
          variant="settings"
          hoverable
          :bordered="false"
          size="small"
          class="flex items-center gap-2.5"
          @click="openExternal(dev.htmlUrl)"
        >
          <SImg
            :src="dev.avatar"
            fallback="./images/avatar.jpg"
            class="size-9 rounded-full shrink-0"
          />
          <div class="min-w-0">
            <div class="text-sm font-medium text-on-surface truncate">
              {{ formatDeveloperName(dev) }}
            </div>
            <div class="text-xs text-on-surface-variant/60 truncate">
              {{ formatDeveloperRole(dev) }}
            </div>
          </div>
        </SCard>
      </div>
      <SButton
        v-if="hasMoreDevelopers"
        variant="text"
        size="small"
        class="animate-slide-in-item mt-3"
        :style="itemStyle(8)"
        @click="showAllDevelopers = !showAllDevelopers"
      >
        {{ showAllDevelopers ? t("settings.about.collapse") : t("settings.about.showMore") }}
        <template #icon>
          <IconLucideChevronDown
            class="transition-transform"
            :class="showAllDevelopers && 'rotate-180'"
          />
        </template>
      </SButton>
    </section>

    <!-- 社区与资讯 -->
    <section>
      <h3
        class="animate-slide-in-item flex items-center gap-2 text-lg font-semibold text-on-surface mb-3 px-1"
        :style="itemStyle(9)"
      >
        <span class="w-0.75 h-4 rounded-full bg-primary" />
        {{ t("settings.section.community") }}
      </h3>
      <div
        class="animate-slide-in-item grid grid-cols-1 sm:grid-cols-3 gap-2.5"
        :style="itemStyle(10)"
      >
        <SCard
          v-for="item in community"
          :key="item.name"
          variant="settings"
          hoverable
          :bordered="false"
          class="flex items-center gap-2.5"
          @click="openExternal(item.url)"
        >
          <component :is="item.icon" class="size-5 text-on-surface-variant shrink-0" />
          <span class="text-sm font-medium text-on-surface truncate">{{ item.name }}</span>
        </SCard>
      </div>
    </section>

    <!-- 环境信息 -->
    <section>
      <div
        class="animate-slide-in-item flex items-center justify-between mb-3 px-1"
        :style="itemStyle(11)"
      >
        <h3 class="flex items-center gap-2 text-lg font-semibold text-on-surface">
          <span class="w-0.75 h-4 rounded-full bg-primary" />
          {{ t("settings.section.envInfo") }}
        </h3>
        <SButton variant="ghost" circle size="small" @click="handleCopyEnvInfo">
          <template #icon><IconLucideCopy /></template>
        </SButton>
      </div>
      <SCard
        variant="settings"
        :bordered="false"
        radius="xl"
        class="animate-slide-in-item break-all select-text space-y-1.5"
        :style="itemStyle(12)"
      >
        <div
          v-for="item in envItems"
          :key="item.label"
          class="flex flex-col sm:flex-row sm:items-baseline gap-0.5 sm:gap-2"
        >
          <span class="text-on-surface/60 shrink-0">{{ item.label }}:</span>
          <a
            v-if="item.url"
            class="text-on-surface hover:text-primary cursor-pointer flex items-center gap-1 w-fit transition-colors"
            @click.prevent="openExternal(item.url!)"
          >
            {{ item.value }}
            <IconLucideArrowUpRight class="size-3 shrink-0" />
          </a>
          <span v-else class="text-on-surface break-words">{{ item.value }}</span>
        </div>
      </SCard>
    </section>
  </div>
</template>
