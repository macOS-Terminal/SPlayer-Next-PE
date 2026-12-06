package top.imsyy.splayer_next

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.view.View
import android.view.WindowInsets
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * 原生 JSBridge 实现，对应渲染层 `src/platform/android/types.ts` 的 `AndroidBridge` 契约
 *
 * 所有方法均以 `@JavascriptInterface` 暴露给 `window.SPlayerAndroid`，
 * 返回值统一使用 JSON 字符串以便渲染层 `parseBridgeJson` 解析
 */
class AndroidBridge(private val activity: MainActivity) {

  /** 记录当前由渲染层打开的浮层，用于返回键优先级判定 */
  private var overlayDepth = 0

  /**
   * 异步调用原生能力，通道未实现时返回 `null` 让渲染层回落到 Web 兜底
   * @param channel - 通道名称，例如 `player:play`
   * @param payloadJson - JSON 序列化参数数组
   * @returns JSON 字符串结果，未支持的通道返回 `null`
   */
  @JavascriptInterface
  fun invoke(channel: String, payloadJson: String?): String? {
    val args = parseArgs(payloadJson)
    return when (channel) {
      "system:setLocale" -> {
        // 语言切换由渲染层自行持久化，原地无需处理
        "null"
      }
      "window:exit" -> {
        activity.requestExit()
        "null"
      }
      else -> null
    }
  }

  /**
   * 单向通知宿主
   * @param channel - 事件或指令通道名称
   * @param payloadJson - JSON 序列化负载
   */
  @JavascriptInterface
  fun send(channel: String, payloadJson: String?) {
    val args = parseArgs(payloadJson)
    when (channel) {
      "system:setLocale" -> Unit
      "window:exit" -> activity.requestExit()
    }
  }

  /**
   * 读取状态栏与导航栏安全区边距
   * @returns JSON 字符串 `{ top, right, bottom, left }`
   */
  @JavascriptInterface
  fun getSafeAreaInsets(): String {
    return JSONObject(insetsMap()).toString()
  }

  /**
   * 读取设备形态与系统信息
   * @returns JSON 字符串 `{ formFactor, orientation, sdkInt, model, insets }`
   */
  @JavascriptInterface
  fun getDeviceInfo(): String {
    val info = JSONObject()
    info.put("formFactor", activity.formFactor())
    info.put("orientation", activity.orientation())
    info.put("sdkInt", Build.VERSION.SDK_INT)
    info.put("model", Build.MODEL ?: "")
    info.put("insets", JSONObject(insetsMap()))
    return info.toString()
  }

  /**
   * 同步状态栏图标明暗样式
   * @param style - `dark` 表示浅色背景配深色图标，`light` 表示深色背景配浅色图标
   */
  @JavascriptInterface
  fun setStatusBarStyle(style: String) {
    activity.runOnUiThread {
      val lightIcons = style != "dark"
      val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      controller.isAppearanceLightStatusBars = !lightIcons
      controller.isAppearanceLightNavigationBars = !lightIcons
    }
  }

  /**
   * 在系统外部浏览器中打开链接
   * @param url - 目标链接地址
   */
  @JavascriptInterface
  fun openExternal(url: String) {
    activity.runOnUiThread {
      try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity.startActivity(intent)
      } catch (error: ActivityNotFoundException) {
        // 设备无可用浏览器时静默忽略
      }
    }
  }

  /**
   * 调用系统分享面板
   * @param text - 需要分享的文本内容
   */
  @JavascriptInterface
  fun shareText(text: String) {
    activity.runOnUiThread {
      val intent = Intent(Intent.ACTION_SEND)
      intent.type = "text/plain"
      intent.putExtra(Intent.EXTRA_TEXT, text)
      val chooser = Intent.createChooser(intent, activity.getString(R.string.share_chooser_title))
      chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      activity.startActivity(chooser)
    }
  }

  /**
   * 在根页面按返回键时退出应用
   */
  @JavascriptInterface
  fun exitApp() {
    activity.requestExit()
  }

  /**
   * 解析桥接参数数组
   * @param payloadJson - JSON 序列化参数数组
   * @returns 参数列表，解析失败时返回空列表
   */
  private fun parseArgs(payloadJson: String?): List<Any?> {
    if (payloadJson.isNullOrBlank()) return emptyList()
    return try {
      val array = JSONArray(payloadJson)
      (0 until array.length()).map { array.get(it) }
    } catch (error: Exception) {
      emptyList()
    }
  }

  /**
   * 采集当前窗口的安全区边距
   * @returns 四周安全区像素值
   */
  private fun insetsMap(): Map<String, Int> {
    val decor = activity.window.decorView
    var top = 0
    var bottom = 0
    var left = 0
    var right = 0
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val insets = decor.rootWindowInsets ?: return emptyMap()
      val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
      top = bars.top
      bottom = bars.bottom
      left = bars.left
      right = bars.right
    } else {
      val insets = decor.rootWindowInsets ?: return emptyMap()
      @Suppress("DEPRECATION")
      top = insets.systemWindowInsetTop
      @Suppress("DEPRECATION")
      bottom = insets.systemWindowInsetBottom
      @Suppress("DEPRECATION")
      left = insets.systemWindowInsetLeft
      @Suppress("DEPRECATION")
      right = insets.systemWindowInsetRight
    }
    return mapOf("top" to top, "right" to right, "bottom" to bottom, "left" to left)
  }
}
