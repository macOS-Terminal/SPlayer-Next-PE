import java.io.FileInputStream
import java.util.Properties

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
}

/**
 * 从仓库根的 package.json 读取应用版本
 *
 * 版本号由 gen-version.cjs 在 CI 中改写，硬编码会让 Nightly / Beta 的 APK
 * 全部标记成同一个正式版号，既无法覆盖安装也区分不出通道
 * @returns 语义版本字符串
 */
fun readAppVersion(): String {
  val pkgFile = rootProject.projectDir.parentFile.resolve("package.json")
  if (!pkgFile.exists()) throw GradleException("未找到 package.json: ${pkgFile.absolutePath}")
  val version = Regex(""""version"\s*:\s*"([^"]+)"""")
    .find(pkgFile.readText())
    ?.groupValues
    ?.get(1)
  return version ?: throw GradleException("package.json 中没有 version 字段")
}

/**
 * 由语义版本推导 Android 的整型版本号
 *
 * 主次修订各占固定数位，预发布序号接在其后；预发布序号最多占四位，
 * 超出后截断以避免侵占修订位导致版本号倒挂
 * @param version - 语义版本
 * @returns Android 的整型版本号
 */
fun deriveVersionCode(version: String): Int {
  val stable = Regex("""^(\d+)\.(\d+)\.(\d+)""").find(version)
    ?: throw GradleException("无法解析版本号: $version")
  val (major, minor, patch) = stable.destructured
  // 预发布序号为 0 表示正式版本身
  val preNumber = Regex("""-[a-z]+\.(\d+)$""").find(version)?.groupValues?.get(1)?.toInt() ?: 0
  return major.toInt() * 100_000_000 +
    minor.toInt() * 1_000_000 +
    patch.toInt() * 10_000 +
    preNumber.coerceAtMost(9_999)
}

val appVersionName: String = readAppVersion()
val appVersionCode: Int = deriveVersionCode(appVersionName)

logger.lifecycle("[Android] 应用版本 $appVersionName (versionCode=$appVersionCode)")

/**
 * release 签名信息
 *
 * 优先读取环境变量（CI 从仓库 Secrets 注入），其次读取 android/keystore.properties（本地构建）。
 * 两者都没有时回退到 debug 证书，保证产物始终「已签名、可安装」，
 * 而不是只能手动 apksigner 处理的 app-release-unsigned.apk。
 */
val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
  if (keystorePropsFile.exists()) FileInputStream(keystorePropsFile).use { load(it) }
}

fun signingValue(envName: String, propName: String): String? =
  System.getenv(envName)?.takeIf { it.isNotBlank() }
    ?: keystoreProps.getProperty(propName)?.takeIf { it.isNotBlank() }

val releaseKeystoreFile = signingValue("SPLAYER_KEYSTORE_FILE", "storeFile")?.let { file(it) }
val releaseKeystorePassword = signingValue("SPLAYER_KEYSTORE_PASSWORD", "storePassword")
val releaseKeyAlias = signingValue("SPLAYER_KEY_ALIAS", "keyAlias")
val releaseKeyPassword =
  signingValue("SPLAYER_KEY_PASSWORD", "keyPassword") ?: releaseKeystorePassword
val hasReleaseSigning =
  releaseKeystoreFile != null &&
    releaseKeystoreFile.exists() &&
    !releaseKeystorePassword.isNullOrBlank() &&
    !releaseKeyAlias.isNullOrBlank()

if (hasReleaseSigning) {
  logger.lifecycle("[Android] release 使用正式签名证书: ${releaseKeystoreFile!!.name}")
} else {
  logger.warn(
    "[Android] 未配置 release 签名证书，本次回退到 debug 证书签名。" +
      "产物可直接安装，但无法覆盖升级已用其他证书签名的版本；" +
      "请在仓库 Secrets 配置 ANDROID_KEYSTORE_BASE64 / ANDROID_KEYSTORE_PASSWORD / " +
      "ANDROID_KEY_ALIAS / ANDROID_KEY_PASSWORD。",
  )
}

android {
  namespace = "top.imsyy.splayer_next"
  compileSdk = 35

  defaultConfig {
    applicationId = "top.imsyy.splayer_next"
    minSdk = 24
    targetSdk = 34
    versionCode = appVersionCode
    versionName = appVersionName
  }

  signingConfigs {
    if (hasReleaseSigning) {
      create("release") {
        storeFile = releaseKeystoreFile
        storePassword = releaseKeystorePassword
        keyAlias = releaseKeyAlias
        keyPassword = releaseKeyPassword
      }
    }
  }

  buildTypes {
    debug {
      isMinifyEnabled = false
    }
    release {
      isMinifyEnabled = false
      isShrinkResources = false
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
      // 没有正式证书时用 debug 证书兜底，避免产出无法安装的 unsigned APK
      signingConfig =
        if (hasReleaseSigning) {
          signingConfigs.getByName("release")
        } else {
          signingConfigs.getByName("debug")
        }
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  kotlinOptions {
    jvmTarget = "17"
  }

  packaging {
    resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}")
  }
}

dependencies {
  implementation("androidx.appcompat:appcompat:1.7.0")
  implementation("androidx.core:core-ktx:1.13.1")
  implementation("androidx.webkit:webkit:1.12.1")
}
