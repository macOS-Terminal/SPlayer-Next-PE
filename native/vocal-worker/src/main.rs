use anyhow::{ensure, Context, Result};
use half::f16;
use onnx_protobuf::{tensor_proto::DataType, Message, ModelProto};
use ort::{
    ep,
    session::{builder::GraphOptimizationLevel, Session},
    value::TensorRef,
};
use rustfft::{num_complex::Complex32, Fft, FftPlanner};
#[cfg(target_os = "linux")]
use std::time::Instant;
use std::{
    collections::HashMap,
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

const FFT: usize = 6144;
const HOP: usize = 1024;
const BINS: usize = 2048;
const MAX_STEPS: usize = 256;
const MIN_STEPS: usize = 64;
const STEP_ALIGN: usize = 32;
const PAD: usize = FFT / 2 + 4096;
const LIMIT: usize = (MAX_STEPS - 1) * HOP - 8192;
const MAX_PLANE: usize = BINS * MAX_STEPS;
const ISTFT_GAIN: f32 = 1.035 / FFT as f32 / 2.25;

/// 跨窗口复用的工作区，按最大步长一次性分配，避免逐片堆分配与多线程缓冲膨胀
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
                vec![f16::ZERO; 4 * MAX_PLANE]
            } else {
                Vec::new()
            },
            f32_input: if accelerated {
                Vec::new()
            } else {
                vec![0.; 4 * MAX_PLANE]
            },
            bytes: Vec::new(),
            pcm: Vec::new(),
        }
    }

    /// 加速路径回退至 CPU 时切换为单精度输入并释放半精度缓冲
    fn switch_to_f32(&mut self) {
        if self.f32_input.len() != 4 * MAX_PLANE {
            self.f32_input.resize(4 * MAX_PLANE, 0.);
        }
        self.f16_input = Vec::new();
    }
}

/// 根据待分离立体声帧数计算所需的最小 STFT 时间步（按 U-Net 五级下采样对齐至 32 的倍数）
/// 使首片极速启播窗口与曲尾短片自动使用 T=64/96/128/160，显著降低启播等待与无效算力
/// @param frames - 输入立体声采样帧数
/// @param accelerated - 硬件加速路径保持固定 256 步，避免着色器重编译
/// @returns 本次推理使用的 STFT 时间步数
fn select_steps(frames: usize, accelerated: bool) -> usize {
    if accelerated {
        return MAX_STEPS;
    }
    let needed = (frames + 8192).div_ceil(HOP) + 1;
    let aligned = needed.div_ceil(STEP_ALIGN) * STEP_ALIGN;
    aligned.clamp(MIN_STEPS, MAX_STEPS)
}

/// 解码小端序单精度原始权重切片
/// @param raw - ONNX TensorProto 的 raw_data 字节切片
/// @returns 单精度浮点权重数组
fn decode_f32_tensor(raw: &[u8]) -> Vec<f32> {
    raw.as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect()
}

/// 编码单精度权重数组为小端序字节
/// @param values - 单精度浮点权重切片
/// @returns 序列化后的 raw_data 字节数组
fn encode_f32_tensor(values: &[f32]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_le_bytes()).collect()
}

/// 在单精度下将 Conv/ConvTranspose 与紧随的单消费者 BatchNormalization 精确融合
/// 避免半精度量化方差带来的精度损失并减少运行时核函数派发次数
/// @param graph - 待就地优化的 MDX 计算图
fn fold_conv_bn(graph: &mut onnx_protobuf::GraphProto) {
    let init_idx: HashMap<String, usize> = graph
        .initializer
        .iter()
        .enumerate()
        .map(|(i, t)| (t.name.clone(), i))
        .collect();
    let mut consumers: HashMap<String, usize> = HashMap::new();
    let mut producer: HashMap<String, usize> = HashMap::new();
    for (i, node) in graph.node.iter().enumerate() {
        for inp in &node.input {
            *consumers.entry(inp.clone()).or_insert(0) += 1;
        }
        for out in &node.output {
            producer.insert(out.clone(), i);
        }
    }
    let mut removed = vec![false; graph.node.len()];
    for i in 0..graph.node.len() {
        if graph.node[i].op_type != "BatchNormalization" || graph.node[i].input.len() < 5 {
            continue;
        }
        let x_name = graph.node[i].input[0].clone();
        if consumers.get(&x_name).copied().unwrap_or(0) != 1 {
            continue;
        }
        let Some(&ci) = producer.get(&x_name) else {
            continue;
        };
        let op = graph.node[ci].op_type.clone();
        if (op != "Conv" && op != "ConvTranspose") || graph.node[ci].input.len() < 2 {
            continue;
        }
        let w_name = graph.node[ci].input[1].clone();
        let b_name_opt = graph.node[ci]
            .input
            .get(2)
            .cloned()
            .filter(|s| !s.is_empty());
        let scale_name = graph.node[i].input[1].clone();
        let bias_name = graph.node[i].input[2].clone();
        let mean_name = graph.node[i].input[3].clone();
        let var_name = graph.node[i].input[4].clone();
        let eps = graph.node[i]
            .attribute
            .iter()
            .find(|a| a.name == "epsilon")
            .map(|a| a.f)
            .unwrap_or(1e-5);
        let (Some(&wi), Some(&si), Some(&bi), Some(&mi), Some(&vi)) = (
            init_idx.get(&w_name),
            init_idx.get(&scale_name),
            init_idx.get(&bias_name),
            init_idx.get(&mean_name),
            init_idx.get(&var_name),
        ) else {
            continue;
        };
        let scale = decode_f32_tensor(&graph.initializer[si].raw_data);
        let bn_b = decode_f32_tensor(&graph.initializer[bi].raw_data);
        let mean = decode_f32_tensor(&graph.initializer[mi].raw_data);
        let var = decode_f32_tensor(&graph.initializer[vi].raw_data);
        let c_out = scale.len();
        if c_out == 0 || bn_b.len() != c_out || mean.len() != c_out || var.len() != c_out {
            continue;
        }
        let mut w = decode_f32_tensor(&graph.initializer[wi].raw_data);
        let dims = graph.initializer[wi].dims.clone();
        let mut conv_b = b_name_opt
            .as_ref()
            .and_then(|name| init_idx.get(name))
            .map(|&idx| decode_f32_tensor(&graph.initializer[idx].raw_data))
            .unwrap_or_else(|| vec![0.; c_out]);
        if conv_b.len() != c_out {
            continue;
        }
        let inv_std: Vec<f32> = (0..c_out)
            .map(|c| scale[c] / (var[c] + eps).sqrt())
            .collect();
        if op == "Conv" {
            let stride = w.len() / c_out;
            for c in 0..c_out {
                let s = inv_std[c];
                for j in 0..stride {
                    w[c * stride + j] *= s;
                }
            }
        } else {
            let c_in = dims.first().copied().unwrap_or(0) as usize;
            let c_out_g = dims.get(1).copied().unwrap_or(0) as usize;
            if c_in == 0 || c_out_g != c_out {
                continue;
            }
            let spatial = w.len() / (c_in * c_out);
            for ci_idx in 0..c_in {
                for c in 0..c_out {
                    let s = inv_std[c];
                    let base = (ci_idx * c_out + c) * spatial;
                    for j in 0..spatial {
                        w[base + j] *= s;
                    }
                }
            }
        }
        for c in 0..c_out {
            conv_b[c] = (conv_b[c] - mean[c]) * inv_std[c] + bn_b[c];
        }
        graph.initializer[wi].raw_data = encode_f32_tensor(&w);
        if let Some(ref b_name) = b_name_opt {
            if let Some(&cbi) = init_idx.get(b_name) {
                graph.initializer[cbi].raw_data = encode_f32_tensor(&conv_b);
            }
        } else {
            graph.initializer[bi].raw_data = encode_f32_tensor(&conv_b);
            if graph.node[ci].input.len() >= 3 {
                graph.node[ci].input[2] = bias_name;
            } else {
                graph.node[ci].input.push(bias_name);
            }
        }
        graph.node[ci].output[0] = graph.node[i].output[0].clone();
        removed[i] = true;
    }
    let mut kept = Vec::with_capacity(graph.node.len());
    for (i, node) in graph.node.drain(..).enumerate() {
        if !removed[i] {
            kept.push(node);
        }
    }
    graph.node = kept;
}

/// 消除 MDX 首尾两条 67 MB Transpose(0, 1, 3, 2) 节点：
/// 首层 1x1 卷积与末层 1x1 卷积均与空间转置严格可交换，移除后直接以 [1, 4, T, 2048] 布局运行
/// 在保持数学零误差的同时消除运行时转置开销，并使 STFT/ISTFT 内存读写连续缓存友好
/// @param graph - 待就地优化的 MDX 计算图
/// @returns 成功移除成对转置节点时返回 true
fn strip_io_transposes(graph: &mut onnx_protobuf::GraphProto) -> bool {
    let mut removed = vec![false; graph.node.len()];
    let mut remaps: HashMap<String, String> = HashMap::new();
    let mut count = 0usize;
    for i in 0..graph.node.len() {
        if graph.node[i].op_type == "Transpose"
            && graph.node[i].input.len() == 1
            && graph.node[i].output.len() == 1
        {
            remaps.insert(
                graph.node[i].output[0].clone(),
                graph.node[i].input[0].clone(),
            );
            removed[i] = true;
            count += 1;
        }
    }
    if count != 2 {
        return false;
    }
    for (i, node) in graph.node.iter_mut().enumerate() {
        if removed[i] {
            continue;
        }
        for inp in &mut node.input {
            if let Some(src) = remaps.get(inp) {
                *inp = src.clone();
            }
        }
    }
    let mut kept = Vec::with_capacity(graph.node.len() - count);
    for (i, node) in graph.node.drain(..).enumerate() {
        if !removed[i] {
            kept.push(node);
        }
    }
    graph.node = kept;
    true
}

/// 在单精度下融合 Conv+BN 并移除首尾转置后，将固定 MDX 图转为半精度 [1, 4, 256, 2048] 供硬件加速使用
/// @param path - 已通过摘要检查的原始模型
/// @returns 可直接创建加速会话的半精度模型与是否启用免转置布局
fn half_model(path: &Path) -> Result<(Vec<u8>, bool)> {
    let mut model = ModelProto::parse_from_bytes(&fs::read(path)?)?;
    let graph = model.graph.as_mut().context("缺少 MDX 图")?;
    fold_conv_bn(graph);
    let transposed = strip_io_transposes(graph);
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
        let shape = ty.shape.mut_or_insert_default();
        if shape.dim.len() >= 4 {
            shape.dim[0].set_dim_value(1);
            shape.dim[1].set_dim_value(4);
            if transposed {
                shape.dim[2].set_dim_value(MAX_STEPS as i64);
                shape.dim[3].set_dim_value(BINS as i64);
            } else {
                shape.dim[2].set_dim_value(BINS as i64);
                shape.dim[3].set_dim_value(MAX_STEPS as i64);
            }
        }
    }
    Ok((model.write_to_bytes()?, transposed))
}

/// 校验磁盘派生优化模型缓存是否新鲜可用
/// @param source - 原始单精度模型路径
/// @param cached - 派生的优化模型缓存路径
/// @returns 缓存完整且不旧于原模型时返回真
fn is_model_cache_valid(source: &Path, cached: &Path) -> bool {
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

/// 原子写入派生模型缓存并清理旧版本派生文件，跳过后续启动时的 Protobuf 解析与图优化开销
/// @param cached - 派生模型目标路径
/// @param bytes - 序列化后的模型字节
fn write_model_cache(cached: &Path, bytes: &[u8]) {
    let file_name = cached
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "model.cache.onnx".to_string());
    let tmp = cached.with_file_name(format!("{file_name}.{}.tmp", std::process::id()));
    if fs::write(&tmp, bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return;
    }
    let _ = fs::remove_file(cached);
    if fs::rename(&tmp, cached).is_err() {
        let _ = fs::remove_file(&tmp);
    }
    for legacy_name in [
        "UVR_MDXNET_9482.fp16.onnx",
        "UVR_MDXNET_9482.fp16.v2.onnx",
        "UVR_MDXNET_9482.cpu.v1.onnx",
    ] {
        let legacy = cached.with_file_name(legacy_name);
        if legacy != cached && legacy.exists() {
            let _ = fs::remove_file(&legacy);
        }
    }
}

/// 构造免转置半精度模型缓存路径
/// @param source - 原始模型路径
/// @returns 同目录下的半精度缓存文件路径
fn half_cache_path(source: &Path) -> PathBuf {
    source.with_file_name("UVR_MDXNET_9482.fp16.v3.onnx")
}

/// 构造免转置动态时间步 CPU 模型缓存路径
/// @param source - 原始模型路径
/// @returns 同目录下的 CPU 优化模型缓存路径
fn cpu_cache_path(source: &Path) -> PathBuf {
    source.with_file_name("UVR_MDXNET_9482.cpu.v2.onnx")
}

/// 估算当前主机的物理核心数：在 Linux 通过 sysfs 精确去重 (package_id, core_id)，
/// 在 x86_64 Windows/macOS 上按 SMT 折算物理核，避免超线程在 AVX2 卷积中互抢 FMA 端口与 L1/L2 缓存
/// @returns 估算或实测的物理核心数（至少为 1）
fn physical_cpu_cores() -> usize {
    let logical = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    #[cfg(target_os = "linux")]
    {
        let mut pairs = std::collections::HashSet::new();
        if let Ok(entries) = fs::read_dir("/sys/devices/system/cpu") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if !name.starts_with("cpu") || !name[3..].bytes().all(|b| b.is_ascii_digit()) {
                    continue;
                }
                let topo = entry.path().join("topology");
                if let (Ok(pkg), Ok(core)) = (
                    fs::read_to_string(topo.join("physical_package_id")),
                    fs::read_to_string(topo.join("core_id")),
                ) {
                    pairs.insert((pkg.trim().to_string(), core.trim().to_string()));
                }
            }
        }
        if !pairs.is_empty() {
            return pairs.len();
        }
    }
    #[cfg(any(target_arch = "x86_64", target_arch = "x86"))]
    {
        if logical >= 4 && logical % 2 == 0 {
            return (logical / 2).max(2);
        }
    }
    logical
}

/// 读取线程数配置：优先尊重父进程传入的 VOCAL_INTRA_THREADS（供多进程池按物理核精准切分），
/// 否则默认对齐物理核心数（4 核本机实测 4T 较 6T 提速 ~15%、首片提速 ~25%），高性能多核电脑由池并发扩展
/// @param accelerated - 是否启用 GPU/NPU 平台加速
/// @returns ORT 算子内并行线程数
fn optimal_intra_threads(accelerated: bool) -> usize {
    if accelerated {
        return 2;
    }
    let logical = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    if let Ok(raw) = env::var("VOCAL_INTRA_THREADS") {
        if let Ok(parsed) = raw.trim().parse::<usize>() {
            return parsed.clamp(1, logical);
        }
    }
    physical_cpu_cores().clamp(2, 8)
}

/// 判断是否启用 ORT 线程自旋：单进程独占高吞吐时自旋提速，多进程并发池下关闭自旋避免互抢核
/// @param accelerated - 是否启用硬件加速
/// @returns 自旋开关配置值
fn intra_spinning_flag(accelerated: bool) -> &'static str {
    if accelerated {
        return "0";
    }
    if let Ok(raw) = env::var("VOCAL_SPINNING") {
        if raw.trim() == "0" {
            return "0";
        }
        if raw.trim() == "1" {
            return "1";
        }
    }
    "1"
}

/// 构建 CPU 单精度优化模型：折叠 Conv+BN、移除首尾 67 MB Transpose 并将时间维设为动态符号，
/// 使单会话同时支持 670ms 级 T=96 首片极速启播与高吞吐 T=256 稳态分离
/// @param path - 原始模型路径
/// @returns 优化后的模型字节及是否启用免转置布局
fn cpu_model(path: &Path) -> Result<(Vec<u8>, bool)> {
    let mut model = ModelProto::parse_from_bytes(&fs::read(path)?)?;
    let graph = model.graph.as_mut().context("缺少 MDX 图")?;
    fold_conv_bn(graph);
    let transposed = strip_io_transposes(graph);
    for port in graph.input.iter_mut().chain(&mut graph.output) {
        let shape = port
            .type_
            .as_mut()
            .context("缺少 MDX 接口类型")?
            .mut_tensor_type()
            .shape
            .mut_or_insert_default();
        if shape.dim.len() >= 4 {
            shape.dim[0].set_dim_value(1);
            shape.dim[1].set_dim_value(4);
            if transposed {
                shape.dim[2].set_dim_param("time_steps".to_string());
                shape.dim[3].set_dim_value(BINS as i64);
            } else {
                shape.dim[2].set_dim_value(BINS as i64);
                shape.dim[3].set_dim_param("time_steps".to_string());
            }
        }
    }
    Ok((model.write_to_bytes()?, transposed))
}

/// 在 Linux 下检测是否存在独立显卡；仅含核显（如 Intel UHD）时禁用 GPU 推理，避免抢占合成队列导致界面掉帧
/// @returns 检测到独立显卡（NVIDIA/AMD dGPU/Intel 独显）时返回 true
#[cfg(target_os = "linux")]
fn has_discrete_linux_gpu() -> bool {
    let Ok(entries) = fs::read_dir("/sys/class/drm") else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("card") || name.contains('-') {
            continue;
        }
        let dev = entry.path().join("device");
        let vendor = fs::read_to_string(dev.join("vendor"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if vendor == "0x10de" {
            return true;
        }
        let boot_vga = fs::read_to_string(dev.join("boot_vga"))
            .unwrap_or_default()
            .trim()
            .to_string();
        if vendor == "0x1002" {
            let vram = fs::read_to_string(dev.join("mem_info_vram_total"))
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            if boot_vga == "0" || vram >= 2 * 1024 * 1024 * 1024 {
                return true;
            }
        }
        if vendor == "0x8086" && (boot_vga == "0" || dev.join("lmem_total_bytes").exists()) {
            return true;
        }
    }
    false
}

/// 创建平台执行提供器列表：CPU 路径启用 Arena 复用分配器消除逐算子 malloc 抖动并显著提速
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
        #[cfg(target_os = "linux")]
        {
            providers.push(ep::CUDA::default().build());
            providers.push(
                ep::WebGPU::default()
                    .with_preferred_layout(ep::webgpu::PreferredLayout::NHWC)
                    .with_storage_buffer_cache_mode(ep::webgpu::BufferCacheMode::Bucket)
                    .build()
                    .error_on_failure(),
            );
        }
    }
    providers.push(
        ep::CPU::default()
            .with_arena_allocator(!accelerated)
            .build(),
    );
    providers
}

/// 构造带全图优化、CPU Arena 复用、按需自旋与次正规数归零的会话构建器
/// @param accelerated - 是否启用平台硬件加速
/// @returns 配置完成的会话构建器
fn build_session_builder(accelerated: bool) -> Result<ort::session::builder::SessionBuilder> {
    Ok(Session::builder()?
        .with_optimization_level(GraphOptimizationLevel::Level3)?
        .with_intra_threads(optimal_intra_threads(accelerated))?
        .with_inter_threads(1)?
        // CPU 路径支持动态 T=64..256，关闭静态 memory_pattern 并配合 CPU Arena 复用缓冲以兼容变长输入且保持高速
        .with_memory_pattern(false)?
        .with_config_entry(
            "session.intra_op.allow_spinning",
            intra_spinning_flag(accelerated),
        )?
        .with_config_entry("session.set_denormal_as_zero", "1")?
        .with_execution_providers(build_providers(accelerated))?)
}

/// 按平台创建推理会话，加速模式直读免转置半精度缓存，CPU 模式直读免转置动态步长缓存
/// @param path - 原始模型路径
/// @param accelerated - 是否启用平台加速和半精度
/// @returns 初始化完成的会话与是否采用 [1, 4, T, 2048] 免转置输入布局
fn session(path: &Path, accelerated: bool) -> Result<(Session, bool)> {
    let builder = build_session_builder(accelerated)?;
    if accelerated {
        let cached = half_cache_path(path);
        if is_model_cache_valid(path, &cached) {
            if let Ok(loaded) = builder.commit_from_file(&cached) {
                return Ok((loaded, true));
            }
            let _ = fs::remove_file(&cached);
            let (bytes, transposed) = half_model(path)?;
            if transposed {
                write_model_cache(&cached, &bytes);
            }
            return Ok((
                build_session_builder(true)?.commit_from_memory(&bytes)?,
                transposed,
            ));
        }
        let (bytes, transposed) = half_model(path)?;
        if transposed {
            write_model_cache(&cached, &bytes);
        }
        Ok((builder.commit_from_memory(&bytes)?, transposed))
    } else {
        let cached = cpu_cache_path(path);
        if is_model_cache_valid(path, &cached) {
            if let Ok(loaded) = builder.commit_from_file(&cached) {
                return Ok((loaded, true));
            }
            let _ = fs::remove_file(&cached);
            if let Ok((bytes, transposed)) = cpu_model(path) {
                if transposed {
                    write_model_cache(&cached, &bytes);
                }
                return Ok((
                    build_session_builder(false)?.commit_from_memory(&bytes)?,
                    transposed,
                ));
            }
            return Ok((build_session_builder(false)?.commit_from_file(path)?, false));
        }
        match cpu_model(path) {
            Ok((bytes, transposed)) => {
                if transposed {
                    write_model_cache(&cached, &bytes);
                }
                Ok((builder.commit_from_memory(&bytes)?, transposed))
            }
            Err(_) => Ok((builder.commit_from_file(path)?, false)),
        }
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

/// 多线程分段并行正向 STFT（针对免转置连续布局 [1, 4, steps, BINS]，各线程写入互不重叠行区零锁零拷贝）
/// @param fft - 正向 FFT 计划
/// @param half_window - 预乘 0.5 的周期 Hann 窗
/// @param pcm - 交错立体声输入
/// @param workspace - 复用的变换与张量工作区
/// @param steps - 本次推理使用的 STFT 时间步数
/// @param accelerated - 为真时直接量化为 f16
/// @param transposed - 为真时输出连续频率优先布局 [1, 4, steps, BINS]
/// @param fft_threads - STFT 并行线程数
#[allow(clippy::too_many_arguments)]
fn forward_transform(
    fft: &Arc<dyn Fft<f32>>,
    half_window: &[f32],
    pcm: &[f32],
    workspace: &mut Workspace,
    steps: usize,
    accelerated: bool,
    transposed: bool,
    fft_threads: usize,
) {
    let frames = pcm.len() / 2;
    let plane = BINS * steps;
    let total = 4 * plane;
    if !accelerated && transposed && fft_threads > 1 && steps >= 64 {
        let scratch_len = workspace.scratch.len();
        let spec = &mut workspace.f32_input[..total];
        let (p0, rest) = spec.split_at_mut(plane);
        let (p1, rest) = rest.split_at_mut(plane);
        let (p2, p3) = rest.split_at_mut(plane);
        let chunk_steps = steps.div_ceil(fft_threads);
        let chunk_elems = chunk_steps * BINS;
        std::thread::scope(|scope| {
            let mut c0 = p0.chunks_mut(chunk_elems);
            let mut c1 = p1.chunks_mut(chunk_elems);
            let mut c2 = p2.chunks_mut(chunk_elems);
            let mut c3 = p3.chunks_mut(chunk_elems);
            for chunk_idx in 0..fft_threads {
                let (Some(s0), Some(s1), Some(s2), Some(s3)) =
                    (c0.next(), c1.next(), c2.next(), c3.next())
                else {
                    break;
                };
                let t_start = chunk_idx * chunk_steps;
                let t_count = s0.len() / BINS;
                let fft = Arc::clone(fft);
                scope.spawn(move || {
                    let mut buf = vec![Complex32::default(); FFT];
                    let mut scratch = vec![Complex32::default(); scratch_len];
                    for local_t in 0..t_count {
                        let t = t_start + local_t;
                        let row = local_t * BINS;
                        let r0 = &mut s0[row..row + BINS];
                        let r1 = &mut s1[row..row + BINS];
                        let r2 = &mut s2[row..row + BINS];
                        let r3 = &mut s3[row..row + BINS];
                        let start = t * HOP;
                        if start >= frames + PAD || start + FFT <= PAD {
                            r0.fill(0.);
                            r1.fill(0.);
                            r2.fill(0.);
                            r3.fill(0.);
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
                        fft.process_with_scratch(&mut buf, &mut scratch);
                        let z0 = buf[0];
                        r0[0] = 2.0 * z0.re;
                        r1[0] = 0.;
                        r2[0] = 2.0 * z0.im;
                        r3[0] = 0.;
                        for k in 1..BINS {
                            let z = buf[k];
                            let z_conj = buf[FFT - k];
                            r0[k] = z.re + z_conj.re;
                            r1[k] = z.im - z_conj.im;
                            r2[k] = z.im + z_conj.im;
                            r3[k] = z_conj.re - z.re;
                        }
                    }
                });
            }
        });
        return;
    }
    let buf = &mut workspace.buf;
    let scratch = &mut workspace.scratch;
    if accelerated {
        workspace.f16_input[..total].fill(f16::ZERO);
    } else {
        workspace.f32_input[..total].fill(0.);
    }
    for t in 0..steps {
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
            let spec = &mut workspace.f16_input[..total];
            if transposed {
                let row = t * BINS;
                let (p0, rest) = spec.split_at_mut(plane);
                let (p1, rest) = rest.split_at_mut(plane);
                let (p2, p3) = rest.split_at_mut(plane);
                let r0 = &mut p0[row..row + BINS];
                let r1 = &mut p1[row..row + BINS];
                let r2 = &mut p2[row..row + BINS];
                let r3 = &mut p3[row..row + BINS];
                r0[0] = f16::from_f32(2.0 * z0.re);
                r2[0] = f16::from_f32(2.0 * z0.im);
                for k in 1..BINS {
                    let z = buf[k];
                    let z_conj = buf[FFT - k];
                    r0[k] = f16::from_f32(z.re + z_conj.re);
                    r1[k] = f16::from_f32(z.im - z_conj.im);
                    r2[k] = f16::from_f32(z.im + z_conj.im);
                    r3[k] = f16::from_f32(z_conj.re - z.re);
                }
            } else {
                spec[t] = f16::from_f32(2.0 * z0.re);
                spec[2 * plane + t] = f16::from_f32(2.0 * z0.im);
                for k in 1..BINS {
                    let z = buf[k];
                    let z_conj = buf[FFT - k];
                    let idx = k * steps + t;
                    spec[idx] = f16::from_f32(z.re + z_conj.re);
                    spec[plane + idx] = f16::from_f32(z.im - z_conj.im);
                    spec[2 * plane + idx] = f16::from_f32(z.im + z_conj.im);
                    spec[3 * plane + idx] = f16::from_f32(z_conj.re - z.re);
                }
            }
        } else {
            let spec = &mut workspace.f32_input[..total];
            if transposed {
                let row = t * BINS;
                let (p0, rest) = spec.split_at_mut(plane);
                let (p1, rest) = rest.split_at_mut(plane);
                let (p2, p3) = rest.split_at_mut(plane);
                let r0 = &mut p0[row..row + BINS];
                let r1 = &mut p1[row..row + BINS];
                let r2 = &mut p2[row..row + BINS];
                let r3 = &mut p3[row..row + BINS];
                r0[0] = 2.0 * z0.re;
                r2[0] = 2.0 * z0.im;
                for k in 1..BINS {
                    let z = buf[k];
                    let z_conj = buf[FFT - k];
                    r0[k] = z.re + z_conj.re;
                    r1[k] = z.im - z_conj.im;
                    r2[k] = z.im + z_conj.im;
                    r3[k] = z_conj.re - z.re;
                }
            } else {
                spec[t] = 2.0 * z0.re;
                spec[2 * plane + t] = 2.0 * z0.im;
                for k in 1..BINS {
                    let z = buf[k];
                    let z_conj = buf[FFT - k];
                    let idx = k * steps + t;
                    spec[idx] = z.re + z_conj.re;
                    spec[plane + idx] = z.im - z_conj.im;
                    spec[2 * plane + idx] = z.im + z_conj.im;
                    spec[3 * plane + idx] = z_conj.re - z.re;
                }
            }
        }
    }
}

/// 双声道打包逆向 ISTFT 与重叠相加（支持免转置连续布局的多线程分段并行 IFFT，零中间频谱拷贝）
/// @param fft - 逆向 FFT 计划
/// @param inv_window - 预乘 ISTFT 增益的周期 Hann 窗
/// @param spec - ORT 零拷贝输出频谱切片
/// @param pcm - 交错立体声人声输出缓冲
/// @param buf - 复数 FFT 工作缓冲
/// @param scratch - FFT 就地临时缓冲
/// @param steps - 本次推理的 STFT 时间步数
/// @param transposed - 为真时输入为连续频率布局 [1, 4, steps, BINS]
/// @param fft_threads - ISTFT 并行线程数
/// @returns 所有频谱有限且重建成功时返回 Ok
#[allow(clippy::too_many_arguments)]
fn inverse_transform_slice<T: SpecElem + Sync>(
    fft: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    spec: &[T],
    pcm: &mut [f32],
    buf: &mut [Complex32],
    scratch: &mut [Complex32],
    steps: usize,
    transposed: bool,
    fft_threads: usize,
) -> Result<()> {
    let plane = BINS * steps;
    ensure!(spec.len() == 4 * plane, "MDX 输出无效");
    let frames = pcm.len() / 2;
    pcm.fill(0.);
    if transposed && fft_threads > 1 && steps >= 64 {
        let scratch_len = scratch.len();
        let chunk_steps = steps.div_ceil(fft_threads);
        let partials: Vec<Result<(usize, Vec<f32>)>> = std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(fft_threads);
            for chunk_idx in 0..fft_threads {
                let t_start = chunk_idx * chunk_steps;
                if t_start >= steps {
                    break;
                }
                let t_end = (t_start + chunk_steps).min(steps);
                let fft = Arc::clone(fft);
                handles.push(scope.spawn(move || -> Result<(usize, Vec<f32>)> {
                    let first_frame = (t_start * HOP).saturating_sub(PAD).min(frames);
                    let last_frame = ((t_end - 1) * HOP + FFT).saturating_sub(PAD).min(frames);
                    let span = last_frame.saturating_sub(first_frame);
                    let mut local_pcm = vec![0.0_f32; span * 2];
                    let mut local_buf = vec![Complex32::default(); FFT];
                    let mut local_scratch = vec![Complex32::default(); scratch_len];
                    for t in t_start..t_end {
                        let start = t * HOP;
                        if start >= frames + PAD || start + FFT <= PAD {
                            continue;
                        }
                        local_buf.fill(Complex32::default());
                        let row = t * BINS;
                        let r0 = &spec[row..row + BINS];
                        let r1 = &spec[plane + row..plane + row + BINS];
                        let r2 = &spec[2 * plane + row..2 * plane + row + BINS];
                        let r3 = &spec[3 * plane + row..3 * plane + row + BINS];
                        let dc_l = r0[0].to_f32_value();
                        let dc_r = r2[0].to_f32_value();
                        ensure!(dc_l.is_finite() && dc_r.is_finite(), "MDX 输出无效");
                        local_buf[0] = Complex32::new(dc_l, dc_r);
                        for k in 1..BINS {
                            let rl = r0[k].to_f32_value();
                            let il = r1[k].to_f32_value();
                            let rr = r2[k].to_f32_value();
                            let ir = r3[k].to_f32_value();
                            ensure!(
                                rl.is_finite() && il.is_finite() && rr.is_finite() && ir.is_finite(),
                                "MDX 输出无效"
                            );
                            local_buf[k] = Complex32::new(rl - ir, il + rr);
                            local_buf[FFT - k] = Complex32::new(rl + ir, rr - il);
                        }
                        fft.process_with_scratch(&mut local_buf, &mut local_scratch);
                        for (i, v) in local_buf.iter().enumerate() {
                            let frame = (start + i).wrapping_sub(PAD);
                            if frame >= first_frame && frame < last_frame {
                                let out_idx = (frame - first_frame) * 2;
                                let scale = inv_window[i];
                                local_pcm[out_idx] += v.re * scale;
                                local_pcm[out_idx + 1] += v.im * scale;
                            }
                        }
                    }
                    Ok((first_frame, local_pcm))
                }));
            }
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        for part in partials {
            let (first_frame, local_pcm) = part?;
            let dst = &mut pcm[first_frame * 2..first_frame * 2 + local_pcm.len()];
            for (d, s) in dst.iter_mut().zip(&local_pcm) {
                *d += *s;
            }
        }
        return Ok(());
    }
    ensure!(
        spec.iter().all(|x| x.to_f32_value().is_finite()),
        "MDX 输出无效"
    );
    for t in 0..steps {
        let start = t * HOP;
        if start >= frames + PAD || start + FFT <= PAD {
            continue;
        }
        buf.fill(Complex32::default());
        if transposed {
            let row = t * BINS;
            let r0 = &spec[row..row + BINS];
            let r1 = &spec[plane + row..plane + row + BINS];
            let r2 = &spec[2 * plane + row..2 * plane + row + BINS];
            let r3 = &spec[3 * plane + row..3 * plane + row + BINS];
            buf[0] = Complex32::new(r0[0].to_f32_value(), r2[0].to_f32_value());
            for k in 1..BINS {
                let rl = r0[k].to_f32_value();
                let il = r1[k].to_f32_value();
                let rr = r2[k].to_f32_value();
                let ir = r3[k].to_f32_value();
                buf[k] = Complex32::new(rl - ir, il + rr);
                buf[FFT - k] = Complex32::new(rl + ir, rr - il);
            }
        } else {
            buf[0] = Complex32::new(spec[t].to_f32_value(), spec[2 * plane + t].to_f32_value());
            for k in 1..BINS {
                let idx = k * steps + t;
                let rl = spec[idx].to_f32_value();
                let il = spec[plane + idx].to_f32_value();
                let rr = spec[2 * plane + idx].to_f32_value();
                let ir = spec[3 * plane + idx].to_f32_value();
                buf[k] = Complex32::new(rl - ir, il + rr);
                buf[FFT - k] = Complex32::new(rl + ir, rr - il);
            }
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
/// @param steps - 本次推理使用的 STFT 时间步数
/// @param accelerated - 会话是否使用半精度
/// @param transposed - 会话是否使用免转置 [1, 4, steps, BINS] 布局
/// @returns 推理与逆变换是否成功完成
#[allow(clippy::too_many_arguments)]
fn predict_and_invert(
    session: &mut Session,
    inverse: &Arc<dyn Fft<f32>>,
    inv_window: &[f32],
    workspace: &mut Workspace,
    steps: usize,
    accelerated: bool,
    transposed: bool,
    fft_threads: usize,
) -> Result<()> {
    let shape = if transposed {
        [1, 4, steps, BINS]
    } else {
        [1, 4, BINS, steps]
    };
    let len = 4 * BINS * steps;
    if accelerated {
        let input = TensorRef::from_array_view((shape, &workspace.f16_input[..len]))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f16>()?;
        inverse_transform_slice(
            inverse,
            inv_window,
            slice,
            &mut workspace.pcm,
            &mut workspace.buf,
            &mut workspace.scratch,
            steps,
            transposed,
            fft_threads,
        )
    } else {
        let input = TensorRef::from_array_view((shape, &workspace.f32_input[..len]))?;
        let out = session.run(ort::inputs![input])?;
        let (_, slice) = out[0].try_extract_tensor::<f32>()?;
        inverse_transform_slice(
            inverse,
            inv_window,
            slice,
            &mut workspace.pcm,
            &mut workspace.buf,
            &mut workspace.scratch,
            steps,
            transposed,
            fft_threads,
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
    #[cfg(target_os = "linux")]
    let mut accelerated = has_discrete_linux_gpu();
    #[cfg(not(target_os = "linux"))]
    let mut accelerated = cfg!(any(windows, target_os = "macos"));
    let (mut engine, mut transposed) = session(&path, accelerated).or_else(|err| {
        if !accelerated {
            return Err(err);
        }
        eprintln!("加速初始化失败，改用 CPU: {err}");
        accelerated = false;
        session(&path, false)
    })?;
    let mut fft_threads = optimal_intra_threads(accelerated).clamp(1, 4);
    eprintln!(
        "[vocal-worker] ready backend={} threads={}",
        if accelerated { "gpu" } else { "cpu" },
        optimal_intra_threads(accelerated)
    );
    #[cfg(target_os = "linux")]
    let mut accel_runs: u64 = 0;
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
        let steps = select_steps(frames, accelerated);
        let pcm_in = std::mem::take(&mut workspace.pcm);
        forward_transform(
            &forward,
            &half_window,
            &pcm_in,
            &mut workspace,
            steps,
            accelerated,
            transposed,
            fft_threads,
        );
        workspace.pcm = pcm_in;
        #[cfg(target_os = "linux")]
        let infer_start = Instant::now();
        if let Err(error) = predict_and_invert(
            &mut engine,
            &inverse,
            &inv_window,
            &mut workspace,
            steps,
            accelerated,
            transposed,
            fft_threads,
        ) {
            if accelerated {
                eprintln!("加速推理失败，改用 CPU: {error}");
                accelerated = false;
                fft_threads = optimal_intra_threads(false).clamp(1, 4);
                drop(engine);
                let (cpu_engine, cpu_transposed) = session(&path, false)?;
                engine = cpu_engine;
                transposed = cpu_transposed;
                workspace.switch_to_f32();
                eprintln!(
                    "[vocal-worker] ready backend=cpu threads={}",
                    optimal_intra_threads(false)
                );
                let cpu_steps = select_steps(frames, false);
                let mut pcm_retry = vec![0.; sample_len];
                for (dst, src) in pcm_retry.iter_mut().zip(workspace.bytes.as_chunks::<4>().0) {
                    *dst = f32::from_le_bytes(*src);
                }
                forward_transform(
                    &forward,
                    &half_window,
                    &pcm_retry,
                    &mut workspace,
                    cpu_steps,
                    false,
                    transposed,
                    fft_threads,
                );
                workspace.pcm = pcm_retry;
                predict_and_invert(
                    &mut engine,
                    &inverse,
                    &inv_window,
                    &mut workspace,
                    cpu_steps,
                    false,
                    transposed,
                    fft_threads,
                )?;
            } else {
                return Err(error);
            }
        } else {
            #[cfg(target_os = "linux")]
            if accelerated {
                let elapsed_ms = infer_start.elapsed().as_millis();
                // Linux 独显正常耗时 < 350ms；若耗时超过 700ms 说明命中弱显卡或共享合成队列，切换 CPU 防止界面掉帧
                let slow_limit = if accel_runs == 0 { 3_500 } else { 700 };
                accel_runs += 1;
                if elapsed_ms > slow_limit {
                    eprintln!("Linux GPU 推理耗时偏高 ({elapsed_ms}ms)，切换至 CPU 以保障界面帧率");
                    accelerated = false;
                    fft_threads = optimal_intra_threads(false).clamp(1, 4);
                    drop(engine);
                    let (cpu_engine, cpu_transposed) = session(&path, false)?;
                    engine = cpu_engine;
                    transposed = cpu_transposed;
                    workspace.switch_to_f32();
                    eprintln!(
                        "[vocal-worker] ready backend=cpu threads={}",
                        optimal_intra_threads(false)
                    );
                }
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
