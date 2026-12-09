import { useEffect, useRef, useState } from 'react';
import {
  Phone,
  PhoneOff,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Send,
  ShoppingCart,
  Activity,
  Store,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';

interface RetailerSummary {
  retailer_id: string;
  retailer_name: string;
  city: string;
  state: string;
  preferred_language: string;
  distributor_id: string;
  do_not_call_flag: 'Yes' | 'No';
  preferred_calling_window: string;
}

interface RetailerContextResponse {
  retailer: RetailerSummary & {
    outlet_type: string;
    retailer_segment: string;
    synthetic_contact_id: string;
    estimated_monthly_sales_inr: number;
  };
  preferences: {
    preferred_calling_window: string;
    preferred_language: string;
    preferred_brands: string;
    purchase_frequency_days: number;
    typical_order_value_inr: number;
    cross_sell_opportunity: string;
    do_not_call_flag: 'Yes' | 'No';
  };
  inventory_snapshot_date: string | null;
  replenishment_candidates: Array<{
    sku_id: string;
    product_name: string;
    pack_size: string;
    last_order_quantity_units: number;
    available_stock_units: number;
    distributor_billing_price_inr: number;
  }>;
}

interface OrderDraftLine {
  sku_id: string;
  product_name: string;
  pack_size: string;
  selling_unit: string;
  quantity_units: number;
  unit_price_inr: number;
  line_total_inr: number;
  available_stock_units: number;
}

interface OrderDraft {
  call_id: string;
  draft_version: number;
  lines: OrderDraftLine[];
  total_value_inr: number;
  read_back_completed: boolean;
}

interface CallEvent {
  event_id: string;
  event_type: string;
  payload_json: string;
  created_at: string;
}

interface TranscriptMessage {
  speaker: 'agent' | 'retailer' | 'system';
  text: string;
  language?: string;
}

const SAMPLE_UTTERANCES = [
  'Haan bataiye, Parachute 500 ml ke 10 pieces bhej dijiye.',
  'Actually make it 15 pieces of Parachute 500 ml.',
  'Yes, confirm the order.',
  'Can you switch to English? I want Saffola Gold 1 litre 5 packs.',
  'Send 2 boxes of Parachute.',
  'Send Parachute small bottle.',
  'I am busy, call me after 5 PM.',
  'Last order arrived with the wrong quantity!',
  'Do not call me again.',
];

export default function App() {
  const [retailers, setRetailers] = useState<RetailerSummary[]>([]);
  const [selectedRetailerId, setSelectedRetailerId] = useState('R002');
  const [retailerCtx, setRetailerCtx] = useState<RetailerContextResponse | null>(null);
  const [overrideWindow, setOverrideWindow] = useState(true);

  const [callId, setCallId] = useState<string | null>(null);
  const [callStatus, setCallStatus] = useState<string>('IDLE');
  const [callState, setCallState] = useState<string>('IDLE');
  const [language, setLanguage] = useState<string>('Hindi');
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [draft, setDraft] = useState<OrderDraft | null>(null);
  const [events, setEvents] = useState<CallEvent[]>([]);
  const [confirmedOrder, setConfirmedOrder] = useState<Record<string, unknown> | null>(null);
  const [followUpTasks, setFollowUpTasks] = useState<Array<{ task_id: string; task_type: string; notes: string; scheduled_at: string | null }>>([]);

  const [inputText, setInputText] = useState('');
  const [isSending, setIsSending] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const recognitionRef = useRef<unknown>(null);

  useEffect(() => {
    fetch('/api/retailers')
      .then((r) => r.json())
      .then((data) => {
        if (data.retailers) setRetailers(data.retailers);
      })
      .catch(() => setErrorBanner('Failed to reach backend API. Ensure API server is running on port 3001.'));
  }, []);

  useEffect(() => {
    if (!selectedRetailerId) return;
    fetch(`/api/retailers/${selectedRetailerId}/context`)
      .then((r) => r.json())
      .then((data) => setRetailerCtx(data))
      .catch(() => {});
  }, [selectedRetailerId]);

  const speakText = (text: string, lang: string, ttsPayload?: { useBrowserTTS?: boolean; audioBase64?: string; mimeType?: string }) => {
    if (!ttsEnabled) return;
    if (ttsPayload?.audioBase64 && ttsPayload.mimeType) {
      const audio = new Audio(`data:${ttsPayload.mimeType};base64,${ttsPayload.audioBase64}`);
      audio.play().catch(() => {});
      return;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang.toLowerCase() === 'hindi' ? 'hi-IN' : 'en-IN';
      window.speechSynthesis.speak(utter);
    }
  };

  const startCall = async () => {
    setErrorBanner(null);
    setMessages([]);
    setConfirmedOrder(null);
    setFollowUpTasks([]);
    setEvents([]);
    setDraft(null);

    try {
      const res = await fetch('/api/calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          retailer_id: selectedRetailerId,
          override_calling_window: overrideWindow,
        }),
      });
      const data = await res.json();
      setCallId(data.session.call_id);
      setCallStatus(data.session.status);
      setCallState(data.session.state);
      setLanguage(data.session.language);
      setDraft(data.draft);

      if (!data.eligible) {
        setMessages([{ speaker: 'system', text: `CALL BLOCKED: ${data.block_reason}` }]);
        setErrorBanner(data.block_reason);
        return;
      }

      if (data.greeting) {
        setMessages([{ speaker: 'agent', text: data.greeting, language: data.session.language }]);
        speakText(data.greeting, data.session.language);
      }

      const detailRes = await fetch(`/api/calls/${data.session.call_id}`);
      const detail = await detailRes.json();
      setEvents(detail.events || []);
    } catch {
      setErrorBanner('Error starting simulated call.');
    }
  };

  const sendTurn = async (textOverride?: string, confidence = 1.0) => {
    const textToSend = (textOverride ?? inputText).trim();
    if (!textToSend || !callId || isSending) return;
    if (!textOverride) setInputText('');

    setMessages((prev) => [...prev, { speaker: 'retailer', text: textToSend }]);
    setIsSending(true);
    setErrorBanner(null);

    try {
      const res = await fetch(`/api/calls/${callId}/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: textToSend, stt_confidence: confidence }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorBanner(data.error || 'Failed to process turn');
        return;
      }

      setCallStatus(data.session.status);
      setCallState(data.session.state);
      setLanguage(data.language);
      setDraft(data.draft);
      setEvents(data.events || []);
      if (data.order) setConfirmedOrder(data.order);
      if (data.tasks) setFollowUpTasks(data.tasks);

      setMessages((prev) => [...prev, { speaker: 'agent', text: data.agent_text, language: data.language }]);
      speakText(data.agent_text, data.language, data.tts);
    } catch {
      setErrorBanner('Network error while sending turn.');
    } finally {
      setIsSending(false);
    }
  };

  const toggleVoiceMic = () => {
    const SpeechRec = (window as unknown as Record<string, unknown>).SpeechRecognition || (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
    if (!SpeechRec) {
      setErrorBanner('Browser SpeechRecognition is not supported in this browser. Please use Chrome/Edge or type in the box below.');
      return;
    }
    if (isListening && recognitionRef.current) {
      (recognitionRef.current as { stop: () => void }).stop();
      setIsListening(false);
      return;
    }

    const rec = new (SpeechRec as new () => {
      lang: string;
      interimResults: boolean;
      onresult: (e: { results: ArrayLike<ArrayLike<{ transcript: string; confidence: number }>> }) => void;
      onerror: () => void;
      onend: () => void;
      start: () => void;
      stop: () => void;
    })();
    rec.lang = language.toLowerCase() === 'hindi' ? 'hi-IN' : 'en-IN';
    rec.interimResults = false;
    rec.onresult = (e) => {
      const res = e.results[0][0];
      if (res?.transcript) {
        sendTurn(res.transcript, res.confidence || 0.9);
      }
    };
    rec.onerror = () => setIsListening(false);
    rec.onend = () => setIsListening(false);
    recognitionRef.current = rec;
    setIsListening(true);
    rec.start();
  };

  const endCallLocally = () => {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    setCallStatus('COMPLETED');
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <h1>Marico AI General Trade Telecalling Console</h1>
          <div className="subtitle">
            Simulated Voice-to-Voice Outbound Sales Agent · Deterministic Stock, Pricing & Order Confirmation
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span className="badge">State: {callState}</span>
          <span className={`badge ${callStatus === 'ACTIVE' ? 'success' : callStatus === 'BLOCKED' ? 'danger' : ''}`}>
            Status: {callStatus}
          </span>
          <span className="badge">Lang: {language}</span>
        </div>
      </header>

      {errorBanner && (
        <div className="card" style={{ borderColor: '#b3261e', background: '#fce8e6', color: '#b3261e', display: 'flex', gap: 8, alignItems: 'center' }}>
          <AlertTriangle size={18} />
          <span>{errorBanner}</span>
        </div>
      )}

      <div className="grid">
        {/* LEFT COLUMN: Retailer Context & Call Controls */}
        <div>
          <section className="card">
            <h2><Store size={16} /> Retailer Context</h2>
            <label style={{ fontSize: '0.8rem', color: '#5b687d', display: 'block', marginBottom: 4 }}>
              Select Synthetic Retailer (100 total)
            </label>
            <select
              className="select"
              value={selectedRetailerId}
              onChange={(e) => setSelectedRetailerId(e.target.value)}
              disabled={callStatus === 'ACTIVE'}
            >
              {retailers.map((r) => (
                <option key={r.retailer_id} value={r.retailer_id}>
                  {r.retailer_id} — {r.retailer_name} ({r.city}, {r.preferred_language}){r.do_not_call_flag === 'Yes' ? ' [DNC]' : ''}
                </option>
              ))}
            </select>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', marginTop: 10 }}>
              <input type="checkbox" checked={overrideWindow} onChange={(e) => setOverrideWindow(e.target.checked)} />
              Override calling window for demo (never bypasses DNC)
            </label>

            <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
              <button className="btn btn-primary" style={{ flex: 1 }} onClick={startCall} disabled={callStatus === 'ACTIVE'}>
                <Phone size={15} /> Start Simulated Call
              </button>
              <button className="btn btn-danger" onClick={endCallLocally} disabled={callStatus !== 'ACTIVE'}>
                <PhoneOff size={15} />
              </button>
            </div>

            {retailerCtx && (
              <div className="kv-list" style={{ marginTop: 14 }}>
                <span className="kv-label">Retailer</span>
                <strong>{retailerCtx.retailer.retailer_name} ({retailerCtx.retailer.outlet_type})</strong>
                <span className="kv-label">Location</span>
                <span>{retailerCtx.retailer.city}, {retailerCtx.retailer.state}</span>
                <span className="kv-label">Distributor</span>
                <span><strong>{retailerCtx.retailer.distributor_id}</strong> (snapshot {retailerCtx.inventory_snapshot_date})</span>
                <span className="kv-label">Calling Window</span>
                <span>{retailerCtx.preferences.preferred_calling_window}</span>
                <span className="kv-label">DNC Flag</span>
                <span className={`badge ${retailerCtx.preferences.do_not_call_flag === 'Yes' ? 'danger' : 'success'}`}>
                  {retailerCtx.preferences.do_not_call_flag}
                </span>
                <span className="kv-label">Cross-sell</span>
                <span>{retailerCtx.preferences.cross_sell_opportunity}</span>
              </div>
            )}
          </section>

          {retailerCtx && (
            <section className="card">
              <h2>Top Replenishment History</h2>
              <table className="table">
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Last</th>
                    <th>Stock</th>
                    <th>Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {retailerCtx.replenishment_candidates.map((c) => (
                    <tr key={c.sku_id}>
                      <td>
                        <strong>{c.sku_id}</strong> {c.product_name} ({c.pack_size})
                      </td>
                      <td>{c.last_order_quantity_units}</td>
                      <td>{c.available_stock_units}</td>
                      <td>₹{c.distributor_billing_price_inr}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </div>

        {/* CENTER COLUMN: Voice & Transcript Console */}
        <div>
          <section className="card">
            <h2 style={{ justifyContent: 'space-between' }}>
              <span>Two-Way Conversation Transcript</span>
              <span style={{ display: 'flex', gap: 6 }}>
                <button className="btn" onClick={() => setTtsEnabled((v) => !v)} title="Toggle Agent Voice">
                  {ttsEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
                  {ttsEnabled ? 'Voice On' : 'Muted'}
                </button>
              </span>
            </h2>

            <div className="transcript">
              {messages.length === 0 && (
                <div style={{ color: '#5b687d', fontSize: '0.85rem', textAlign: 'center', marginTop: 120 }}>
                  Select a retailer and click <strong>Start Simulated Call</strong> to begin.
                </div>
              )}
              {messages.map((m, idx) => (
                <div key={idx} className={`bubble ${m.speaker === 'agent' ? 'agent' : 'retailer'}`}>
                  <div className="bubble-meta">
                    {m.speaker === 'agent' ? `AI Agent (${m.language || language})` : m.speaker === 'system' ? 'System' : 'Retailer'}
                  </div>
                  <div>{m.text}</div>
                </div>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                sendTurn();
              }}
              style={{ display: 'flex', gap: 8 }}
            >
              <button
                type="button"
                className={`btn ${isListening ? 'btn-danger' : ''}`}
                onClick={toggleVoiceMic}
                disabled={callStatus !== 'ACTIVE'}
                title="Speak via Microphone"
              >
                {isListening ? <MicOff size={16} /> : <Mic size={16} />}
              </button>
              <input
                className="input"
                placeholder={callStatus === 'ACTIVE' ? 'Type or speak retailer response...' : 'Start an active call first...'}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                disabled={callStatus !== 'ACTIVE' || isSending}
              />
              <button type="submit" className="btn btn-primary" disabled={callStatus !== 'ACTIVE' || isSending || !inputText.trim()}>
                <Send size={15} /> Send
              </button>
            </form>

            <div className="chip-row">
              {SAMPLE_UTTERANCES.map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="chip"
                  disabled={callStatus !== 'ACTIVE' || isSending}
                  onClick={() => sendTurn(sample)}
                >
                  {sample}
                </button>
              ))}
            </div>
          </section>
        </div>

        {/* RIGHT COLUMN: Order Draft, Tool Activity & Outcome */}
        <div>
          <section className="card">
            <h2 style={{ justifyContent: 'space-between' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <ShoppingCart size={16} /> Order Draft {draft ? `(v${draft.draft_version})` : ''}
              </span>
              {draft?.read_back_completed && <span className="badge success">Read-back Done</span>}
            </h2>
            {!draft || draft.lines.length === 0 ? (
              <div style={{ color: '#5b687d', fontSize: '0.84rem' }}>No items in draft yet.</div>
            ) : (
              <>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Qty</th>
                      <th>Stock</th>
                      <th>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {draft.lines.map((l) => (
                      <tr key={l.sku_id}>
                        <td>
                          <strong>{l.sku_id}</strong> {l.product_name} ({l.pack_size})
                        </td>
                        <td>{l.quantity_units} {l.selling_unit}</td>
                        <td>{l.available_stock_units}</td>
                        <td>₹{l.line_total_inr}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div style={{ textAlign: 'right', marginTop: 10, fontWeight: 700, fontSize: '0.95rem' }}>
                  Total Billing Value: ₹{draft.total_value_inr}
                </div>
              </>
            )}
          </section>

          {(confirmedOrder !== null || followUpTasks.length > 0) && (
            <section className="card" style={{ borderColor: '#137333' }}>
              <h2><CheckCircle2 size={16} color="#137333" /> Final Outcome & Structured Output</h2>
              {followUpTasks.map((t) => (
                <div key={t.task_id} style={{ fontSize: '0.82rem', marginBottom: 8 }}>
                  <span className="badge warn">{t.task_type}</span> {t.notes} {t.scheduled_at ? `(${t.scheduled_at})` : ''}
                </div>
              ))}
              {confirmedOrder !== null && (
                <pre className="json-box">{JSON.stringify(confirmedOrder, null, 2)}</pre>
              )}
            </section>
          )}

          <section className="card">
            <h2><Activity size={16} /> Agent Tool & State Audit Log</h2>
            <div className="event-list">
              {events.length === 0 && <div style={{ color: '#5b687d' }}>No events yet.</div>}
              {events
                .filter((e) => e.event_type !== 'TRANSCRIPT_RETAILER' && e.event_type !== 'TRANSCRIPT_AGENT')
                .map((ev) => (
                  <div key={ev.event_id} className="event-item">
                    <strong>{ev.event_type}</strong>
                    <div style={{ color: '#5b687d', wordBreak: 'break-word' }}>{ev.payload_json}</div>
                  </div>
                ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
