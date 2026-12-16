import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type InputHTMLAttributes } from 'react';
import { createRoot } from 'react-dom/client';
import { motion, useReducedMotion } from 'motion/react';
import { ArrowLeft, ArrowRight, BookOpen, Check, ChevronDown, LogOut, Plus, Settings, Mail, Newspaper, Pause, Play } from 'lucide-react';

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

type Product = 'book' | 'newspaper';
type GiftRequest = {product: Product; created: number};
type RequestsResult = {requests: GiftRequest[]};
type RequestTerms = {scope: string; terms: string; accepted: boolean};
const requestProducts: Record<Product, string> = {newspaper: 'Персональная газета', book: 'Книга на заказ'};
const requestProduct = (value: string | null): Product | '' => value === 'book' || value === 'newspaper' ? value : '';
const requestedProduct = () => requestProduct(new URLSearchParams(location.search).get('request'));

function PublicRequests({enabled, lock}: {enabled: boolean; lock: boolean}) {
  const [requests, setRequests] = useState<GiftRequest[] | null>(null);
  const [terms, setTerms] = useState<RequestTerms | null>(null);
  const [agree, setAgree] = useState(false);
  const [product, setProduct] = useState<Product | ''>(requestedProduct);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [refresh, setRefresh] = useState(0);
  const resultRef = useRef<HTMLDivElement>(null);
  const locked = lock || busy;
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    Promise.all([
      api<RequestsResult>('/requests', undefined, signal),
      enabled ? api<RequestTerms>('/legal', undefined, signal) : Promise.resolve(null),
    ]).then(([data, latest]) => {
      if (!signal.aborted) {
        setRequests(data.requests);
        setTerms(latest);
      }
    }).catch(reason => {
      if (!signal.aborted) setError(reason.message === 'login' ? messages.login : 'Не удалось загрузить заявки. Попробуйте ещё раз.');
    });
    return () => controller.abort();
  }, [enabled, refresh]);

  async function change(product: Product, cancel: boolean) {
    if (locked || (!cancel && (!enabled || !terms || !terms.accepted && !agree))) return;
    if (cancel && !window.confirm('Отменить заявку? Удалим её из рабочей базы. Кабинет и запись о принятии соглашения сохранятся.')) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      if (!cancel && terms && !terms.accepted) {
        const accepted = await api<RequestTerms>('/legal', {scope: terms.scope, action: 'terms', version: terms.terms});
        setTerms(accepted);
        setAgree(false);
      }
      const result = await api<RequestsResult>(cancel ? '/requests/cancel' : '/requests', {product});
      setRequests(result.requests);
      setProduct('');
      setFeedback(cancel ? 'Заявка отменена.' : 'Заявка принята. Оплаты нет.');
      resultRef.current?.focus();
    } catch (reason) {
      setError(describeError(reason));
      if (reason instanceof Error && ['legal_version', 'terms_required'].includes(reason.message)) {
        setTerms(null);
        setAgree(false);
        setRefresh(count => count + 1);
      }
    } finally { setBusy(false); }
  }

  if (!enabled && !requests?.length && !feedback && !error) return null;
  const available = (Object.keys(requestProducts) as Product[]).filter(key => !requests?.some(item => item.product === key));
  const selected = product && available.includes(product) ? product : '';
  const active = requests?.length ?? 0;
  const showForm = enabled && requests !== null && (!active || !!selected);
  const remaining = available[0];
  return <section className="public-requests" aria-label="Заявки на подарки" aria-busy={locked || undefined}>
    <div ref={resultRef} tabIndex={-1} className="request-result">
      {feedback && <p id="request-note" role="status"><Check size={17} aria-hidden />{feedback}</p>}
      {error && <p role="alert" className="account-error">{error}</p>}
      {error && (!requests || enabled && !terms) && <button className="quiet-link" disabled={locked} type="button" onClick={() => {
        setError(''); setRefresh(count => count + 1);
      }}>Повторить загрузку</button>}
      {!requests && !error && <p role="status">Загружаем заявки…</p>}
    </div>
    {!!active && <ul id="customer-requests-list" className="customer-requests-list" aria-label="Активные заявки">
      {requests?.map(item => <li key={item.product}>
        <GiftCover product={item.product} />
        <div>
          <strong>{requestProducts[item.product]}</strong>
          <p>Принята {dateFormat.format(item.created * 1000)}</p>
        </div>
        <button type="button" className="quiet-link" disabled={locked} aria-label={'Отменить заявку: ' + requestProducts[item.product]}
          onClick={() => void change(item.product, true)}>Отменить заявку</button>
      </li>)}
    </ul>}
    {!!active && !showForm && <>
      <p className="request-caption">{active === 1 ? 'Заявка хранится' : 'Заявки хранятся'} 30 дней. Оплата не требуется.</p>
      {enabled && remaining && <button type="button" className="quiet-link another-request" disabled={locked}
        onClick={() => { setProduct(remaining); setFeedback(''); setError(''); }}>
        <Plus size={17} aria-hidden />{remaining === 'book' ? 'Оставить заявку на книгу' : 'Оставить заявку на газету'}
      </button>}
    </>}
    {showForm && <form className="request-form" aria-describedby="request-help" onSubmit={event => {
      event.preventDefault();
      if (selected) void change(selected, false);
    }}>
      <fieldset disabled={locked}>
        <legend>{active ? 'Ещё одна заявка' : 'Выберите подарок'}</legend>
        <div className="request-options">
          {available.map(key => <label key={key} className="request-choice">
            <input type="radio" name="product" value={key} checked={selected === key} required
              onChange={() => { setProduct(key); setFeedback(''); setError(''); }} />
            <GiftCover product={key} />
            <span className="request-name">{requestProducts[key]}</span>
            <span className="request-indicator" aria-hidden="true"><Check size={14} strokeWidth={3} /></span>
          </label>)}
        </div>
      </fieldset>
      <p className="request-caption" id="request-help">Заявка бесплатна и не обязывает покупать. <a href="/privacy#gift-requests" target="_blank" rel="noopener">Храним её 30 дней</a>.</p>
      {terms && !terms.accepted && <div className="request-terms">
        <label>
          <input id="request-terms" type="checkbox" required disabled={locked} checked={agree}
            aria-label="Принимаю пользовательское соглашение" onChange={event => setAgree(event.currentTarget.checked)} />
          Принимаю
        </label>
        <a href="/terms#gift-requests" target="_blank" rel="noopener">условия соглашения</a>
      </div>}
      <div className="request-actions">
        <button className="account-primary" type="submit" id="request-submit"
          disabled={locked || !terms || !selected || !terms.accepted && !agree}>
          {busy ? 'Подождите…' : 'Оставить заявку'} <ArrowRight size={17} aria-hidden />
        </button>
        {!!active && <button type="button" className="quiet-link" disabled={locked} onClick={() => {setProduct(''); setError('');}}>Назад</button>}
      </div>
    </form>}
  </section>;
}

const giftCovers = {
  newspaper: '/assets/storefront/7641b0dae2a67a66a13a7dd0fbdeb1ecdf8c903b4195f670069b8d6a8766e6d1.webp',
  book: '/assets/storefront/7504a6b2bffb8d0fcf7facaa52b3f6c3db70124faa9b45fe824261b16d992795.webp',
};

function GiftCover({product}: {product: Product}) {
  return <img className="gift-cover" src={giftCovers[product]} width={48} height={68} alt="" />;
}

export default function App() {
  const reduced = useReducedMotion();
  const [email, setEmail] = useState('');
  const [owner, setOwner] = useState<string | null>(null);
  const [access, setAccess] = useState<Session | null>(null);
  const demo = access?.demo === true;
  const registration = access?.registration === true;
  const intake = demo || access?.intake === true || access?.creativePreview === true;
  const requests = access?.requests === true;
  const requestView = requests && !intake;
  const product = requestedProduct();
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
      setOwner(null);
      setError('');
      setNote('');
      setStep('link');
    }
    window.addEventListener('hashchange', acceptLink);
    api<Session>('/session')
      .then(session => {
        if (!current) return;
        setAccess(session);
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
      const result = await api<{ challenge: string }>('/login/request', { email: address, returnTo: 'account', ...(requests && product ? {requestProduct: product} : {}) });
      const now = Date.now();
      setEmail(address);
      setChallenge(result.challenge);
      setCode('');
      setClock(now);
      setResendAt(now + 30_000);
      if (resend) setNote('Проверьте почту через минуту.');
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
      await window.giftDrafts.sync().catch(() => {});
      window.giftDrafts.logout();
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
          <a className="quiet-link account-all-gifts" href="/#gifts">Все подарки</a>
          <button className="quiet-link inline-flex items-center gap-2" type="button" disabled={busy} onClick={logout}>
            <LogOut size={16} aria-hidden /> Выйти
          </button>
        </nav>
      </header>
      <motion.div className="dashboard-body" initial={reduced ? false : { opacity: 0 }} animate={{ opacity: 1 }}>
        <h1 ref={heading} tabIndex={-1} className="account-heading">{requestView ? 'Мои заявки' : 'Мои заказы'}</h1>
        <p className="account-email">{owner}</p>
        {error && <p role="alert" className="account-error">{error}</p>}
        {access && !intake && <PublicRequests key={owner} enabled={requests} lock={busy} />}
        {(!requestView || !!orders?.length || orderError) && <section aria-label="Список заказов" aria-busy={!orders && !orderError}>
          {requestView && <h2 className="order-heading">Мои заказы</h2>}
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
              <p>{intake ? 'Здесь хранятся книги и сохранённые газеты.' : 'Новые заказы пока не принимаем. Можно посмотреть примеры книг и газет.'}</p>
              <a className="account-primary" href="/#gifts">{intake ? 'Выбрать подарок' : 'Смотреть примеры'} <ArrowRight size={17} aria-hidden /></a>
            </div>
          )}
        </section>}
        <footer className="account-footer">
          <details className="account-settings">
            <summary><Settings size={16} aria-hidden />Настройки и данные<ChevronDown size={16} aria-hidden /></summary>
            <div className="account-preferences">
              {requestView && <p>Для заявки используем почту, вид подарка и время подачи. При отмене удаляем заявку. <a href="/privacy#gift-requests" target="_blank" rel="noopener">Как храним данные</a></p>}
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
      <CandleHall />
      <div className="account-card">
        <section className="account-panel">
          <header className="account-bar">
            <Logo />
            <a href="/#gifts" className="quiet-link account-all-gifts"><ArrowLeft size={16} aria-hidden /><span>Все подарки</span></a>
          </header>
          <div className="form-wrap">
            <motion.div
              className="w-full max-w-md"
              initial={reduced ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.8, ease: 'easeOut' }}
            >
              <h1 className="account-heading">{isLink ? 'Вход по письму' : codeStep ? 'Код из письма' : 'Личный кабинет'}</h1>
              {requests && product && !codeStep && !isLink && <p className="account-request-purpose">
                {product === 'book' ? 'Заявка на книгу' : 'Заявка на газету'}
              </p>}
              <p className="form-intro" id="account-intro">
                {isLink ? 'Подтвердите вход в личный кабинет.'
                  : codeStep ? <>Введите код, который мы отправили на <strong>{email}</strong>.</>
                  : demo ? 'Демо без оплаты. Используйте адрес с окончанием .test.'
                  : !access ? 'Для входа нужен доступ к вашей почте.'
                  : registration && !intake ? 'Пришлём код на почту. При первом входе создадим бесплатный кабинет.'
                  : registration || access.creativePreview ? 'Вход по приглашению. Укажите адрес, для которого открыт доступ.'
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
                    {busy ? 'Подождите…' : isLink && requests ? 'Подтвердить вход' : 'Войти'} <ArrowRight size={18} aria-hidden />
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
              <nav aria-label="Документы сайта" className="account-legal">
                <a className="quiet-link" href="/privacy" target="_blank" rel="noopener">Персональные данные</a>
                <a className="quiet-link" href="/cookies" target="_blank" rel="noopener">Cookie</a>
                <a className="quiet-link" href="/terms" target="_blank" rel="noopener">Соглашение</a>
              </nav>
            </motion.div>
          </div>
        </section>
        <div className="account-view" aria-hidden="true" />
      </div>
    </main>
  );
}

type Session = { email: string | null; demo: boolean; registration?: boolean; intake?: boolean; creativePreview?: boolean; requests?: boolean };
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
  terms_required: 'Чтобы оставить заявку, примите действующее соглашение.',
  requests_closed: 'Приём заявок временно недоступен. Сохранённые заявки можно отменить.',
  request_product: 'Выберите подарок из списка.',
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
