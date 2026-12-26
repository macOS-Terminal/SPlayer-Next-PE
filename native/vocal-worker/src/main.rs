use anyhow::{ensure, Context, Result};
use half::f16;
use onnx_protobuf::{tensor_proto::DataType, Message, ModelProto};
use ort::{
    ep,
    session::{builder::GraphOptimizationLevel, Session},
    value::TensorRef,
};
use rustfft::{num_complex::Complex32, Fft, FftPlanner};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

const FFT: usize = 6144;
const HOP: usize = 1024;
const BINS: usize = 2048;
const STEPS: usize = 256;
const PAD: usize = FFT / 2 + 4096;
const LIMIT: usize = (STEPS - 1) * HOP - 8192;
const PLANE: usize = BINS * STEPS;
const SHAPE: [usize; 4] = [1, 4, BINS, STEPS];
const ISTFT_GAIN: f32 = 1.035 / FFT as f32 / 2.25;
/// 缓存分块转置宽度（16 步 × f16 = 32 字节连续写入，消除 1 KB 跨步带来的百万级缓存未命中）
const TILE: usize = 16;

/// 单线程 FFT 复数工作槽位，跨窗口复用以消除逐片堆分配
struct ThreadSlot {
    buf: Vec<Complex32>,
    scratch: Vec<Complex32>,
    /// 当前分块暂存的 4 平面连续频谱（每平面按 [BINS][chunk_steps] 排列）
    local_f16: Vec<f16>,
    local_f32: Vec<f32>,
    /// 逆变换时当前时间块对应的局部重叠相加缓冲
    partial_pcm: Vec<f32>,
    /// 缓存分块转置缓冲（4 平面 × BINS × TILE），确保所有写出与读入均为顺序缓存行
    tile: Vec<f32>,
}

impl ThreadSlot {
    /// 按最大单次变换需求分配线程独占工作区
    /// @param scratch_len - FFT 就地计算所需的临时缓冲长度
    /// @param chunk_steps - 当前线程负责的 STFT 时间步数
    /// @param accelerated - 是否使用半精度路径
    /// @returns 可跨窗口复用的线程槽位
    fn new(scratch_len: usize, chunk_steps: usize, accelerated: bool) -> Self {
        let local_len = 4 * BINS * chunk_steps;
        Self {
            buf: vec![Complex32::default(); FFT],
            scratch: vec![Complex32::default(); scratch_len],
            local_f16: if accelerated {
                vec![f16::ZERO; local_len]
            } else {
                Vec::new()
            },
            local_f32: if accelerated {
                Vec::new()
            } else {
                vec![0.; local_len]
            },
            partial_pcm: Vec::new(),
            tile: vec![0.; 4 * BINS * TILE],
        }
    }

    /// 加速推理回退至 CPU 时惰性补齐单精度暂存缓冲
    /// @param chunk_steps - 当前线程负责的 STFT 时间步数
    fn ensure_f32(&mut self, chunk_steps: usize) {
        let local_len = 4 * BINS * chunk_steps;
        if self.local_f32.len() != local_len {
            self.local_f32.resize(local_len, 0.);
        }
    }
}

/// 跨窗口复用的全量频谱、输入输出与多线程变换缓冲
struct Workspace {
    f16_input: Vec<f16>,
    f32_input: Vec<f32>,
    bytes: Vec<u8>,
    pcm: Vec<f32>,
    slots: Vec<ThreadSlot>,
    chunk_steps: usize,
}

impl Workspace {
    /// 按线程数一次性分配所有工作区，加速路径省去 8 MB 单精度中间频谱
    /// @param scratch_len - FFT 就地计算所需的临时缓冲长度
    /// @param fft_threads - STFT/ISTFT 并行线程数（整除 STEPS）
    /// @param accelerated - 是否使用半精度加速路径
    /// @returns 可复用的工作区实例
    fn new(scratch_len: usize, fft_threads: usize, accelerated: bool) -> Self {
        let chunk_steps = STEPS / fft_threads;
        let slots = (0..fft_threads)
            .map(|_| ThreadSlot::new(scratch_len, chunk_steps, accelerated))
            .collect();
        Self {
            f16_input: if accelerated {
                vec![f16::ZERO; 4 * PLANE]
            } else {
                Vec::new()
            },
            f32_input: if accelerated {
                Vec::new()
            } else {
                vec![0.; 4 * PLANE]
            },
            bytes: Vec::new(),
            pcm: Vec::new(),
            slots,
            chunk_steps,
        }
    }

    /// 从加速路径降级到 CPU 时补齐单精度输入与线程槽位
    fn switch_to_f32(&mut self) {
        if self.f32_input.len() != 4 * PLANE {
            self.f32_input.resize(4 * PLANE, 0.);
        }
        let chunk_steps = self.chunk_steps;
        for slot in &mut self.slots {
            slot.ensure_f32(chunk_steps);
        }
        self.f16_input = Vec::new();
    }
}

/// 将固定 MDX 图的浮点权重和输入输出统一为半精度，保留磁盘原件供 CPU 回退
/// @param path - 已通过摘要检查的原始模型
/// @returns 可直接创建会话的半精度模型
fn half_model(path: &Path) -> Result<Vec<u8>> {
    let mut model = ModelProto::parse_from_bytes(&fs::read(path)?)?;
    let graph = model.graph.as_mut().context("缺少 MDX 图")?;
    for tensor in &mut graph.initializer {
        ensure!(
            tensor.data_type == DataType::FLOAT as i32 && !tensor.raw_data.is_empty(),
            "MDX 权重格式不符"
        );
        tensor.raw_data = tensor
            .raw_data
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|v| f16::from_f32(f32::from_le_bytes(*v)).to_le_bytes())
            .collect();
        tensor.data_type = DataType::FLOAT16 as i32;
    }
    for port in graph.input.iter_mut().chain(&mut graph.output) {
        let ty = port
            .type_
            .as_mut()
            .context("缺少 MDX 接口类型")?
            .mut_tensor_type();
        ty.elem_type = DataType::FLOAT16 as i32;
        ty.shape.mut_or_insert_default().dim[0].set_dim_value(1);
    }
    Ok(model.write_to_bytes()?)
}

/// 校验磁盘半精度模型缓存是否新鲜可用
/// @param source - 原始单精度模型路径
/// @param cached - 派生的半精度模型缓存路径
/// @returns 缓存完整且不旧于原模型时返回真
fn is_half_cache_valid(source: &Path, cached: &Path) -> bool {
    let (Ok(src_meta), Ok(cache_meta)) = (fs::metadata(source), fs::metadata(cached)) else {
        return false;
    };
    if cache_meta.len() < 1_000_000 {
        return false;
    }
    match (src_meta.modified(), cache_meta.modified()) {
        (Ok(src_time), Ok(cache_time)) => cache_time >= src_time,
        _ => true,
    }
}

/// 原子写入半精度模型缓存，跳过后续启动时的 Protobuf 解析与全量权重转换
/// @param cached - 半精度模型目标路径
/// @param bytes - 序列化后的半精度模型字节
fn write_half_cache(cached: &Path, bytes: &[u8]) {
    let tmp = cached.with_file_name(format!("UVR_MDXNET_9482.fp16.{}.tmp", std::process::id()));
    if fs::write(&tmp, bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    let _ = fs::remove_file(cached);
    if fs::rename(&tmp, cached).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

/// 构造半精度模型缓存路径
/// @param source - 原始模型路径
/// @returns 同目录下的半精度缓存文件路径
fn half_cache_path(source: &Path) -> PathBuf {
    source.with_file_name("UVR_MDXNET_9482.fp16.onnx")
}

/// 按平台创建推理会话，加速模式优先直读磁盘半精度缓存并合理分配线程数
/// @param path - 原始模型路径
/// @param accelerated - 是否启用平台加速和半精度
/// @returns 初始化完成的会话
fn session(path: &Path, accelerated: bool) -> Result<Session> {
    let mut providers = Vec::new();
    if accelerated {
        #[cfg(windows)]
        providers.push(ep::DirectML::default().build().error_on_failure());
        #[cfg(target_os = "macos")]
        providers.push(
            ep::CoreML::default()
                .with_model_format(ep::coreml::ModelFormat::MLProgram)
                .build()
                .error_on_failure(),
        );
    }
    providers.push(ep::CPU::default().with_arena_allocator(!accelerated).build());
    // GPU 加速由硬件承担主力卷积，CPU 仅保留轻量协同线程；纯 CPU 模式预留 2 核保障 UI 与音频流畅
    let intra_threads = if accelerated {
        2
    } else {
        std::thread::available_parallelism()
            .map(|n| n.get().saturating_sub(2).clamp(2, 6))
            .unwrap_or(2)
    };
    // DirectML 要求关闭 memory_pattern，CPU 固定张量尺寸开启复用以减少逐片分配抖动
    let builder = Session::builder()?
        .with_optimization_level(GraphOptimizationLevel::Level3)?
        .with_intra_threads(intra_threads)?
        .with_inter_threads(1)?
        .with_memory_pattern(!accelerated)?
        .with_config_entry("session.intra_op.allow_spinning", "0")?
        .with_execution_providers(providers)?;
    if accelerated {
        let cached = half_cache_path(path);
        if is_half_cache_valid(path, &cached) {
            if let Ok(loaded) = builder.commit_from_file(&cached) {
                return Ok(loaded);
            }
            let _ = fs::remove_file(&cached);
            let retry_providers = {
                let mut list = Vec::new();
                #[cfg(windows)]
                list.push(ep::DirectML::default().build().error_on_failure());
                #[cfg(target_os = "macos")]
                list.push(
                    ep::CoreML::default()
                        .with_model_format(ep::coreml::ModelFormat::MLProgram)
                        .build()
                        .error_on_failure(),
                );
                list.push(ep::CPU::default().with_arena_allocator(false).build());
                list
            };
            let bytes = half_model(path)?;
            write_half_cache(&cached, &bytes);
            return Ok(Session::builder()?
                .with_optimization_level(GraphOptimizationLevel::Level3)?
                .with_intra_threads(intra_threads)?
                .with_inter_threads(1)?
                .with_memory_pattern(false)?
                .with_config_entry("session.intra_op.allow_spinning", "0")?
                .with_execution_providers(retry_providers)?
                .commit_from_memory(&bytes)?);
        }
        let bytes = half_model(path)?;
        write_half_cache(&cached, &bytes);
        Ok(builder.commit_from_memory(&bytes)?)
    } else {
        Ok(builder.commit_from_file(path)?)
    }
}

/// 在单个线程槽位上计算连续时间块的双声道打包 STFT，并按分块缓存行布局写入槽位缓冲
/// @param fft - 正向 FFT 计划
/// @param half_window - 预乘 0.5 的周期 Hann 窗
/// @param pcm - 交错立体声输入
/// @param t_begin - 本线程负责的起始 STFT 步
/// @param chunk_steps - 本线程负责的 STFT 步数（TILE 的整数倍）
/// @param slot - 线程独占缓冲
/// @param accelerated - 为真时直接量化为 f16，消除中间 8 MB 单精度搬运
fn forward_chunk(
    fft: &Arc<dyn Fft<f32>>,
    half_window: &[f32],
    pcm: &[f32],
    t_begin: usize,
    chunk_steps: usize,
    slot: &mut ThreadSlot,
    accelerated: bool,
) {
    let frames = pcm.len() / 2;
    let buf = &mut slot.buf;
    let scratch = &mut slot.scratch;
    let tile = &mut slot.tile;
    let tile_plane = BINS * TILE;
    let local_plane = BINS * chunk_steps;

    for local_t0 in (0..chunk_steps).step_by(TILE) {
        for dt in 0..TILE {
            let t = t_begin + local_t0 + dt;
            let start = t * HOP;
            // 跳过完全落在零填充区外的空帧
            if start >= frames + PAD || start + FFT <= PAD {
                for k in 0..BINS {
                    let row = k * TILE + dt;
                    tile[row] = 0.;
                    tile[tile_plane + row] = 0.;
                    tile[2 * tile_plane + row] = 0.;
                    tile[3 * tile_plane + row] = 0.;
                }
                continue;
            }
            for (i, v) in buf.iter_mut().enumerate() {
                let frame = (start + i).wrapping_sub(PAD);
                if frame < frames {
                    let w = half_window[i];
                    v.re = pcm[frame * 2] * w;
                    v.im = pcm[frame * 2 + 1] * w;
                } else {
                    *v = Complex32::default();
                }
            }
            fft.process_with_scratch(buf, scratch);
            let z0 = buf[0];
            tile[dt] = 2.0 * z0.re;
            tile[tile_plane + dt] = 0.;
            tile[2 * tile_plane + dt] = 2.0 * z0.im;
            tile[3 * tile_plane + dt] = 0.;
            for k in 1..BINS {
                let z = buf[k];
                let z_conj = buf[FFT - k];
                let row = k * TILE + dt;
                tile[row] = z.re + z_conj.re;
                tile[tile_plane + row] = z.im - z_conj.im;
                tile[2 * tile_plane + row] = z.im + z_conj.im;
                tile[3 * tile_plane + row] = z_conj.re - z.re;
            }
        }
        // 将 L2 驻留分块按连续 16 元素缓存行写回槽位平面
        if accelerated {
            let dst_all = &mut slot.local_f16;
            for p in 0..4 {
                let src_p = p * tile_plane;
                let dst_p = p * local_plane;
                for k in 0..BINS {
                    let src_row = &tile[src_p + k * TILE..src_p + (k + 1) * TILE];
                    let dst_row =
                        &mut dst_all[dst_p + k * chunk_steps + local_t0..dst_p + k * chunk_steps + local_t0 + TILE];
                    for (d, &s) in dst_row.iter_mut().zip(src_row) {
                        *d = f16::from_f32(s);
                    }
                }
            }
        } else {
            let dst_all = &mut slot.local_f32;
            for p in 0..4 {
                let src_p = p * tile_plane;
                let dst_p = p * local_plane;
                for k in 0..BINS {
                    let src_row = &tile[src_p + k * TILE..src_p + (k + 1) * TILE];
                    let dst_row =
                        &mut dst_all[dst_p + k * chunk_steps + local_t0..dst_p + k * chunk_steps + local_t0 + TILE];
                    dst_row.copy_from_slice(src_row);
                }
            }
        }
    }
}

/// 多线程缓存分块正变换：并发计算 STFT 并按 4 平面并行合并到连续模型输入张量
/// @param fft - 正向 FFT 计划
/// @param half_window - 预乘 0.5 的周期 Hann 窗
/// @param pcm - 交错立体声输入
/// @param workspace - 复用的多线程与输入张量工作区
/// @param accelerated - 是否直接输出半精度张量
fn forward_transform(
    fft: &Arc<dyn Fft<f32>>,
    half_window: &[f32],
    pcm: &[f32],
    workspace: &mut Workspace,
    accelerated: bool,
) {
    let chunk_steps = workspace.chunk_steps;
    let slots = &mut workspace.slots;
    if slots.len() == 1 {
        forward_chunk(fft, half_window, pcm, 0, chunk_steps, &mut slots[0], accelerated);
        if accelerated {
            workspace.f16_input.copy_from_slice(&slots[0].local_f16);
        } else {
            workspace.f32_input.copy_from_slice(&slots[0].local_f32);
        }
        return;
    }

    std::thread::scope(|s| {
        for (idx, slot) in slots.iter_mut().enumerate() {
            let t_begin = idx * chunk_steps;
            s.spawn(move || {
                forward_chunk(fft, half_window, pcm, t_begin, chunk_steps, slot, accelerated);
            });
        }
    });

    // 按 4 个平面并行顺序拷贝到连续张量，零锁且全程命中硬件预取
    let local_plane = BINS * chunk_steps;
    let slots_ref: &[ThreadSlot] = &workspace.slots;
    if accelerated {
        std::thread::scope(|s| {
            for (p, out_plane) in workspace.f16_input.chunks_exact_mut(PLANE).enumerate() {
                s.spawn(move || {
                    for (idx, slot) in slots_ref.iter().enumerate() {
                        let t_begin = idx * chunk_steps;
                        let src_p = &slot.local_f16[p * local_plane..(p + 1) * local_plane];
                        for k in 0..BINS {
                            let src_row = &src_p[k * chunk_steps..(k + 1) * chunk_steps];
                            out_plane[k * STEPS + t_begin..k * STEPS + t_begin + chunk_steps]
                                .copy_from_slice(src_row);
                        }
                    }
                });
            }
        });
    } else {
        std::thread::scope(|s| {
            for (p, out_plane) in workspace.f32_input.chunks_exact_mut(PLANE).enumerate() {
                s.spawn(move || {
                    for (idx, slot) in slots_ref.iter().enumerate() {
                        let t_begin = idx * chunk_steps;
                        let src_p = &slot.local_f32[p * local_plane..(p + 1) * local_plane];
                        for k in 0..BINS {
                            let src_row = &src_p[k * chunk_steps..(k + 1) * chunk_steps];
                            out_plane[k * STEPS + t_begin..k * STEPS + t_begin + chunk_steps]
                                .copy_from_slice(src_row);
                        }
                    }
                });
            }
        });
    }
}

/// 读取模型输出切片中的一维标量并转为 f32，供 f16/f32 统一逆变换复用
trait SpecElem: Copy + Sync {
    fn to_f32_checked(self) -> f32;
}

impl SpecElem for f16 {
    #[inline(always)]
    fn to_f32_checked(self) -> f32 {
        self.to_f32()
    }
}

impl SpecElem for f32 {
    #[inline(always)]
    fn to_f32_checked(self) -> f32 {
        self
    }
}

/// 在单个线程槽位上直接从模型输出张量做分块逆变换与局部重叠相加，零中间频谱拷贝
/// @param fft - 逆向 FFT 计划
/// @param inv_window - 预乘 ISTFT 增益的周期 Hann 窗
/// @param spec - ORT 零拷贝输出频谱（f16 或 f32）
/// @param frames - 目标立体声总帧数
/// @param t_begin - 本线程起始时间步
/// @param chunk_steps - 本线程负责的时间步数
/// @param slot - 线程独占缓冲
/// @returns 本块对应的输出帧起点以及是否出现非有限值
fn inverse_chunk<T: SpecElem>(
    fft: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    spec: &[T],
    frames: usize,
    t_begin: usize,
    chunk_steps: usize,
    slot: &mut ThreadSlot,
) -> (usize, bool) {
    let t_end = t_begin + chunk_steps;
    let frame_min = (t_begin * HOP).saturating_sub(PAD).min(frames);
    let frame_max = ((t_end - 1) * HOP + FFT).saturating_sub(PAD).min(frames);
    let local_frames = frame_max.saturating_sub(frame_min);
    slot.partial_pcm.resize(local_frames * 2, 0.);
    slot.partial_pcm.fill(0.);
    if local_frames == 0 {
        return (frame_min, true);
    }

    let buf = &mut slot.buf;
    let scratch = &mut slot.scratch;
    let tile = &mut slot.tile;
    let tile_plane = BINS * TILE;
    let partial = &mut slot.partial_pcm;

    for local_t0 in (0..chunk_steps).step_by(TILE) {
        let t0 = t_begin + local_t0;
        if t0 * HOP >= frames + PAD {
            break;
        }
        // 顺序读取连续 16 步缓存行到 L2 分块并校验数值有限性
        for p in 0..4 {
            let src_p = p * PLANE;
            let dst_p = p * tile_plane;
            for k in 0..BINS {
                let src_row = &spec[src_p + k * STEPS + t0..src_p + k * STEPS + t0 + TILE];
                let dst_row = &mut tile[dst_p + k * TILE..dst_p + (k + 1) * TILE];
                for (d, &s) in dst_row.iter_mut().zip(src_row) {
                    let v = s.to_f32_checked();
                    if !v.is_finite() {
                        return (frame_min, false);
                    }
                    *d = v;
                }
            }
        }
        for dt in 0..TILE {
            let t = t0 + dt;
            let start = t * HOP;
            if start >= frames + PAD || start + FFT <= PAD {
                continue;
            }
            buf.fill(Complex32::default());
            buf[0] = Complex32::new(
                tile[dt] - tile[3 * tile_plane + dt],
                tile[tile_plane + dt] + tile[2 * tile_plane + dt],
            );
            for k in 1..BINS {
                let row = k * TILE + dt;
                let rl = tile[row];
                let il = tile[tile_plane + row];
                let rr = tile[2 * tile_plane + row];
                let ir = tile[3 * tile_plane + row];
                buf[k] = Complex32::new(rl - ir, il + rr);
                buf[FFT - k] = Complex32::new(rl + ir, rr - il);
            }
            fft.process_with_scratch(buf, scratch);
            for (i, v) in buf.iter().enumerate() {
                let frame = (start + i).wrapping_sub(PAD);
                if (frame_min..frame_max).contains(&frame) {
                    let local_i = (frame - frame_min) * 2;
                    let scale = inv_window[i];
                    partial[local_i] += v.re * scale;
                    partial[local_i + 1] += v.im * scale;
                }
            }
        }
    }
    (frame_min, true)
}

/// 多线程直读 ORT 输出频谱并完成逆变换重叠相加，彻底消除 8 MB 中间频谱拷贝
/// @param fft - 逆向 FFT 计划
/// @param inv_window - 预乘 ISTFT 增益的周期 Hann 窗
/// @param spec - ORT 零拷贝输出频谱切片
/// @param pcm - 交错立体声人声输出缓冲
/// @param slots - 线程槽位集合
/// @param chunk_steps - 单线程时间步数
/// @returns 所有频谱有限且重建成功时返回 Ok
fn inverse_transform_slice<T: SpecElem>(
    fft: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    spec: &[T],
    pcm: &mut [f32],
    slots: &mut [ThreadSlot],
    chunk_steps: usize,
) -> Result<()> {
    ensure!(spec.len() == 4 * PLANE, "MDX 输出长度无效");
    let frames = pcm.len() / 2;
    pcm.fill(0.);
    if slots.len() == 1 {
        let (frame_min, ok) = inverse_chunk(fft, inv_window, spec, frames, 0, chunk_steps, &mut slots[0]);
        ensure!(ok, "MDX 输出无效");
        let dst_start = frame_min * 2;
        let len = slots[0].partial_pcm.len();
        pcm[dst_start..dst_start + len].copy_from_slice(&slots[0].partial_pcm);
        return Ok(());
    }

    let mut ranges = vec![(0usize, true); slots.len()];
    std::thread::scope(|s| {
        for (idx, (slot, meta)) in slots.iter_mut().zip(ranges.iter_mut()).enumerate() {
            let t_begin = idx * chunk_steps;
            s.spawn(move || {
                *meta = inverse_chunk(fft, inv_window, spec, frames, t_begin, chunk_steps, slot);
            });
        }
    });
    for (slot, (frame_min, ok)) in slots.iter().zip(ranges) {
        ensure!(ok, "MDX 输出无效");
        let dst_start = frame_min * 2;
        for (dst, &src) in pcm[dst_start..dst_start + slot.partial_pcm.len()]
            .iter_mut()
            .zip(&slot.partial_pcm)
        {
            *dst += src;
        }
    }
    Ok(())
}

/// 在当前后端运行一次 MDX 推理并直接从 ORT 输出张量执行并行 ISTFT，避免 8 MB 频谱复制
/// @param session - 当前模型会话
/// @param inverse - 逆向 FFT 计划
/// @param inv_window - 预乘 ISTFT 增益的周期 Hann 窗
/// @param workspace - 复用工作区
/// @param accelerated - 会话是否使用半精度
/// @returns 推理与逆变换是否成功完成
fn predict_and_invert(
    session: &mut Session,
    inverse: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    workspace: &mut Workspace,
    accelerated: bool,
) -> Result<()> {
    let chunk_steps = workspace.chunk_steps;
    if accelerated {
        let input = TensorRef::from_array_view((SHAPE, workspace.f16_input.as_slice()))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f16>()?;
        inverse_transform_slice(
            inverse,
            inv_window,
            slice,
            &mut workspace.pcm,
            &mut workspace.slots,
            chunk_steps,
        )
    } else {
        let input = TensorRef::from_array_view((SHAPE, workspace.f32_input.as_slice()))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f32>()?;
        inverse_transform_slice(
            inverse,
            inv_window,
            slice,
            &mut workspace.pcm,
            &mut workspace.slots,
            chunk_steps,
        )
    }
}

/// 加载独立运行库，按帧数前缀接收立体声窗口并返回等长人声
fn main() -> Result<()> {
    let root = env::args_os().nth(1).context("缺少人声分离目录")?;
    let root = Path::new(&root);
    let library = if cfg!(windows) {
        "onnxruntime.dll"
    } else if cfg!(target_os = "macos") {
        "libonnxruntime.1.23.2.dylib"
    } else {
        "libonnxruntime.so.1"
    };
    ort::init_from(root.join(library))?
        .with_telemetry(false)
        .commit();
    let path = root.join("UVR_MDXNET_9482.onnx");
    let mut accelerated = cfg!(any(windows, target_os = "macos"));
    let mut engine = session(&path, accelerated).or_else(|err| {
        if !accelerated {
            return Err(err);
        }
        eprintln!("加速初始化失败，改用 CPU: {err}");
        accelerated = false;
        session(&path, false)
    })?;
    let mut planner = FftPlanner::new();
    let forward = planner.plan_fft_forward(FFT);
    let inverse = planner.plan_fft_inverse(FFT);
    let scratch_len = forward
        .get_inplace_scratch_len()
        .max(inverse.get_inplace_scratch_len());
    // 选取整除 STEPS(256) 且为 TILE(16) 整数倍的并行度，预留核心避免抢占 UI 与音频线程
    let fft_threads = std::thread::available_parallelism()
        .map(|n| match n.get() {
            0..=2 => 1,
            3..=5 => 2,
            _ => 4,
        })
        .unwrap_or(2);
    let mut workspace = Workspace::new(scratch_len, fft_threads, accelerated);
    let half_window: Vec<f32> = (0..FFT)
        .map(|i| 0.5 * (0.5 - 0.5 * (i as f32 * std::f32::consts::TAU / FFT as f32).cos()))
        .collect();
    // 六倍重叠的 Hann 窗平方和为 2.25，1.035 为该模型的人声补偿
    let inv_window: Vec<f32> = (0..FFT)
        .map(|i| (0.5 - 0.5 * (i as f32 * std::f32::consts::TAU / FFT as f32).cos()) * ISTFT_GAIN)
        .collect();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut header = [0; 4];
    while input.read_exact(&mut header).is_ok() {
        let frames = u32::from_le_bytes(header) as usize;
        ensure!((1..=LIMIT).contains(&frames), "无效窗口长度");
        let byte_len = frames * 8;
        let sample_len = frames * 2;
        workspace.bytes.resize(byte_len, 0);
        input.read_exact(&mut workspace.bytes)?;
        workspace.pcm.resize(sample_len, 0.);
        for (dst, src) in workspace
            .pcm
            .iter_mut()
            .zip(workspace.bytes.as_chunks::<4>().0)
        {
            *dst = f32::from_le_bytes(*src);
        }
        let pcm_in = std::mem::take(&mut workspace.pcm);
        forward_transform(&forward, &half_window, &pcm_in, &mut workspace, accelerated);
        workspace.pcm = pcm_in;
        if let Err(error) =
            predict_and_invert(&mut engine, &inverse, &inv_window, &mut workspace, accelerated)
        {
            if accelerated {
                eprintln!("加速推理失败，改用 CPU: {error}");
                accelerated = false;
                drop(engine);
                engine = session(&path, false)?;
                workspace.switch_to_f32();
                // 从原始输入重新计算单精度频谱后走 CPU 兜底
                let mut pcm_retry = vec![0.; sample_len];
                for (dst, src) in pcm_retry
                    .iter_mut()
                    .zip(workspace.bytes.as_chunks::<4>().0)
                {
                    *dst = f32::from_le_bytes(*src);
                }
                forward_transform(&forward, &half_window, &pcm_retry, &mut workspace, false);
                workspace.pcm = pcm_retry;
                predict_and_invert(&mut engine, &inverse, &inv_window, &mut workspace, false)?;
            } else {
                return Err(error);
            }
        }
        for (dst, &v) in workspace
            .bytes
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(&workspace.pcm)
        {
            *dst = v.to_le_bytes();
        }
        output.write_all(&workspace.bytes)?;
        output.flush()?;
    }
    Ok(())
}
