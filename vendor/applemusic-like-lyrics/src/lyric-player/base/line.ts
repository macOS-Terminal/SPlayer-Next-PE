import type { Disposable, LyricLine, LyricWord } from "#interfaces";
import { isCJK } from "#utils/is-cjk.ts";
import {
	graphemeSegmenter,
	type WordSegmenter,
	wordSegmenter,
} from "#utils/segmenter.ts";
import { Spring } from "#utils/spring.ts";
import { Duration } from "#utils/time.ts";
import { LyricLineRenderMode } from "./consts.ts";

interface LineTransforms {
	scale: Spring;
}

/**
 * 所有标准歌词行的基类
 * @internal
 */
export abstract class LyricLineBase extends EventTarget implements Disposable {
	protected top = 0;
	protected scale = 1;
	protected blur = 0;
	protected opacity = 1;
	protected delay: Duration = Duration.ZERO;

	protected isUiDirty = true;

	readonly lineTransforms: LineTransforms = {
		scale: new Spring(100),
	};

	/**
	 * 用于 CJK 词语边界检测的分词器
	 */
	static get wordSegmenter(): WordSegmenter | null {
		return wordSegmenter;
	}

	/**
	 * Unicode 标准的全局 Grapheme Cluster 分词器
	 * 用于正确处理 emoji、复合字符等
	 */
	static readonly graphemeSegmenter: Intl.Segmenter | null = graphemeSegmenter;

	abstract getLine(): LyricLine;
	abstract enable(time?: number, shouldPlay?: boolean): void;
	abstract disable(): void;
	abstract resume(): void;
	abstract pause(): void;
	abstract onLineSizeChange(size: [number, number]): void;
	abstract commitChanges(): void;

	setTransform(
		scale: number = this.scale,
		opacity: number = this.opacity,
		blur: number = this.blur,
		delay: Duration = Duration.ZERO,
		_mode: LyricLineRenderMode = LyricLineRenderMode.SOLID,
		_inBrightnessWindow: boolean = true,
	): void {
		this.scale = scale;
		this.opacity = opacity;
		this.blur = blur;
		this.delay = delay;
		this.isUiDirty = true;
	}

	rebuildElement(): void {}

	/**
	 * 判定歌词是否可以应用强调辉光效果
	 *
	 * 果子在对辉光效果的解释是一种强调（emphasized）效果
	 *
	 * 条件是一个单词时长大于等于 1s 且长度小于等于 7
	 *
	 * @param word 单词
	 * @returns 是否可以应用强调辉光效果
	 */
	static shouldEmphasize(word: LyricWord): boolean {
		if (isCJK(word.word)) return word.endTime - word.startTime >= 1000;

		return (
			word.endTime - word.startTime >= 1000 &&
			word.word.trim().length <= 7 &&
			word.word.trim().length > 1
		);
	}
	/**
	 * 判断当前歌词行弹簧是否仍在运动
	 * @returns 是否有未收敛弹簧
	 */
	hasActiveSprings(): boolean {
		return !this.lineTransforms.scale.arrived();
	}

	/**
	 * 获取当前歌词行是否存在待提交的样式脏标记
	 * @returns 是否需要重绘样式
	 */
	get isDirty(): boolean {
		return this.isUiDirty;
	}

	/**
	 * 判断当前歌词行是否仍有未完成的动画或待提交样式
	 * @returns 是否仍有待处理动画
	 */
	hasPendingMotion(): boolean {
		return this.hasActiveSprings() || this.isUiDirty;
	}

	abstract update(delta?: Duration): void;
	dispose(): void {}
}
