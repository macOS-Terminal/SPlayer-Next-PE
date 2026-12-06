import bezier from "bezier-easing";
import type { LyricWord } from "#interfaces";
import { clamp01, clampPositive } from "#utils/clamp.ts";
import { createMatrix4, matrix4ToCSS, scaleMatrix4 } from "#utils/matrix.ts";

//#region 工具函数和类型
const ANIMATION_FRAME_QUANTITY = 16;

const norNum = (min: number, max: number) => (x: number) =>
	clamp01((x - min) / (max - min));
const EMP_EASING_MID = 0.5;
const beginNum = norNum(0, EMP_EASING_MID);
const endNum = norNum(EMP_EASING_MID, 1);

const bezIn = bezier(0.2, 0.4, 0.58, 1.0);
const bezOut = bezier(0.3, 0.0, 0.58, 1.0);

const makeEmpEasing = (mid: number) => {
	return (x: number) => (x < mid ? bezIn(beginNum(x)) : 1 - bezOut(endNum(x)));
};
const empEasing = makeEmpEasing(EMP_EASING_MID);

/**
 * 强调动画的配置选项
 */
export interface EmphasizeAnimationOptions {
	/**
	 * 当前正在处理的单词
	 */
	word: LyricWord;

	/**
	 * 属于该单词、且已经被拆分为单个字符的 DOM 元素数组
	 */
	characterElements: HTMLElement[];

	/**
	 * 单词的持续时间（毫秒）
	 */
	duration: number;

	/**
	 * 单词相对于歌词行起始时间的延迟（毫秒）
	 */
	delay: number;

	/**
	 * Ruby 字符的总数量，用于辅助计算字符间错落起步的延迟差
	 */
	rubyCharCount: number;

	/**
	 * 当前行是否为背景人声（背景人声的上浮幅度会成倍增加）
	 */
	isBG: boolean;

	/**
	 * 当前单词是否为整行歌词的最后一个词（若是，则会加剧形变与辉光的幅度）
	 */
	isLastWord: boolean;
}

/**
 * 内部传递的预计算动画参数容器
 */
interface EmphasizeParams {
	amount: number;
	blur: number;
	du: number;
	de: number;
	anchorCharCount: number;
	animateDu: number;
}
//#endregion

//#region 外部 API
/**
 * 为强调单词的所有字符创建统一的逐字符辉光、缩放与瞬态上浮回落动画
 *
 * 将水平推移、缩放、发光与瞬态正弦上浮合并到单一 replace 合成动画中，确保结束时严格回到
 * 零位移基线；稳态上浮偏移统一由父级词节点的 float-word 动画维持
 *
 * @param options - 强调动画配置项
 * @returns 构建完毕且处于暂停状态的 Animation 实例数组
 */
export function createEmphasizeAnimation(
	options: EmphasizeAnimationOptions,
): Animation[] {
	const params = calculateEmphasizeParams(options);
	const totalChars = options.characterElements.length;
	const result: Animation[] = [];

	options.characterElements.forEach((el, i) => {
		const wordDe = params.de + (params.du / 2.5 / params.anchorCharCount) * i;

		result.push(
			createCharGlowAnimation(el, i, totalChars, wordDe, options.isBG, params),
		);
	});

	return result;
}
//#endregion

//#region 参数计算
function calculateEmphasizeParams(
	options: EmphasizeAnimationOptions,
): EmphasizeParams {
	const { duration, delay, rubyCharCount, characterElements, isLastWord } =
		options;

	const de = clampPositive(delay);
	let du = Math.max(1000, duration);
	const anchorCharCount =
		rubyCharCount > 0 ? rubyCharCount : Math.max(1, characterElements.length);

	let amount = du / 2000;
	amount = amount > 1 ? Math.sqrt(amount) : amount ** 3;

	let blur = du / 3000;
	blur = blur > 1 ? Math.sqrt(blur) : blur ** 3;

	amount *= 0.6;
	blur *= 0.5;

	// 为了演出效果，给最后一个词应用更强的效果
	if (isLastWord) {
		amount *= 1.6;
		blur *= 1.5;
		du *= 1.2;
	}

	amount = Math.min(1.2, amount);
	blur = Math.min(0.8, blur);

	const animateDu = Number.isFinite(du) ? du : 0;

	return {
		amount,
		blur,
		du,
		de,
		anchorCharCount,
		animateDu,
	};
}
//#endregion

//#region 帧生成器
/**
 * 生成兼顾辉光、缩放与瞬态正弦波浪的关键帧序列，并在首尾严格对齐零位移基线
 * @param charIndex - 当前字符索引
 * @param totalChars - 词组总字符数
 * @param amount - 缩放偏移强度
 * @param blur - 辉光不透明度上限
 * @param isBG - 是否为背景人声行
 * @returns WAAPI 关键帧数组
 */
function generateGlowKeyframes(
	charIndex: number,
	totalChars: number,
	amount: number,
	blur: number,
	isBG: boolean,
): Keyframe[] {
	const floatAmplitude = isBG ? 0.1 : 0.05;
	const frames: Keyframe[] = [
		{
			offset: 0,
			transform:
				"matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1) translate(0em, 0em)",
			textShadow: "0 0 0em rgba(255, 255, 255, 0)",
		},
	];
	for (let j = 0; j < ANIMATION_FRAME_QUANTITY; j++) {
		const x = (j + 1) / ANIMATION_FRAME_QUANTITY;
		const isLastFrame = j === ANIMATION_FRAME_QUANTITY - 1;
		const transX = isLastFrame ? 0 : empEasing(x);
		const glowLevel = transX * blur;

		const mat = scaleMatrix4(createMatrix4(), 1 + transX * 0.1 * amount);

		// 结合字符在单词中的位置（偏左或偏右），产生轻微的相互推挤效果，并叠加半周期瞬态波动
		const offsetX = -transX * 0.03 * amount * (totalChars / 2 - charIndex);
		const extraFloatY = isLastFrame ? 0 : -Math.sin(x * Math.PI) * floatAmplitude;
		const offsetY = -transX * 0.025 * amount + extraFloatY;

		frames.push({
			offset: x,
			transform: `${matrix4ToCSS(mat, 4)} translate(${offsetX}em, ${offsetY}em)`,
			textShadow: `0 0 ${Math.min(0.3, blur * 0.3)}em rgba(255, 255, 255, ${glowLevel})`,
		});
	}
	return frames;
}
//#endregion

//#region 单字符动画实例化
/**
 * 为单个强调字符创建合成动画实例
 * @param el - 字符节点
 * @param charIndex - 字符在词组中的索引
 * @param totalChars - 词组总字符数
 * @param wordDelay - 延迟时间（毫秒）
 * @param isBG - 是否为背景人声行
 * @param params - 预计算的强调动画参数
 * @returns 暂停状态的 Animation 实例
 */
function createCharGlowAnimation(
	el: HTMLElement,
	charIndex: number,
	totalChars: number,
	wordDelay: number,
	isBG: boolean,
	params: EmphasizeParams,
): Animation {
	const frames = generateGlowKeyframes(
		charIndex,
		totalChars,
		params.amount,
		params.blur,
		isBG,
	);

	const glow = el.animate(frames, {
		duration: params.animateDu,
		delay: Number.isFinite(wordDelay) ? wordDelay : 0,
		id: `emphasize-word-${el.textContent}-${charIndex}`,
		iterations: 1,
		composite: "replace",
		fill: "both",
	});
	glow.onfinish = () => glow.pause();
	glow.pause();

	return glow;
}
//#endregion
