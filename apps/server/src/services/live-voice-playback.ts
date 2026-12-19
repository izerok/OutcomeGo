import type { OpusCodec } from "./voice-media";
import type { VoiceSessionConnection } from "./voice-session";

export class LiveVoicePlayback {
  private pending = new Int16Array(0);
  private chain = Promise.resolve();
  private queued = 0;
  private dropping = false;
  private flushed = false;

  private overflow() {
    const generation = this.stop();
    this.dropping = !this.flushed;
    this.connection.send({ type: "audio.stopped", generation, reason: "cancel" });
  }

  constructor(
    private readonly connection: VoiceSessionConnection,
    private readonly codec: OpusCodec,
    private readonly ackTimeoutMs = 5000
  ) {}

  stop() {
    this.pending = new Int16Array(0);
    this.queued = 0;
    this.dropping = false;
    return this.connection.stopOutputGeneration();
  }

  push(chunk: Int16Array, flush: boolean) {
    this.flushed = flush;
    if (!this.dropping && this.queued + this.pending.length + chunk.length > 24000 * 4) {
      this.overflow();
      return;
    }
    if (this.dropping) {
      if (flush) this.dropping = false;
      return;
    }
    const generation = this.connection.media.currentGeneration;
    const active = () =>
      !this.connection.isClosed && this.connection.media.currentGeneration === generation;
    const samples = new Int16Array(this.pending.length + chunk.length);
    samples.set(this.pending);
    samples.set(chunk, this.pending.length);
    const frames = flush ? Math.ceil(samples.length / 480) : Math.floor(samples.length / 480);
    this.pending = samples.slice(frames * 480);
    if (!frames) return;
    this.queued += frames * 480;
    this.chain = this.chain
      .then(async () => {
        for (let i = 0; i < frames && active(); i++) {
          const pcm = new Int16Array(480);
          pcm.set(samples.subarray(i * 480, i * 480 + 480));
          const packet = await this.codec.encode(pcm);
          if (!active()) break;
          const media = this.connection.media;
          if (media.bufferedMs >= 2000) {
            const target = media.playbackPositionMs + 20;
            await this.connection.waitForPlayback(generation, target, this.ackTimeoutMs);
            if (!active()) break;
            if (media.playbackPositionMs < target) {
              this.overflow();
              break;
            }
          }
          await this.connection.queueAudio(packet, Date.now());
          if (active()) this.queued -= 480;
        }
      })
      .catch(() => {
        if (active()) void this.connection.close(1011, "Voice encoding failed");
      });
  }
}
