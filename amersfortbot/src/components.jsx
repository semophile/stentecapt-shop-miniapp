import React, { useEffect, useId, useRef, useState } from 'react';
import { resolveMedia } from './api';
import { haptic, telegram } from './telegram';
import { copyText, productLink } from './product-links';

export function CopyProductLink({ productId, botUsername, compact = false }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const link = productLink(botUsername, productId);
  async function copy() {
    try { await copyText(link); setCopied(true); setError(false); haptic('success'); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 2000); }
    catch { setError(true); }
  }
  return <div className={compact ? 'copy-product-link compact' : 'copy-product-link'}><button type="button" className={compact ? 'admin-square' : 'text-button'} disabled={!link} onClick={copy} aria-label={copied ? 'Ссылка скопирована' : 'Скопировать ссылку'} title="Скопировать ссылку"><Icon name={copied ? 'check' : 'copy'} size={18}/>{!compact && <span>{copied ? 'Ссылка скопирована' : 'Скопировать ссылку'}</span>}</button>{error && <input aria-label="Ссылка на товар для копирования" readOnly value={link} onFocus={event => event.target.select()}/>}</div>;
}

export function ProductPrice({ product }) {
  return <span className="product-price">{product.original_price > product.price && <del>{new Intl.NumberFormat('ru-RU').format(product.original_price)} ₽</del>}<strong>{new Intl.NumberFormat('ru-RU').format(product.price)} ₽</strong></span>;
}

export function Icon({ name, size = 22, filled = false, ...props }) {
  const paths = {
    search: <><circle cx="10.7" cy="10.7" r="6.7"/><path d="m16 16 4.5 4.5"/></>,
    sort: <><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="var(--bg)"/><circle cx="16" cy="17" r="3" fill="var(--bg)"/></>,
    heart: <path d="M20.8 4.9a5.4 5.4 0 0 0-7.6 0L12 6.1l-1.2-1.2a5.4 5.4 0 0 0-7.6 7.6L12 21l8.8-8.5a5.4 5.4 0 0 0 0-7.6Z"/>,
    home: <><path d="m3.5 10 8.5-7 8.5 7v10a1 1 0 0 1-1 1H15v-7H9v7H4.5a1 1 0 0 1-1-1Z"/></>,
    receipt: <><path d="M5 3h14v19l-3-2-4 2-4-2-3 2Z"/><path d="M9 8h6M9 12h4"/></>,
    close: <path d="m6 6 12 12M18 6 6 18"/>,
    chevron: <path d="m7 10 5 5 5-5"/>,
    back: <path d="m14 6-6 6 6 6"/>,
    check: <path d="m5 12 4 4L19 6"/>,
    plus: <path d="M12 5v14M5 12h14"/>,
    copy: <><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></>,
    upload: <><path d="M12 16V3m-5 5 5-5 5 5M4 16v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/></>,
    edit: <><path d="m15.5 4.5 4 4M4 20l4.5-1 12-12a2.8 2.8 0 0 0-4-4l-12 12Z"/></>,
    arrow: <path d="M4 12h16m-6-6 6 6-6 6"/>,
    bag: <><path d="M5 7h14l1 14H4ZM9 7V5a3 3 0 0 1 6 0v2"/></>,
    trash: <><path d="M4 7h16M9 7V3h6v4M6 7l1 14h10l1-14M10 11v6M14 11v6"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>{paths[name] || paths.bag}</svg>;
}

export function Logo({ className = '' }) {
  return <div className={`brand-logo ${className}`}><img src="/logo.png" alt="амерсфорт" draggable="false" /></div>;
}

export function Splash() {
  const id = useId().replace(/:/g, '');
  const [visible, setVisible] = useState(() => {
    try { return !sessionStorage.getItem('stentecapt-intro-v2') && !window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
  });
  const [settling, setSettling] = useState(false);
  const [flight, setFlight] = useState({});
  const logo = useRef(null);
  const closing = useRef(false);
  const completeTimer = useRef(null);
  function close() {
    if (closing.current) return;
    closing.current = true;
    try { sessionStorage.setItem('stentecapt-intro-v2', '1'); } catch { /* Private mode. */ }
    const target = document.querySelector('.brand-header .brand-logo')?.getBoundingClientRect();
    const source = logo.current?.getBoundingClientRect();
    if (target && source?.width) {
      setFlight({ transform: `translate3d(${target.left - source.left}px, ${target.top - source.top}px, 0) scale(${target.width / source.width})` });
    }
    setSettling(true);
    completeTimer.current = setTimeout(() => {
      document.documentElement.classList.remove('brand-intro-active');
      setVisible(false);
    }, 580);
  }
  useEffect(() => {
    if (!visible) return;
    document.documentElement.classList.add('brand-intro-active');
    const timer = setTimeout(close, 1720);
    return () => {
      clearTimeout(timer);
      clearTimeout(completeTimer.current);
      document.documentElement.classList.remove('brand-intro-active');
    };
  }, [visible]);
  if (!visible) return null;
  return <div className={`splash ${settling ? 'is-settling' : ''}`} role="status" aria-label="амерсфорт — загрузка">
    <div className="splash-backdrop"/>
    <button className="splash-skip text-button" onClick={close}>Пропустить</button>
    <svg ref={logo} className="writing-logo" style={flight} viewBox="76 318 1157 763" aria-hidden="true">
      <defs><mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="1254" height="1254">
        <g fill="none" stroke="white" strokeLinecap="round" strokeLinejoin="round">
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '0ms', '--ink-time': '440ms' }} strokeWidth="145" d="M85 805 C130 845 178 705 191 668 C219 605 228 726 269 679 C308 623 323 513 344 426"/>
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '235ms', '--ink-time': '480ms' }} strokeWidth="200" d="M237 732 C301 578 360 668 405 609 S488 573 515 612 S581 581 627 551"/>
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '495ms', '--ink-time': '530ms' }} strokeWidth="205" d="M558 606 C644 472 696 608 759 531 S850 560 903 473 S1008 518 1065 429 S1172 458 1225 379"/>
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '680ms', '--ink-time': '420ms' }} strokeWidth="95" d="M83 629 C299 550 521 433 852 321"/>
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '855ms', '--ink-time': '550ms' }} strokeWidth="125" d="M644 553 C577 685 513 853 369 1092"/>
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '1060ms', '--ink-time': '420ms' }} strokeWidth="125" d="M790 519 C748 667 711 815 644 977"/>
          <path className="ink-stroke" pathLength="1" style={{ '--ink-delay': '1160ms', '--ink-time': '440ms' }} strokeWidth="140" d="M1041 459 C970 603 933 757 851 986"/>
        </g>
        <rect className="ink-finish" width="1254" height="1254" fill="white"/>
      </mask></defs>
      <image href="/logo.png" width="1254" height="1254" mask={`url(#${id})`} />
    </svg>
  </div>;
}

export function Sheet({ title, onClose, onBeforeClose, children, className = '', headerAction }) {
  const root = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [leaving, setLeaving] = useState(false);
  const titleId = useId();
  const closeTimer = useRef(null);
  function close() {
    if (closeTimer.current) return;
    if (onBeforeClose?.() === false) return;
    haptic(); setLeaving(true);
    closeTimer.current = setTimeout(() => closeRef.current(), 220);
  }
  const requestClose = useRef(close);
  requestClose.current = close;
  useEffect(() => {
    const previousFocus = document.activeElement;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    root.current?.focus();
    function onKey(event) {
      if (event.key === 'Escape') requestClose.current();
      if (event.key !== 'Tab') return;
      const nodes = [...root.current.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter(el => el.getClientRects().length);
      if (!nodes.length) { event.preventDefault(); return; }
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === root.current)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || document.activeElement === root.current)) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', onKey);
    const back = telegram()?.BackButton;
    const backHandler = () => requestClose.current();
    try { back?.show(); back?.onClick(backHandler); } catch { /* Old clients. */ }
    return () => {
      document.body.style.overflow = oldOverflow;
      document.removeEventListener('keydown', onKey);
      clearTimeout(closeTimer.current);
      try { back?.offClick(backHandler); back?.hide(); } catch { /* Old clients. */ }
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);
  return <div className={`modal-layer ${leaving ? 'is-leaving' : ''}`}>
    <button className="modal-scrim" tabIndex={-1} onClick={close} aria-label="Закрыть окно"/>
    <section ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} className={`sheet ${className}`}>
      <div className="sheet-handle" />
      <header className="sheet-header"><h2 id={titleId}>{title}</h2><div className="sheet-header-actions">{headerAction}<button className="icon-button" aria-label="Закрыть" onClick={close}><Icon name="close"/></button></div></header>
      {children}
    </section>
  </div>;
}

export function ErrorNotice({ children, onRetry }) {
  return <div className="error-notice" role="alert"><p>{children}</p>{onRetry ? <button className="text-button" onClick={onRetry}>Повторить</button> : null}</div>;
}

export function EmptyState({ icon = 'bag', title, children }) {
  return <div className="empty-state"><Icon name={icon} size={34}/><h2>{title}</h2>{children}</div>;
}

export function useMediaSource(src) {
  const [resolved, setResolved] = useState('');
  useEffect(() => {
    let active = true;
    setResolved('');
    if (!src) return () => { active = false; };
    resolveMedia(src).then((value) => { if (active) setResolved(value || ''); });
    return () => { active = false; };
  }, [src]);
  return resolved;
}

export function ResolvedImage({ src, ...props }) {
  const resolved = useMediaSource(src);
  return <img src={resolved || undefined} {...props}/>;
}

export function ImageFrame({ product, src, eager = false, natural = false, className = '' }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [visible, setVisible] = useState(Boolean(eager));
  const frame = useRef(null);
  const resolved = useMediaSource(visible ? src : '');
  useEffect(() => { setFailed(false); setLoaded(false); }, [src]);
  useEffect(() => {
    if (eager || !frame.current || typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, { rootMargin: '260px' });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [eager, src]);
  return <div ref={frame} className={`image-frame ${className} ${natural ? 'is-natural' : ''} ${loaded ? 'is-loaded' : ''} ${product.demoPhoto ? `demo-photo demo-${product.demoPhoto}` : ''}`}>
    {failed || !src ? <div className="image-fallback"><Icon name="bag" size={30}/><span>Нет фото</span></div> : <div className="image-crop"><img src={resolved || undefined} alt={product.title} loading={eager ? 'eager' : 'lazy'} fetchPriority={eager ? 'high' : 'auto'} decoding="async" onLoad={() => setLoaded(true)} onError={() => setFailed(true)} draggable="false"/></div>}
  </div>;
}
