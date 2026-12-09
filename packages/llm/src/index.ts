export interface LLMToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: LLMToolCall[];
}

export interface LLMResponse {
  text: string;
  tool_calls: LLMToolCall[];
  provider: 'gemini' | 'openai' | 'mock';
}

export interface LLMAdapter {
  readonly providerName: 'gemini' | 'openai' | 'mock';
  generate(messages: LLMMessage[], tools: LLMToolDefinition[]): Promise<LLMResponse>;
}

export class OpenAILLMAdapter implements LLMAdapter {
  readonly providerName = 'openai' as const;

  constructor(
    private readonly apiKey: string,
    private readonly model = 'gpt-4o-mini'
  ) {}

  async generate(messages: LLMMessage[], tools: LLMToolDefinition[]): Promise<LLMResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const payload = {
        model: this.model,
        temperature: 0.2,
        messages: messages.map((m) => {
          if (m.role === 'tool') {
            return { role: 'tool', content: m.content, tool_call_id: m.tool_call_id };
          }
          if (m.role === 'assistant' && m.tool_calls?.length) {
            return {
              role: 'assistant',
              content: m.content || null,
              tool_calls: m.tool_calls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            };
          }
          return { role: m.role, content: m.content };
        }),
        tools: tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        })),
      };

      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenAI API error (${res.status}): ${errText}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
          };
        }>;
      };

      const msg = data.choices?.[0]?.message;
      const toolCalls: LLMToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>,
      }));

      return {
        text: msg?.content ?? '',
        tool_calls: toolCalls,
        provider: 'openai',
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class GeminiLLMAdapter implements LLMAdapter {
  readonly providerName = 'gemini' as const;

  constructor(
    private readonly apiKey: string,
    private readonly model = 'gemini-2.5-flash'
  ) {}

  async generate(messages: LLMMessage[], tools: LLMToolDefinition[]): Promise<LLMResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
      const systemMsgs = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
      const contents = messages
        .filter((m) => m.role !== 'system')
        .map((m) => {
          if (m.role === 'tool') {
            return {
              role: 'function',
              parts: [{ functionResponse: { name: m.name ?? 'tool', response: { result: JSON.parse(m.content) } } }],
            };
          }
          if (m.role === 'assistant' && m.tool_calls?.length) {
            return {
              role: 'model',
              parts: m.tool_calls.map((tc) => ({
                functionCall: { name: tc.name, args: tc.arguments },
              })),
            };
          }
          return {
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          };
        });

      const body = {
        systemInstruction: systemMsgs ? { parts: [{ text: systemMsgs }] } : undefined,
        contents,
        tools: [
          {
            functionDeclarations: tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          },
        ],
        generationConfig: { temperature: 0.2 },
      };

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent?key=${this.apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Gemini API error (${res.status}): ${errText}`);
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              text?: string;
              functionCall?: { name: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
      };

      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const texts: string[] = [];
      const toolCalls: LLMToolCall[] = [];

      parts.forEach((p, idx) => {
        if (p.text) texts.push(p.text);
        if (p.functionCall) {
          toolCalls.push({
            id: `gemini-tc-${Date.now()}-${idx}`,
            name: p.functionCall.name,
            arguments: p.functionCall.args ?? {},
          });
        }
      });

      return {
        text: texts.join('\n').trim(),
        tool_calls: toolCalls,
        provider: 'gemini',
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function createLLMAdapter(): LLMAdapter | null {
  const mode = (process.env.LLM_PROVIDER || 'auto').toLowerCase();
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();

  if (mode === 'mock') return null;
  if ((mode === 'gemini' || mode === 'auto') && geminiKey) {
    return new GeminiLLMAdapter(geminiKey, process.env.GEMINI_MODEL || 'gemini-2.5-flash');
  }
  if ((mode === 'openai' || mode === 'auto') && openaiKey) {
    return new OpenAILLMAdapter(openaiKey, process.env.OPENAI_MODEL || 'gpt-4o-mini');
  }
  return null;
}
