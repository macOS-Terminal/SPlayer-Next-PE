use super::*;
use crate::decoder::buffer::Shared;
use crate::dsp::{equalizer::Equalizer, tempo::StretchProcessor};
use crate::player::preload::{PreloadConfig, PreparedPlayback};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// 在后台准备下一曲，并在主线程按代次提交备用槽位
pub struct PrepareNextTask {
    inner: Arc<Mutex<InnerPlayer>>,
    id: String,
    source: String,
    start_position: f64,
    config: PreloadConfig,
    cover_dir: Option<String>,
    cancelled: Arc<AtomicBool>,
    stems: Option<JsAutoMixStemWindow>,
}

impl Task for PrepareNextTask {
    type Output = Option<PreparedPlayback>;
    type JsValue = bool;

    /// 执行文件读取与解码，取消时释放尚未提交的备用资源
    fn compute(&mut self) -> Result<Self::Output> {
        (|| -> anyhow::Result<Self::Output> {
            if self.cancelled.load(Ordering::Acquire) {
                return Ok(None);
            }
            let mut prepared = decoder::prepare_decode(
                &self.source,
                self.cover_dir.as_deref(),
                HttpCancelHandle::new(),
            )?;
            if self.cancelled.load(Ordering::Acquire) {
                return Ok(None);
            }
            prepared.seek_start(self.start_position)?;
            prepared.set_joc_settings(Arc::clone(&self.inner.lock().joc));
            let config = &self.config;
            let shared = Shared::new(config.sample_rate, config.channels);
            shared.set_preloading(true);
            shared.set_normalization_enabled(config.normalization);
            if let Some(stems) = &self.stems {
                shared.set_stems(Some(crate::decoder::stems::StemWindow::load(
                    &stems.path,
                    stems.start_seconds - self.start_position,
                    stems.frames,
                )?));
            }
            let mut equalizer = Equalizer::new(config.sample_rate, config.channels);
            equalizer.set_enabled(config.eq_enabled);
            equalizer.set_band_gains(&config.bands);
            equalizer.set_preamp_db(config.preamp);
            let mut tempo = StretchProcessor::new(config.channels, config.sample_rate);
            tempo.set_speed(config.speed);
            tempo.set_pitch(config.pitch);
            tempo.set_pitch_sync(config.pitch_sync);
            let equalizer = Arc::new(Mutex::new(equalizer));
            let tempo = Arc::new(Mutex::new(tempo));
            let (metadata, decoder, cancel) = decoder::start_prepared_decode(
                prepared,
                Arc::clone(&shared),
                Arc::clone(&equalizer),
                Arc::clone(&tempo),
            )?;
            let ready = PreparedPlayback {
                id: self.id.clone(),
                source: self.source.clone(),
                config: config.clone(),
                start_position: self.start_position,
                metadata,
                shared,
                decoder: Some(decoder),
                cancel,
                equalizer,
                tempo,
            };
            loop {
                if self.cancelled.load(Ordering::Acquire) {
                    return Ok(None);
                }
                anyhow::ensure!(!ready.shared.is_decode_failed(), "预载音频解码失败");
                if ready.shared.output_ready() {
                    return Ok(Some(ready));
                }
                std::thread::sleep(Duration::from_millis(2));
            }
        })()
        .into_napi()
    }

    /// 仅提交仍有效的预载代次，过期资源随返回值丢弃而释放
    fn resolve(&mut self, _env: Env, ready: Self::Output) -> Result<Self::JsValue> {
        let Some(ready) = ready else {
            return Ok(false);
        };
        let mut player = self.inner.lock();
        if self.cancelled.load(Ordering::Acquire) || player.preload.id.as_deref() != Some(&ready.id)
        {
            return Ok(false);
        }
        player.preload.ready = Some(ready);
        Ok(true)
    }
}

#[napi]
impl AudioPlayer {
    /// 在后台安装仍属于当前音源的分离窗口
    /// @param id - 当前备用槽位代次
    /// @param source - 当前音源身份
    /// @param window - 分析进程生成的有限窗口
    /// @returns 当前加载代次仍有效且成功安装时为 true
    #[napi]
    pub async fn install_auto_mix_stems(
        &self,
        id: String,
        source: String,
        window: JsAutoMixStemWindow,
    ) -> Result<bool> {
        let inner = Arc::clone(&self.inner);
        let token = inner.lock().load_token_handle().load(Ordering::Acquire);
        tokio::task::spawn_blocking(move || {
            let player = inner.lock();
            if !player.is_load_token_current(token) || player.preload.id.as_deref() != Some(&id) {
                return Ok(false);
            }
            player
                .install_stems(&window.path, window.start_seconds, window.frames, &source)
                .into_napi()
        })
        .await
        .map_err(|error| Error::from_reason(error.to_string()))?
    }
    /// 在后台纯 Rust 分析并预渲染相邻两曲的 Hybrid 过渡桥段 PCM，零模型下载、零回调分配
    /// @param id - 预载槽位标识
    /// @param currentSource - 当前曲本地或已缓存音频路径
    /// @param currentStartSeconds - 当前曲有效起点（秒）
    /// @param currentEndSeconds - 当前曲有效终点（秒）
    /// @param nextSource - 下一曲本地或已缓存音频路径
    /// @param nextStartSeconds - 下一曲有效起点（秒）
    /// @param nextEndSeconds - 下一曲有效终点（秒）
    /// @param albumContinuous - 是否为同专辑连续曲目（为 true 时返回 None 走无损 gapless）
    /// @param matchLoudness - 是否启用 BS.1770 响度对齐
    /// @returns 成功预渲染时返回交接锚点与计划信息，不适用时返回 null
    #[napi]
    #[allow(clippy::too_many_arguments)]
    pub async fn prepare_hybrid_transition(
        &self,
        id: String,
        current_source: String,
        current_start_seconds: f64,
        current_end_seconds: Option<f64>,
        next_source: String,
        next_start_seconds: f64,
        next_end_seconds: Option<f64>,
        album_continuous: Option<bool>,
        match_loudness: Option<bool>,
    ) -> Result<Option<JsHybridTransitionPlan>> {
        if current_source.contains("://") || next_source.contains("://") {
            return Ok(None);
        }
        let inner = Arc::clone(&self.inner);
        let (config, token, cancelled) = {
            let mut player = inner.lock();
            player.clear_hybrid_bridge();
            let cancel = Arc::new(AtomicBool::new(false));
            player.hybrid_cancel = Some(Arc::clone(&cancel));
            (
                player.preload_config(),
                player.load_token_handle().load(Ordering::Acquire),
                cancel,
            )
        };
        tokio::task::spawn_blocking(move || {
            let _priority = crate::priority::BackgroundThreadPriorityGuard::new();
            let bridge = crate::hybrid::prepare_hybrid_bridge(
                &id,
                &current_source,
                current_start_seconds,
                current_end_seconds,
                &next_source,
                next_start_seconds,
                next_end_seconds,
                config.sample_rate,
                config.channels,
                album_continuous.unwrap_or(false),
                match_loudness.unwrap_or(true),
                &cancelled,
            )
            .into_napi()?;
            let Some(bridge) = bridge else {
                return Ok(None);
            };
            let plan = JsHybridTransitionPlan {
                kind: bridge.kind.clone(),
                out_start_seconds: bridge.out_start,
                in_start_seconds: bridge.in_start,
                duration_seconds: bridge.duration,
                score: bridge.score,
                reason: bridge.reason.clone(),
            };
            let mut player = inner.lock();
            if cancelled.load(Ordering::Acquire) || !player.is_load_token_current(token) {
                return Ok(None);
            }
            player.hybrid_bridge = Some(bridge);
            Ok(Some(plan))
        })
        .await
        .map_err(|error| Error::from_reason(error.to_string()))?
    }

    /// 在独立槽位中打开本地文件并提前解码，不改变当前歌曲或占用第二条输出流
    /// @param id - 用于取消和消费预载资源的任务标识
    /// @param source - 本地音频文件或已完成下载的缓存文件路径
    /// @param startPosition - 预载起点，单位为秒，默认为 0
    /// @param stems - 下一曲首部的有限分离窗口
    /// @returns 当前任务仍有效且音频已准备就绪时返回 true，否则返回 false
    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn prepare_next(
        &self,
        id: String,
        source: String,
        start_position: Option<f64>,
        stems: Option<JsAutoMixStemWindow>,
    ) -> Result<AsyncTask<PrepareNextTask>> {
        if source.starts_with("http://") || source.starts_with("https://") {
            return Err(Error::from_reason("预载音频必须先完成本地缓存"));
        }
        let start_position = start_position.unwrap_or(0.0);
        if !start_position.is_finite() || start_position < 0.0 {
            return Err(Error::from_reason("预载起点必须是有限的非负秒数"));
        }
        // 在 JS 调用栈内登记代次，保证紧接着的 stop/cancel 不会早于任务注册
        let mut player = self.inner.lock();
        player.preload.clear();
        if player
            .hybrid_bridge
            .as_ref()
            .is_some_and(|bridge| bridge.id != id)
        {
            player.clear_hybrid_bridge();
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        player.preload.id = Some(id.clone());
        player.preload.cancelled = Some(Arc::clone(&cancelled));
        Ok(AsyncTask::new(PrepareNextTask {
            inner: Arc::clone(&self.inner),
            id,
            source,
            start_position,
            config: player.preload_config(),
            cover_dir: player.cover_cache_dir().map(String::from),
            cancelled,
            stems,
        }))
    }

    /// 仅取消指定预载代次，避免迟到的取消操作清除新的下一曲
    /// @param id - 要取消的预载任务标识
    #[napi]
    pub fn cancel_prepared(&self, id: String) {
        self.inner.lock().cancel_prepared(&id);
    }
}
