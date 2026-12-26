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

/// 跨窗口复用的单线程工作区，避免逐片分配与多线程缓冲膨胀
struct Workspace {
    buf: Vec<Complex32>,
    scratch: Vec<Complex32>,
    f16_input: Vec<f16>,
    f32_input: Vec<f32>,
    bytes: Vec<u8>,
    pcm: Vec<f32>,
}

impl Workspace {
    /// 按当前精度路径一次性分配复用缓冲
    /// @param scratch_len - FFT 就地计算所需的临时缓冲长度
    /// @param accelerated - 是否使用半精度加速路径
    /// @returns 可跨窗口复用的工作区实例
    fn new(scratch_len: usize, accelerated: bool) -> Self {
        Self {
            buf: vec![Complex32::default(); FFT],
            scratch: vec![Complex32::default(); scratch_len],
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
        }
    }

    /// 加速路径回退至 CPU 时切换为单精度输入并释放半精度缓冲
    fn switch_to_f32(&mut self) {
        if self.f32_input.len() != 4 * PLANE {
            self.f32_input.resize(4 * PLANE, 0.);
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

/// 计算兼顾响应速度与低 CPU 占用的推理线程数，对齐 MDX 2 的幂张量划分并避开超线程争抢
/// @param accelerated - 是否启用 GPU/NPU 平台加速
/// @returns ORT 算子内并行线程数
fn optimal_intra_threads(accelerated: bool) -> usize {
    if accelerated {
        return 2;
    }
    let logical = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    if logical <= 3 {
        2
    } else {
        4
    }
}

/// 创建平台执行提供器列表，禁用 CPU Arena 内存池以防止常驻内存膨胀至 1 GB 以上
/// @param accelerated - 是否启用平台硬件加速
/// @returns 按优先级排列的执行提供器
fn build_providers(accelerated: bool) -> Vec<ep::ExecutionProviderDispatch> {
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
    providers.push(ep::CPU::default().with_arena_allocator(false).build());
    providers
}

/// 构造带全图优化、非空转与次正规数归零的会话构建器
/// @param accelerated - 是否启用平台硬件加速
/// @returns 配置完成的会话构建器
fn build_session_builder(accelerated: bool) -> Result<ort::session::builder::SessionBuilder> {
    Ok(Session::builder()?
        .with_optimization_level(GraphOptimizationLevel::Level3)?
        .with_intra_threads(optimal_intra_threads(accelerated))?
        .with_inter_threads(1)?
        .with_memory_pattern(false)?
        .with_config_entry("session.intra_op.allow_spinning", "0")?
        .with_config_entry("session.set_denormal_as_zero", "1")?
        .with_execution_providers(build_providers(accelerated))?)
}

/// 按平台创建推理会话，加速模式优先直读磁盘半精度缓存
/// @param path - 原始模型路径
/// @param accelerated - 是否启用平台加速和半精度
/// @returns 初始化完成的会话
fn session(path: &Path, accelerated: bool) -> Result<Session> {
    let builder = build_session_builder(accelerated)?;
    if accelerated {
        let cached = half_cache_path(path);
        if is_half_cache_valid(path, &cached) {
            if let Ok(loaded) = builder.commit_from_file(&cached) {
                return Ok(loaded);
            }
            let _ = fs::remove_file(&cached);
            let bytes = half_model(path)?;
            write_half_cache(&cached, &bytes);
            return Ok(build_session_builder(true)?.commit_from_memory(&bytes)?);
        }
        let bytes = half_model(path)?;
        write_half_cache(&cached, &bytes);
        Ok(builder.commit_from_memory(&bytes)?)
    } else {
        Ok(builder.commit_from_file(path)?)
    }
}

/// 读取模型输出切片中的标量并转为 f32，供 f16/f32 统一逆变换复用
trait SpecElem: Copy {
    fn to_f32_value(self) -> f32;
}

impl SpecElem for f16 {
    #[inline(always)]
    fn to_f32_value(self) -> f32 {
        self.to_f32()
    }
}

impl SpecElem for f32 {
    #[inline(always)]
    fn to_f32_value(self) -> f32 {
        self
    }
}

/// 双声道打包正向 STFT（单次复数 FFT 同步算完左右声道，与上游逐通道变换数学等价）
/// @param fft - 正向 FFT 计划
/// @param half_window - 预乘 0.5 的周期 Hann 窗
/// @param pcm - 交错立体声输入
/// @param workspace - 复用的变换与张量工作区
/// @param accelerated - 为真时直接量化为 f16
fn forward_transform(
    fft: &Arc<dyn Fft<f32>>,
    half_window: &[f32],
    pcm: &[f32],
    workspace: &mut Workspace,
    accelerated: bool,
) {
    let frames = pcm.len() / 2;
    let buf = &mut workspace.buf;
    let scratch = &mut workspace.scratch;
    if accelerated {
        workspace.f16_input.fill(f16::ZERO);
    } else {
        workspace.f32_input.fill(0.);
    }
    for t in 0..STEPS {
        let start = t * HOP;
        if start >= frames + PAD || start + FFT <= PAD {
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
        if accelerated {
            let spec = &mut workspace.f16_input;
            spec[t] = f16::from_f32(2.0 * z0.re);
            spec[2 * PLANE + t] = f16::from_f32(2.0 * z0.im);
            for k in 1..BINS {
                let z = buf[k];
                let z_conj = buf[FFT - k];
                let idx = k * STEPS + t;
                spec[idx] = f16::from_f32(z.re + z_conj.re);
                spec[PLANE + idx] = f16::from_f32(z.im - z_conj.im);
                spec[2 * PLANE + idx] = f16::from_f32(z.im + z_conj.im);
                spec[3 * PLANE + idx] = f16::from_f32(z_conj.re - z.re);
            }
        } else {
            let spec = &mut workspace.f32_input;
            spec[t] = 2.0 * z0.re;
            spec[2 * PLANE + t] = 2.0 * z0.im;
            for k in 1..BINS {
                let z = buf[k];
                let z_conj = buf[FFT - k];
                let idx = k * STEPS + t;
                spec[idx] = z.re + z_conj.re;
                spec[PLANE + idx] = z.im - z_conj.im;
                spec[2 * PLANE + idx] = z.im + z_conj.im;
                spec[3 * PLANE + idx] = z_conj.re - z.re;
            }
        }
    }
}

/// 双声道打包逆向 ISTFT 与重叠相加（零中间频谱拷贝，直流分量与上游逐声道 IFFT 严格一致）
/// @param fft - 逆向 FFT 计划
/// @param inv_window - 预乘 ISTFT 增益的周期 Hann 窗
/// @param spec - ORT 零拷贝输出频谱切片
/// @param pcm - 交错立体声人声输出缓冲
/// @param buf - 复数 FFT 工作缓冲
/// @param scratch - FFT 就地临时缓冲
/// @returns 所有频谱有限且重建成功时返回 Ok
fn inverse_transform_slice<T: SpecElem>(
    fft: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    spec: &[T],
    pcm: &mut [f32],
    buf: &mut [Complex32],
    scratch: &mut [Complex32],
) -> Result<()> {
    ensure!(
        spec.len() == 4 * PLANE && spec.iter().all(|x| x.to_f32_value().is_finite()),
        "MDX 输出无效"
    );
    let frames = pcm.len() / 2;
    pcm.fill(0.);
    for t in 0..STEPS {
        let start = t * HOP;
        if start >= frames + PAD || start + FFT <= PAD {
            continue;
        }
        buf.fill(Complex32::default());
        // 直流项仅取左右声道实部，与上游逐通道 IFFT 取实部完全一致，避免声道间串扰
        buf[0] = Complex32::new(
            spec[t].to_f32_value(),
            spec[2 * PLANE + t].to_f32_value(),
        );
        for k in 1..BINS {
            let idx = k * STEPS + t;
            let rl = spec[idx].to_f32_value();
            let il = spec[PLANE + idx].to_f32_value();
            let rr = spec[2 * PLANE + idx].to_f32_value();
            let ir = spec[3 * PLANE + idx].to_f32_value();
            buf[k] = Complex32::new(rl - ir, il + rr);
            buf[FFT - k] = Complex32::new(rl + ir, rr - il);
        }
        fft.process_with_scratch(buf, scratch);
        for (i, v) in buf.iter().enumerate() {
            let frame = (start + i).wrapping_sub(PAD);
            if frame < frames {
                let scale = inv_window[i];
                pcm[frame * 2] += v.re * scale;
                pcm[frame * 2 + 1] += v.im * scale;
            }
        }
    }
    Ok(())
}

/// 在当前后端运行一次 MDX 推理并直接从 ORT 输出张量执行逆变换，避免中间频谱拷贝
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
    if accelerated {
        let input = TensorRef::from_array_view((SHAPE, workspace.f16_input.as_slice()))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f16>()?;
        inverse_transform_slice(
            inverse,
            inv_window,
            slice,
            &mut workspace.pcm,
            &mut workspace.buf,
            &mut workspace.scratch,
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
            &mut workspace.buf,
            &mut workspace.scratch,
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
    let mut workspace = Workspace::new(scratch_len, accelerated);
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
