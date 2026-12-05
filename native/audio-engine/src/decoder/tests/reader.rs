use super::*;
use std::io::Cursor;

/// 生成给解码器和 HTTP Range 用例使用的单声道 WAV
fn mono_wav(frames: u32) -> Vec<u8> {
    let sample_rate = 48_000_u32;
    let data_size = frames * 2;
    let mut bytes = Vec::with_capacity(44 + data_size as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_size).to_le_bytes());
    bytes.extend_from_slice(b"WAVE");
    bytes.extend_from_slice(b"fmt ");
    bytes.extend_from_slice(&16_u32.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&sample_rate.to_le_bytes());
    bytes.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    bytes.extend_from_slice(&2_u16.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_size.to_le_bytes());
    bytes.resize(44 + data_size as usize, 0);
    bytes
}

#[test]
fn playback_and_fft_resamplers_use_independent_channel_counts() {
    let mut reader = AudioReader::new(Cursor::new(mono_wav(1024))).unwrap();
    assert_eq!(reader.source_info().channels, 1);
    let (mut player_resampler, mut fft_resampler) = build_resamplers(&reader, 48_000, 6).unwrap();
    let frame = reader.receive_frame().unwrap().unwrap();

    player_resampler.process::<f32>(Some(&frame)).unwrap();
    fft_resampler.process::<f32>(Some(&frame)).unwrap();

    let player_samples = player_resampler.output_as::<f32>();
    let fft_samples = fft_resampler.output_as::<f32>();
    assert!(!player_samples.is_empty());
    assert!(!fft_samples.is_empty());
    assert_eq!(player_samples.len() % 6, 0);
    assert_eq!(fft_samples.len() % usize::from(FFT_CHANNELS), 0);
}

#[test]
fn lazy_seek_preserves_real_tail_bytes_for_all_read_sizes() {
    let expected: Vec<u8> = (0..1000).map(|index| (index % 251) as u8).collect();
    for block_size in [1, 7, 64, 1024] {
        let mut source = LazySeekHttpSource::new(Cursor::new(&expected), Some(1000));
        let mut actual = Vec::new();
        let mut block = vec![0; block_size];
        loop {
            let count = source.read(&mut block).unwrap();
            if count == 0 {
                break;
            }
            actual.extend_from_slice(&block[..count]);
        }
        assert_eq!(actual, expected, "顺序读取不得伪造尾部字节");

        source.seek(SeekFrom::End(-4)).unwrap();
        let mut tail = [0; 4];
        source.read_exact(&mut tail).unwrap();
        assert_eq!(tail, expected[996..]);
        source.seek(SeekFrom::Start(10)).unwrap();
        let mut resumed = [0; 10];
        source.read_exact(&mut resumed).unwrap();
        assert_eq!(resumed, expected[10..20]);
    }
}

#[test]
fn range_denial_survives_ffmpeg_seek() {
    use crate::error::AudioErrorKind;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let refused = Arc::new(AtomicBool::new(false));
    let reject_requests = Arc::clone(&refused);
    let denied = Arc::new(AtomicUsize::new(0));
    let rejected_count = Arc::clone(&denied);
    let server = httpmock::MockServer::start();
    let bytes = mono_wav(480_000);
    server.mock(|when, then| {
        when.path("/audio.wav");
        then.respond_with(move |request| {
            if reject_requests.load(Ordering::Relaxed) {
                rejected_count.fetch_add(1, Ordering::Relaxed);
                return httpmock::HttpMockResponse::builder().status(403).build();
            }
            let headers = request.headers();
            let range = headers.get("range").unwrap().to_str().unwrap();
            let start: usize = range
                .strip_prefix("bytes=")
                .unwrap()
                .split('-')
                .next()
                .unwrap()
                .parse()
                .unwrap();
            httpmock::HttpMockResponse::builder()
                .status(206)
                .header(
                    "content-range",
                    format!("bytes {start}-{}/{}", bytes.len() - 1, bytes.len()),
                )
                .body(bytes[start..].to_vec())
                .build()
        });
    });
    let (mut reader, _, failure) =
        open_source(&server.url("/audio.wav"), HttpCancelHandle::new()).unwrap();
    refused.store(true, Ordering::Relaxed);
    let error = seek_reader(&mut reader, &failure, 8.0).unwrap_err();
    assert_eq!(denied.load(Ordering::Relaxed), 1);
    assert!(matches!(
        AudioErrorKind::classify(&error),
        AudioErrorKind::HttpStatus(403)
    ));
}

const FRAGMENTED_ALAC: &[u8] = include_bytes!("fragmented-alac.m4a");

struct TrackedAudio {
    cursor: Cursor<&'static [u8]>,
    furthest_read: Arc<std::sync::atomic::AtomicU64>,
}

impl Read for TrackedAudio {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        let count = self.cursor.read(bytes)?;
        self.furthest_read
            .fetch_max(self.cursor.position(), std::sync::atomic::Ordering::Relaxed);
        Ok(count)
    }
}

impl Seek for TrackedAudio {
    fn seek(&mut self, from: SeekFrom) -> std::io::Result<u64> {
        self.cursor.seek(from)
    }
}

fn fragmented_reader() -> (AudioReader, Arc<std::sync::atomic::AtomicU64>) {
    let furthest_read = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let source = TrackedAudio {
        cursor: Cursor::new(FRAGMENTED_ALAC),
        furthest_read: Arc::clone(&furthest_read),
    };
    let reader = AudioReader::new(
        AudioInput::new(LazySeekHttpSource::new(
            source,
            Some(FRAGMENTED_ALAC.len() as u64),
        ))
        .unwrap(),
    )
    .unwrap();
    (reader, furthest_read)
}

fn read_fragmented_pcm(reader: &mut AudioReader) -> Vec<f32> {
    let mut resampler = reader
        .build_resampler(
            ResampleOptions::new()
                .sample_rate(8000)
                .channels(1)
                .format::<f32>(),
        )
        .unwrap();
    let mut pcm = Vec::new();
    while let Some(frame) = reader.receive_frame().unwrap() {
        resampler.process::<f32>(Some(&frame)).unwrap();
        pcm.extend_from_slice(resampler.output_as::<f32>());
    }
    pcm
}

#[test]
fn fragmented_stream_can_decode_completely() {
    let (mut reader, _furthest_read) = fragmented_reader();
    let pcm = read_fragmented_pcm(&mut reader);
    assert_eq!(pcm.len(), 48 * 8000, "顺序解码不得丢帧或提前结束");
}

#[test]
fn fragmented_stream_can_seek_forward_before_indexing_and_back_again() {
    let (mut reference, _) = fragmented_reader();
    let expected = read_fragmented_pcm(&mut reference);
    let (mut reader, _) = fragmented_reader();
    for second in [32, 4] {
        reader
            .seek(Duration::from_secs(second), SeekMode::Accurate)
            .unwrap();
        assert_eq!(
            read_fragmented_pcm(&mut reader),
            expected[second as usize * 8000..],
            "跳转到 {second} 秒后的 PCM 必须与完整解码对应区间一致"
        );
    }
}

#[test]
fn accurate_seek_preserves_nonperiodic_stereo_samples_at_44100_hz() {
    let sample_rate = 44_100_u32;
    let frames = sample_rate * 6;
    let data_size = frames * 4;
    let mut wav = mono_wav(1024);
    wav.resize(44 + data_size as usize, 0);
    wav[4..8].copy_from_slice(&(36 + data_size).to_le_bytes());
    wav[22..24].copy_from_slice(&2_u16.to_le_bytes());
    wav[24..28].copy_from_slice(&sample_rate.to_le_bytes());
    wav[28..32].copy_from_slice(&(sample_rate * 4).to_le_bytes());
    wav[32..34].copy_from_slice(&4_u16.to_le_bytes());
    wav[40..44].copy_from_slice(&data_size.to_le_bytes());
    let mut expected = Vec::with_capacity((frames * 2) as usize);
    for (index, bytes) in wav[44..].chunks_exact_mut(2).enumerate() {
        let sample = ((index as u32)
            .wrapping_mul(1_664_525)
            .wrapping_add(1_013_904_223)
            >> 16) as i16;
        bytes.copy_from_slice(&sample.to_le_bytes());
        expected.push(f32::from(sample) / 32_768.0);
    }
    let mut reader = AudioReader::new(Cursor::new(wav)).unwrap();
    for second in [4, 1] {
        reader
            .seek(Duration::from_secs(second), SeekMode::Accurate)
            .unwrap();
        let mut resampler = reader
            .build_resampler(
                ResampleOptions::new()
                    .sample_rate(sample_rate as i32)
                    .channels(2)
                    .format::<f32>(),
            )
            .unwrap();
        let mut offset = second as usize * sample_rate as usize * 2;
        while let Some(frame) = reader.receive_frame().unwrap() {
            resampler.process::<f32>(Some(&frame)).unwrap();
            let actual = resampler.output_as::<f32>();
            assert_eq!(actual, &expected[offset..offset + actual.len()]);
            offset += actual.len();
        }
        assert_eq!(offset, expected.len(), "精确 seek 不得多裁剪样本");
    }
}
