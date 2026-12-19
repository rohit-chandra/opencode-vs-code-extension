# Changelog

OpenHub Voice versions are released on their own, as `voice-vX.Y.Z`. OpenHub's own changes are in the [main changelog](https://github.com/rohit-chandra/openhub/blob/main/CHANGELOG.md).

## v0.1.2 - 2026-12-19

### Changed
- Dictation asks much less of the computer. Measured with the benchmark below on a recording that is a little under half speech, Nemotron went from 1.02 s to 0.53 s of processor time for each second of dictation, and Moonshine from 0.32 s to 0.20 s, with the same words recognised. Reported on a four-core laptop whose fan sped up whenever the microphone was on.
  - **Pauses cost next to nothing.** Nemotron worked as hard on silence as on speech. The pause detector (Silero VAD, already downloaded with the model) now listens first, and the model gets only speech: from 0.64 s before a voice is heard, so the first word stays whole, until 2 s after it stops.
  - **Processor threads rest between pieces of audio.** onnxruntime's threads kept their cores busy while waiting for the next piece ("spinning"). That is now off, through an options file (`onnxruntime.conf`, two lines, no data of yours) in the add-on's storage folder. If the engine cannot start with it, the next recording goes without.
  - **Ten messages a second instead of about a hundred** between the microphone and the recogniser: audio is passed on in pieces of a tenth of a second.
- Whether Nemotron can keep up is now judged against the speech it was given, not against the pauses it skipped.

### Added
- `node voice/scripts/bench.mjs --models <folder>` (for contributors): what dictation costs on this computer, per model and thread count; `--old` adds how 0.1.1 ran it.

## v0.1.1 - 2026-12-19

### Fixed
- OpenHub 0.31.0 kept asking to install OpenHub Voice after it was installed. 0.1.0 started only when OpenHub called one of its commands, and OpenHub looked for those commands before calling them, which VS Code lists only once the add-on has started.

- A recording no longer ends, and OpenHub no longer says the microphone is not allowed, when the system reports a hiccup on the microphone: a dropped buffer (`XRUN`, `INPUT_OVERFLOW`), a switch to another input device it already followed, no real-time priority for the audio thread, or an error while the microphone is being closed. Seen on Windows right after a dictation had worked. Real failures still end it, with the system's own words in the message.

### Changed
- Starts with VS Code (and right after an install, without a reload) and tells OpenHub it is there. Starting only registers its commands: the microphone, the speech engine and the network are still used only when you dictate or download a model.

## v0.1.0 - 2026-12-18

### Added
- First version: microphone capture and on-device speech-to-text for OpenHub's dictation, installed only when you choose it in OpenHub.
- Three downloadable models, each checked by size and SHA-256: Nemotron Speech Streaming (English, default), Nemotron 3.5 ASR Streaming (about 80 languages) and Moonshine Tiny (light English fallback). Downloads resume after a break and can be cancelled.
- Dictation with your own key: one request per stretch of speech to the OpenAI-compatible endpoint you set in OpenHub.
- Optional hotwords (project and branch names), automatic switch to the light model when the computer is too slow, and stops by itself after 60 seconds without words or 10 minutes in total.
- One package per platform: Windows x64 and Arm64, macOS Intel and Apple silicon, Linux x64 and Arm64.
- Command **OpenHub Voice: Remove all speech models**.

### Not tested yet
- Recording from a real microphone, on any system; anything on Windows or macOS. Recognition, downloads and BYOK were tested on Linux x64 with sound files in place of a microphone.
