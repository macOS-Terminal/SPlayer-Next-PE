package top.imsyy.splayer_next

import android.annotation.SuppressLint
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.ViewGroup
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
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updateLayoutParams
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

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

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // 透明系统栏配合 WebView 自绘，页面通过安全区变量自行留白
    WindowCompat.setDecorFitsSystemWindows(window, false)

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
   * 监听系统栏与刘海区域变化，变化后向页面派发安全区刷新事件
   */
  private fun observeInsets() {
    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      publishInsets()
      insets
    }
  }

  /**
   * 向渲染层派发 `splayer:android-insets` 事件触发安全区变量刷新
   */
  private fun publishInsets() {
    val insets = JSONObject().apply {
      put("top", bridgeInsetsTop())
      put("bottom", bridgeInsetsBottom())
      put("left", bridgeInsetsLeft())
      put("right", bridgeInsetsRight())
    }
    val script = "window.dispatchEvent(new Event('splayer:android-insets'));"
    webView.post { webView.evaluateJavascript(script, null) }
  }

  /**
   * 读取当前状态栏与导航栏的顶部安全区高度
   * @returns 顶部安全区像素值
   */
  private fun bridgeInsetsTop(): Int = webView.paddingTop

  /**
   * 读取当前状态栏与导航栏的底部安全区高度
   * @returns 底部安全区像素值
   */
  private fun bridgeInsetsBottom(): Int = webView.paddingBottom

  /**
   * 读取当前状态栏与导航栏的左侧安全区宽度
   * @returns 左侧安全区像素值
   */
  private fun bridgeInsetsLeft(): Int = webView.paddingLeft

  /**
   * 读取当前状态栏与导航栏的右侧安全区宽度
   * @returns 右侧安全区像素值
   */
  private fun bridgeInsetsRight(): Int = webView.paddingRight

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
