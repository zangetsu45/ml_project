export interface STTResult {
  text: string;
  confidence: number;
  language?: string;
  provider: 'openai' | 'browser';
}

export interface TTSResult {
  audioBase64?: string;
  mimeType?: string;
  useBrowserTTS: boolean;
  provider: 'openai' | 'browser';
}

export interface VoiceAdapter {
  transcribe(audioBuffer: Buffer, mimeType: string, languageHint?: string): Promise<STTResult>;
  synthesize(text: string, language?: string): Promise<TTSResult>;
}

export class OpenAIVoiceAdapter implements VoiceAdapter {
  constructor(private readonly apiKey: string) {}

  async transcribe(audioBuffer: Buffer, mimeType: string, languageHint?: string): Promise<STTResult> {
    const form = new FormData();
    const ext = mimeType.includes('webm') ? 'webm' : mimeType.includes('wav') ? 'wav' : 'mp3';
    form.append('file', new Blob([new Uint8Array(audioBuffer)], { type: mimeType }), `audio.${ext}`);
    form.append('model', 'whisper-1');
    if (languageHint) {
      const iso = languageHint.toLowerCase().startsWith('hi')
        ? 'hi'
        : languageHint.toLowerCase().startsWith('ta')
          ? 'ta'
          : languageHint.toLowerCase().startsWith('mr')
            ? 'mr'
            : languageHint.toLowerCase().startsWith('te')
              ? 'te'
              : 'en';
      form.append('language', iso);
    }

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    if (!res.ok) {
      throw new Error(`Whisper STT failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { text?: string };
    return {
      text: data.text ?? '',
      confidence: 0.92,
      language: languageHint,
      provider: 'openai',
    };
  }

  async synthesize(text: string): Promise<TTSResult> {
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: 'tts-1',
        voice: 'alloy',
        input: text,
      }),
    });
    if (!res.ok) {
      return { useBrowserTTS: true, provider: 'browser' };
    }
    const arrayBuf = await res.arrayBuffer();
    return {
      audioBase64: Buffer.from(arrayBuf).toString('base64'),
      mimeType: 'audio/mpeg',
      useBrowserTTS: false,
      provider: 'openai',
    };
  }
}

export class BrowserFallbackVoiceAdapter implements VoiceAdapter {
  async transcribe(): Promise<STTResult> {
    return {
      text: '',
      confidence: 0,
      provider: 'browser',
    };
  }

  async synthesize(): Promise<TTSResult> {
    return {
      useBrowserTTS: true,
      provider: 'browser',
    };
  }
}

export function createVoiceAdapter(): VoiceAdapter {
  const mode = (process.env.VOICE_PROVIDER || 'browser').toLowerCase();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (mode === 'openai' && openaiKey) {
    return new OpenAIVoiceAdapter(openaiKey);
  }
  return new BrowserFallbackVoiceAdapter();
}
