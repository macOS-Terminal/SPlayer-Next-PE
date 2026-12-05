#[cfg(target_os = "windows")]
mod imp {
    use tracing::{debug, warn};
    use windows::core::w;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Threading::{
        AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, AvSetMmThreadPriority,
        GetCurrentThread, GetThreadPriority, SetThreadPriority, AVRT_PRIORITY_HIGH,
        THREAD_PRIORITY, THREAD_PRIORITY_BELOW_NORMAL, THREAD_PRIORITY_HIGHEST,
    };

    /// MMCSS 注册必须由同一线程释放；HANDLE 的非 Send 属性限制守卫跨线程移动。
    pub struct RenderThreadPriority(HANDLE);

    impl RenderThreadPriority {
        pub fn new() -> Option<Self> {
            let mut task_index = 0;
            let handle =
                match unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task_index) } {
                    Ok(handle) => handle,
                    Err(error) => {
                        warn!(%error, "独占渲染线程注册 MMCSS 失败，使用普通音频线程优先级");
                        boost_current_audio_thread("wasapi-exclusive");
                        return None;
                    }
                };
            if let Err(error) = unsafe { AvSetMmThreadPriority(handle, AVRT_PRIORITY_HIGH) } {
                warn!(%error, "设置 MMCSS 相对优先级失败，保留任务默认优先级");
            }
            debug!(task_index, "独占渲染线程已注册 MMCSS Pro Audio");
            Some(Self(handle))
        }
    }

    impl Drop for RenderThreadPriority {
        fn drop(&mut self) {
            if let Err(error) = unsafe { AvRevertMmThreadCharacteristics(self.0) } {
                warn!(%error, "释放独占渲染线程 MMCSS 注册失败");
            }
        }
    }

    pub fn boost_current_audio_thread(name: &str) {
        unsafe {
            if let Err(err) = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST) {
                warn!(thread = name, error = %err, "设置音频线程优先级失败");
            }
        }
    }

    /// 后台分析线程优先级降级守卫，离开作用域后自动恢复原线程优先级
    pub struct BackgroundThreadPriorityGuard(Option<THREAD_PRIORITY>);

    impl BackgroundThreadPriorityGuard {
        /// 将当前线程设为低于正常优先级，避免与实时音频线程竞争
        /// @returns 析构时恢复原优先级的 RAII 守卫
        pub fn new() -> Self {
            let previous = unsafe { GetThreadPriority(GetCurrentThread()) };
            if let Err(error) =
                unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) }
            {
                warn!(%error, "降低后台分析线程优先级失败");
                return Self(None);
            }
            let restored = (previous != i32::MAX).then_some(THREAD_PRIORITY(previous));
            Self(restored)
        }
    }

    impl Default for BackgroundThreadPriorityGuard {
        fn default() -> Self {
            Self::new()
        }
    }

    impl Drop for BackgroundThreadPriorityGuard {
        fn drop(&mut self) {
            if let Some(priority) = self.0 {
                let _ = unsafe { SetThreadPriority(GetCurrentThread(), priority) };
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    pub fn boost_current_audio_thread(_name: &str) {}

    /// 非 Windows 平台上的空优先级守卫（避免进程级调度改写影响实时音频线程）
    #[derive(Default)]
    pub struct BackgroundThreadPriorityGuard;

    impl BackgroundThreadPriorityGuard {
        /// 创建空守卫实例
        pub fn new() -> Self {
            Self
        }
    }
}

pub use imp::boost_current_audio_thread;
pub use imp::BackgroundThreadPriorityGuard;
#[cfg(target_os = "windows")]
pub use imp::RenderThreadPriority;
