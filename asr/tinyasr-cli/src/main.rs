// Reads 16 kHz mono 32-bit float audio from stdin, prints the recognized words as JSON:
//   ffmpeg -i trailer.mkv -ac 1 -ar 16000 -f f32le - | tinyasr-cli model.tzf silero_vad.onnx en 2
// The library runs Silero voice detection itself and only recognizes where there is speech.
use std::io::Read;

fn json(text: &str) -> String {
    let mut out = String::from("\"");
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 32 => out.push(' '),
            c => out.push(c),
        }
    }
    out + "\""
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let [_, model, vad, lang, threads] = args.as_slice() else {
        return Err("usage: tinyasr-cli <model.tzf> <silero_vad.onnx> <language> <threads> < audio.f32".into());
    };
    let mut models = tinyasr::Models::load_file(model, vad)?;
    models.set_threads(threads.parse()?);
    let mut file = tinyasr::Transcription::new(&models, lang, tinyasr::DEFAULT_BEAM)?;

    let mut words = Vec::new();
    let mut take = |file: &mut tinyasr::Transcription| {
        for piece in file.by_ref() {
            for w in piece {
                words.push(format!("{{\"text\":{},\"start\":{:.3},\"end\":{:.3}}}", json(&w.text), w.start, w.end));
            }
        }
    };
    let mut bytes = Vec::new();
    std::io::stdin().lock().read_to_end(&mut bytes)?;
    // Ten seconds at a time, as the library is meant to be fed.
    for chunk in bytes.chunks(4 * 160_000) {
        let pcm: Vec<f32> = chunk.as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes(*b)).collect();
        file.push(&pcm);
        take(&mut file);
    }
    file.finish();
    take(&mut file);
    println!("[{}]", words.join(",\n"));
    Ok(())
}
