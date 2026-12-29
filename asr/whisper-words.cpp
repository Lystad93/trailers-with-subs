// Reads 16 kHz mono 32-bit float audio from stdin, prints the recognized words as JSON:
//   ffmpeg -i trailer.mkv -ac 1 -ar 16000 -f f32le - | whisper-words ggml-small.en.bin ggml-silero.bin 2
// whisper-cli can do this too, but with voice detection on it places the first word after a stretch
// of music at the start of that stretch, seconds too early. Here the speech is cut out first, each
// word is timed by the model's own attention (DTW), and that time is moved back to where the
// speech was.
#include "whisper.h"

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

static const int RATE = 16000;
static const int GAP = RATE * 3 / 10; // silence between two pieces of speech

struct Piece { size_t at, from, length; }; // in the cut audio, in the original, in samples
struct Word { std::string text; long start, end; }; // ms

static std::string json(const std::string & s) {
    std::string out = "\"";
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') { out += '\\'; out += (char) c; }
        else out += c < 32 ? ' ' : (char) c;
    }
    return out + "\"";
}

int main(int argc, char ** argv) {
    if (argc != 4) {
        fprintf(stderr, "usage: whisper-words <model.bin> <silero.bin> <threads> < audio.f32\n");
        return 2;
    }
    const int threads = atoi(argv[3]);
    whisper_log_set([](ggml_log_level level, const char * text, void *) {
        if (level == GGML_LOG_LEVEL_ERROR) fputs(text, stderr);
    }, nullptr);

    std::vector<float> audio;
    float buffer[4096];
    for (size_t n; (n = fread(buffer, sizeof(float), 4096, stdin)) > 0;) audio.insert(audio.end(), buffer, buffer + n);

    auto vad_context = whisper_vad_default_context_params();
    vad_context.n_threads = threads;
    whisper_vad_context * vad = whisper_vad_init_from_file_with_params(argv[2], vad_context);
    if (!vad) return 1;
    auto vad_params = whisper_vad_default_params();
    vad_params.speech_pad_ms = 200;          // the default clips the first sound of a word
    vad_params.min_silence_duration_ms = 500;
    whisper_vad_segments * found = whisper_vad_segments_from_samples(vad, vad_params, audio.data(), (int) audio.size());
    if (!found) return 1;

    std::vector<Piece> pieces;
    std::vector<float> speech;
    for (int i = 0; i < whisper_vad_segments_n_segments(found); i++) {
        size_t from = (size_t) (whisper_vad_segments_get_segment_t0(found, i) * RATE / 100);
        size_t to = (size_t) (whisper_vad_segments_get_segment_t1(found, i) * RATE / 100);
        if (!pieces.empty() && from < pieces.back().from + pieces.back().length) from = pieces.back().from + pieces.back().length;
        if (to > audio.size()) to = audio.size();
        if (from >= to) continue;
        if (!speech.empty()) speech.insert(speech.end(), GAP, 0.0f);
        pieces.push_back({ speech.size(), from, to - from });
        speech.insert(speech.end(), audio.begin() + from, audio.begin() + to);
    }
    whisper_vad_free_segments(found);
    whisper_vad_free(vad);
    if (pieces.empty()) { // nobody speaks: do not ask, or there will be an answer
        puts("[]");
        return 0;
    }
    if (speech.size() < (size_t) RATE * 11 / 10) speech.resize(RATE * 11 / 10, 0.0f); // the shortest it takes

    auto context_params = whisper_context_default_params();
    context_params.flash_attn = false; // DTW needs the attention itself
    context_params.dtw_token_timestamps = true;
    context_params.dtw_aheads_preset = WHISPER_AHEADS_SMALL_EN;
    context_params.dtw_mem_size = 256u * 1024 * 1024;
    whisper_context * ctx = whisper_init_from_file_with_params(argv[1], context_params);
    if (!ctx) return 1;

    auto params = whisper_full_default_params(WHISPER_SAMPLING_BEAM_SEARCH);
    params.language = "en";
    params.n_threads = threads;
    params.no_context = true; // or one mistake can repeat itself to the end
    params.n_max_text_ctx = 0;
    params.suppress_nst = true;
    params.token_timestamps = true;
    params.print_progress = params.print_realtime = params.print_timestamps = params.print_special = false;
    if (whisper_full(ctx, params, speech.data(), (int) speech.size()) != 0) return 1;

    auto original = [&](long ms) {
        const size_t at = (size_t) (ms < 0 ? 0 : ms) * RATE / 1000;
        size_t i = 0;
        // A time in the silence between two pieces belongs to the later one.
        while (i + 1 < pieces.size() && at >= pieces[i].at + pieces[i].length) i++;
        const Piece & p = pieces[i];
        const size_t inside = at < p.at ? 0 : at - p.at > p.length ? p.length : at - p.at;
        return (long) ((p.from + inside) * 1000 / RATE);
    };

    std::vector<Word> words;
    const whisper_token end_of_text = whisper_token_eot(ctx);
    for (int s = 0; s < whisper_full_n_segments(ctx); s++) {
        for (int t = 0; t < whisper_full_n_tokens(ctx, s); t++) {
            const whisper_token_data token = whisper_full_get_token_data(ctx, s, t);
            if (token.id >= end_of_text) continue;
            const std::string text = whisper_full_get_token_text(ctx, s, t);
            const long at = original((token.t_dtw >= 0 ? token.t_dtw : token.t0) * 10);
            if (words.empty() || text[0] == ' ') {
                const std::string bare = text[0] == ' ' ? text.substr(1) : text;
                words.push_back({ bare, at, at });
            } else {
                words.back().text += text;
                words.back().end = at;
            }
        }
    }
    printf("[");
    for (size_t i = 0; i < words.size(); i++) {
        // DTW says when a word begins; it lasts until the next one, or about as long as it takes to say.
        const long spoken = words[i].end + 150 + 50 * (long) words[i].text.size();
        const long next = i + 1 < words.size() && words[i + 1].start > words[i].start ? words[i + 1].start : spoken;
        printf("%s{\"text\":%s,\"start\":%ld,\"end\":%ld}", i ? ",\n" : "", json(words[i].text).c_str(), words[i].start, next < spoken ? next : spoken);
    }
    puts("]");
    whisper_free(ctx);
    return 0;
}
