import { useEffect, useRef, useState, type FormEvent, type InputHTMLAttributes } from 'react';
import { createRoot } from 'react-dom/client';
import { motion, useReducedMotion, type Variants } from 'motion/react';
import { ArrowLeft, ArrowRight, BookOpen, Check, LogOut, Mail, Newspaper, Pause, Play } from 'lucide-react';

export default function App() {
  const reduced = useReducedMotion();
  const [email, setEmail] = useState('');
  const [owner, setOwner] = useState<string | null>(null);
  const [demo, setDemo] = useState(false);
  const [step, setStep] = useState<'email' | 'code' | 'link'>(initialLink ? 'link' : 'email');
  const [link, setLink] = useState(initialLink);
  const [challenge, setChallenge] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [orders, setOrders] = useState<CustomerOrder[] | null>(null);
  const [orderError, setOrderError] = useState('');
  const [revision, retryOrders] = useState(0);
  const [resendAt, setResendAt] = useState(0);
  const [clock, setClock] = useState(0);
  const [playVideo, setPlayVideo] = useState(true);
  const [wide, setWide] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const firstView = useRef(true);
  const isLink = step === 'link';
  const codeStep = step === 'code';
  const cooldown = Math.max(0, Math.ceil((resendAt - clock) / 1000));

  useEffect(() => {
    let current = true;
    let confirmingLink = Boolean(initialLink);
    function acceptLink() {
      const proof = takeLoginLink();
      if (!proof) return;
      confirmingLink = true;
      setLink(proof);
      setOwner(null);
      setError('');
      setNote('');
      setStep('link');
    }
    window.addEventListener('hashchange', acceptLink);
    api<Session>('/session')
      .then(session => {
        if (!current) return;
        setDemo(session.demo);
        if (!confirmingLink) setOwner(session.email);
      })
      .catch(() => {
        if (current) setError('Не удалось проверить вход. Попробуйте войти по почте.');
      })
      .finally(() => {
        if (current) setBusy(false);
      });
    return () => {
      current = false;
      window.removeEventListener('hashchange', acceptLink);
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const update = () => setWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    if (busy || owner || step === 'email' && firstView.current) return;
    if (step === 'code') field.current?.focus();
    else if (step === 'email') field.current?.focus();
  }, [busy, owner, step]);

  useEffect(() => {
    if (owner && !firstView.current) heading.current?.focus();
  }, [owner]);

  useEffect(() => {
    if (!resendAt) return;
    const interval = window.setInterval(() => {
      const now = Date.now();
      setClock(now);
      if (now >= resendAt) window.clearInterval(interval);
    }, 500);
    return () => window.clearInterval(interval);
  }, [resendAt]);

  useEffect(() => {
    if (!owner) return;
    let current = true;
    const controller = new AbortController();
    setOrders(null);
    setOrderError('');
    Promise.all([
      api<{ briefs: BookBrief[] }>('/book-briefs', undefined, controller.signal),
      api<{ orders: SavedIssue[] }>('/orders', undefined, controller.signal),
    ]).then(([books, papers]) => {
      if (!current) return;
      const combined: CustomerOrder[] = [
        ...books.briefs.map(book => ({
          id: book.id,
          title: book.hero,
          kind: 'book' as const,
          created: book.created,
          status: bookStatuses[book.status] ?? 'Новый',
          href: '/book?' + new URLSearchParams({ volume: book.volume, order: book.id }),
        })),
        ...papers.orders.map(issue => ({
          id: issue.id,
          title: issue.title,
          kind: 'paper' as const,
          created: issue.created,
          status: 'Сохранено',
          href: '/newspaper?' + new URLSearchParams({ order: issue.id }) + '#archive',
        })),
      ];
      setOrders(combined.sort((a, b) => b.created - a.created));
    }).catch(reason => {
      if (!current) return;
      if (reason.message === 'login') {
        setOwner(null);
        setStep('email');
        setError(messages.login);
      } else setOrderError('Не удалось загрузить заказы.');
    });
    return () => { current = false; controller.abort(); };
  }, [owner, revision]);

  async function sendCode(resend = false) {
    if (busy || resend && cooldown > 0) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const address = email.trim().toLowerCase();
      const result = await api<{ challenge: string }>('/login/request', { email: address, returnTo: 'account' });
      const now = Date.now();
      setEmail(address);
      setChallenge(result.challenge);
      setCode('');
      setClock(now);
      setResendAt(now + 30_000);
      if (resend) setNote('Отправили новый код.');
      firstView.current = false;
      setStep('code');
    } catch (reason) {
      setError(describeError(reason));
    } finally { setBusy(false); }
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const proof = isLink ? link : { challenge, code };
      if (!proof) throw new Error('proof');
      const session = await api<{ email: string }>('/login/verify', proof);
      firstView.current = false;
      setOwner(session.email);
      setEmail('');
      resetForm();
    } catch (reason) {
      setError(describeError(reason));
    } finally { setBusy(false); }
  }

  function resetForm() {
    setError('');
    setNote('');
    setCode('');
    setChallenge('');
    setLink(null);
    setResendAt(0);
    setStep('email');
  }

  async function logout() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api('/logout', {});
      setOwner(null);
      setOrders(null);
      resetForm();
    } catch (reason) { setError(describeError(reason)); }
    finally { setBusy(false); }
  }

  if (owner) return (
    <main className="dashboard min-h-screen">
      <header className="dashboard-bar">
        <Logo />
        <nav aria-label="Личный кабинет" className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <a className="quiet-link" href="/">Все подарки</a>
          <button className="quiet-link inline-flex items-center gap-2" type="button" disabled={busy} onClick={logout}>
            <LogOut size={16} aria-hidden /> Выйти
          </button>
        </nav>
      </header>
      <motion.div className="dashboard-body" initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }}>
        <h1 ref={heading} tabIndex={-1} className="account-heading">Мои заказы</h1>
        <p className="account-email">{owner}</p>
        {error && <p role="alert" className="account-error">{error}</p>}
        <section aria-label="Список заказов" aria-busy={!orders && !orderError}>
          {orderError ? (
            <div className="orders-empty">
              <p role="alert">{orderError}</p>
              <button className="account-primary" type="button" onClick={() => retryOrders(count => count + 1)}>Повторить</button>
            </div>
          ) : !orders ? (
            <p className="orders-empty" role="status">Загружаем заказы…</p>
          ) : orders.length ? (
            <ul className="orders-list" role="list">
              {orders.map(order => <OrderRow key={order.kind + order.id} order={order} />)}
            </ul>
          ) : (
            <div className="orders-empty">
              <BookOpen size={29} aria-hidden />
              <h2>Заказов пока нет</h2>
              <p>Здесь будут ваши книги и сохранённые газеты.</p>
              <a className="account-primary" href="/">Выбрать подарок <ArrowRight size={17} aria-hidden /></a>
            </div>
          )}
        </section>
      </motion.div>
    </main>
  );

  return (
    <main className="account-shell flex min-h-screen w-full p-2 lg:p-4">
      <aside className="hero relative hidden h-full w-[52%] shrink-0 overflow-hidden lg:flex" aria-label="Вход в личный кабинет">
        {wide && !reduced && (
          <video ref={video} className="absolute inset-0 size-full object-cover" autoPlay muted loop playsInline aria-hidden="true" poster={scene}
            onPlay={() => setPlayVideo(true)} onPause={() => setPlayVideo(false)} onError={() => setPlayVideo(false)}>
            <source src={videoSource} type="video/mp4" />
          </video>
        )}
        <div className="hero-brand"><Logo /></div>
        <motion.div
          className="hero-copy z-10"
          initial={reduced ? false : 'hidden'}
          animate="visible"
          variants={{ hidden: { opacity: 0 }, visible: { opacity: 1, transition: { staggerChildren: 0.15, delayChildren: 0.2 } } }}
        >
          <motion.p variants={rise} className="hero-title">Ваши истории</motion.p>
          <motion.p variants={rise} className="hero-description">Книги и газеты, которые вы создали для близких.</motion.p>
          <motion.ol variants={rise} className="hero-steps">
            <StepItem number={1} text="Укажите почту" active={step === 'email'} />
            <StepItem number={2} text="Подтвердите вход" active={step !== 'email'} />
            <StepItem number={3} text="Откройте заказы" />
          </motion.ol>
        </motion.div>
        {wide && !reduced && <button
          className="video-toggle"
          type="button"
          aria-label={playVideo ? 'Приостановить фоновое видео' : 'Воспроизвести фоновое видео'}
          onClick={() => {
            if (playVideo) video.current?.pause();
            else void video.current?.play().catch(() => setPlayVideo(false));
          }}
        >{playVideo ? <Pause size={17} aria-hidden /> : <Play size={17} aria-hidden />}</button>}
      </aside>
      <section className="account-panel flex min-w-0 flex-1 flex-col">
        <header className="account-bar">
          <div className="lg:hidden"><Logo /></div>
          <a href="/" className="quiet-link inline-flex items-center gap-2"><ArrowLeft size={16} aria-hidden /> Все подарки</a>
        </header>
        <div className="form-wrap flex flex-1 items-center justify-center">
          <motion.div
            className="w-full max-w-md"
            initial={reduced ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.8, ease: 'easeOut' }}
          >
            <h1 className="account-heading">{isLink ? 'Вход по письму' : codeStep ? 'Код из письма' : 'Личный кабинет'}</h1>
            <p className="form-intro" id="account-intro">
              {isLink ? 'Подтвердите вход, чтобы открыть свои заказы.'
                : codeStep ? <>Отправили код на <strong>{email}</strong>.</>
                : 'Введите почту. Пришлём код для входа и доступа к вашим заказам.'}
            </p>
            {step === 'email' ? (
              <form className="account-form" aria-describedby="account-intro" onSubmit={event => {
                event.preventDefault();
                void sendCode();
              }}>
                <InputGroup label="Электронная почта" placeholder="name@example.ru" type="email" id="customer-email"
                  name="email" autoComplete="email" inputMode="email" required maxLength={254}
                  value={email} onChange={event => setEmail(event.target.value)} disabled={busy} inputRef={field} />
                {error && <p role="alert" className="account-error">{error}</p>}
                <button className="account-primary" type="submit" disabled={busy}>
                  {busy ? 'Подождите…' : 'Получить код'} <ArrowRight size={18} aria-hidden />
                </button>
                {demo && <p className="form-hint">Деморежим. Подойдёт почта с окончанием <b>.test</b>.</p>}
              </form>
            ) : (
              <form className="account-form" aria-describedby="account-intro" onSubmit={verify}>
                {codeStep && <InputGroup label="Восьмизначный код" placeholder="00000000" type="text" id="customer-code"
                  name="code" autoComplete="one-time-code" inputMode="numeric" required pattern="[0-9]{8}" maxLength={8}
                  className="tracking-[.22em] tabular-nums" value={code} inputRef={field} disabled={busy}
                  onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 8))} />}
                {error && <p role="alert" className="account-error">{error}</p>}
                {note && <p role="status" className="form-hint">{note}</p>}
                <button className="account-primary" type="submit" disabled={busy || codeStep && code.length !== 8}>
                  {busy ? 'Подождите…' : 'Войти'} <ArrowRight size={18} aria-hidden />
                </button>
                <div className="form-tools">
                  <button className="quiet-link" type="button" onClick={resetForm} disabled={busy}>
                    {isLink ? 'Войти по коду' : 'Изменить почту'}
                  </button>
                  {codeStep && <button className="quiet-link" type="button"
                    onClick={() => void sendCode(true)} disabled={busy || cooldown > 0}>
                    {cooldown ? `Повторить через ${cooldown} с` : 'Отправить код ещё раз'}
                  </button>}
                </div>
                {codeStep && demo && <a className="quiet-link w-fit" href="/demo-mail" target="_blank" rel="noreferrer">
                  <Mail size={16} aria-hidden /> Открыть тестовую почту
                </a>}
              </form>
            )}
          </motion.div>
        </div>
      </section>
    </main>
  );
}

type Session = { email: string | null; demo: boolean };
type BookBrief = { id: string; hero: string; volume: string; created: number; status: string };
type SavedIssue = { id: string; title: string; created: number };
type CustomerOrder = { id: string; title: string; kind: 'book' | 'paper'; created: number; status: string; href: string };

const root = document.getElementById('customer-account-root')!;
const logo = root.dataset.logo;
const scene = root.dataset.scene;
if (scene) root.style.setProperty('--account-scene', `url("${scene}")`);

const videoSource = 'https://d8j0ntlcm91z4.cloudfront.net/user_38xzZboKViGWJOttwIXH07lWA1P/hf_20260506_081238_406ed0e3-5d83-436e-a512-0bbff7ec5b95.mp4';
const initialLink = takeLoginLink();

const rise: Variants = { hidden: { opacity: 0, y: 10 }, visible: { opacity: 1, y: 0, transition: { duration: 0.5 } } };
const bookStatuses: Record<string, string> = { new: 'Новый', in_progress: 'В работе', ready: 'Готов', sent: 'Отправлен' };
const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const messages: Record<string, string> = {
  email: 'Проверьте адрес электронной почты.',
  demo_email: 'Для тестового входа используйте адрес с окончанием .test.',
  proof: 'Код или ссылка не подошли. Проверьте письмо или запросите новый код.',
  rate: 'Слишком много запросов. Попробуйте немного позже.',
  mail: 'Письмо не удалось отправить. Попробуйте снова чуть позже.',
  login: 'Сессия закончилась. Войдите снова.',
};

function takeLoginLink() {
  const incoming = /^#\/login\/([A-Za-z0-9_-]{22})\/([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (!incoming) return null;
  history.replaceState(null, '', location.pathname + location.search);
  return { challenge: incoming[1], link: incoming[2] };
}

async function api<T>(route: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api' + route, {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function describeError(reason: unknown) {
  return (reason instanceof Error && messages[reason.message]) || 'Не удалось выполнить действие. Попробуйте ещё раз.';
}

function Logo() {
  return <a className="account-logo" href="/" aria-label="Допустим, — главная">
    {logo ? <img src={logo} alt="" width={400} height={82} /> : 'Допустим,'}
  </a>;
}

function OrderRow({ order }: { order: CustomerOrder }) {
  const Icon = order.kind === 'book' ? BookOpen : Newspaper;
  return <li>
    <a className="order-row" href={order.href}>
      <span className="order-icon"><Icon size={22} aria-hidden /></span>
      <span className="min-w-0">
        <strong className="order-title">{order.title}</strong>
        <small className="order-date">{order.kind === 'book' ? 'Книга' : 'Газета'} · {dateFormat.format(order.created * 1000)}</small>
      </span>
      <span className="order-status">{order.status}</span>
      <ArrowRight className="order-arrow" size={18} aria-hidden />
    </a>
  </li>;
}

function StepItem({ number, text, active = false }: { number: number; text: string; active?: boolean }) {
  return <li className={active ? 'auth-step auth-step-active' : 'auth-step'} aria-current={active ? 'step' : undefined}>
    <span className="step-number" aria-hidden>{number === 1 && !active ? <Check size={14} /> : number}</span>
    {text}
  </li>;
}

function InputGroup({ label, inputRef, className, ...props }: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  inputRef: React.Ref<HTMLInputElement>;
}) {
  return <div className="input-group">
    <label className="text-sm font-medium" htmlFor={props.id}>{label}</label>
    <input className={`account-input ${className ?? ''}`} ref={inputRef} {...props} />
  </div>;
}

createRoot(root).render(<App />);
