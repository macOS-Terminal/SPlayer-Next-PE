<script setup lang="ts">
withDefaults(defineProps<{ size?: number }>(), { size: 30 });
const uid = useId();
const discMaskId = `splayer-pe-disc-${uid}`;
const badgeMaskId = `splayer-pe-badge-${uid}`;
</script>

<template>
  <svg
    :style="{ height: `${size}px`, width: `${size}px` }"
    viewBox="0 0 1024 1024"
    xmlns="http://www.w3.org/2000/svg"
  >
    <defs>
      <!-- 唱片盘镂空：中心圆孔 + PE 徽标外扩间隙 -->
      <mask :id="discMaskId">
        <rect width="1024" height="1024" fill="white" />
        <circle cx="502" cy="542" r="74" fill="black" />
        <rect
          x="590"
          y="674"
          width="346"
          height="214"
          rx="58"
          fill="black"
          stroke="black"
          stroke-width="26"
        />
      </mask>
      <!-- PE 徽标文字反向镂空，使整体遵循主题主色 -->
      <mask :id="badgeMaskId">
        <rect x="590" y="674" width="346" height="214" rx="58" fill="white" />
        <path
          fill="black"
          d="M648 724h58c34 0 56 18 56 47 0 29-22 47-56 47h-25v34h-33V724zm33 67h22c16 0 26-8 26-20 0-13-10-20-26-20h-22v40z"
        />
        <path fill="black" d="M784 724h92v28h-59v22h52v27h-52v23h61v28h-94V724z" />
      </mask>
    </defs>
    <g :mask="`url(#${discMaskId})`">
      <circle cx="502" cy="542" r="406" class="fill-primary/30 transition-colors duration-300" />
      <path
        class="fill-primary transition-colors duration-300"
        d="M786 44l-166 37a66 66 0 0 0-52 65v282a186 186 0 1 0 112 114V250h98a28 28 0 0 0 28-28V70a28 28 0 0 0-20-26z"
      />
    </g>
    <rect
      x="590"
      y="674"
      width="346"
      height="214"
      rx="58"
      :mask="`url(#${badgeMaskId})`"
      class="fill-primary transition-colors duration-300"
    />
  </svg>
</template>
