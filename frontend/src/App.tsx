import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, clearSession, hasSessionHint, login, logout, register, restoreSession, ApiError } from "./api";
import type { Dashboard, Identity, Order, Product } from "./types";

type View = "overview" | "inventory" | "orders" | "order-detail";
type AuthMode = "login" | "register";

const money = (value: number | string) => new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 0 }).format(Number(value || 0));
const initials = (email: string) => email.split("@")[0].slice(0, 2).toUpperCase();
const slugFromBusinessName = (name: string) => name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 180).replace(/-+$/g, "");

function AuthScreen({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [businessName, setBusinessName] = useState("");
  const [businessSlug, setBusinessSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError("");
    try {
      if (mode === "register") {
        await register({ business_name: businessName, business_slug: businessSlug, email, password });
      } else {
        await login({ email, password, business_slug: businessSlug });
      }
      onAuthenticated();
    } catch (err) { setError(err instanceof Error ? err.message : "Unable to authenticate."); }
    finally { setBusy(false); }
  };

  return <main className="auth-layout">
    <section className="auth-story">
      <div className="brand brand-light"><span className="brand-mark">I</span><span>ISKORA</span></div>
      <div className="story-copy">
        <span className="eyebrow">INVENTORY, MADE CLEAR</span>
        <h1>Your business,<br /><em>in good order.</em></h1>
        <p>One calm workspace for your stock, sales, customers and the decisions that move your business forward.</p>
      </div>
      <div className="story-foot"><span>Built for the way businesses work.</span><span>01 / 03</span></div>
    </section>
    <section className="auth-panel">
      <div className="auth-card">
        <div className="mobile-brand brand"><span className="brand-mark">I</span><span>ISKORA</span></div>
        <div className="auth-heading"><span className="eyebrow">{mode === "login" ? "WELCOME BACK" : "GET STARTED"}</span><h2>{mode === "login" ? "Sign in to your workspace" : "Create your workspace"}</h2><p>{mode === "login" ? "Enter your business details to continue." : "Set up your business and owner account."}</p></div>
        <form onSubmit={submit} className="form-stack">
          {mode === "register" && <label>Business name<input required minLength={2} maxLength={160} value={businessName} onChange={e => { const value = e.target.value; setBusinessName(value); if (!slugEdited) setBusinessSlug(slugFromBusinessName(value)); }} placeholder="e.g. Acme Stores" autoComplete="organization" /></label>}
          <label>{mode === "register" ? "Choose your workspace address" : "Workspace address"}<input required minLength={3} maxLength={180} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" value={businessSlug} onChange={e => { setBusinessSlug(e.target.value.toLowerCase()); setSlugEdited(true); }} placeholder={mode === "register" ? "acme-stores" : "your-workspace"} autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-describedby="workspace-address-hint" /><small className="field-hint" id="workspace-address-hint">{mode === "register" ? "We’ll suggest an address from your business name. You can edit it before creating your workspace." : "Enter the same workspace address you chose when you registered."}</small></label>
          <label>Email address<input required type="email" maxLength={255} value={email} onChange={e => setEmail(e.target.value)} placeholder="you@business.com" autoComplete="email" /></label>
          <label>Password<input required type="password" minLength={mode === "register" ? 12 : 1} maxLength={128} value={password} onChange={e => setPassword(e.target.value)} placeholder={mode === "register" ? "At least 12 characters" : "Your password"} autoComplete={mode === "register" ? "new-password" : "current-password"} /></label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button className="button button-primary button-wide" disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create business account"}<span>↗</span></button>
        </form>
        <p className="auth-switch">{mode === "login" ? "New to ISKORA?" : "Already have a workspace?"} <button onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(""); }}>{mode === "login" ? "Create an account" : "Sign in instead"}</button></p>
        <p className="auth-legal">By continuing, you agree to use this workspace responsibly and keep your account credentials private.</p>
      </div>
    </section>
  </main>;
}

function AppShell({ identity, onLogout }: { identity: Identity; onLogout: () => void }) {
  const [view, setView] = useState<View>("overview");
  const [selectedOrderId, setSelectedOrderId] = useState<number | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const results = await Promise.allSettled([api.dashboard(), api.products(), api.orders()]);
      const authFailure = results.find(result => result.status === "rejected" && result.reason instanceof ApiError && result.reason.status === 401);
      if (authFailure) { onLogout(); return; }

      const [metrics, productRows, orderRows] = results;
      if (metrics.status === "fulfilled") setDashboard(metrics.value);
      if (productRows.status === "fulfilled") setProducts(productRows.value);
      if (orderRows.status === "fulfilled") setOrders(orderRows.value);

      const failedSections = results.flatMap((result, index) => result.status === "rejected" ? [["dashboard", "inventory", "orders"][index]] : []);
      setError(failedSections.length ? `Some workspace data could not be loaded: ${failedSections.join(", ")}. Other available sections remain usable.` : "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load business data.");
    } finally { setLoading(false); }
  }, [onLogout]);
  useEffect(() => { void load(); }, [load]);

  const title = view === "overview" ? "Overview" : view === "inventory" ? "Inventory" : view === "orders" ? "Orders" : `Order #${selectedOrderId ?? ""}`;
  return <div className="app-frame">
    <aside className="sidebar">
      <div className="brand"><span className="brand-mark">I</span><span>ISKORA</span></div>
      <div className="workspace-chip"><span className="workspace-avatar">{identity.user.email.slice(0,1).toUpperCase()}</span><span><strong>My workspace</strong><small>{identity.user.email}</small></span><span className="chevron">⌄</span></div>
      <span className="nav-caption">WORKSPACE</span>
      <nav className="main-nav" aria-label="Main navigation">
        <button className={view === "overview" ? "nav-item active" : "nav-item"} onClick={() => setView("overview")}><span className="nav-icon">◫</span>Overview</button>
        <button className={view === "inventory" ? "nav-item active" : "nav-item"} onClick={() => setView("inventory")}><span className="nav-icon">▦</span>Inventory</button>
        <button className={view === "orders" ? "nav-item active" : "nav-item"} onClick={() => setView("orders")}><span className="nav-icon">⇄</span>Orders</button>
        <button className="nav-item disabled" disabled title="Coming in the next frontend milestone"><span className="nav-icon">♙</span>Customers <span className="nav-soon">SOON</span></button>
        <button className="nav-item disabled" disabled title="Coming in the next frontend milestone"><span className="nav-icon">⌁</span>Analytics <span className="nav-soon">SOON</span></button>
      </nav>
      <div className="sidebar-bottom"><div className="help-card"><span className="help-dot" /><strong>Your workspace is ready</strong><p>Your business data is private to your workspace.</p></div><button className="profile-row" onClick={onLogout}><span className="profile-avatar">{initials(identity.user.email)}</span><span><strong>{identity.user.email}</strong><small>{identity.role} · Sign out</small></span><span className="profile-more">↗</span></button></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><div><span className="breadcrumb">Workspace <b>/</b> {title}</span><h1>{title}</h1></div><div className="top-actions"><span className="live-status"><i />Workspace connected</span><button className="icon-button" onClick={() => void load()} aria-label="Refresh data" title="Refresh">↻</button><span className="top-avatar">{initials(identity.user.email)}</span></div></header>
      <div className="content-area">
        {error && <div className="notice-error" role="alert">{error}<button onClick={() => void load()}>Retry</button></div>}
        {loading ? <div className="loading-grid"><div className="skeleton hero-skeleton" /><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></div> : <>
          {view === "overview" && <Overview dashboard={dashboard} products={products} orders={orders} onInventory={() => setView("inventory")} />}
          {view === "inventory" && <Inventory products={products} />}
          {view === "orders" && <Orders orders={orders} onSelect={(id) => { setSelectedOrderId(id); setView("order-detail"); }} />}
          {view === "order-detail" && selectedOrderId !== null && <OrderDetail orderId={selectedOrderId} onBack={() => setView("orders")} />}
        </>}
      </div>
    </main>
  </div>;
}

function Overview({ dashboard, products, orders, onInventory }: { dashboard: Dashboard | null; products: Product[]; orders: Order[]; onInventory: () => void }) {
  return <>
    <div className="welcome-row"><div className="welcome-copy"><span className="eyebrow">YOUR BUSINESS AT A GLANCE</span><h2>A clearer view of what’s moving.</h2><p>Here’s what’s happening across your workspace today.</p><button className="button button-secondary welcome-action" onClick={onInventory}>View inventory <span>↗</span></button></div><div className="stockroom-scene" aria-hidden="true"><div className="scene-glow" /><div className="scene-orbit scene-orbit-one" /><div className="scene-orbit scene-orbit-two" /><div className="scene-cube scene-cube-back" /><div className="scene-cube scene-cube-front"><span /></div><div className="scene-base" /></div></div>
    <section className="metric-grid">
      <Metric label="Today's revenue" value={money(dashboard?.today.revenue ?? 0)} note="Successful payments only" icon="↗" />
      <Metric label="Products in catalogue" value={String(dashboard?.inventory.product_count ?? 0)} note="Across your inventory" icon="▦" />
      <Metric label="Inventory valuation" value={money(dashboard?.inventory.inventory_valuation_at_current_sale_prices ?? 0)} note="At current selling prices" icon="◈" />
      <Metric label="Customers" value={String(dashboard?.customers.total ?? 0)} note="Registered customers" icon="♙" />
    </section>
    <div className="section-grid">
      <section className="panel inventory-panel"><div className="panel-heading"><div><span className="eyebrow">STOCK HEALTH</span><h3>Inventory to watch</h3></div><span className="panel-tag">{(dashboard?.inventory.low_stock_count ?? 0) + (dashboard?.inventory.out_of_stock_count ?? 0)} need attention</span></div>
        <div className="stock-summary"><div><span className="stock-number">{dashboard?.inventory.low_stock_count ?? 0}</span><span>Low stock</span></div><div><span className="stock-number">{dashboard?.inventory.out_of_stock_count ?? 0}</span><span>Out of stock</span></div><div><span className="stock-number">{dashboard?.orders.outstanding_payment_orders ?? 0}</span><span>Awaiting payment</span></div></div>
        <div className="panel-divider" /><div className="panel-heading compact"><h4>Recently added products</h4><button className="text-button" onClick={onInventory}>See all ↗</button></div>
        <ProductRows products={products.slice(0,5)} />
      </section>
      <section className="panel orders-panel"><div className="panel-heading"><div><span className="eyebrow">SALES ACTIVITY</span><h3>Recent orders</h3></div><span className="subtle-count">{orders.length} shown</span></div><OrderRows orders={orders.slice(0,6)} /></section>
    </div>
  </>;
}
function Metric({ label, value, note, icon }: { label: string; value: string; note: string; icon: string }) {
  return <article className="metric-card"><div className="metric-top"><span>{label}</span><span className="metric-icon">{icon}</span></div><strong>{value}</strong><small>{note}</small></article>;
}
function ProductRows({ products }: { products: Product[] }) {
  if (!products.length) return <div className="empty-state">Your products will appear here once they’re added.</div>;
  return <div className="product-list">{products.map(p => <div className="product-row" key={p.id}><span className="product-symbol">{p.name.slice(0,1).toUpperCase()}</span><span className="row-main"><strong>{p.name}</strong><small>Product #{p.id}</small></span><span className={p.quantity <= 0 ? "stock-pill danger" : p.quantity <= 5 ? "stock-pill warning" : "stock-pill"}>{p.quantity} in stock</span><strong className="row-price">{money(p.price)}</strong></div>)}</div>;
}
function OrderRows({ orders }: { orders: Order[] }) {
  if (!orders.length) return <div className="empty-state">New orders will show up here.</div>;
  return <div className="order-list">{orders.map(o => <div className="order-row" key={o.id}><span className="order-number">#{o.id}</span><span className="row-main"><strong>{o.customer_name}</strong><small>{o.customer_email}</small></span><span className={o.payment_status === "paid" ? "status-pill paid" : "status-pill pending"}>{o.payment_status || o.status}</span></div>)}</div>;
}
function Inventory({ products }: { products: Product[] }) {
  return <section className="panel full-panel"><div className="panel-heading"><div><span className="eyebrow">PRODUCT CATALOGUE</span><h3>All products</h3></div><span className="panel-tag">{products.length} loaded</span></div>{!products.length ? <div className="empty-state">No products yet. Product creation is the next inventory milestone.</div> : <div className="table-wrap"><table><thead><tr><th>PRODUCT</th><th>PRODUCT ID</th><th>QUANTITY</th><th>SELLING PRICE</th><th>STOCK STATUS</th></tr></thead><tbody>{products.map(p => <tr key={p.id}><td><strong>{p.name}</strong></td><td>#{p.id}</td><td>{p.quantity}</td><td>{money(p.price)}</td><td><span className={p.quantity <= 0 ? "stock-pill danger" : p.quantity <= 5 ? "stock-pill warning" : "stock-pill"}>{p.quantity <= 0 ? "Out of stock" : p.quantity <= 5 ? "Low stock" : "In stock"}</span></td></tr>)}</tbody></table></div>}</section>;
}
function Orders({ orders, onSelect }: { orders: Order[]; onSelect: (id: number) => void }) {
  return <section className="panel full-panel"><div className="panel-heading"><div><span className="eyebrow">ORDER MANAGEMENT</span><h3>Recent orders</h3></div><span className="panel-tag">{orders.length} loaded</span></div>{!orders.length ? <div className="empty-state">Orders will appear here when customers place them.</div> : <div className="table-wrap"><table><thead><tr><th>ORDER</th><th>CUSTOMER</th><th>ORDER STATUS</th><th>PAYMENT</th></tr></thead><tbody>{orders.map(o => <tr key={o.id}><td><button className="text-button" onClick={() => onSelect(o.id)}>#{o.id} ↗</button></td><td>{o.customer_name}<small className="table-sub">{o.customer_email}</small></td><td><span className="status-pill pending">{o.status}</span></td><td><span className={o.payment_status === "paid" ? "status-pill paid" : "status-pill pending"}>{o.payment_status}</span></td></tr>)}</tbody></table></div>}</section>;
}


function OrderDetail({ orderId, onBack }: { orderId: number; onBack: () => void }) {
  const [order, setOrder] = useState<Awaited<ReturnType<typeof api.order>> | null>(null);
  const [authorizationUrl, setAuthorizationUrl] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const loadOrder = useCallback(async () => {
    setError("");
    try { setOrder(await api.order(orderId)); }
    catch (err) { setError(err instanceof Error ? err.message : "Unable to load this order."); }
  }, [orderId]);

  useEffect(() => { void loadOrder(); }, [loadOrder]);

  const startPayment = async () => {
    setBusy(true); setError(""); setMessage("");
    try {
      const payment = await api.initializePayment(orderId);
      setAuthorizationUrl(payment.authorization_url);
      setReference(payment.reference);
      setMessage("Payment initialized. Open the secure Paystack checkout, complete the test payment, then return here to verify it.");
    } catch (err) {
      const uncertainReference = err instanceof ApiError && err.payload && typeof err.payload === "object" && "reference" in err.payload
        ? String((err.payload as { reference: unknown }).reference) : "";
      if (uncertainReference) {
        setReference(uncertainReference);
        setMessage("The payment provider response was uncertain. Do not start another attempt; verify this reference first.");
      }
      setError(err instanceof Error ? err.message : "Unable to initialize payment.");
    } finally { setBusy(false); }
  };

  const verifyPayment = async () => {
    if (!reference) return;
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await api.verifyPayment(reference);
      if (result.status === "success") {
        await loadOrder();
        setMessage(result.requires_refund
          ? `Payment verified, but this order requires refund review: ${result.reason ?? "manual review"}.`
          : "Payment verified successfully. The server has reconciled the order payment status.");
      } else {
        setMessage(`Payment status: ${result.status}. You can verify again after completing checkout.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to verify payment.");
    } finally { setBusy(false); }
  };

  if (!order && !error) return <section className="panel full-panel"><p>Loading order…</p></section>;
  if (!order) return <section className="panel full-panel"><div className="notice-error" role="alert">{error}</div><button className="button button-secondary" onClick={onBack}>Back to orders</button></section>;

  return <section className="panel full-panel order-detail">
    <div className="panel-heading">
      <div><span className="eyebrow">ORDER DETAILS</span><h3>Order #{order.order_id}</h3><p className="detail-customer">{order.customer_name} · {order.customer_email}</p></div>
      <button className="button button-secondary" onClick={onBack}>← Back to orders</button>
    </div>
    <div className="order-state-grid">
      <div><small>Order status</small><strong className="status-pill pending">{order.status}</strong></div>
      <div><small>Payment status</small><strong className={order.payment_status === "paid" ? "status-pill paid" : "status-pill pending"}>{order.payment_status}</strong></div>
      <div><small>Order total</small><strong>{money(order.total_amount)}</strong></div>
    </div>
    <div className="table-wrap"><table><thead><tr><th>PRODUCT</th><th>UNIT PRICE</th><th>QUANTITY</th><th>SUBTOTAL</th></tr></thead><tbody>
      {order.items.map((item, index) => <tr key={`${item.product_id}-${index}`}><td>{item.product_name}</td><td>{money(item.unit_price)}</td><td>{item.quantity}</td><td>{money(item.subtotal)}</td></tr>)}
    </tbody></table></div>
    {error && <div className="notice-error" role="alert">{error}</div>}
    {message && <div className="payment-notice" role="status">{message}</div>}
    {order.payment_status !== "paid" && order.status === "pending" && order.items.length > 0 && <div className="payment-actions">
      <button className="button button-primary" disabled={busy || Boolean(authorizationUrl) || Boolean(reference)} onClick={() => void startPayment()}>{busy ? "Please wait…" : reference ? "Payment attempt awaiting verification" : "Initialize Paystack payment"}</button>
      {authorizationUrl && <a className="button button-secondary" href={authorizationUrl} target="_blank" rel="noopener noreferrer">Open secure checkout ↗</a>}
      {reference && <button className="button button-secondary" disabled={busy} onClick={() => void verifyPayment()}>{busy ? "Verifying…" : "I have completed payment — verify"}</button>}
    </div>}
    {order.payment_status === "paid" && <p className="payment-notice">This order is marked paid by the server.</p>}
  </section>;
}

export default function App() {
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [checking, setChecking] = useState(hasSessionHint());
  const establish = useCallback(async () => {
    try { const me = await api.me(); setIdentity(me); }
    catch { clearSession(); setIdentity(null); }
    finally { setChecking(false); }
  }, []);
  useEffect(() => {
    let active = true;
    void (async () => {
      const restored = await restoreSession();
      if (active && restored) await establish();
      else if (active) setChecking(false);
    })();
    return () => { active = false; };
  }, [establish]);
  const signOut = useCallback(() => { void logout(); setIdentity(null); }, []);
  if (checking) return <div className="boot-screen"><span className="brand-mark">I</span><p>Opening your workspace…</p></div>;
  return identity ? <AppShell identity={identity} onLogout={signOut} /> : <AuthScreen onAuthenticated={() => { setChecking(true); void establish(); }} />;
}
