// The microphone tap for ElevenLabs transcription: passes each block of audio to the page. A file of
// its own (not a blob URL), so the release's Content Security Policy allows it.
class Tap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('tap', Tap);
