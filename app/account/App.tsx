import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type InputHTMLAttributes } from 'react';
import { createRoot } from 'react-dom/client';
import { motion, useReducedMotion } from 'motion/react';
import { ArrowLeft, ArrowRight, BookOpen, ChevronDown, Check, Copy, LogOut, Settings, Mail, Newspaper, Pause, Play } from 'lucide-react';

const entrance = {
  duration: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dur-base')) / 1000,
  ease: 'easeOut' as const,
};

type LegalStatus = {intake: boolean; expires: number};
declare global {
  interface Window {
    giftDrafts: {
      sync(): Promise<LegalStatus>;
      enabled(): boolean;
      logout(): void;
      choose(action: 'allow' | 'withdraw'): Promise<LegalStatus>;
    };
  }
}

// v1 drafts were shared by a browser, not scoped to an account. Inspect names
// only; never restore them or infer consent for another account.
const oldPhotos = 'dopustim.newspaper-draft';
function oldDraftKeys() {
  return Object.keys(localStorage).filter(key => key.startsWith('dopustim.newspaper-draft.v1:') ||
    key === 'dopustim.book-questionnaire.v1' || key.startsWith('dopustim.book-questionnaire.v1:'));
}

function LegacyDrafts({locked}: {locked: boolean}) {
  const [present, setPresent] = useState(false);
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => {
    let current = true;
    async function check() {
      try {
        if (oldDraftKeys().length || (await indexedDB.databases?.())?.some(db => db.name === oldPhotos)) {
          if (current) setPresent(true);
        }
      } catch { /* Local storage may be disabled. */ }
    }
    void check();
    return () => { current = false; };
  }, []);
  async function remove() {
    if (pending || !window.confirm('Удалить старые черновики и их фотографии для всех пользователей этого браузера? Это действие нельзя отменить. Текущие черновики и заказы останутся.')) return;
    setPending(true);
    setNote('');
    try {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(oldPhotos);
        request.onsuccess = () => resolve();
        request.onerror = () => reject();
        request.onblocked = () => setNote('Закройте другие вкладки «Допустим,» для завершения удаления.');
      });
      for (const key of oldDraftKeys()) localStorage.removeItem(key);
      setPresent(false);
      setNote('Старые черновики удалены из этого браузера.');
    } catch { setNote('Не удалось удалить все старые черновики. Проверьте настройки браузера.'); }
    finally { setPending(false); }
  }
  return <>
    {present && <div>
      <p>В этом браузере остались черновики прежней версии. Они не привязаны к аккаунту и не используются.</p>
      <button className="quiet-link" type="button" disabled={locked || pending} onClick={() => void remove()}>Удалить старые черновики</button>
    </div>}
    {note && <p role="status">{note}</p>}
  </>;
}

function DraftSettings({locked}: {locked: boolean}) {
  const [status, setStatus] = useState<LegalStatus | null>(null);
  const [choice, setChoice] = useState<boolean | null>(null);
  const pending = choice !== null;
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    let alive = true;
    window.giftDrafts.sync().then(state => {
      if (alive) setStatus(state);
    }).catch(() => {
      if (alive) setFeedback('Настройки черновиков недоступны. Обновите страницу.');
    });
    return () => { alive = false; };
  }, []);
  async function change(allow: boolean) {
    setChoice(allow);
    setFeedback('');
    try {
      setStatus(await window.giftDrafts.choose(allow ? 'allow' : 'withdraw'));
      setFeedback(allow ? 'Автосохранение включено.' : 'Автосохранение отключено. Черновики на этом устройстве удалены.');
    } catch {
      setFeedback('Не удалось подтвердить выбор. Проверьте настройки браузера и обновите страницу.');
    } finally { setChoice(null); }
  }
  const enabled = !!status && window.giftDrafts.enabled();
  return <section className="draft-settings" aria-label="Черновики">
    {status?.intake && <label>
      <input type="checkbox" id="customer-autosave" autoComplete="off" disabled={locked || pending} checked={choice ?? enabled}
        onChange={event => void change(event.currentTarget.checked)} />
      Даю согласие сохранять черновики на этом устройстве до 30 дней с момента включения
    </label>}
    {status && status.expires > 0 && !enabled && <button className="quiet-link" type="button" disabled={locked || pending}
      onClick={() => void change(false)}>Отозвать согласие на автосохранение</button>}
    {status?.intake && <p>Необязательно. При выходе или отключении черновики в этом браузере удаляются. <a href="/account-consent" target="_blank" rel="noopener">Текст согласия</a></p>}
    <a className="quiet-link" href="/cookies" target="_blank" rel="noopener">Cookie и черновики</a>
    {feedback && <p role="status">{feedback}</p>}
    <LegacyDrafts locked={locked || pending} />
  </section>;
}

// Existing records can only be withdrawn. Do not fetch them on the gifts screen.
type PreviousRequest = {product: 'book' | 'newspaper'};
function PreviousRequests({locked}: {locked: boolean}) {
  const [items, setItems] = useState<PreviousRequest[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api<{requests: PreviousRequest[]}>('/requests', undefined, controller.signal)
      .then(data => setItems(data.requests))
      .catch(() => {
        if (!controller.signal.aborted) setMessage('Не удалось проверить прежние заявки. Попробуйте открыть настройки ещё раз.');
      });
    return () => controller.abort();
  }, []);
  async function cancel(product: PreviousRequest['product']) {
    if (busy || locked || !window.confirm('Отменить заявку? Кабинет и подарки сохранятся.')) return;
    setBusy(true);
    try {
      const data = await api<{requests: PreviousRequest[]}>('/requests/cancel', {product});
      setItems(data.requests);
      setMessage('Заявка отменена.');
    } catch (reason) { setMessage(describeError(reason)); }
    finally { setBusy(false); }
  }
  return <>
    {items.map(({product}) => <button key={product} className="quiet-link" type="button" disabled={busy || locked}
      onClick={() => void cancel(product)}>
      {product === 'book' ? 'Отменить прежнюю заявку на книгу' : 'Отменить прежнюю заявку на газету'}
    </button>)}
    {message && <p role="status">{message}</p>}
  </>;
}

const saleLabels = {
  creating:'Проверяем платёж', pending:'Ожидает оплаты', paid:'Оплачено, готовим заказ',
  processing:'Оплачено, книга в работе', delivered:'Оплачено, подарок готов',
  canceled:'Платёж отменён', refund_pending:'Оформляем возврат', refunded:'Деньги возвращены',
  review:'Проверяем возврат'
};
type Sale = {paid?:number; id:string; product:string; amount:number; created:number; state:keyof typeof saleLabels;
  expired?:boolean; expires?:number; gift?:string; mail?:{state:string}; redirect?:string; first_check?:string; close_check?:string; refund_check?:string; needs_help?:boolean};

function GiftLink({href}: {href:string}) {
  const [copied,setCopied] = useState(false);
  const [select,setSelect] = useState(false);
  const linkField = useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if(!copied) return;
    const timeout = window.setTimeout(()=>setCopied(false),2800);
    return ()=>window.clearTimeout(timeout);
  },[copied]);
  useEffect(()=>{if(select) linkField.current?.select();},[select]);
  const copy = async()=>{
    try {
      await navigator.clipboard.writeText(new URL(href,location.href).href);
      setCopied(true);
      setSelect(false);
    } catch {setCopied(false);setSelect(true);linkField.current?.select();}
  };
  return <div className="account-share">
    <a className="quiet-link" href={href} target="_blank" rel="noopener noreferrer">Подарочная ссылка без входа ↗</a>
    <button className="quiet-link" type="button" onClick={copy} aria-live="polite">
      {copied ? <><Check size={16} aria-hidden />Скопировано</> : <><Copy size={16} aria-hidden />Скопировать ссылку</>}
    </button>
    {select && <input className="account-input" ref={linkField} readOnly onFocus={e=>e.currentTarget.select()}
      aria-label="Ссылка на подарок для копирования" value={new URL(href,location.href).href} />}
    <small>Открыть подарок сможет каждый, у кого есть ссылка.</small>
  </div>;
}

function Payments({reload, test}: {reload:()=>void; test:boolean}) {
  const [rows, setRows] = useState<Sale[]>([]);
  const [failed, setFailed] = useState(false);
  const [revision, retry] = useState(0);
  const refresh = useRef(reload);
  refresh.current = reload;
  useEffect(()=>{
    const controller = new AbortController();
    let timer:number | undefined;
    let previous:string | undefined;
    async function poll() {
      try {
        const {payments} = await api<{payments:Sale[]}>('/payments',undefined,controller.signal);
        if (controller.signal.aborted) return;
        setFailed(false);
        setRows(payments);
        const ready = payments.filter(p=>['delivered','processing'].includes(p.state)).map(p=>p.id+p.state).join();
        if (previous !== undefined && ready !== previous) refresh.current();
        previous = ready;
        if (!payments.some(p=>!p.needs_help && (['pending','creating','paid','refund_pending'].includes(p.state)
            || p.state==='delivered' && (p.close_check!=='succeeded' || p.mail?.state==='sending') || p.refund_check==='pending'))) return;
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
        return;
      }
      timer = window.setTimeout(poll,document.hidden ? 30000 : 4000);
    }
    void poll();
    return ()=>{ controller.abort(); window.clearTimeout(timer); };
  },[revision]);
  if (failed) return <p role="alert">Не удалось проверить оплату. <button className="quiet-link" onClick={()=>retry(n=>n+1)}>Повторить</button></p>;
  if (!rows.length) return null;
  return <section className="payments" aria-label="Платежи" aria-live="polite">
    <h2>{test ? 'Тестовые платежи' : 'Платежи'}</h2>
    {rows.map(p=><article key={p.id} data-state={p.state}>
      <strong>{p.product==='book'?'Книга':'Газета'} · {p.amount.toLocaleString('ru-RU')} ₽</strong>
      <span className="sale-state">{new Date(p.created*1000).toLocaleDateString('ru-RU')} · {p.state==='processing' && p.product==='newspaper' ? 'Оплачено, газета у редактора' : saleLabels[p.state]}</span>
      <small className="sale-reference">Заказ {p.id} · <a className="underline" href={'/api/payments/offer/'+p.id} target="_blank" rel="noopener">Условия заказа</a></small>
      {p.product==='newspaper' && p.paid && ['paid','processing'].includes(p.state) &&
        <small className="sale-thanks">Спасибо! В течение 24 часов после оплаты пришлём PDF и подарочную ссылку на вашу почту.</small>}
      {p.paid && ['paid','processing'].includes(p.state) && <small>{p.product==='book'
        ? 'Срок выдачи до '+new Date((p.paid+5*86400)*1000).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'})
        : 'Срок выдачи до '+new Date((p.paid+86400)*1000).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'})+' мск'}</small>}
      {p.expired ? <small>Срок доступа закончился. Скачанная копия остаётся у вас.</small> : p.expires &&
        <small>Доступ до {new Date((p.expires-1)*1000).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'})} включительно</small>}
      {p.product==='newspaper' && p.state==='delivered' && !p.expired && <>
        {p.mail && p.mail.state!=='sent' && <small>{p.mail.state==='failed'
          ? 'Письмо не отправилось. Газета уже здесь, повторно платить не нужно.'
          : 'Письмо может задержаться. Газету уже можно открыть и скачать.'}</small>}
        <a className="quiet-link open-newspaper" href={'/newspaper?order='+p.id}>Открыть газету и скачать PDF →</a>
        {p.gift && <GiftLink href={p.gift}/>}
      </>}
      {p.needs_help && <a className="quiet-link" href="/contacts">Связаться с нами по заказу {p.id.slice(0,8)}</a>}
      {p.redirect && !p.needs_help && <a className="quiet-link resume-payment" href={p.redirect}>Продолжить оплату →</a>}
      {p.refund_check==='succeeded' ? <small>Чек возврата оформлен</small>
        : p.close_check==='succeeded' ? <small>Чек полного расчёта оформлен</small>
        : p.first_check==='succeeded' ? <small>Чек предоплаты оформлен</small> : null}
    </article>)}
  </section>;
}

export default function App() {
  const reduced = useReducedMotion();
  const [email, setEmail] = useState('');
  const [identity, setIdentity] = useState<AccountIdentity | null>(null);
  const owner = identity?.email;
  const workspace = owner && identity.adminEntry === '/account/workspace' ? identity.adminEntry : null;
  const [access, setAccess] = useState<Session | null>(null);
  const demo = access?.demo === true;
  const registration = access?.registration === true;
  const intake = demo || access?.intake === true || access?.formPreview === true;
  const [settingsOpen, setSettingsOpen] = useState(false);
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
  const [signupWait, setSignupWait] = useState(0);
  const [resendAt, setResendAt] = useState(0);
  const [clock, setClock] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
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
      setIdentity(null);
      setError('');
      setNote('');
      setStep('link');
    }
    window.addEventListener('hashchange', acceptLink);
    api<Session>('/session')
      .then(session => {
        if (!current) return;
        setAccess(session);
        if (!confirmingLink) setIdentity(session);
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
        setIdentity(null);
        setStep('email');
        setError(messages.login);
      } else setOrderError('Не удалось загрузить подарки.');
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
      const result = await api<{ challenge: string; signupWait?: number }>('/login/request', { email: address, returnTo: 'account' });
      const now = Date.now();
      setEmail(address);
      setChallenge(result.challenge);
      setSignupWait(result.signupWait || 0);
      setCode('');
      setClock(now);
      setResendAt(now + 30_000);
      if (resend && !result.signupWait) setNote('Введите код из нового письма.');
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
      const session = await api<AccountIdentity>('/login/verify', proof);
      firstView.current = false;
      setIdentity(session);
      setEmail('');
      resetForm();
    } catch (reason) {
      setError(describeError(reason));
    } finally { setBusy(false); }
  }

  function resetForm() {
    setSettingsOpen(false);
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
      await window.giftDrafts.sync().catch(() => {});
      window.giftDrafts.logout();
      await api('/logout', {});
      setIdentity(null);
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
          <a className="quiet-link account-all-gifts" href="/#gifts">Все подарки</a>
          <button className="quiet-link inline-flex items-center gap-2" type="button" disabled={busy} onClick={logout}>
            <LogOut size={16} aria-hidden /> Выйти
          </button>
        </nav>
      </header>
      <motion.div className="dashboard-body" transition={entrance} initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }}>
        <div className={workspace ? 'account-owner' : undefined}>
          <div>
            <h1 ref={heading} tabIndex={-1} className="account-heading">Мои подарки</h1>
            <p className="account-email">{owner}</p>
          </div>
          {workspace && <a className="account-primary" href={workspace}>
            Управление заказами <ArrowRight size={18} aria-hidden />
          </a>}
        </div>
        {access?.payments && <Payments key={owner} test={access.paymentMode!=='live'} reload={()=>retryOrders(n=>n+1)}/>}
        {error && <p role="alert" className="account-error">{error}</p>}
        <section aria-label="Список подарков" aria-busy={!orders && !orderError}>
          {orderError ? (
            <div className="orders-empty">
              <p role="alert">{orderError}</p>
              <button className="account-primary" type="button" onClick={() => retryOrders(count => count + 1)}>Повторить</button>
            </div>
          ) : !orders ? (
            <p className="orders-empty" role="status">Загружаем подарки…</p>
          ) : orders.length ? (
            <ul className="orders-list" role="list">
              {orders.map(order => <OrderRow key={order.kind + order.id} order={order} />)}
            </ul>
          ) : (
            <div className="orders-empty no-orders">
              <svg width="100" height="70" viewBox="0 0 100 70" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
                <path d="M7 16Q30 11 50 23Q70 11 93 16V60Q69 55 50 66Q30 55 7 60Z" fill="#eeded4"/>
                <path d="M13 8Q34 7 50 19Q66 7 87 8V53Q65 52 50 63Q35 52 13 53Z" fill="#fffdf8"/>
                <path d="M50 19V62M21 21Q33 21 42 27M21 29Q33 29 42 35M21 37Q29 37 34 40M58 44Q68 39 79 39M58 51Q68 46 79 46" opacity=".65"/>
                <path d="M66 12V32L71 28L76 30V9Z" fill="currentColor"/>
              </svg>
              <h2>Здесь появятся ваши книги и газеты</h2>
              <a className="account-primary" href="/#gifts">Выбрать подарок <ArrowRight size={18} aria-hidden /></a>
            </div>
          )}
        </section>
        <footer className="account-footer">
          <details className="account-settings" onToggle={event => setSettingsOpen(event.currentTarget.open)}>
            <summary><Settings size={16} aria-hidden />Настройки и данные<ChevronDown size={16} aria-hidden /></summary>
            <div className="account-preferences">
              {settingsOpen && (!intake || access.paymentMode==='live') && <PreviousRequests key={owner} locked={busy} />}
              <DraftSettings locked={busy} />
              <a className="quiet-link" href="/terms" target="_blank" rel="noopener">Правила сайта</a>
              <a className="quiet-link" href="/privacy#account-close" target="_blank" rel="noopener">Как закрыть кабинет и удалить данные</a>
            </div>
          </details>
          <a className="quiet-link support-link" href="/contacts" target="_blank" rel="noopener">Поддержка</a>
        </footer>
      </motion.div>
    </main>
  );

  return (
    <main className="account-shell">
      <div className="account-card">
        <section className="account-panel">
          <header className="account-bar">
            <Logo />
            <a href="/#gifts" className="quiet-link account-all-gifts"><ArrowLeft size={16} aria-hidden /><span>Все подарки</span></a>
          </header>
          <div className="form-wrap">
            <motion.div
              key={step} className="w-full max-w-md"
              initial={reduced ? false : { opacity: 0, y: 7 }}
              animate={{ opacity: 1, y: 0 }}
              transition={entrance}
            >
              <h1 className="account-heading">{isLink ? 'Вход по письму' : codeStep ? 'Код из письма' : 'Личный кабинет'}</h1>
              <p className="form-intro" id="account-intro">
                {isLink ? 'Подтвердите вход в личный кабинет.'
                  : codeStep && signupWait>0 ? <>Впервые здесь? Сейчас регистрация недоступна. Запросите код {signupWait===24?'через сутки':'через час'}.<br/>Уже есть кабинет? Проверьте почту <strong>{email}</strong> и введите код.</>
                  : codeStep ? <>Проверьте почту <strong>{email}</strong>. Введите 8 цифр или откройте ссылку из письма.</>
                  : demo ? 'Демо без оплаты. Используйте адрес с окончанием .test.'
                  : !access ? 'Для входа нужен доступ к вашей почте.'
                  : access.formPreview ? 'Закрытая проверка. Введите адрес, для которого открыт доступ.'
                  : registration && (!intake || access.paymentMode==='live') ? 'Пришлём код на почту. При первом входе создадим бесплатный кабинет.'
                  : registration ? 'Вход по приглашению. Укажите адрес, для которого открыт доступ.'
                  : 'Если у вас уже есть кабинет, укажите почту для входа. Регистрация пока закрыта.'}
              </p>
              {step === 'email' ? (
                <form className="account-form" aria-describedby="account-intro" onSubmit={event => {
                  event.preventDefault();
                  void sendCode();
                }}>
                  <InputGroup label="Электронная почта" placeholder={demo ? 'reader@example.test' : 'name@example.ru'} type="email" id="customer-email"
                    name="email" autoComplete="email" inputMode="email" required maxLength={254}
                    value={email} onChange={event => setEmail(event.target.value)} disabled={busy} inputRef={field} />
                  {error && <p role="alert" className="account-error">{error}</p>}
                  {error && <a className="quiet-link" href="/contacts" target="_blank" rel="noopener">Связаться с нами</a>}
                  <button className="account-primary" type="submit" disabled={busy}>
                    {busy ? 'Подождите…' : 'Получить код'} <ArrowRight size={18} aria-hidden />
                  </button>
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
                    {busy ? 'Подождите…' : isLink && !intake ? 'Подтвердить вход' : 'Войти'} <ArrowRight size={18} aria-hidden />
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
                  {codeStep && <p className="form-hint">Письма нет? Проверьте адрес и папку «Спам». <a className="underline" href="/contacts" target="_blank" rel="noopener">Связаться с нами</a></p>}
                  {codeStep && demo && <a className="quiet-link w-fit" href="/demo-mail" target="_blank" rel="noreferrer">
                    <Mail size={16} aria-hidden /> Открыть тестовую почту
                  </a>}
                </form>
              )}
              <nav aria-label="Документы сайта" className="account-legal">
                <a className="quiet-link" href="/privacy" target="_blank" rel="noopener">Персональные данные</a>
                <a className="quiet-link" href="/terms" target="_blank" rel="noopener">Соглашение</a>
                <a className="quiet-link" href="/cookies" target="_blank" rel="noopener">Cookie для входа · до 30 дней</a>
              </nav>
            </motion.div>
          </div>
        </section>
        <div className="account-view"><CandleHall /></div>
      </div>
    </main>
  );
}

type AccountIdentity = { email: string | null; adminEntry?: string };
type Session = AccountIdentity & { payments?: boolean; paymentMode?: string; demo: boolean; registration?: boolean; intake?: boolean; formPreview?: boolean };
type BookBrief = { id: string; hero: string; volume: string; created: number; status: string };
type SavedIssue = { id: string; title: string; created: number };
type CustomerOrder = { id: string; title: string; kind: 'book' | 'paper'; created: number; status: string; href: string };

const root = document.getElementById('customer-account-root')!;
const logo = root.dataset.logo;
const scene = root.dataset.scene;
if (scene) root.style.setProperty('--account-scene', `url("${scene}")`);
const candle = root.dataset.candle;
if (candle) root.style.setProperty('--account-candle', `url("${candle}")`);

const initialLink = takeLoginLink();

const bookStatuses: Record<string, string> = { new: 'Новый', in_progress: 'В работе', ready: 'Готов', sent: 'Отправлен' };
const dateFormat = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
const messages: Record<string, string> = {
  email: 'Проверьте адрес электронной почты.',
  legal_version: 'Соглашение обновилось. Прочитайте новую редакцию.',
  demo_email: 'Для тестового входа используйте адрес с окончанием .test.',
  proof: 'Код или ссылка не подошли. Проверьте письмо или запросите новый код.',
  login_cooldown: 'Код уже запрашивали. Подождите 30 секунд и повторите попытку.',
  rate: 'Слишком много запросов. Проверьте последнее письмо или попробуйте через час.',
  mail_capacity: 'Сейчас не можем отправить код. Попробуйте позже или свяжитесь с нами.',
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
    {logo ? <img src="/assets/storefront/fb6e8158303acdd843ce5f8fd15f7c2a04a46b8b334872c3cd5815a954ae7332.png" alt="" width={400} height={82} /> : 'Допустим,'}
  </a>;
}

// Positions are percentages of the source illustration, not of the viewport.
const flamePoints = [
  [7.7, 2.1, 4.6], [9.2, 12.3, 6.9], [10.5, 32.3, 3.9],
  [18.8, 20.2, 2.9], [25.7, 21.8, 4.0], [32.5, 4.7, 3.6],
  [37.0, 15.5, 4.5], [39.8, 9.8, 4.3], [62.0, 8.7, 3.3],
  [67.8, 9.8, 3.7], [74.0, 19.1, 3.8], [79.5, 15.8, 5.4],
  [85.4, 33.2, 3.9], [89.8, 23.5, 6.1], [96.9, 2.4, 6.7],
] as const;
const driftingCandles = [
  [14.1, 10.5, 43, 8.0, -2.1], [22.4, 40.0, 29, 10.3, -7.1],
  [56.1, 10.5, 32, 8.8, -5.0], [70.5, 5.8, 23, 9.2, -3.1],
  [86.4, 12.0, 42, 8.5, -3.7], [90.4, 48.5, 35, 10.0, -4.8],
] as const;

function CandleHall() {
  const [paused, setPaused] = useState(false);
  const backdrop = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const updateVisibility = () => backdrop.current?.toggleAttribute('data-hidden', document.hidden);
    updateVisibility();
    document.addEventListener('visibilitychange', updateVisibility);
    return () => document.removeEventListener('visibilitychange', updateVisibility);
  }, []);

  const label = paused ? 'Включить анимацию свечей' : 'Приостановить анимацию свечей';
  return <>
    <div className="account-backdrop" aria-hidden="true" ref={backdrop} data-paused={paused || undefined}>
      <div className="candle-plane">
        {flamePoints.map(([x, y, glow], index) => (
          <span className="candle-glow" key={x} style={{
            '--x': `${x}%`, '--y': `${y}%`, '--glow': `${glow}%`,
            '--duration': `${2.2 + (index % 5) * 0.43}s`, '--phase': `-${index * 0.63}s`,
          } as CSSProperties} />
        ))}
        {driftingCandles.map(([x, y, size, duration, phase]) => (
          <span className="candle-drifter" key={x} style={{
            '--x': `${x}%`, '--y': `${y}%`, '--size': `${size}px`,
            '--duration': `${duration}s`, '--phase': `${phase}s`,
          } as CSSProperties} />
        ))}
      </div>
    </div>
    <button className="candle-toggle" type="button" aria-label={label} title={label} onClick={() => setPaused(value => !value)}>
      {paused ? <Play size={16} aria-hidden /> : <Pause size={16} aria-hidden />}
    </button>
  </>;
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
