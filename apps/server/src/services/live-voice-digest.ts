type Entry = { kind: "user" | "assistant" | "screen" | "task"; text: string };
export type LiveTranscriptBuffer = Entry[];
export interface VoiceDigest {
  requestSource: "voice-digest-silent";
  clientId: string;
  summary: string;
  transcript: string;
  final: boolean;
}

function summarize(entries: Entry[]) {
  const take = (kind: Entry["kind"], pattern = /./) =>
    entries
      .filter((item) => item.kind === kind && pattern.test(item.text))
      .map((item) => item.text.slice(0, 360))
      .join(" / ")
      .slice(-360);
  return [
    "Discussion: " + take("user"),
    "Facts and preferences: " + take("user", /喜欢|偏好|记住|我是|希望|prefer|remember|my /i),
    "Screen actions: " + take("screen"),
    "Background tasks: " + take("task"),
    "Follow up: " + take("assistant", /将|稍后|待办|会|will|follow up/i),
  ]
    .join("\n")
    .slice(0, 2000);
}

// A bounded in-memory dead letter queue, never serialized into error logs.
const failedDigests: VoiceDigest[] = [];

export class LiveVoiceDigestService {
  private entries: LiveTranscriptBuffer = [];
  private chain = Promise.resolve();
  private timer: ReturnType<typeof setInterval>;
  private id = crypto.randomUUID();
  lastDigestedCursor = 0;

  constructor(
    private readonly submit: (request: VoiceDigest) => Promise<void>,
    interval = 600_000,
    private readonly retryMs = 250
  ) {
    this.timer = setInterval(() => void this.flush(false), interval);
    this.timer.unref();
  }

  append(kind: Entry["kind"], text: string) {
    if (text.trim()) this.entries.push({ kind, text });
  }

  flush(final: boolean) {
    if (final) clearInterval(this.timer);
    this.chain = this.chain.then(async () => {
      if (!this.entries.length) return;
      const batch = this.entries.splice(0);
      const request: VoiceDigest = {
        requestSource: "voice-digest-silent",
        clientId: "voice-digest:" + this.id + ":" + this.lastDigestedCursor,
        final,
        summary: summarize(batch),
        transcript: batch
          .map((item) => item.kind + ": " + item.text.slice(0, 1200))
          .join("\n")
          .slice(-16000),
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.submit(request);
          this.lastDigestedCursor += batch.length;
          return;
        } catch {
          if (attempt < 2) await Bun.sleep(this.retryMs * 2 ** attempt);
        }
      }
      if (final) {
        if (failedDigests.length >= 32) failedDigests.shift();
        failedDigests.push(request);
      } else this.entries.unshift(...batch);
      console.warn({ engine: "gemini_live", reasonCode: "voice_digest_failed" });
    });
    return this.chain;
  }
}
