import { LyricLineGroupBase } from "#lyric/base/group.ts";
import styles from "#styles/lyric-player.module.css";
import { clamp01 } from "#utils/clamp.ts";
import { Duration } from "#utils/time.ts";
import type { DomLyricPlayer } from "./index.ts";
import type { LyricLineEl } from "./lyric-line.ts";

export class LyricLineGroup extends LyricLineGroupBase<LyricLineEl> {
	public element: HTMLElement;
	public bgWrapper?: HTMLElement;
	private lastIsActive?: boolean;

	private lastBgHeight = 0;
	private lastBgIsHidden?: boolean;
	private lastWrapperActive?: boolean;
	private lastYNum = -9999;
	private lastOpacityNum = -1;
	private lastBlurNum = -1;
	private lastWillChange = "";
	private lastBgSlideYNum = -9999;

	constructor(
		public lyricPlayer: DomLyricPlayer,
		mainLine: LyricLineEl,
	) {
		super(mainLine);
		this.element = document.createElement("div");
		this.element.className = styles.lyricLineWrapper;

		if (mainLine.getLine().isDuet) {
			this.element.classList.add(styles.isDuetWrapper);
		}

		this.element.appendChild(mainLine.getElement());
		this.posY.setPosition(window.innerHeight * 2);

		lyricPlayer.resizeObserver.observe(this.element);
	}

	getElement(): HTMLElement {
		return this.element;
	}

	/** 当前元素是否已挂载在歌词容器中 */
	public get isMounted(): boolean {
		return this.element.parentElement !== null;
	}

	isInRenderRange(includeOverscan = true): boolean {
		const top = this.posY.getCurrentPosition();

		const index = this.groupIndex;
		const height =
			index !== -1
				? this.lyricPlayer.getLineHeight(index)
				: this.lyricPlayer.defaultLineHeight;

		const viewportHeight = this.lyricPlayer.size[1];
		if (viewportHeight <= 0 || height <= 0) return false;

		const overscan = includeOverscan ? this.lyricPlayer.getOverscanPx() : 0;

		return top < viewportHeight + overscan && top + height > -overscan;
	}

	show(): void {
		if (!this.element.parentElement) {
			const playerEl = this.lyricPlayer.getElement();
			const groups = this.lyricPlayer.currentLyricGroups;
			const myIndex = this.groupIndex;

			let referenceNode: HTMLElement | null = null;
			if (myIndex !== -1) {
				for (let i = myIndex + 1; i < groups.length; i++) {
					if (groups[i].element.parentElement === playerEl) {
						referenceNode = groups[i].element;
						break;
					}
				}
			}

			playerEl.insertBefore(this.element, referenceNode);

			this.lyricPlayer.resizeObserver.observe(this.element);
			if (this.bgWrapper) {
				this.lyricPlayer.resizeObserver.observe(this.bgWrapper);
			}
		}

		this.mainLine.show();
		this.bgLine?.show();
	}

	hide(): void {
		if (this.element.parentElement) {
			this.mainLine.hide();
			this.bgLine?.hide();
			this.lyricPlayer.resizeObserver.unobserve(this.element);
			if (this.bgWrapper) {
				this.lyricPlayer.resizeObserver.unobserve(this.bgWrapper);
			}
			this.element.remove();
		}
	}

	/**
	 * 额外检查已挂载但滑出渲染区等待卸载、或已进入渲染区但尚未挂载的组，
	 * 避免弹簧提前收敛或视口恢复后跳帧导致歌词行永远卡在未挂载状态
	 * @returns 是否仍有待处理动画或挂载变更
	 */
	override hasPendingMotion(): boolean {
		return (
			super.hasPendingMotion() ||
			this.isMounted !== this.isInRenderRange()
		);
	}

	override update(delta: Duration = Duration.ZERO): void {
		super.update(delta);
	}

	override commitChanges(): void {
		if (this.isInRenderRange()) {
			this.show();
			super.commitChanges();
		} else {
			this.hide();
		}
	}

	override onBgSizeChange(size: [number, number]): void {
		if (!this.bgWrapper) return;

		this.bgLine?.onLineSizeChange(size);

		if (this.lastBgHeight !== size[1]) {
			this.lastBgHeight = size[1];
			this.lastBgSlideYNum = -9999;
			this.isUiDirty = true;
		}
	}

	addBgLine(bgLine: LyricLineEl): void {
		if (this.bgLine) {
			this.bgLine.dispose();
		}
		if (this.bgWrapper) {
			this.bgWrapper.remove();
		}

		this.bgLine = bgLine;

		// 需要对比第一个词的开始时间而不是行起始时间，因为行的起始时间已经被
		// `syncMainAndBackgroundLines` 同步过了
		const bgStartTime =
			bgLine.getLine().words[0]?.startTime ?? bgLine.getLine().startTime;
		const mainStartTime =
			this.mainLine.getLine().words[0]?.startTime ??
			this.mainLine.getLine().startTime;

		this.isBgFirst = bgStartTime < mainStartTime;

		if (this.mainLine.getLine().isDuet) {
			bgLine.getElement().classList.add(styles.lyricDuetLine);
			this.element.classList.add(styles.isDuetWrapper);
		}

		this.bgWrapper = document.createElement("div");
		this.bgWrapper.className = styles.bgWrapper;

		this.bgWrapper.appendChild(bgLine.getElement());

		const alwaysPostposition =
			this.lyricPlayer.getAlwaysPostpositionBackground();
		const shouldBgFirst = !alwaysPostposition && this.isBgFirst;

		if (shouldBgFirst) {
			this.bgWrapper.classList.add(styles.bgWrapperTop);
			this.element.insertBefore(this.bgWrapper, this.mainLine.getElement());
			this.bgSlideY.setPosition(80);
		} else {
			this.element.appendChild(this.bgWrapper);
		}

		this.lyricPlayer.lyricGroupElementMap.set(this.bgWrapper, this);
		if (this.element.parentElement) {
			this.lyricPlayer.resizeObserver.observe(this.bgWrapper);
		}

		this.lastBgHeight = this.bgWrapper.clientHeight || 0;
	}

	protected renderStyles(): void {
		const style = this.element.style;

		// 量化位移并仅在位置发生变化或处于高亮区间时提升合成层，大幅降低 GPU 图层显存占用
		const currentY = Math.round(this.posY.getCurrentPosition() * 4) * 0.25;
		const posMoved = Math.abs(currentY - this.lastYNum) >= 0.25;
		if (posMoved) {
			this.lastYNum = currentY;
			style.transform = `translate3d(0, ${currentY}px, 0)`;
		}

		if (this.lastWrapperActive !== this.isActive) {
			this.lastWrapperActive = this.isActive;
			this.element.toggleAttribute("data-amll-active", this.isActive);
		}

		// 量化并封顶渐进景深模糊半径（0 ~ 7.5px，1.5px 分级步进），保留景深渐变观感的同时大幅减少模糊纹理重绘
		const clampedBlur = Math.min(7.5, this.blur);
		const blurVal = clampedBlur <= 0.2 ? 0 : Math.round(clampedBlur / 1.5) * 1.5;
		if (blurVal !== this.lastBlurNum) {
			this.lastBlurNum = blurVal;
			style.filter = blurVal === 0 ? "" : `blur(${blurVal}px)`;
		}

		// 含模糊滤镜的可见行保持独立合成层，避免停稳后反复降级与重光栅化导致掉帧
		const nextWillChange =
			this.isActive || !this.posY.arrived() || blurVal > 0 ? "transform" : "auto";
		if (this.lastWillChange !== nextWillChange) {
			this.lastWillChange = nextWillChange;
			style.willChange = nextWillChange;
		}

		if (Math.abs(this.opacity - this.lastOpacityNum) >= 0.05) {
			this.lastOpacityNum = this.opacity;
			style.opacity = String(this.opacity);
		}

		if (this.bgWrapper) {
			if (this.lastIsActive !== this.isActive) {
				this.lastIsActive = this.isActive;
				this.bgWrapper.classList.toggle(styles.bgWrapperActive, this.isActive);
			}

			const bgStyle = this.bgWrapper.style;

			const slideY = this.bgSlideY.getCurrentPosition();
			if (Math.abs(slideY - this.lastBgSlideYNum) >= 0.001) {
				this.lastBgSlideYNum = slideY;
				const activeProgress = clamp01(1 - Math.abs(slideY) / 80);
				const scaleStr = (0.92 + activeProgress * 0.08).toFixed(3);
				const alwaysPostposition =
					this.lyricPlayer.getAlwaysPostpositionBackground();
				const shouldBgFirst = !alwaysPostposition && this.isBgFirst;

				const translateYPx = (slideY / 100) * this.lastBgHeight;
				if (shouldBgFirst) {
					const currentMarginTop = -this.lastBgHeight * (1 - activeProgress);
					bgStyle.marginTop = `${currentMarginTop.toFixed(1)}px`;
				} else {
					bgStyle.marginTop = "";
				}

				bgStyle.transform = `translateY(${translateYPx.toFixed(1)}px) scale(${scaleStr})`;

				const targetHiddenY = shouldBgFirst ? 80 : -80;
				const isHidden =
					Math.abs(slideY - targetHiddenY) < 0.1 && !this.isActive;

				if (this.lastBgIsHidden !== isHidden) {
					this.lastBgIsHidden = isHidden;
					this.bgWrapper.classList.toggle(styles.bgWrapperHidden, isHidden);
				}
			}
		}
	}

	override dispose(): void {
		super.dispose();
		this.lyricPlayer.resizeObserver.unobserve(this.element);
		if (this.bgWrapper) {
			this.lyricPlayer.lyricGroupElementMap.delete(this.bgWrapper);
			this.lyricPlayer.resizeObserver.unobserve(this.bgWrapper);
		}
		this.element.remove();
	}
}
