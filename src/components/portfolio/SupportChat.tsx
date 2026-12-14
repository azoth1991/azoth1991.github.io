import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cx, useReducedMotion, wait } from './motion';

/* ---------------------------------------------------------------- data */

interface Order { id: string; name: string; price: number; status: string; delivered: boolean; tone: string }

/** Dates are relative to today, so weekdays and the delivery estimate are always real calendar dates. */
const DAY = 86_400_000;
const day = (offset: number) => new Date(Date.now() + offset * DAY);
const shortDate = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const longDate = (d: Date) => d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

const ORDERS: Order[] = [
  { id: 'A1042', name: 'Stoneware mug, set of 2', price: 48, status: `Delivered · ${shortDate(day(-5))}`, delivered: true, tone: 'clay' },
  { id: 'A1037', name: 'Linen throw blanket', price: 64, status: `Delivered · ${shortDate(day(-11))}`, delivered: true, tone: 'sky' },
  { id: 'A1051', name: 'Oak desk lamp', price: 89, status: 'In transit', delivered: false, tone: 'moss' },
];
const orderById = (id: string) => ORDERS.find((o) => o.id === id)!;

const REASONS = [
  { id: 'broken', label: 'Arrived broken or cracked', share: 1, note: 'Full refund. No need to send it back.' },
  { id: 'missing', label: 'Parts are missing', share: 1, note: 'Full refund. No need to send it back.' },
  { id: 'usable', label: 'Damaged, but I’ll keep it', share: 0.3, note: 'Keep the item and get 30% back.' },
] as const;
type ReasonId = (typeof REASONS)[number]['id'];
const reasonById = (id: ReasonId) => REASONS.find((r) => r.id === id)!;

const money = (n: number) => `$${n.toFixed(2)}`;

type Card =
  | { kind: 'orders'; purpose: 'refund' | 'track'; selected?: string }
  | { kind: 'refund'; orderId: string; step: 1 | 2; reason?: ReasonId; submitted?: boolean }
  | { kind: 'success'; orderId: string; amount: number; ref: string }
  | { kind: 'tracking'; orderId: string; notify?: boolean }
  | { kind: 'handoff'; connected?: boolean }
  | { kind: 'clarify'; chosen?: string };

interface Msg { id: number; from: 'bot' | 'user'; text?: string; card?: Card }
type Intent = 'refund' | 'track' | 'human' | 'greet' | 'thanks';

const DEFAULT_CHIPS = ['My item arrived damaged', 'Where’s my order?', 'Talk to a person'];
const AFTER_CHIPS = ['Where’s my order?', 'Talk to a person', 'That’s all, thanks'];

function detectIntent(text: string): Intent | null {
  const t = text.toLowerCase();
  if (/(human|agent|person|representative|real person|someone real|转人工|人工)/.test(t)) return 'human';
  if (/(refund|money back|return|damag|broken|break|crack|shatter|chipped|defect|missing part|退款|破损|坏)/.test(t)) return 'refund';
  if (/(track|where|shipping|shipment|deliver|package|parcel|arriv|status|物流|快递|到哪)/.test(t)) return 'track';
  if (/^(hi|hello|hey|yo|good (morning|afternoon|evening))\b/.test(t)) return 'greet';
  if (/(thank|thx|that's all|that’s all|all good|perfect|great)/.test(t)) return 'thanks';
  return null;
}

/* --------------------------------------------------------------- cards */

function CardShell({ title, status, children, locked }: { title: string; status?: ReactNode; children: ReactNode; locked?: boolean }) {
  return (
    <div className={cx('im-card', locked && 'is-locked')}>
      <div className="im-card-head">
        <span className="im-card-title">{title}</span>
        {status}
      </div>
      {children}
    </div>
  );
}

const Done = ({ children = 'Done' }: { children?: ReactNode }) => (
  <span className="im-pill is-done">
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
    {children}
  </span>
);

function Thumb({ tone }: { tone: string }) {
  return <span className={`im-thumb im-thumb-${tone}`} aria-hidden="true"><span /></span>;
}

/* ---------------------------------------------------------------- chat */

export default function SupportChat() {
  const reduced = useReducedMotion();
  const greeting = (): Msg => ({ id: 0, from: 'bot', text: 'Hi, I’m Ava, the support assistant. I can help with damaged items, refunds and deliveries.' });
  const [msgs, setMsgs] = useState<Msg[]>(() => [greeting()]);
  const [typing, setTyping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [chips, setChips] = useState(DEFAULT_CHIPS);
  const [refunded, setRefunded] = useState<string[]>([]);
  const idRef = useRef(1);
  const session = useRef(0);
  const misses = useRef(0);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = logRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }, [msgs, typing, chips, reduced]);

  // When the suggestion row wraps or a card changes height, the log shrinks or grows.
  // If the reader was at the bottom, keep them there so nothing sits under the composer.
  useEffect(() => {
    const el = logRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let atBottom = true;
    const onScroll = () => { atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48; };
    const ro = new ResizeObserver(() => { if (atBottom) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    Array.from(el.children).forEach((child) => ro.observe(child));
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { ro.disconnect(); el.removeEventListener('scroll', onScroll); };
  }, [msgs]);

  const push = (m: Omit<Msg, 'id'>) => setMsgs((list) => [...list, { ...m, id: (idRef.current += 1) }]);
  const updateCard = (id: number, patch: Partial<Card>) =>
    setMsgs((list) => list.map((m) => (m.id === id && m.card ? { ...m, card: { ...m.card, ...patch } as Card } : m)));

  /** Bot replies: a typing indicator, then each part in turn. */
  const reply = async (parts: Omit<Msg, 'id' | 'from'>[], nextChips?: string[]) => {
    const s = session.current;
    setBusy(true);
    for (const part of parts) {
      setTyping(true);
      await wait(reduced ? 250 : 620 + Math.min(520, (part.text?.length ?? 0) * 6));
      if (s !== session.current) return;
      setTyping(false);
      push({ from: 'bot', ...part });
      await wait(reduced ? 0 : 160);
      if (s !== session.current) return;
    }
    if (nextChips) setChips(nextChips);
    setBusy(false);
  };

  const route = (intent: Intent | null) => {
    if (intent) misses.current = 0;
    switch (intent) {
      case 'refund':
        return reply([
          { text: 'I’m sorry it arrived damaged. Which order is it?' },
          { card: { kind: 'orders', purpose: 'refund' } },
        ], []);
      case 'track':
        return reply([
          { text: 'Here’s the latest on your order that’s on its way.' },
          { card: { kind: 'tracking', orderId: 'A1051' } },
        ], ['Track a different order', 'Talk to a person', 'That’s all, thanks']);
      case 'human':
        return reply([
          { text: 'Sure. I’ll pass this conversation along so you won’t have to repeat anything.' },
          { card: { kind: 'handoff' } },
        ], []);
      case 'greet':
        return reply([{ text: 'Hi! What can I help with today?' }], DEFAULT_CHIPS);
      case 'thanks':
        return reply([{ text: 'Glad I could help. I’m here if anything else comes up.' }], DEFAULT_CHIPS);
      default: {
        misses.current += 1;
        if (misses.current >= 2) {
          misses.current = 0;
          return reply([
            { text: 'I’m still not sure I understand, and I’d rather not guess. A teammate can take it from here.' },
            { card: { kind: 'handoff' } },
          ], []);
        }
        return reply([
          { text: 'I want to get this right. Which of these is closest?' },
          { card: { kind: 'clarify' } },
        ], []);
      }
    }
  };

  const send = (raw: string) => {
    const text = raw.trim();
    if (!text || busy) return;
    push({ from: 'user', text });
    setInput('');
    setChips([]);
    if (text === 'Track a different order') {
      reply([{ text: 'Which order would you like to track?' }, { card: { kind: 'orders', purpose: 'track' } }], []);
      return;
    }
    route(detectIntent(text));
  };

  const reset = () => {
    session.current += 1;
    misses.current = 0;
    setMsgs([greeting()]);
    setTyping(false);
    setBusy(false);
    setInput('');
    setChips(DEFAULT_CHIPS);
    setRefunded([]);
  };

  /* ---- card actions ---- */

  const pickOrder = (m: Msg, orderId: string) => {
    const card = m.card;
    if (card?.kind !== 'orders' || card.selected || busy) return;
    updateCard(m.id, { selected: orderId });
    const order = orderById(orderId);
    push({ from: 'user', text: `${order.name} · #${order.id}` });
    if (card.purpose === 'refund') {
      reply([
        { text: 'Thanks. Two quick steps, and you’ll see the exact amount before anything is submitted.' },
        { card: { kind: 'refund', orderId, step: 1 } },
      ]);
    } else {
      reply([{ card: { kind: 'tracking', orderId } }], AFTER_CHIPS);
    }
  };

  const submitRefund = (m: Msg) => {
    const card = m.card;
    if (card?.kind !== 'refund' || card.submitted || !card.reason || busy) return;
    updateCard(m.id, { submitted: true });
    setRefunded((r) => [...r, card.orderId]);
    const amount = orderById(card.orderId).price * reasonById(card.reason).share;
    reply([
      { card: { kind: 'success', orderId: card.orderId, amount, ref: `RF-${48210 + idRef.current}` } },
      { text: 'Is there anything else I can help with?' },
    ], AFTER_CHIPS);
  };

  const pickClarify = (m: Msg, label: string, intent: Intent) => {
    if (m.card?.kind !== 'clarify' || m.card.chosen || busy) return;
    updateCard(m.id, { chosen: label });
    push({ from: 'user', text: label });
    route(intent);
  };

  const connect = (m: Msg) => {
    if (m.card?.kind !== 'handoff' || m.card.connected || busy) return;
    updateCard(m.id, { connected: true });
    reply([{ text: 'You’re in the queue. A teammate will reply right here, usually within a few minutes.' }], ['That’s all, thanks']);
  };

  /* ---- card rendering ---- */

  const renderCard = (m: Msg) => {
    const card = m.card!;
    switch (card.kind) {
      case 'orders': {
        const locked = Boolean(card.selected);
        return (
          <CardShell title={card.purpose === 'refund' ? 'Select an order' : 'Your orders'} locked={locked} status={locked ? <Done>Selected</Done> : null}>
            <ul className="im-orders">
              {ORDERS.map((o) => {
                const done = refunded.includes(o.id);
                const ineligible = card.purpose === 'refund' && (!o.delivered || done);
                const chosen = card.selected === o.id;
                return (
                  <li key={o.id}>
                    <button
                      type="button"
                      className={cx('im-order', chosen && 'is-chosen')}
                      disabled={locked || ineligible || busy}
                      aria-pressed={chosen}
                      onClick={() => pickOrder(m, o.id)}
                    >
                      <Thumb tone={o.tone} />
                      <span className="im-order-text">
                        <span className="im-order-name">{o.name}</span>
                        <span className="im-order-meta">#{o.id} · {done && card.purpose === 'refund' ? 'Refund requested' : card.purpose === 'refund' && !o.delivered ? 'Not delivered yet' : o.status}</span>
                      </span>
                      <span className="im-order-price">{money(o.price)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </CardShell>
        );
      }
      case 'refund': {
        const order = orderById(card.orderId);
        const reason = card.reason ? reasonById(card.reason) : null;
        const amount = reason ? order.price * reason.share : order.price;
        const locked = Boolean(card.submitted);
        return (
          <CardShell
            title="Refund request"
            locked={locked}
            status={locked ? <Done>Submitted</Done> : <span className="im-pill">Step {card.step} of 2</span>}
          >
            <div className="im-refund-order"><Thumb tone={order.tone} /><span>{order.name}<small>#{order.id} · {money(order.price)}</small></span></div>
            {card.step === 1 ? (
              <div className="im-step" key="s1">
                <fieldset className="im-reasons" disabled={locked}>
                  <legend>What happened?</legend>
                  {REASONS.map((r) => (
                    <label key={r.id} className={cx('im-radio', card.reason === r.id && 'is-on')}>
                      <input type="radio" name={`reason-${m.id}`} checked={card.reason === r.id} onChange={() => updateCard(m.id, { reason: r.id })} />
                      <span className="im-radio-dot" aria-hidden="true" />
                      <span>{r.label}</span>
                    </label>
                  ))}
                </fieldset>
                <button type="button" className="im-btn im-btn-primary" disabled={!card.reason} onClick={() => updateCard(m.id, { step: 2 })}>
                  Review refund
                </button>
              </div>
            ) : (
              <div className="im-step" key="s2">
                <dl className="im-summary">
                  <div><dt>Reason</dt><dd>{reason?.label}</dd></div>
                  <div><dt>Item price</dt><dd>{money(order.price)}</dd></div>
                  {reason && reason.share < 1 && <div><dt>Partial refund</dt><dd>30%</dd></div>}
                  <div><dt>Refund to</dt><dd>Card ending 4242</dd></div>
                  <div className="im-summary-total"><dt>You’ll receive</dt><dd>{money(amount)}</dd></div>
                </dl>
                <p className="im-fineprint">{reason?.note} Usually 3–5 business days.</p>
                {!locked && (
                  <div className="im-actions">
                    <button type="button" className="im-btn" onClick={() => updateCard(m.id, { step: 1 })}>Back</button>
                    <button type="button" className="im-btn im-btn-primary" disabled={busy} onClick={() => submitRefund(m)}>Confirm {money(amount)} refund</button>
                  </div>
                )}
              </div>
            )}
          </CardShell>
        );
      }
      case 'success':
        return (
          <div className="im-card im-success">
            <svg className="im-check" viewBox="0 0 48 48" width="44" height="44" aria-hidden="true">
              <circle cx="24" cy="24" r="21" pathLength={100} />
              <path d="m15 24.5 6.5 6.5L34 18" pathLength={100} />
            </svg>
            <p className="im-success-title">Refund requested</p>
            <p className="im-success-amount">{money(card.amount)}</p>
            <p className="im-success-meta">Back to card ending 4242 in 3–5 business days.<br />Reference {card.ref}</p>
          </div>
        );
      case 'tracking': {
        const order = orderById(card.orderId);
        const steps = order.delivered
          ? [['Ordered', 'done'], ['Shipped', 'done'], ['In transit', 'done'], ['Out for delivery', 'done'], [order.status, 'current']]
          : [[`Ordered · ${shortDate(day(-4))}`, 'done'], [`Shipped · ${shortDate(day(-3))}`, 'done'], [`In transit · Regional hub, ${shortDate(day(-1))}`, 'current'], ['Out for delivery', 'todo'], ['Delivered', 'todo']];
        return (
          <CardShell title={`Order #${order.id}`} status={<span className={cx('im-pill', order.delivered ? 'is-done' : 'is-info')}>{order.delivered ? 'Delivered' : `Arriving ${longDate(day(2))}`}</span>}>
            <div className="im-refund-order"><Thumb tone={order.tone} /><span>{order.name}<small>Tracking 1Z 84A 2219 0035</small></span></div>
            <ol className="im-track">
              {steps.map(([label, state]) => (
                <li key={label} className={`is-${state}`} aria-current={state === 'current' ? 'step' : undefined}>
                  <span className="im-track-dot" aria-hidden="true" />
                  {label}
                </li>
              ))}
            </ol>
            {!order.delivered && (
              card.notify
                ? <p className="im-inline-done"><Done>Delivery updates on</Done></p>
                : <button type="button" className="im-btn" onClick={() => updateCard(m.id, { notify: true })}>Notify me when it’s out for delivery</button>
            )}
          </CardShell>
        );
      }
      case 'handoff':
        return (
          <CardShell title="Talk to a person" locked={card.connected} status={card.connected ? <Done>In queue</Done> : null}>
            <p className="im-card-text">A support teammate will see this whole conversation. Typical wait is a few minutes.</p>
            {!card.connected && (
              <button type="button" className="im-btn im-btn-primary" disabled={busy} onClick={() => connect(m)}>Connect me</button>
            )}
          </CardShell>
        );
      case 'clarify': {
        const options: [string, Intent][] = [['Refund for a damaged item', 'refund'], ['Track a delivery', 'track'], ['Talk to a person', 'human']];
        return (
          <CardShell title="Did you mean…" locked={Boolean(card.chosen)}>
            <div className="im-options">
              {options.map(([label, intent]) => (
                <button
                  key={label}
                  type="button"
                  className={cx('im-option', card.chosen === label && 'is-chosen')}
                  disabled={Boolean(card.chosen) || busy}
                  onClick={() => pickClarify(m, label, intent)}
                >
                  {label}
                </button>
              ))}
            </div>
          </CardShell>
        );
      }
    }
  };

  return (
    <div className="im-stage">
      <div className="im-phone">
        <div className="im-screen">
          <header className="im-header">
            <span className="im-avatar" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 3.5 13.9 9l5.6 1.9-5.6 1.9L12 18.5l-1.9-5.7L4.5 11l5.6-1.9L12 3.5Z" fill="currentColor" /></svg>
            </span>
            <div className="im-header-text">
              <p className="im-name">Ava</p>
              <p className="im-status"><span className="im-online" aria-hidden="true" />Support assistant · Online</p>
            </div>
            <button type="button" className="im-icon-btn" onClick={reset} aria-label="Reset conversation" title="Reset conversation">
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.75 8a5.25 5.25 0 1 0 1.6-3.77M2.5 2.5v3h3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          </header>

          <div className="im-log" ref={logRef} role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation">
            <p className="im-day">Today</p>
            {msgs.map((m) => (
              <div key={m.id} className={cx('im-row', m.from === 'bot' ? 'is-bot' : 'is-user')}>
                {m.text && <p className="im-bubble"><span className="sr-only">{m.from === 'bot' ? 'Ava: ' : 'You: '}</span>{m.text}</p>}
                {m.card && <div className="im-card-wrap">{renderCard(m)}</div>}
              </div>
            ))}
            {typing && (
              <div className="im-row is-bot">
                <div className="im-typing" role="img" aria-label="Ava is typing">
                  <span /><span /><span />
                </div>
              </div>
            )}
          </div>

          <div className="im-composer">
            {chips.length > 0 && (
              <div className="im-chips" aria-label="Suggested replies">
                {chips.map((c, i) => (
                  <button key={c} type="button" className="im-chip" style={{ animationDelay: `${i * 40}ms` }} disabled={busy} onClick={() => send(c)}>{c}</button>
                ))}
              </div>
            )}
            <form className="im-form" onSubmit={(e) => { e.preventDefault(); send(input); }}>
              <label className="sr-only" htmlFor="im-input">Message Ava</label>
              <input
                id="im-input"
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Describe the issue…"
                autoComplete="off"
              />
              <button type="submit" className="im-send" aria-label="Send" disabled={!input.trim() || busy}>
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            </form>
          </div>
        </div>
      </div>

      <aside className="im-guide" aria-label="Things to try">
        <p className="im-guide-title">Try it</p>
        <ul>
          {[
            ['Main flow', 'My mug arrived cracked', 'Pick the order, choose a reason, review the amount, confirm.'],
            ['Light flow', 'Where is my lamp?', 'Tracking card with the current step and delivery estimate.'],
            ['Low confidence', 'Can I change my email address?', 'Asks once to clarify, then offers a person instead of guessing.'],
          ].map(([label, text, desc]) => (
            <li key={label}>
              <button type="button" className="im-guide-item" disabled={busy} onClick={() => send(text)}>
                <span className="im-guide-label">{label}</span>
                <span className="im-guide-text">“{text}”</span>
                <span className="im-guide-desc">{desc}</span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}
