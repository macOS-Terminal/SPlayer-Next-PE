package top.imsyy.splayer_next

import android.annotation.SuppressLint
import android.content.res.Configuration
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * 归一化后的 Android 系统栏、前置摄像头挖孔与输入法安全区（单位均为 CSS dp）
 */
data class AndroidInsetsSnapshot(
  val top: Int = 0,
  val right: Int = 0,
  val bottom: Int = 0,
  val left: Int = 0,
  val cutoutTop: Int = 0,
  val cutoutRight: Int = 0,
  val cutoutBottom: Int = 0,
  val cutoutLeft: Int = 0,
  val hasCutout: Boolean = false,
  val imeBottom: Int = 0,
) {
  /** 序列化为渲染层可直接消费的 JSON 对象 */
  fun toJson(): JSONObject = JSONObject().apply {
    put("top", top)
    put("right", right)
    put("bottom", bottom)
    put("left", left)
    put("cutoutTop", cutoutTop)
    put("cutoutRight", cutoutRight)
    put("cutoutBottom", cutoutBottom)
    put("cutoutLeft", cutoutLeft)
    put("hasCutout", hasCutout)
    put("imeBottom", imeBottom)
  }
}

/**
 * Android 原生宿主 Activity，承载渲染层 SPA 并暴露 `window.SPlayerAndroid` 桥接
 */
class MainActivity : AppCompatActivity() {

  /** 承载渲染层 SPA 的 WebView */
  private lateinit var webView: WebView

  /** 原生桥接实现 */
  private lateinit var bridge: AndroidBridge

  /** 渲染层是否已接管返回键 */
  private var backHandledByPage = false

  /** 最新一次 WindowInsets 采样快照（CSS dp） */
  @Volatile
  private var latestInsets = AndroidInsetsSnapshot()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // 全面屏边到边穿透：允许 WebView 延伸至状态栏与前置摄像头挖孔左右两侧，保留完整流体背景
    WindowCompat.setDecorFitsSystemWindows(window, false)
    configureEdgeToEdgeCutout()

    webView = WebView(this)
    setContentView(
      webView,
      ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )

    configureWebView()
    bridge = AndroidBridge(this)
    webView.addJavascriptInterface(bridge, "SPlayerAndroid")

    observeInsets()

    webView.loadUrl(WEB_INDEX_URL)

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          dispatchBackToPage()
        }
      },
    )
  }

  /**
   * 配置 WebView 行为，启用 JS、DOM 存储与本地文件访问
   */
  @SuppressLint("SetJavaScriptEnabled")
  private fun configureWebView() {
    webView.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      databaseEnabled = true
      allowFileAccess = true
      allowContentAccess = true
      mediaPlaybackRequiresUserGesture = false
      cacheMode = WebSettings.LOAD_DEFAULT
      textZoom = 100
    }
    webView.setBackgroundColor(BACKGROUND_COLOR)
    webView.isVerticalScrollBarEnabled = false
    webView.isHorizontalScrollBarEnabled = false
    webView.overScrollMode = WebView.OVER_SCROLL_NEVER

    // file:// 场景下统一走 AssetLoader，避免 file 协议下的跨域与模块限制
    val assetLoader = WebViewAssetLoader.Builder()
      .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
      .build()

    webView.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(
        view: WebView,
        request: WebResourceRequest
      ): android.webkit.WebResourceResponse? {
        return assetLoader.shouldInterceptRequest(request.url)
      }

      override fun onPageFinished(view: WebView, url: String) {
        super.onPageFinished(view, url)
        // 页面重载后重新注入桥接，避免 WebView 重建导致接口丢失
        view.addJavascriptInterface(bridge, "SPlayerAndroid")
        publishInsets()
      }
    }

    webView.webChromeClient = object : WebChromeClient() {
      override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
        android.util.Log.d(
          TAG,
          "${consoleMessage.message()} @${consoleMessage.sourceId()}:${consoleMessage.lineNumber()}"
        )
        return true
      }
    }
  }

  /**
   * 启用 Android 挖孔屏边到边绘制与完全透明系统栏，使流体背景无缝填充挖孔左右区域
   */
  private fun configureEdgeToEdgeCutout() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      }
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode =
          WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isStatusBarContrastEnforced = false
      window.isNavigationBarContrastEnforced = false
    }
  }

  /**
   * 将物理像素换算为与 WebView CSS px 等价的逻辑 dp
   * @param px - 物理像素值
   * @returns 四舍五入后的 CSS dp 值
   */
  private fun pxToCssDp(px: Int): Int {
    if (px <= 0) return 0
    val density = resources.displayMetrics.density.coerceAtLeast(1f)
    return (px / density).roundToInt()
  }

  /**
   * 解析 WindowInsetsCompat 中的系统栏、前置摄像头挖孔边界与软键盘（IME）高度
   * @param insets - Android 窗口插入区域信息
   * @returns 归一化后的安全区与挖孔快照（CSS dp）
   */
  private fun extractInsetsSnapshot(insets: WindowInsetsCompat): AndroidInsetsSnapshot {
    val density = resources.displayMetrics.density.coerceAtLeast(1f)
    val bars = insets.getInsets(
      WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
    )
    val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
    val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
    val cutout = insets.displayCutout

    val cutoutTopPx = cutout?.safeInsetTop ?: 0
    val cutoutRightPx = cutout?.safeInsetRight ?: 0
    val cutoutLeftPx = cutout?.safeInsetLeft ?: 0
    val topScanLimit = maxOf(sysBars.top, cutoutTopPx) + (20f * density).roundToInt()
    val punchHoleBottomPx = cutout?.boundingRects
      ?.filter { rect -> rect.bottom > 0 && rect.top <= topScanLimit }
      ?.maxOfOrNull { it.bottom }
      ?.let { maxOf(cutoutTopPx, it) }
      ?: cutoutTopPx
    val hasCutout = cutout != null && (punchHoleBottomPx > 0 || cutout.boundingRects.isNotEmpty())

    return AndroidInsetsSnapshot(
      top = pxToCssDp(bars.top),
      right = pxToCssDp(bars.right),
      bottom = pxToCssDp(bars.bottom),
      left = pxToCssDp(bars.left),
      cutoutTop = pxToCssDp(cutoutTopPx),
      cutoutRight = pxToCssDp(cutoutRightPx),
      cutoutBottom = pxToCssDp(punchHoleBottomPx),
      cutoutLeft = pxToCssDp(cutoutLeftPx),
      hasCutout = hasCutout,
      imeBottom = pxToCssDp(ime.bottom),
    )
  }

  /**
   * 监听系统栏、前置摄像头挖孔与软键盘（IME）实时变化：
   * 保持 WebView 零内边距以允许全屏背景铺满挖孔左右两侧，仅向页面同步 CSS 变量与事件
   */
  private fun observeInsets() {
    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      // 清除原生内边距，由前端按 --app-safe-* / --app-cutout-bottom / --app-ime-height 精准避让
      if (view.paddingLeft != 0 || view.paddingTop != 0 || view.paddingRight != 0 || view.paddingBottom != 0) {
        view.setPadding(0, 0, 0, 0)
      }
      latestInsets = extractInsetsSnapshot(insets)
      publishInsets()
      insets
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      webView,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>
        ): WindowInsetsCompat {
          latestInsets = extractInsetsSnapshot(insets)
          publishInsets()
          return insets
        }
      },
    )
    ViewCompat.requestApplyInsets(webView)
  }

  /**
   * 获取当前窗口安全区、前置摄像头挖孔与软键盘快照（供 AndroidBridge 同步查询）
   * @returns 最新安全区快照
   */
  fun currentInsetsSnapshot(): AndroidInsetsSnapshot {
    val rootInsets = ViewCompat.getRootWindowInsets(webView)
    if (rootInsets != null) {
      latestInsets = extractInsetsSnapshot(rootInsets)
    }
    return latestInsets
  }

  /**
   * 向渲染层派发 `splayer:android-insets` 事件并即时写入安全区/挖孔/输入法 CSS 变量
   */
  private fun publishInsets() {
    val snap = latestInsets
    val script =
      """
      (function(){
        var root = document.documentElement;
        if (root) {
          root.style.setProperty('--android-safe-top', '${snap.top}px');
          root.style.setProperty('--android-safe-right', '${snap.right}px');
          root.style.setProperty('--android-safe-bottom', '${snap.bottom}px');
          root.style.setProperty('--android-safe-left', '${snap.left}px');
          root.style.setProperty('--android-cutout-top', '${snap.cutoutTop}px');
          root.style.setProperty('--android-cutout-right', '${snap.cutoutRight}px');
          root.style.setProperty('--android-cutout-bottom', '${snap.cutoutBottom}px');
          root.style.setProperty('--android-cutout-left', '${snap.cutoutLeft}px');
          root.style.setProperty('--android-ime-height', '${snap.imeBottom}px');
          root.dataset.hasCutout = '${snap.hasCutout}';
        }
        window.dispatchEvent(new Event('splayer:android-insets'));
      })();
      """.trimIndent()
    webView.post { webView.evaluateJavascript(script, null) }
  }

  /**
   * 将硬件返回键转发给渲染层，由渲染层决定关闭浮层、后退路由或退出应用
   */
  private fun dispatchBackToPage() {
    backHandledByPage = false
    webView.evaluateJavascript(BACK_EVENT_SCRIPT) { result ->
      // 页面未返回 true 时说明没有可关闭的浮层，直接退出应用
      if (result?.toString() != "true") {
        requestExit()
      }
    }
  }

  /**
   * 退出应用或退入后台
   */
  fun requestExit() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      finishAndRemoveTask()
    } else {
      @Suppress("DEPRECATION")
      moveTaskToBack(true)
    }
  }

  /**
   * 判定当前设备形态
   * @returns `phone` 或 `tablet`
   */
  fun formFactor(): String {
    val metrics = resources.configuration
    val shortest = minOf(metrics.screenWidthDp, metrics.screenHeightDp)
    return if (shortest >= TABLET_MIN_SHORTEST_EDGE_DP) "tablet" else "phone"
  }

  /**
   * 判定当前屏幕方向
   * @returns `portrait` 或 `landscape`
   */
  fun orientation(): String {
    val orientation = resources.configuration.orientation
    return if (orientation == Configuration.ORIENTATION_LANDSCAPE) "landscape" else "portrait"
  }

  override fun onDestroy() {
    webView.removeJavascriptInterface("SPlayerAndroid")
    webView.destroy()
    super.onDestroy()
  }

  companion object {
    /** WebView 标签 */
    private const val TAG = "SPlayerAndroid"

    /** 渲染层入口地址 */
    private const val WEB_INDEX_URL = "file:///android_asset/web/index.html"

    /** 返回键转发脚本，返回 true 表示渲染层已消费该事件 */
    private const val BACK_EVENT_SCRIPT =
      """
      (function () {
        var evt = new Event('splayer:android-back', { cancelable: true });
        var prevented = false;
        evt.preventDefault = function () { prevented = true; };
        window.dispatchEvent(evt);
        return prevented;
      })();
      """

    /** 页面背景色，与渲染层启动层保持一致 */
    private const val BACKGROUND_COLOR = 0xFF101014.toInt()

    /** Android 官方 sw600dp 平板断点 */
    private const val TABLET_MIN_SHORTEST_EDGE_DP = 600
  }
}
