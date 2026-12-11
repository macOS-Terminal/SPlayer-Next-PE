import java.io.FileInputStream
import java.util.Properties

plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
}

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
    versionCode = 210
    versionName = "2.1.0"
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
