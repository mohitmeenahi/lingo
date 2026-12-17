const RING_CAP = 8192;
const RING_MASK = RING_CAP - 1;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(RING_CAP);
    this.head = 0;
    this.len = 0;
    this.frac = 0;
    this.ratio = sampleRate / 16000;
    this.chunk = new Int16Array(1600);
    this.chunkIndex = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    const chCount = channels.length;
    const frameCount = channels[0].length;
    for (let frame = 0; frame < frameCount; frame += 1) {
      let mono = 0;
      for (let ch = 0; ch < chCount; ch += 1) {
        mono += channels[ch][frame] || 0;
      }
      if (this.len >= RING_CAP) {
        this.head = (this.head + 1) & RING_MASK;
        this.len -= 1;
        if (this.frac > 0) this.frac = Math.max(0, this.frac - 1);
      }
      this.ring[(this.head + this.len) & RING_MASK] = mono / chCount;
      this.len += 1;
    }
    while (this.frac + 1 < this.len) {
      const leftOffset = Math.floor(this.frac);
      const fraction = this.frac - leftOffset;
      const i0 = (this.head + leftOffset) & RING_MASK;
      const i1 = (this.head + leftOffset + 1) & RING_MASK;
      const sample = this.ring[i0] * (1 - fraction) + this.ring[i1] * fraction;
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this.chunk[this.chunkIndex++] = Math.round(clamped * 32767);
      this.frac += this.ratio;
      if (this.chunkIndex === 1600) {
        const complete = this.chunk;
        this.port.postMessage(complete.buffer, [complete.buffer]);
        this.chunk = new Int16Array(1600);
        this.chunkIndex = 0;
      }
    }
    const consumed = Math.floor(this.frac);
    if (consumed > 0) {
      const drop = Math.min(consumed, this.len);
      this.head = (this.head + drop) & RING_MASK;
      this.len -= drop;
      this.frac -= drop;
    }
    return true;
  }
}

registerProcessor('lingo-pcm-capture', PcmCaptureProcessor);
