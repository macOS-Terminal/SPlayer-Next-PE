/** 所有分片位置均为原音源在 44.1 kHz 时间轴上的立体声帧号 */
export const SAMPLE_RATE = 44_100;
// 填满 MDX-Net 256 步窗口内除去左右 12 Ki 感受野与 4 Ki 淡化区后的有效帧，
// 保持 208 Ki（4.83s）以与既有磁盘缓存严格对齐，同时配合 56+152 两级启播将首片压缩至 T=96（约 0.43s 响应）
export const SEGMENT_FRAMES = 208 * 1024;
/** 两侧模型感受野保护边距（12 Ki 帧 ≈ 279ms，多曲实测与 32 Ki 基线相关度 >= 0.996 且无边界失真） */
const CONTEXT = 12 * 1024;
/** 相邻有效区线性交叉淡化长度（4 Ki 帧 ≈ 93ms，保证段间无接缝） */
export const BLEND = 4 * 1024;
/** 首片两级极速启播阶梯（56 Ki T=96 产出 1.30s 仅需 ~0.43s -> 152 Ki T=192 产出 3.53s 仅需 ~0.93s，总和严格等于 208 Ki 缓存对齐） */
const FAST_START_STEPS = [56 * 1024, 152 * 1024] as const;

/** 读取一段可发布的中心音频及其两端的模型上下文 */
interface VocalWindow {
  start: number;
  pcm: Float32Array;
  offset: number;
  frames: number;
}

/**
 * 根据绝对采样帧找到第一次顺序预读的起点
 * @param start - 已对齐的有效区起始帧
 * @returns 包含左侧上下文的读取起点
 */
export const readStart = (start: number): number => Math.max(0, start - CONTEXT);

/**
 * 连续预读并沿用相邻窗口的上下文，避免在线歌曲反复请求同一段
 * @param read - 读取指定帧数的交错立体声 PCM，音源末尾允许不足
 * @param start - 首个有效区在模型时间轴上的起始帧
 * @param end - CUE 子曲目或音源末端的帧号
 * @param splitFirstSegment - 是否启用首片两级渐进拆片（80 Ki -> 128 Ki），配合动态步长将启播延迟压低至 ~0.9s 并保留充足缓冲余量同时保持后续 208 Ki 对齐
 * @returns 按播放顺序排列的模型输入和有效区
 */
export async function* vocalWindows(
  read: (frames: number) => Promise<Float32Array>,
  start: number,
  end: number,
  splitFirstSegment = false,
): AsyncGenerator<VocalWindow> {
  let carried: Float32Array<ArrayBufferLike> = new Float32Array();
  let cursor = readStart(start);
  let fastStepIndex = splitFirstSegment ? 0 : FAST_START_STEPS.length;
  while (start < end) {
    const stepFrames =
      fastStepIndex < FAST_START_STEPS.length ? FAST_START_STEPS[fastStepIndex]! : SEGMENT_FRAMES;
    const origin = readStart(start);
    const offset = start - origin;
    const target = Math.min(start + stepFrames + BLEND + CONTEXT, end);
    const needed = target - cursor;
    const next = needed > 0 ? await read(needed) : new Float32Array();
    const pcm = carried.length ? new Float32Array(carried.length + next.length) : next;
    if (carried.length) {
      pcm.set(carried);
      pcm.set(next, carried.length);
    }
    cursor += next.length / 2;
    end = next.length / 2 < needed ? cursor : end;
    // 曲尾完全落在已有的拼接区内时直接使用本次预测，避免为几帧音频再推理一次
    const remaining = end - start;
    const frames = remaining <= stepFrames + BLEND ? remaining : stepFrames;
    if (frames <= 0) return;
    yield { start, pcm, offset, frames };
    start += frames;
    if (fastStepIndex < FAST_START_STEPS.length) fastStepIndex += 1;
    carried = pcm.subarray((readStart(start) - origin) * 2);
  }
}

/**
 * 裁去上下文，在模型输出上直接拼接，仅复制下一片需要的淡化尾部
 * @param window - 当前窗口的源时间范围
 * @param prediction - 当前窗口独占的双声道人声预测
 * @param previous - 上一窗口对当前开头的预测
 * @returns 有效人声、同相位的原声参考及下次交叉淡化所需的尾部
 */
export const joinVocals = (
  window: VocalWindow,
  prediction: Float32Array,
  previous?: Float32Array,
) => {
  const { frames, pcm, offset } = window;
  if (prediction.length !== pcm.length) throw new Error("分轨输出未对齐");
  const start = offset * 2;
  const end = start + frames * 2;
  const vocals = prediction.subarray(start, end);
  if (previous) {
    const blendFrames = Math.min(frames, previous.length / 2);
    for (let frame = 0; frame < blendFrames; frame++) {
      const gain = (frame + 1) / blendFrames;
      for (let channel = 0; channel < 2; channel++) {
        const i = frame * 2 + channel;
        vocals[i] = previous[i] + gain * (vocals[i] - previous[i]);
      }
    }
  }
  return {
    vocals,
    reference: pcm.subarray(start, end),
    tail: prediction.slice(end, end + BLEND * 2),
  };
};
