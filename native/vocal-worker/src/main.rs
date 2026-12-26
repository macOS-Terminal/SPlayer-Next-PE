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

/// 跨窗口复用的频谱与变换缓冲，消除每片推理带来的高频大块内存分配与释放
struct Workspace {
    buf: Vec<Complex32>,
    scratch: Vec<Complex32>,
    spectrum: Vec<f32>,
    f16_input: Vec<f16>,
    bytes: Vec<u8>,
    pcm: Vec<f32>,
}

impl Workspace {
    /// 按最大单次变换需求一次性分配工作区
    /// @param scratch_len - FFT 就地计算所需的临时缓冲长度
    /// @returns 可复用的工作区实例
    fn new(scratch_len: usize) -> Self {
        Self {
            buf: vec![Complex32::default(); FFT],
            scratch: vec![Complex32::default(); scratch_len],
            spectrum: vec![0.; PLANE * 4],
            f16_input: Vec::new(),
            bytes: Vec::new(),
            pcm: Vec::new(),
        }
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

/// 在当前后端运行一次 MDX 预测，复用工作区缓冲并统一写回单精度复数频谱
/// @param session - 当前模型会话
/// @param workspace - 复用的输入输出工作区
/// @param accelerated - 会话是否使用半精度
/// @returns 推理是否成功完成
fn predict(session: &mut Session, workspace: &mut Workspace, accelerated: bool) -> Result<()> {
    if accelerated {
        if workspace.f16_input.len() != workspace.spectrum.len() {
            workspace.f16_input.resize(workspace.spectrum.len(), f16::ZERO);
        }
        for (dst, &src) in workspace.f16_input.iter_mut().zip(&workspace.spectrum) {
            *dst = f16::from_f32(src);
        }
        let input = TensorRef::from_array_view((SHAPE, workspace.f16_input.as_slice()))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f16>()?;
        ensure!(slice.len() == 4 * PLANE, "MDX 输出长度无效");
        for (dst, &src) in workspace.spectrum.iter_mut().zip(slice) {
            let v = src.to_f32();
            ensure!(v.is_finite(), "MDX 输出无效");
            *dst = v;
        }
    } else {
        let input = TensorRef::from_array_view((SHAPE, workspace.spectrum.as_slice()))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f32>()?;
        ensure!(
            slice.len() == 4 * PLANE && slice.iter().all(|x| x.is_finite()),
            "MDX 输出无效"
        );
        workspace.spectrum.copy_from_slice(slice);
    }
    Ok(())
}

/// 双声道打包单次复数正变换：预乘 0.5 的 Hann 窗省去频域拆包乘法，与独立双声道 STFT 数学等价
/// @param fft - 正向 FFT 计划
/// @param half_window - 预乘 0.5 的周期 Hann 窗
/// @param pcm - 交错立体声输入
/// @param workspace - 复用的 FFT 与频谱缓冲
fn forward_transform(
    fft: &Arc<dyn Fft<f32>>,
    half_window: &[f32],
    pcm: &[f32],
    workspace: &mut Workspace,
) {
    let frames = pcm.len() / 2;
    let buf = &mut workspace.buf;
    let scratch = &mut workspace.scratch;
    let spectrum = &mut workspace.spectrum;
    for t in 0..STEPS {
        let start = t * HOP;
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
        // k = 0 还原预乘系数 2.0，直接拆出左右声道直流分量
        let z0 = buf[0];
        spectrum[t] = 2.0 * z0.re;
        spectrum[PLANE + t] = 0.;
        spectrum[2 * PLANE + t] = 2.0 * z0.im;
        spectrum[3 * PLANE + t] = 0.;
        for k in 1..BINS {
            let z = buf[k];
            let z_conj = buf[FFT - k];
            let index_l = k * STEPS + t;
            let index_r = 2 * PLANE + index_l;
            spectrum[index_l] = z.re + z_conj.re;
            spectrum[index_l + PLANE] = z.im - z_conj.im;
            spectrum[index_r] = z.im + z_conj.im;
            spectrum[index_r + PLANE] = z_conj.re - z.re;
        }
    }
}

/// 双声道打包单次复数逆变换并重叠相加：预乘增益窗省去逐采样乘法，与独立双声道 ISTFT 数学等价
/// @param fft - 逆向 FFT 计划
/// @param inv_window - 预乘 ISTFT 增益的周期 Hann 窗
/// @param pcm - 交错立体声人声输出（调用前需清零）
/// @param workspace - 复用的 FFT 与频谱缓冲
fn inverse_transform(
    fft: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    pcm: &mut [f32],
    workspace: &mut Workspace,
) {
    let frames = pcm.len() / 2;
    let buf = &mut workspace.buf;
    let scratch = &mut workspace.scratch;
    let spectrum = &workspace.spectrum;
    for t in 0..STEPS {
        buf.fill(Complex32::default());
        buf[0] = Complex32::new(
            spectrum[t] - spectrum[3 * PLANE + t],
            spectrum[PLANE + t] + spectrum[2 * PLANE + t],
        );
        for k in 1..BINS {
            let index_l = k * STEPS + t;
            let index_r = 2 * PLANE + index_l;
            let rl = spectrum[index_l];
            let il = spectrum[index_l + PLANE];
            let rr = spectrum[index_r];
            let ir = spectrum[index_r + PLANE];
            buf[k] = Complex32::new(rl - ir, il + rr);
            buf[FFT - k] = Complex32::new(rl + ir, rr - il);
        }
        fft.process_with_scratch(buf, scratch);
        let start = t * HOP;
        for (i, v) in buf.iter().enumerate() {
            let frame = (start + i).wrapping_sub(PAD);
            if frame < frames {
                let scale = inv_window[i];
                pcm[frame * 2] += v.re * scale;
                pcm[frame * 2 + 1] += v.im * scale;
            }
        }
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
    let mut workspace = Workspace::new(scratch_len);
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
        let pcm = std::mem::take(&mut workspace.pcm);
        forward_transform(&forward, &half_window, &pcm, &mut workspace);
        workspace.pcm = pcm;
        if let Err(error) = predict(&mut engine, &mut workspace, accelerated) {
            if accelerated {
                eprintln!("加速推理失败，改用 CPU: {error}");
                accelerated = false;
                drop(engine);
                engine = session(&path, false)?;
                predict(&mut engine, &mut workspace, false)?;
            } else {
                return Err(error);
            }
        }
        let mut pcm = std::mem::take(&mut workspace.pcm);
        pcm.fill(0.);
        inverse_transform(&inverse, &inv_window, &mut pcm, &mut workspace);
        for (dst, &v) in workspace
            .bytes
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(&pcm)
        {
            *dst = v.to_le_bytes();
        }
        workspace.pcm = pcm;
        output.write_all(&workspace.bytes)?;
        output.flush()?;
    }
    Ok(())
}
