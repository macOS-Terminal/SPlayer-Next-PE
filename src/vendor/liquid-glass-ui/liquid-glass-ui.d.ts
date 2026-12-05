export type AccentPreset =
  | 'multicolor'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red'
  | 'orange'
  | 'yellow'
  | 'green'
  | 'graphite'
  | (string & {});

export declare class State<T> {
  value: T;
  get(): T;
  set(next: T): void;
  subscribe(fn: (v: T) => void): () => void;
}

export declare class View {
  el: HTMLElement;
  padding(v: number | string): this;
  frame(opts: {
    width?: number | string;
    height?: number | string;
    minWidth?: number | string;
    maxWidth?: number | string;
    minHeight?: number | string;
  }): this;
  cornerRadius(r: number | string): this;
  background(bg: string): this;
  foregroundColor(c: string): this;
  font(opts: { size?: number | string; weight?: number | string; family?: string }): this;
  glassEffect(filterId?: string): this;
  id(idStr: string): this;
  className(cls: string): this;
  style(obj: Partial<CSSStyleDeclaration>): this;
  onTap(fn: (e: MouseEvent) => void): this;
  mount(target: string | Element): this;
  destroy?: () => void;
}

export interface MenuItem {
  label: string;
  value?: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  children?: MenuItem[];
}

export interface QuickAction {
  label: string;
  icon?: string;
}

export interface TabItem {
  label: string;
  icon?: string;
  description?: string;
  longPressActions?: MenuItem[];
}

export interface MiniPlayerConfig {
  title: string;
  subtitle: string;
  onPlayToggle?: (playing: boolean) => void;
  onNext?: () => void;
}

export interface AlertAction {
  label: string;
  role?: 'default' | 'primary' | 'cancel' | 'destructive';
  onPress?: () => void;
}

export interface AlertOptions {
  title: string;
  message?: string;
  anchor?: HTMLElement | null;
  actions?: AlertAction[];
  dismissOnBackdrop?: boolean;
}

export declare const LiquidGlassUI: {
  version: string;
  supportsSvgBackdrop: boolean;
  ACCENT_PRESETS: Record<string, string>;
  init(opts?: {
    theme?: 'dark' | 'light';
    tint?: number;
    accentColor?: AccentPreset;
    onFps?: (active: boolean, fps: number) => void;
  }): typeof LiquidGlassUI;
  loadWasm(pkgJsUrl: string): Promise<boolean>;
  setTheme(theme: 'dark' | 'light'): void;
  setTint(v: number): void;
  setAccentColor(color: AccentPreset): void;
  getAccentColor(): string;
  onTintChange(fn: (tint: number, eased: number) => void): () => void;
  onAccentChange(fn: (accent: string, sliderHex: string, switchHex: string) => void): () => void;
  registerFilter(id: string, cfg: Record<string, any>): any;
  applyGlass(
    el: HTMLElement,
    filterId: string,
    opts?: { initiallyHidden?: boolean; fixed?: boolean },
  ): void;
  unapplyGlass(el: HTMLElement): void;
  setGlassActive(el: HTMLElement, active: boolean): void;
  State<T>(initial: T): State<T>;
  VStack(opts?: any, ...children: any[]): View;
  HStack(opts?: any, ...children: any[]): View;
  ZStack(opts?: any, ...children: any[]): View;
  GlassCard(opts?: any, ...children: any[]): View;
  Text(content: string | State<any>): View;
  Spacer(): View;
  Divider(): View;
  GlassSlider(opts?: {
    binding?: State<number>;
    value?: number;
    min?: number;
    max?: number;
    variant?: 'pill-horizontal' | 'tick-vertical' | 'compact-horizontal';
    ticks?: number[];
    tickStyle?: 'dot' | 'line';
    snapToTicks?: boolean;
    syncGlobalTint?: boolean;
    onChange?: (v: number) => void;
  }): View & {
    glassTintSync(enabled?: boolean): any;
    setForceActive(f: boolean): any;
    setValue(v: number): any;
    getValue(): number;
    setTicks(ticks: number[]): any;
  };
  GlassToggle(opts?: {
    binding?: State<boolean>;
    isOn?: boolean;
    onChange?: (on: boolean) => void;
  }): View & { setForceActive(f: boolean): any; setChecked(v: boolean): any; getChecked(): boolean };
  GlassButton(
    label: string,
    opts?: {
      style?: 'yzrt-circle' | 'yzrt-pill' | 'yzrt-mini';
      icon?: string;
      draggable?: boolean;
      rimMode?: 'adaptive' | 'fixed';
      rimAngle?: number;
      rimBrightness?: number;
      action?: (e: MouseEvent) => void;
    },
  ): View & {
    setRimStyle(opts: {
      rimMode?: 'adaptive' | 'fixed';
      rimAngle?: number;
      rimBrightness?: number;
    }): any;
  };
  GlassSearchField(opts?: {
    binding?: State<string>;
    value?: string;
    placeholder?: string;
    onInput?: (v: string) => void;
  }): View & { input: HTMLInputElement };
  GlassMenu(opts?: {
    label?: string;
    variant?: 'popup' | 'dropdown';
    align?: 'left' | 'center' | 'right';
    preferUp?: boolean;
    width?: number;
    quickActions?: QuickAction[];
    items?: MenuItem[];
    onQuick?: (idx: number, q: QuickAction) => void;
    onSelect?: (idx: number, item: MenuItem) => void;
    onSubSelect?: (idx: number, item: MenuItem) => void;
  }): View & { setOpen(n: boolean): void; setSubOpen(n: boolean): void; isOpen(): boolean };
  GlassPicker(opts?: {
    binding?: State<string>;
    label?: string;
    selectedValue?: string;
    align?: 'left' | 'center' | 'right';
    preferUp?: boolean;
    width?: number;
    quickActions?: QuickAction[];
    items?: MenuItem[];
    onQuick?: (idx: number, q: QuickAction) => void;
    onSelect?: (idx: number, item: MenuItem) => void;
    onSubSelect?: (idx: number, item: MenuItem) => void;
  }): View & { setOpen(n: boolean): void; setSelected(val: string): void; isOpen(): boolean };
  GlassTabBar(opts?: {
    binding?: State<number>;
    tabs?: TabItem[];
    miniPlayer?: MiniPlayerConfig;
    scrollMinimize?: boolean;
    searchPlaceholder?: string;
    onSelect?: (idx: number, tab: TabItem) => void;
    onTabAction?: (tabIdx: number, action: MenuItem) => void;
    onSearch?: (q: string) => void;
    onSearchSubmit?: (q: string) => void;
    onVoice?: () => void;
  }): View & {
    setSearchMode(open: boolean): void;
    setMinimized(min: boolean): void;
    isMinimized?: () => boolean;
    setSelected?: (idx: number) => void;
    setMiniPlayerVisible?: (vis: boolean) => void;
    resetThemeCache?: () => void;
  };
  GlassPadTabBar(opts?: {
    binding?: State<number>;
    tabs?: TabItem[];
    sidebarTitle?: string;
    bare?: boolean;
    hideBody?: boolean;
    onSelect?: (idx: number, tab: TabItem) => void;
    onSidebarToggle?: (open: boolean) => void;
  }): View & {
    setSelected?: (idx: number) => void;
    resetThemeCache?: () => void;
  };
  showAlert(opts: AlertOptions): { close: () => void };
  GlassAlert(opts: AlertOptions): {
    open: (anchor?: HTMLElement | null) => void;
    close: () => void;
    destroy?: () => void;
    el: HTMLElement;
  };
  mount(target: string | Element, rootView: View): View;
};

export default LiquidGlassUI;
